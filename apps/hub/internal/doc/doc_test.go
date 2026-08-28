package doc

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/fs"
)

// ─── fakes ───────────────────────────────────────────────────────────────────

// fakeFiles is internal/fs' Service without a docker daemon. It counts reads,
// because "the container is read once per open file and never again" is a
// property of the buffer rather than an implementation detail, and it records
// every write, because the debounce is measured in writes that did NOT happen.
type fakeFiles struct {
	mu       sync.Mutex
	disk     string
	encoding string
	revision int64
	reads    int
	attempts int
	written  []string
	readErr  error
	writeErr error
	gate     chan struct{}
	waiting  bool
}

func (f *fakeFiles) blocked() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.waiting
}

func (f *fakeFiles) attempted() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.attempts
}

// recover lets the container come back, so a test can assert that the buffer
// that survived a failed write is still there to be written.
func (f *fakeFiles) recover() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.writeErr = nil
}

func (f *fakeFiles) ReadFile(_ context.Context, _, path string) (*fs.Content, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.readErr != nil {
		return nil, f.readErr
	}
	f.reads++
	encoding := f.encoding
	if encoding == "" {
		encoding = "utf8"
	}
	return &fs.Content{
		Path: path, Content: f.disk, Encoding: encoding,
		Size: int64(len(f.disk)), MimeType: "text/plain", Revision: f.revision,
	}, nil
}

// OverwriteFile is the persist path — one exec in production, one line here.
func (f *fakeFiles) OverwriteFile(_ context.Context, _, _, content string) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.attempts++
	if f.writeErr != nil {
		return 0, f.writeErr
	}
	f.disk = content
	f.written = append(f.written, content)
	return int64(len(content)), nil
}

func (f *fakeFiles) WriteFile(_ context.Context, _, path, content, _ string) (*fs.WriteResult, error) {
	f.mu.Lock()
	gate := f.gate
	if gate != nil {
		f.waiting = true
	}
	f.mu.Unlock()
	// A container write is seconds, not microseconds. A test that needs that
	// fact holds the door here.
	if gate != nil {
		<-gate
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	f.attempts++
	if f.writeErr != nil {
		return nil, f.writeErr
	}
	f.disk = content
	f.written = append(f.written, content)
	// A real write moves the mtime, and the mtime is what internal/fs calls a
	// revision. The buffer must NOT adopt it — see Store.Save.
	f.revision += 1000
	return &fs.WriteResult{Path: path, Type: "file", Size: int64(len(content)), Revision: f.revision}, nil
}

func (f *fakeFiles) snapshot() (reads int, written []string, disk string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.reads, append([]string(nil), f.written...), f.disk
}

const (
	ws   = "workspace-1"
	path = "app/page.tsx"
	// A revision that could plausibly be an mtime in milliseconds, because that
	// is what the first one is.
	baseRevision = int64(1787772523000)
)

func newStore(t *testing.T, files *fakeFiles, debounce time.Duration) *Store {
	t.Helper()
	return New(Options{Files: files, Debounce: debounce, TouchInterval: time.Minute})
}

func insert(line, column int, text string) []Edit {
	return []Edit{{Start: Position{line, column}, End: Position{line, column}, Text: text}}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// ─── tests ───────────────────────────────────────────────────────────────────

// THE POINT OF THE WHOLE PACKAGE, as one test. B opens a file A is typing into
// and sees A's UNSAVED text, with the revision that goes with it — and the
// container was read exactly once, because after the first read the buffer is
// the file as far as this hub is concerned.
func TestASecondReaderSeesTheUnsavedBuffer(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "const x = 1;\n", revision: baseRevision}
	s := newStore(t, files, time.Hour)

	first, err := s.Read(context.Background(), ws, path, "conn-a")
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if first.Revision != baseRevision {
		t.Fatalf("first revision is %d, want the file's mtime %d", first.Revision, baseRevision)
	}

	res, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 7, "y"))
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if res.Revision != baseRevision+1 {
		t.Fatalf("revision after one change is %d, want %d", res.Revision, baseRevision+1)
	}

	second, err := s.Read(context.Background(), ws, path, "conn-b")
	if err != nil {
		t.Fatalf("second read: %v", err)
	}
	if second.Content != "const yx = 1;\n" {
		t.Fatalf("the second reader got %q, which is what is on DISK, not what A has typed", second.Content)
	}
	if second.Revision != baseRevision+1 {
		t.Fatalf("the second reader got revision %d, want %d", second.Revision, baseRevision+1)
	}
	if second.Size != int64(len("const yx = 1;\n")) {
		t.Fatalf("size %d does not match the content beside it", second.Size)
	}
	if reads, _, disk := files.snapshot(); reads != 1 || disk != "const x = 1;\n" {
		t.Fatalf("container reads = %d (want 1), disk = %q (want it untouched)", reads, disk)
	}
}

