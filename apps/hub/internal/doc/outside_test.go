package doc

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/fs"
)

// Writes from outside the editor: the agent (or a terminal) rewrites a file
// somebody has open, without going through the buffer.

// outsideWrite is what the agent does: bytes in the container, nothing in the hub.
func (f *fakeFiles) outsideWrite(content string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.disk = content
	f.revision += 1000
}

type told struct {
	mu    sync.Mutex
	paths []string
	revs  []int64
}

func (t *told) record(_, path string, _, revision int64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.paths = append(t.paths, path)
	t.revs = append(t.revs, revision)
}

func (t *told) count() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.paths)
}

func newWatchedStore(files *fakeFiles, debounce time.Duration, t *told) *Store {
	return New(Options{Files: files, Debounce: debounce, TouchInterval: time.Minute, OnOutsideChange: t.record})
}

// THE BUG THIS FIXES. Somebody is typing in a file, the agent rewrites it, and
// the debounced persist used to write the typist's buffer straight back over
// the agent's change: gone from disk, still listed in the agent panel.
func TestThePersistDoesNotOverwriteAnOutsideWrite(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "const x = 1;\n", revision: baseRevision}
	var room told
	s := newWatchedStore(files, 40*time.Millisecond, &room)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 7, "y")); err != nil {
		t.Fatalf("apply: %v", err)
	}
	files.outsideWrite("export const agent = true;\n")

	waitFor(t, "the room to be told", func() bool { return room.count() == 1 })
	time.Sleep(100 * time.Millisecond) // a persist that was going to happen has happened

	_, written, disk := files.snapshot()
	if disk != "export const agent = true;\n" {
		t.Fatalf("disk is %q: the persist put the buffer back over the agent's write", disk)
	}
	if len(written) != 0 {
		t.Fatalf("the buffer was written %d times after the outside change: %q", len(written), written)
	}
	snap, err := s.Read(context.Background(), ws, path, "conn-b")
	if err != nil {
		t.Fatalf("read after: %v", err)
	}
	if snap.Content != "export const agent = true;\n" {
		t.Fatalf("the buffer still serves %q instead of the agent's bytes", snap.Content)
	}
	if snap.Revision <= baseRevision+1 || room.revs[0] != snap.Revision {
		t.Fatalf("revision %d (told %v): the adopted text needs a revision of its own", snap.Revision, room.revs)
	}
}

// A file that is open and untouched, rewritten by the agent: the browser asks
// with `fresh`, and must get the agent's bytes, not the buffer's old copy.
func TestAFreshReadServesTheOutsideWrite(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "old\n", revision: baseRevision}
	var room told
	s := newWatchedStore(files, time.Hour, &room)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	files.outsideWrite("new\n")

	stale, _ := s.Read(context.Background(), ws, path, "conn-a")
	if stale.Content != "old\n" {
		t.Fatalf("a plain read should still come from the buffer, got %q", stale.Content)
	}
	if err := s.Refresh(context.Background(), ws, path); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	fresh, _ := s.Read(context.Background(), ws, path, "conn-a")
	if fresh.Content != "new\n" || fresh.Revision != baseRevision+1 {
		t.Fatalf("after refresh: %q at %d, want the agent's bytes at a new revision", fresh.Content, fresh.Revision)
	}
	if room.count() != 1 {
		t.Fatalf("the room was told %d times, want once", room.count())
	}
}

// The check must not mistake the buffer's OWN writes for somebody else's.
func TestTheBuffersOwnWritesAreNotOutsideChanges(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "", revision: baseRevision}
	var room told
	s := newWatchedStore(files, 20*time.Millisecond, &room)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "a")); err != nil {
		t.Fatalf("first edit: %v", err)
	}
	waitFor(t, "the first write", func() bool { return s.Writes() == 1 })
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 2, "b")); err != nil {
		t.Fatalf("second edit: %v", err)
	}
	waitFor(t, "the second write", func() bool { return s.Writes() == 2 })
	if err := s.Refresh(context.Background(), ws, path); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if _, _, disk := files.snapshot(); disk != "ab" {
		t.Fatalf("disk is %q, want %q", disk, "ab")
	}
	if room.count() != 0 {
		t.Fatalf("the buffer's own writes were reported as outside changes %d times", room.count())
	}
}