// The browser's editor does NOT advance its revision on its own edits — it is
// excluded from the broadcast, so nothing tells it to — and it stamps every
// keystroke with the revision it was last SENT. A hub that required
// `revision == head` would therefore accept the first character of a word and
// refuse every other one.
func TestTheSendersOwnBaselineDoesNotMove(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision}
	s := newStore(t, files, time.Hour)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	for i, ch := range []string{"a", "b", "c"} {
		res, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, i+1, ch))
		if err != nil {
			t.Fatalf("keystroke %d refused: %v", i+1, err)
		}
		if want := baseRevision + int64(i) + 1; res.Revision != want {
			t.Fatalf("keystroke %d produced revision %d, want %d", i+1, res.Revision, want)
		}
	}
	snap, err := s.Read(context.Background(), ws, path, "conn-a")
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if snap.Content != "abc" {
		t.Fatalf("buffer is %q, want %q", snap.Content, "abc")
	}
}

// A connection that WAS told about somebody else's edit has to use the number it
// was told. This is the case the revision exists for: two people, one file, and
// a client that is behind.
func TestAConnectionThatWasToldMustUseWhatItWasTold(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "x", revision: baseRevision}
	s := newStore(t, files, time.Hour)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read a: %v", err)
	}
	if _, err := s.Read(context.Background(), ws, path, "conn-b"); err != nil {
		t.Fatalf("read b: %v", err)
	}
	// A types. B is in the room, so B is sent `file:changed` and its baseline
	// moves; A is excluded, so A's does not.
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "A")); err != nil {
		t.Fatalf("a's edit: %v", err)
	}

	// B, having been told, may not now claim the revision it had before.
	_, current, err := s.Apply(context.Background(), ws, path, "conn-b", baseRevision, insert(1, 1, "B"))
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("b's stale edit returned %v, want ErrConflict", err)
	}
	if current.Content != "Ax" || current.Revision != baseRevision+1 {
		t.Fatalf("the refusal carried %q at %d; it must carry the current document so the loser can rebase",
			current.Content, current.Revision)
	}

	// And having been handed the current document, its retry is accepted.
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-b", current.Revision, insert(1, 1, "B")); err != nil {
		t.Fatalf("b's rebased edit was refused: %v", err)
	}
	snap, _ := s.Read(context.Background(), ws, path, "conn-b")
	if snap.Content != "BAx" {
		t.Fatalf("buffer is %q, want %q", snap.Content, "BAx")
	}
}

// A revision from nowhere — a client that made up a number, or one from before a
// reconnect — is refused rather than applied at the head.
func TestAnInventedRevisionIsRefused(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "x", revision: baseRevision}
	s := newStore(t, files, time.Hour)
	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", 1, insert(1, 1, "z")); !errors.Is(err, ErrConflict) {
		t.Fatalf("revision 1 returned %v, want ErrConflict", err)
	}
}

// The debounce, in the unit it is measured in: writes that did not happen.
func TestTypingIsOneWriteWhenTheTypingStops(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision}
	s := newStore(t, files, 60*time.Millisecond)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	for i, ch := range []string{"h", "e", "l", "l", "o"} {
		if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, i+1, ch)); err != nil {
			t.Fatalf("keystroke %d: %v", i+1, err)
		}
		time.Sleep(5 * time.Millisecond)
	}

	waitFor(t, "the buffer to reach the container", func() bool { return s.Writes() == 1 })
	// Long enough for a second timer to have fired if the debounce were "one
	// write per window" rather than "one write after the last change".
	time.Sleep(150 * time.Millisecond)

	_, written, disk := files.snapshot()
	if len(written) != 1 {
		t.Fatalf("five keystrokes produced %d container writes: %q", len(written), written)
	}
	if disk != "hello" {
		t.Fatalf("disk holds %q, want %q", disk, "hello")
	}
}

// Nobody has the file open any more, and the last 750 ms of their typing is in
// this process and nowhere else.
func TestClosingTheLastReaderFlushesTheBuffer(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision}
	s := newStore(t, files, time.Hour) // the timer will never fire

	for _, conn := range []string{"conn-a", "conn-b"} {
		if _, err := s.Read(context.Background(), ws, path, conn); err != nil {
			t.Fatalf("read %s: %v", conn, err)
		}
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "typed")); err != nil {
		t.Fatalf("apply: %v", err)
	}

	// The observer leaving does not end the document.
	s.Close(context.Background(), ws, path, "conn-b")
	if _, _, disk := files.snapshot(); disk != "" {
		t.Fatalf("the buffer was written when an OBSERVER closed the file; disk = %q", disk)
	}
	if s.Open() != 1 {
		t.Fatalf("the buffer was dropped while the editor still had the file open")
	}

	s.Close(context.Background(), ws, path, "conn-a")
	waitFor(t, "the flush", func() bool { _, _, disk := files.snapshot(); return disk == "typed" })
	if s.Open() != 0 {
		t.Fatalf("the buffer outlived the last reader")
	}
}

// A disconnect is a close of every file that connection had open.
func TestClosingAConnectionFlushesEverythingItHeld(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision}
	s := newStore(t, files, time.Hour)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "gone")); err != nil {
		t.Fatalf("apply: %v", err)
	}
	s.CloseConnection(context.Background(), "conn-a")
	waitFor(t, "the flush", func() bool { _, _, disk := files.snapshot(); return disk == "gone" })
	if s.Open() != 0 {
		t.Fatalf("a buffer survived the only connection that was reading it")
	}
}

// Ctrl+S while the buffer is ahead of the disk. The bytes must land, and the
// revision must NOT move — the person who saved is mid-word, and their editor's
// next keystroke carries the revision it had before the save.
func TestAnExplicitSaveDoesNotConsumeARevision(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision}
	s := newStore(t, files, time.Hour)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "hi")); err != nil {
		t.Fatalf("apply: %v", err)
	}

	res, err := s.Save(context.Background(), ws, path, "hi", "utf8")
	if err != nil {
		t.Fatalf("save: %v", err)
	}
	if res.Revision != baseRevision+1 {
		t.Fatalf("file:written would carry revision %d; the buffer holds %d, and the wire must carry the buffer's",
			res.Revision, baseRevision+1)
	}
	if _, _, disk := files.snapshot(); disk != "hi" {
		t.Fatalf("the save did not reach the container: disk = %q", disk)
	}
	// The saver's next keystroke, stamped with the revision it still holds.
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 3, "!")); err != nil {
		t.Fatalf("the keystroke after a save was refused: %v", err)
	}
}

// A save of bytes the hub never saw as edits — a client whose changes were
// refused, or one that is not Monaco — replaces the buffer at the same revision.
func TestASaveThatDiffersFromTheBufferIsAdopted(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "old", revision: baseRevision}
	s := newStore(t, files, time.Hour)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, err := s.Save(context.Background(), ws, path, "brand new", "utf8"); err != nil {
		t.Fatalf("save: %v", err)
	}
	snap, _ := s.Read(context.Background(), ws, path, "conn-a")
	if snap.Content != "brand new" {
		t.Fatalf("the buffer still holds %q after a save of %q", snap.Content, "brand new")
	}
	if snap.Revision != baseRevision {
		t.Fatalf("a full-content save moved the revision to %d; it must not", snap.Revision)
	}
}

// The save is also the persist. Leaving the timer armed would write the same
// bytes a second time, for nothing.
func TestASaveCancelsThePendingPersist(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision}
	s := newStore(t, files, 60*time.Millisecond)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "saved")); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if _, err := s.Save(context.Background(), ws, path, "saved", "utf8"); err != nil {
		t.Fatalf("save: %v", err)
	}
	time.Sleep(200 * time.Millisecond)
	if _, written, _ := files.snapshot(); len(written) != 1 {
		t.Fatalf("the debounce wrote again after the save: %q", written)
	}
}

// A THREE-SECOND SAVE AND A PERSON WHO KEEPS TYPING. Adopting the saved bytes
// when the write finally returns would throw away every keystroke made while it
// was in flight — and the buffer is what every other client in the room is
// reading, so it would take theirs too.
func TestAKeystrokeDuringASaveIsNotClobbered(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision, gate: make(chan struct{})}
	s := newStore(t, files, time.Hour)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "a")); err != nil {
		t.Fatalf("apply: %v", err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := s.Save(context.Background(), ws, path, "a", "utf8")
		done <- err
	}()
	waitFor(t, "the save to reach the container", files.blocked)

	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 2, "b")); err != nil {
		t.Fatalf("the keystroke during the save was refused: %v", err)
	}
	close(files.gate)
	if err := <-done; err != nil {
		t.Fatalf("save: %v", err)
	}

	snap, err := s.Read(context.Background(), ws, path, "conn-a")
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if snap.Content != "ab" {
		t.Fatalf("the buffer is %q; the keystroke made during the save was thrown away", snap.Content)
	}
	// Still dirty: the flush must write the newer text, not the saved text.
	s.Flush(context.Background())
	if _, _, disk := files.snapshot(); disk != "ab" {
		t.Fatalf("disk holds %q after the flush, want %q", disk, "ab")
	}
}