// After adopting the outside write, an edit made against the old text is behind
// the document: refused, with the new text to rebase on, never applied to it.
func TestAnEditOnTheOldTextIsRefusedAfterAnOutsideWrite(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "old\n", revision: baseRevision}
	var room told
	s := newWatchedStore(files, time.Hour, &room)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	files.outsideWrite("new\n")
	if err := s.Refresh(context.Background(), ws, path); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	_, snap, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 1, "x"))
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("an edit on the old revision was %v, want ErrConflict", err)
	}
	if snap.Content != "new\n" {
		t.Fatalf("the rebase snapshot is %q, want the agent's bytes", snap.Content)
	}
}

// A path nobody has open has no buffer to go stale.
func TestRefreshWithoutABufferDoesNothing(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "x", revision: baseRevision}
	var room told
	s := newWatchedStore(files, time.Hour, &room)
	if err := s.Refresh(context.Background(), ws, path); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if reads, _, _ := files.snapshot(); reads != 0 || room.count() != 0 {
		t.Fatalf("reads %d, told %d: a path with no buffer needs no look", reads, room.count())
	}
}

// A write of OURS that failed halfway (`cat >` truncates first) is not somebody
// else's write: the next persist repairs the file instead of adopting the wreck.
func TestAHalfLandedWriteIsRepairedNotAdopted(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "abc", revision: baseRevision, writeErr: errors.New("exec killed")}
	var room told
	s := newWatchedStore(files, 20*time.Millisecond, &room)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 4, "d")); err != nil {
		t.Fatalf("apply: %v", err)
	}
	waitFor(t, "the failed write", func() bool { return files.attempted() == 1 })
	files.mu.Lock()
	files.disk = "" // what the failed `cat >` left behind
	files.mu.Unlock()
	files.recover()
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision+1, insert(1, 5, "e")); err != nil {
		t.Fatalf("second apply: %v", err)
	}
	waitFor(t, "the repairing write", func() bool { return s.Writes() == 1 })
	if _, _, disk := files.snapshot(); disk != "abcde" || room.count() != 0 {
		t.Fatalf("disk %q, told %d: the truncated file was adopted instead of repaired", disk, room.count())
	}
}

// A file that grew past what a buffer holds: the buffer lets go and says so,
// instead of failing every persist and serving the old text forever.
func TestAnOutsideWriteTooLargeToHoldDropsTheBuffer(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "small", revision: baseRevision}
	var room told
	s := newWatchedStore(files, time.Hour, &room)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	files.mu.Lock()
	files.readErr = &fs.TooLargeError{Path: path, Size: 1 << 30, Limit: fs.TextContentCap}
	files.mu.Unlock()
	if err := s.Refresh(context.Background(), ws, path); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if room.count() != 1 || room.revs[0] != 0 {
		t.Fatalf("told %d times (revs %v), want once with no revision", room.count(), room.revs)
	}
	s.mu.Lock()
	held := s.docs[key(ws, path)] != nil
	s.mu.Unlock()
	if held {
		t.Fatal("the buffer is still held for a file it cannot hold")
	}
}

// An outside write that matches the buffer (a formatter that changed nothing the
// typist had not already typed) is nothing to announce.
func TestAnOutsideWriteEqualToTheBufferIsNotNews(t *testing.T) {
	t.Parallel()
	files := &fakeFiles{disk: "a", revision: baseRevision}
	var room told
	s := newWatchedStore(files, time.Hour, &room)

	if _, err := s.Read(context.Background(), ws, path, "conn-a"); err != nil {
		t.Fatalf("read: %v", err)
	}
	if _, _, err := s.Apply(context.Background(), ws, path, "conn-a", baseRevision, insert(1, 2, "b")); err != nil {
		t.Fatalf("apply: %v", err)
	}
	files.outsideWrite("ab")
	if err := s.Refresh(context.Background(), ws, path); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if room.count() != 0 {
		t.Fatalf("told %d times about a write that changed nothing", room.count())
	}
}