// A PNG has no lines and no columns.
func TestBinaryFilesGetNoBufferAndNoEdits(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "AAAA", encoding: "base64", revision: baseRevision}
	s := newStore(t, files, time.Hour)

	snap, err := s.Read(context.Background(), ws, "logo.png", "conn-a")
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if snap.Encoding != "base64" || snap.Content != "AAAA" {
		t.Fatalf("a binary read was answered %+v", snap)
	}
	if s.Open() != 0 {
		t.Fatalf("a buffer was created for a file that cannot be edited by range")
	}
	if _, _, err := s.Apply(context.Background(), ws, "logo.png", "conn-a", baseRevision, insert(1, 1, "x")); !errors.Is(err, ErrNotText) {
		t.Fatalf("editing a PNG returned %v, want ErrNotText", err)
	}
}

// A buffer bigger than the cap is not held, and an edit that would push one past
// it is refused rather than applied.
func TestTheBufferIsCapped(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "1234567890", revision: baseRevision}
	s := New(Options{Files: files, Debounce: time.Hour, MaxBytes: 12})

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "xxx")); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("an oversized edit returned %v, want ErrTooLarge", err)
	}
	snap, _ := s.Read(context.Background(), ws, path, "conn-a")
	if snap.Content != "1234567890" {
		t.Fatalf("the refused edit was applied anyway: %q", snap.Content)
	}
}

// A renamed or deleted path must not be recreated by a flush.
func TestForgetDropsTheBufferWithoutWritingIt(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision}
	s := newStore(t, files, 30*time.Millisecond)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "zombie")); err != nil {
		t.Fatalf("apply: %v", err)
	}
	s.Forget(ws, path)
	time.Sleep(150 * time.Millisecond)
	if _, written, _ := files.snapshot(); len(written) != 0 {
		t.Fatalf("a forgotten buffer was written back: %q", written)
	}
	if s.Open() != 0 {
		t.Fatalf("Forget left the buffer in the store")
	}
}

// Shutdown. Everything typed inside the debounce window is in this process and
// nowhere else.
func TestFlushPersistsEveryDirtyBuffer(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision}
	s := newStore(t, files, time.Hour)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "unsaved")); err != nil {
		t.Fatalf("apply: %v", err)
	}
	s.Flush(context.Background())
	if _, _, disk := files.snapshot(); disk != "unsaved" {
		t.Fatalf("shutdown lost the buffer: disk = %q", disk)
	}
}

// A container that cannot be written keeps the buffer dirty and authoritative
// while the file is still open, and the next flush is the retry. Reporting the
// save as done — or dropping the text — would both be worse than being late.
func TestAFailedPersistKeepsTheBufferAndIsRetried(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision, writeErr: errors.New("no such container")}
	s := newStore(t, files, 30*time.Millisecond)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "kept")); err != nil {
		t.Fatalf("apply: %v", err)
	}

	waitFor(t, "the debounce to try the container", func() bool { return files.attempted() == 1 })
	if s.Writes() != 0 {
		t.Fatalf("a failed write was counted as a write")
	}
	snap, err := s.Read(context.Background(), ws, path, "conn-a")
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if snap.Content != "kept" {
		t.Fatalf("the buffer lost its content when the container refused the write: %q", snap.Content)
	}

	files.recover()
	s.Flush(context.Background())
	if _, _, disk := files.snapshot(); disk != "kept" {
		t.Fatalf("the retry did not write the buffer: disk = %q", disk)
	}
}

// Two connections opening the same file at the same instant must end up on ONE
// buffer, or two people are editing two documents that happen to share a name.
func TestConcurrentOpensShareOneBuffer(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "shared", revision: baseRevision}
	s := newStore(t, files, time.Hour)

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if _, err := s.Read(context.Background(), ws, path, string(rune('a'+i))); err != nil {
				t.Errorf("read: %v", err)
			}
		}(i)
	}
	wg.Wait()
	if s.Open() != 1 {
		t.Fatalf("eight simultaneous opens produced %d buffers", s.Open())
	}
}
