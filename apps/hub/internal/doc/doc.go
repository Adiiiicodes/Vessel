// Package doc is the hub's revision authority for the files somebody has open.
//
// WHY THIS EXISTS AT ALL. Until T081b the hub had exactly one notion of a file's
// `revision`: its mtime in milliseconds, taken from a `stat` inside the
// container (internal/fs). That is a perfectly good version for a SAVE — the
// only event that changes an mtime — and it is useless for a keystroke, which
// changes nothing on disk. So `file:change` could not be served by the file
// layer at all: there was no number to order incremental edits by, no content to
// apply them to, and nothing anywhere that knew what the file looked like
// between two saves. M3 exited with the event answered `not_implemented` and the
// exit review (ADR-0005) recording the keystroke-to-remote-text latency as "does
// not exist".
//
// What this package adds is one authoritative buffer per (workspace, path) for
// as long as somebody has that path open:
//
//   - CONTENT, loaded from the container on the first read and then never read
//     again while it is open. Every subsequent `file:read` of an open path is
//     answered from the buffer, which is what makes a second person opening the
//     file see the first person's UNSAVED text instead of what is on disk.
//   - A REVISION, monotonically increasing, +1 per applied change. It starts at
//     the file's mtime so that the number a client was already holding from
//     `file:content` keeps working, and after that it is the hub's counter and
//     nothing else's.
//   - A DEBOUNCED PERSIST, 750 ms after the last change, which is what makes the
//     bytes on disk follow the typing without waiting for Ctrl+S.
//
// WRITES FROM OUTSIDE THE EDITOR. The agent writes inside the container, and so
// do a terminal's `sed` and `git checkout`; none of them go through this buffer.
// So the buffer remembers the bytes it last saw on disk, and before it writes
// (and on a `fresh` read) it looks again: disk that no longer matches means
// somebody else wrote the file, and THE OUTSIDE WRITE WINS. The buffer adopts it
// at a new revision, drops whatever it had not yet persisted, and the room is
// told (OnOutsideChange) so every open editor re-reads, instead of the persist
// silently putting the old text back over somebody's change.
//
// WHAT ORDERS THE EDITS. The revision, and one rule: a change is applied only if
// the revision it claims to be based on is one this connection could actually be
// holding. `seen` records, per connection, the last revision this hub SENT that
// connection for this path — through `file:content` or `file:changed` — because
// that is exactly the number the browser's editor stamps its next edit with (it
// advances its revision on those two events and on nothing else; see
// apps/web/src/components/code-editor/index.tsx). A change carrying anything
// else is behind the document, and is refused with the current content so the
// sender can rebase rather than silently overwrite.
//
// The sender is DELIBERATELY not told the new revision. It is excluded from the
// broadcast — the client has no "was this mine" guard, so an echo would apply
// every keystroke to the author's own buffer a second time — and its baseline
// therefore stays where it was, which is why `seen` is only advanced for the
// connections that were actually sent the frame.
//
// LOCK ORDER: this package's `mu` is the store's, taken around map and buffer
// access only, and NEVER held across a call into internal/fs — a `docker exec`
// takes hundreds of milliseconds and holding a process-wide mutex for it would
// serialise every workspace in the hub behind one slow container. A document's
// `wmu` orders the two things that can put bytes in the container (the debounced
// persist and an explicit save) and is always taken BEFORE `mu`, never after.
package doc

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"vessel/apps/hub/internal/fs"
)

// DefaultDebounce is how long the buffer waits after the last change before it
// is written into the container.
//
// 750 ms, and the number is a compromise between two costs that are not
// symmetrical. Every persist is a `docker exec` — a process on the host — so one
// per keystroke is not an option; the notepad's 2 s would be the obvious value
// to copy. But a file is not a notepad: a dev server watches it, a test runner
// watches it, and the person typing expects the thing they are building to
// reload. 750 ms is under the "did that work?" threshold and still collapses a
// typed sentence into one write.
const DefaultDebounce = 750 * time.Millisecond

// DefaultTouchInterval is the minimum gap between two lock-TTL refreshes driven
// by one connection's edits to one path. Same floor, same reason, as
// internal/collab's: the refresh exists so somebody demonstrably at the keyboard
// does not lose their lock, and a burst of keystrokes must not be a burst of
// UPDATEs.
const DefaultTouchInterval = time.Minute

// persistTimeout bounds one write of a buffer into the container.
const persistTimeout = 30 * time.Second

// ErrConflict is a change based on a revision the document has already passed.
//
// The refusal carries the CURRENT content and revision back to the sender, which
// is the notepad's rule from T071 applied to a file: a client that is only told
// it lost has to rejoin to find out what it lost to.
var ErrConflict = errors.New("doc: the file has already moved past that revision")

// ErrNotText is an incremental edit against something that is not a UTF-8 text
// file — a PNG, or a file too large to hold in memory. Positions and ranges mean
// nothing there, and the honest answer is that this event does not apply.
var ErrNotText = errors.New("doc: incremental edits apply only to text files")

// ErrTooLarge is an edit that would push the buffer past MaxBytes.
var ErrTooLarge = errors.New("doc: the file is too large to edit in memory")

// Files is the half of internal/fs this package needs. *fs.Service satisfies it;
// an interface so the buffer's rules can be tested without a docker daemon.
type Files interface {
	ReadFile(ctx context.Context, workspaceID, path string) (*fs.Content, error)
	WriteFile(ctx context.Context, workspaceID, path, content, encoding string) (*fs.WriteResult, error)
	// OverwriteFile is the persist path: one `docker exec` rather than
	// WriteFile's four, because the difference between them is 3.0 s and 0.7 s
	// and this one runs every time somebody stops typing for 750 ms.
	OverwriteFile(ctx context.Context, workspaceID, path, content string) (int64, error)
}

// Options configures a Store.
type Options struct {
	Files         Files
	Debounce      time.Duration
	TouchInterval time.Duration
	// MaxBytes caps one buffer. Defaults to internal/fs' text cap, so a file the
	// read path refuses to open is not a file this one agrees to hold.
	MaxBytes int64
	Log      *slog.Logger
	// OnOutsideChange is told when a buffer found its file rewritten outside
	// the editor and adopted the new bytes (see the package comment), so the
	// room can be asked to re-read. Called with the buffer's write lock held (not
	// the store's), so it must not block or call back into the Store. Optional.
	OnOutsideChange func(workspaceID, path string, size, revision int64)
}

// Store holds one buffer per open (workspace, path).
type Store struct {
	files         Files
	debounce      time.Duration
	touchInterval time.Duration
	maxBytes      int64
	log           *slog.Logger
	onOutside     func(workspaceID, path string, size, revision int64)

	mu   sync.Mutex
	docs map[string]*document
	// loading holds the in-flight container read per key — see loadFlight. An
	// entry exists only while a read is on its way, and is deleted before the
	// waiters are woken.
	loading map[string]*loadFlight

	// writes counts completed container writes, which is the number the debounce
	// exists to keep small and therefore the number worth asserting on.
	writes uint64
}

// Snapshot is the contract's `file:content`, served from the buffer when there
// is one and straight from the container when there is not.
type Snapshot struct {
	Path     string
	Content  string
	Encoding string
	Size     int64
	MimeType string
	Revision int64
}

// Result is one applied change.
type Result struct {
	// Revision is the file's revision AFTER the edits, which is what
	// `file:changed` carries.
	Revision int64
	// TouchLock asks the caller to refresh the sender's file lock. Reported
	// rather than done here because the lock manager is the ws layer's
	// collaborator, not this package's, and because it is throttled: true at
	// most once per TouchInterval per connection and path.
	TouchLock bool
}

type document struct {
	workspaceID string
	path        string
	mimeType    string

	content  string
	revision int64
	// disk is the bytes this buffer last saw in the container: what it loaded,
	// or what it last wrote or saved. Disk that no longer matches it was written
	// by somebody outside the editor.
	disk string
	// diskUnknown: a write of ours failed, possibly halfway (`cat >` truncates
	// first), so disk no longer says what is in the container. Differing from it
	// proves nothing then; the next write repairs the file and clears this.
	diskUnknown bool

	// seen is the last revision each connection was SENT for this path. See the
	// package comment: it is the only thing a client's own claimed revision is
	// checked against, because it is the only number the client can be holding.
	seen map[string]int64
	// lastTouch throttles the lock-TTL refresh, per connection.
	lastTouch map[string]time.Time

	// dirty reports the buffer ahead of the container.
	dirty bool
	timer *time.Timer

	// wmu serialises the debounced persist against an explicit save. Both write
	// the same path in the same container, and interleaving them is how a save
	// lands on disk and is then overwritten by the buffer that preceded it.
	wmu sync.Mutex
}

// New builds a Store. A nil Files is a programming error rather than a degraded
// mode: without one there is nothing to load a buffer from.
func New(o Options) *Store {
	if o.Debounce <= 0 {
		o.Debounce = DefaultDebounce
	}
	if o.TouchInterval <= 0 {
		o.TouchInterval = DefaultTouchInterval
	}
	if o.MaxBytes <= 0 {
		o.MaxBytes = fs.TextContentCap
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	return &Store{
		files:         o.Files,
		debounce:      o.Debounce,
		touchInterval: o.TouchInterval,
		maxBytes:      o.MaxBytes,
		log:           o.Log,
		onOutside:     o.OnOutsideChange,
		docs:          map[string]*document{},
		loading:       map[string]*loadFlight{},
	}
}

// Debounce is the configured persist delay, for logging at boot.
func (s *Store) Debounce() time.Duration { return s.debounce }

// Writes is how many buffers this process has written into a container.
func (s *Store) Writes() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.writes
}

// Open is how many buffers are held. Reported on /health/live, because a buffer
// is memory this process holds on behalf of somebody else's editor.
func (s *Store) Open() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.docs)
}

func key(workspaceID, path string) string { return workspaceID + "\x00" + path }

// Read answers `file:read`.
//
// FROM THE BUFFER WHEN THERE IS ONE. This is the whole of requirement 3: the
// second person to open a file gets what the first person has TYPED, not what is
// on disk, and they get the buffer's revision with it — so their first keystroke
// is stamped with a number this hub will accept.
func (s *Store) Read(ctx context.Context, workspaceID, rawPath, connID string) (Snapshot, error) {
	rel, _, err := fs.CleanFilePath(rawPath)
	if err != nil {
		return Snapshot{}, err
	}
	d, raw, err := s.load(ctx, workspaceID, rel)
	if err != nil {
		return Snapshot{}, err
	}
	if d == nil {
		// Not text, or too large to hold: there is no buffer and no revision
		// authority, and the container's answer is the only answer.
		return Snapshot{
			Path: raw.Path, Content: raw.Content, Encoding: raw.Encoding,
			Size: raw.Size, MimeType: raw.MimeType, Revision: raw.Revision,
		}, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if connID != "" {
		d.seen[connID] = d.revision
	}
	return d.snapshot(), nil
}

// Apply applies one `file:change`.
//
// `base` is the revision the sender claims its edits were made against. It is
// FRESH if it is either the document's current head or the last revision this
// hub sent that connection — see the package comment for why those are two
// different numbers and why both are legitimate. Anything else is stale: the
// change is refused with ErrConflict and the returned Snapshot is the current
// document, for the caller to hand back so the sender can rebase.
func (s *Store) Apply(ctx context.Context, workspaceID, rawPath, connID string, base int64, edits []Edit) (Result, Snapshot, error) {
	rel, _, err := fs.CleanFilePath(rawPath)
	if err != nil {
		return Result{}, Snapshot{}, err
	}
	d, _, err := s.load(ctx, workspaceID, rel)
	if err != nil {
		return Result{}, Snapshot{}, err
	}
	if d == nil {
		return Result{}, Snapshot{}, ErrNotText
	}

	s.mu.Lock()
	seen, known := d.seen[connID]
	if base != d.revision && !(known && base == seen) {
		snap := d.snapshot()
		// The caller is about to send this connection the snapshot, so its
		// baseline becomes the head. Recorded HERE rather than at the call site
		// because the rebase is only useful if the retry is then accepted.
		d.seen[connID] = d.revision
		s.mu.Unlock()
		return Result{}, snap, fmt.Errorf("%w: sent %d, holding %d", ErrConflict, base, snap.Revision)
	}

	next := ApplyEdits(d.content, edits)
	if int64(len(next)) > s.maxBytes {
		s.mu.Unlock()
		return Result{}, Snapshot{}, fmt.Errorf("%w: %d bytes, limit %d", ErrTooLarge, len(next), s.maxBytes)
	}

	d.content = next
	d.revision++
	d.dirty = true

	// THE SENDER'S BASELINE DOES NOT MOVE, because the sender is excluded from
	// the broadcast and is therefore never told the new revision. Its editor
	// will stamp the next keystroke with the same number it just used, and the
	// `known && base == seen` arm above is what accepts it. A connection with no
	// baseline yet — one that edited a file it never read — adopts the one it
	// claimed, so its second keystroke is not a conflict with itself.
	if !known {
		d.seen[connID] = base
	}
	for c := range d.seen {
		if c == connID {
			continue
		}
		d.seen[c] = d.revision
	}

	// "750 ms AFTER THE LAST CHANGE", not "at most one write per 750 ms": the
	// timer is reset per keystroke, so a sentence typed without pausing is one
	// write when the typing stops. It is also why a file being typed into
	// continuously is never written, and therefore why Close and Flush exist.
	if d.timer != nil {
		d.timer.Stop()
	}
	d.timer = time.AfterFunc(s.debounce, func() { s.persist(workspaceID, rel) })

	touch := false
	if last, ok := d.lastTouch[connID]; !ok || time.Since(last) >= s.touchInterval {
		d.lastTouch[connID] = time.Now()
		touch = true
	}
	revision := d.revision
	s.mu.Unlock()

	return Result{Revision: revision, TouchLock: touch}, Snapshot{}, nil
}

// Save is `file:write` — the explicit Ctrl+S — routed through the buffer.
//
// THE CONTAINER WRITE ALWAYS HAPPENS. A save that decided it was a no-op because
// the buffer already held those bytes would be a lie whenever the debounce had
// not fired yet, which is most of the time: the user pressed Ctrl+S 300 ms after
// they stopped typing and the persist was still 450 ms away.
//
// WHAT IS A NO-OP IS THE REVISION. A full-content write is not an incremental
// edit, so it does not get a revision of its own — burning one would invalidate
// the baseline of the very connection that just saved, whose editor advances its
// revision on `file:content` and `file:changed` and not on `file:written`. When
// the saved bytes differ from the buffer (a client saving edits this hub never
// saw), the buffer ADOPTS them at the same revision: everyone in the room is
// told by `file:written` and re-reads, which is the save-granularity path T081
// built and it is still correct.
func (s *Store) Save(ctx context.Context, workspaceID, rawPath, content, encoding string) (*fs.WriteResult, error) {
	rel, _, err := fs.CleanFilePath(rawPath)
	if err != nil {
		// Let the fs layer produce the error the client sees; it classifies
		// path failures with codes this package would have to duplicate.
		return s.files.WriteFile(ctx, workspaceID, rawPath, content, encoding)
	}

	s.mu.Lock()
	d := s.docs[key(workspaceID, rel)]
	s.mu.Unlock()
	if d == nil {
		return s.files.WriteFile(ctx, workspaceID, rel, content, encoding)
	}

	d.wmu.Lock()
	defer d.wmu.Unlock()

	// THE TIMER IS STOPPED BEFORE THE WRITE, NOT AFTER IT. A container write is
	// seconds, not milliseconds, and a debounce that fires during one queues a
	// persist of the PRE-SAVE buffer behind this one's `wmu` — which then lands
	// on top of the save. Measured, before this line moved: the save restored
	// the file, and 1.5 s later the file was the buffer again. Stopping it here
	// closes the window; the staleness check in write() closes the rest of it,
	// for a timer that had already fired.
	s.mu.Lock()
	before := d.revision
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
	s.mu.Unlock()

	res, err := s.files.WriteFile(ctx, workspaceID, rel, content, encoding)
	if err != nil {
		s.mu.Lock()
		d.diskUnknown = true
		s.mu.Unlock()
		return nil, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	// Whatever happens to the buffer below, these are now the bytes on disk.
	if encoding == "" || encoding == "utf8" {
		d.disk = content
		d.diskUnknown = false
	}
	// SOMEBODY TYPED WHILE THE SAVE WAS IN FLIGHT. Three seconds is a lot of
	// keystrokes, and adopting the saved bytes now would throw away every one of
	// them — the buffer, which is what every other client is reading, would go
	// backwards. The buffer stays dirty and its own timer, armed by the change
	// that moved it, writes the newer text.
	if d.revision != before {
		res.Revision = d.revision
		return res, nil
	}
	if encoding != "" && encoding != "utf8" {
		// A binary save over a text buffer. The buffer can no longer describe
		// the file, so it is dropped rather than left holding a stale string;
		// the next read reloads from the container.
		delete(s.docs, key(workspaceID, rel))
		return res, nil
	}
	d.content = content
	d.dirty = false
	// The room hears the BUFFER's revision, not the file's new mtime. While a
	// file is open the buffer is the authority, and handing clients an mtime
	// here would put a number on the wire that no `file:change` can be based on.
	res.Revision = d.revision
	return res, nil
}

// Close drops one connection's interest in a path — `file:close`. The buffer
// survives while anybody else has the file open, and is flushed and forgotten
// when the last one goes.
func (s *Store) Close(ctx context.Context, workspaceID, rawPath, connID string) {
	rel, _, err := fs.CleanFilePath(rawPath)
	if err != nil {
		return
	}
	s.mu.Lock()
	d := s.docs[key(workspaceID, rel)]
	if d == nil {
		s.mu.Unlock()
		return
	}
	delete(d.seen, connID)
	delete(d.lastTouch, connID)
	if len(d.seen) > 0 {
		s.mu.Unlock()
		return
	}
	pending := s.detach(d)
	s.mu.Unlock()
	s.flush(ctx, pending)
}

// CloseConnection drops a connection from every buffer it was reading. Called
// on disconnect and on `workspace:leave`, for the same reason the terminals and
// the typing indicator are: a buffer held for a socket that has gone is memory
// nobody can reach, and its unsaved bytes belong on disk now rather than
// whenever the next person happens to open the file.
func (s *Store) CloseConnection(ctx context.Context, connID string) {
	s.mu.Lock()
	var pending []*document
	for _, d := range s.docs {
		if _, ok := d.seen[connID]; !ok {
			continue
		}
		delete(d.seen, connID)
		delete(d.lastTouch, connID)
		if len(d.seen) == 0 {
			pending = append(pending, s.detach(d))
		}
	}
	s.mu.Unlock()
	for _, d := range pending {
		s.flush(ctx, d)
	}
}

// Forget drops a buffer without persisting it. Called after a rename or a
// delete: the path the buffer describes is gone, and flushing it would recreate
// a file somebody has just removed.
func (s *Store) Forget(workspaceID, rawPath string) {
	rel, _, err := fs.CleanFilePath(rawPath)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	d := s.docs[key(workspaceID, rel)]
	if d == nil {
		return
	}
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
	delete(s.docs, key(workspaceID, rel))
}

// Flush persists every dirty buffer. Called at shutdown, where the alternative
// is losing up to one debounce window of everybody's typing.
func (s *Store) Flush(ctx context.Context) {
	s.mu.Lock()
	var pending []*document
	for _, d := range s.docs {
		pending = append(pending, s.detach(d))
	}
	s.mu.Unlock()
	for _, d := range pending {
		s.flush(ctx, d)
	}
}

// detach removes a document from the map and stops its timer. Caller holds mu.
func (s *Store) detach(d *document) *document {
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
	delete(s.docs, key(d.workspaceID, d.path))
	return d
}

// flush writes a detached document if it is dirty.
func (s *Store) flush(ctx context.Context, d *document) {
	s.mu.Lock()
	dirty, content, revision := d.dirty, d.content, d.revision
	s.mu.Unlock()
	if !dirty {
		return
	}
	// The write OUTLIVES the connection that triggered it: the last person with
	// the file open just disconnected, and losing their last 750 ms because
	// their socket closed first is exactly the failure the debounce must not
	// introduce.
	if err := s.write(context.WithoutCancel(ctx), d, content, revision); err != nil {
		// LOUDER THAN A FAILED PERSIST, because this one is not retried by
		// anything. The buffer has already left the store — nobody has the file
		// open, so there is no next keystroke and no next flush — and these
		// bytes exist nowhere after this line returns.
		s.log.Error("buffer LOST: the last reader is gone and the write failed",
			"err", err, "workspace_id", d.workspaceID, "path", d.path,
			"revision", revision, "bytes", len(content))
	}
}

// persist is the debounce timer firing.
func (s *Store) persist(workspaceID, path string) {
	s.mu.Lock()
	d := s.docs[key(workspaceID, path)]
	if d == nil {
		s.mu.Unlock()
		return
	}
	d.timer = nil
	if !d.dirty {
		s.mu.Unlock()
		return
	}
	content, revision := d.content, d.revision
	s.mu.Unlock()

	if err := s.write(context.Background(), d, content, revision); err != nil {
		// Still dirty, still in the store, still authoritative: the next change
		// arms a new timer and the flush at close writes it. Not retried on a
		// timer of its own — a buffer whose write keeps failing is a workspace
		// whose container has gone, and that is not fixed by trying again in a
		// second.
		s.log.Warn("buffer not persisted; it is still authoritative in memory",
			"err", err, "workspace_id", d.workspaceID, "path", d.path, "revision", revision)
	}
}

// write is the one place a buffer reaches the container.
//
// The dirty flag is cleared only on SUCCESS and only if the buffer has not moved
// on since, so a failed write is retried by the next change or by the flush
// rather than being forgotten. The caller decides how loud the failure is: for a
// document still in the store it is a warning, because the bytes are still here;
// for one being flushed on its way out it is an error, because they are not.
func (s *Store) write(ctx context.Context, d *document, content string, revision int64) error {
	d.wmu.Lock()
	defer d.wmu.Unlock()

	// STALE BY THE TIME WE GOT THE LOCK. A save may have been running when this
	// timer fired, and it has just put NEWER bytes in the container; writing
	// these now would undo it. Same test for a newer revision: that change armed
	// its own timer and its own write is the one that should land.
	s.mu.Lock()
	stale := !d.dirty || d.revision != revision
	s.mu.Unlock()
	if stale {
		return nil
	}

	c, cancel := context.WithTimeout(ctx, persistTimeout)
	defer cancel()
	// LOOK BEFORE WRITING. If the file changed outside the editor since this
	// buffer last saw it (the agent, a terminal), writing now would put the old
	// text back over that change. The outside write wins instead.
	// ponytail: read-then-write, so a write landing in the gap between the two
	// still loses; closing it needs a compare-and-swap inside the container.
	if adopted, err := s.adoptOutsideChange(c, d); err != nil || adopted {
		return err
	}
	if _, err := s.files.OverwriteFile(c, d.workspaceID, d.path, content); err != nil {
		s.mu.Lock()
		d.diskUnknown = true
		s.mu.Unlock()
		return err
	}

	s.mu.Lock()
	s.writes++
	d.disk = content
	d.diskUnknown = false
	if d.revision == revision {
		d.dirty = false
	}
	s.mu.Unlock()
	s.log.Debug("buffer persisted", "workspace_id", d.workspaceID, "path", d.path,
		"revision", revision, "bytes", len(content))
	return nil
}

// Refresh checks an open file for a write made outside the editor, now rather
// than at the next persist. It answers `file:read` with `fresh: true`, which the
// browser sends when the agent reports having changed a file that is open, so
// the reply is the agent's bytes and not the buffer's older copy. A path with
// no buffer needs nothing: its next read comes from the container anyway.
func (s *Store) Refresh(ctx context.Context, workspaceID, rawPath string) error {
	rel, _, err := fs.CleanFilePath(rawPath)
	if err != nil {
		return err
	}
	s.mu.Lock()
	d := s.docs[key(workspaceID, rel)]
	s.mu.Unlock()
	if d == nil {
		return nil
	}
	d.wmu.Lock()
	defer d.wmu.Unlock()
	_, err = s.adoptOutsideChange(ctx, d)
	return err
}

// adoptOutsideChange reads the file and, if it no longer matches what this
// buffer last saw on disk, makes the disk the buffer: new content, a new
// revision (so any edit based on the old text is refused and rebased), nothing
// left to persist, and the room told. Caller holds d.wmu.
//
// WHAT IS LOST is whatever the buffer had not persisted yet: at most the typing
// since the last pause, against a write that somebody made on purpose. The
// browser still holds that text, and an editor with unsaved changes says the
// file changed on disk rather than replacing it.
// ponytail: last writer wins; a three-way merge (buffer, old disk, new disk) is
// the upgrade if losing a second of typing ever matters.
func (s *Store) adoptOutsideChange(ctx context.Context, d *document) (bool, error) {
	s.mu.Lock()
	unknown := d.diskUnknown
	s.mu.Unlock()
	if unknown {
		// Our own failed write may be what changed it. Let this write repair it.
		return false, nil
	}
	cur, err := s.files.ReadFile(ctx, d.workspaceID, d.path)
	var tooLarge *fs.TooLargeError
	switch {
	case errors.Is(err, fs.ErrNotFound):
		// Deleted outside the editor. Writing recreates it, which is what a
		// save has always done; a delete through the IDE forgets the buffer.
		return false, nil
	case errors.As(err, &tooLarge) || errors.Is(err, fs.ErrIsDirectory):
		s.drop(d, 0)
		return true, nil
	case err != nil:
		return false, err
	}
	s.mu.Lock()
	if cur.Encoding == "utf8" && (cur.Content == d.disk || cur.Content == d.content) {
		// Unchanged, or changed to exactly what the buffer holds: nothing to tell.
		d.disk = cur.Content
		s.mu.Unlock()
		return false, nil
	}
	if cur.Encoding != "utf8" || int64(len(cur.Content)) > s.maxBytes {
		s.mu.Unlock()
		s.drop(d, cur.Size)
		return true, nil
	}
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
	dropped := d.dirty
	d.content = cur.Content
	d.disk = cur.Content
	d.revision++
	d.dirty = false
	// EVERY BASELINE MOVES. An edit stamped with a revision from before this
	// point was made against text that no longer exists; applied here, its
	// positions would land in the wrong places in the new text. Refused instead,
	// with the new text to rebase on, until the client re-reads (which the room
	// is about to be asked to do).
	for c := range d.seen {
		d.seen[c] = d.revision
	}
	revision, size := d.revision, int64(len(d.content))
	s.mu.Unlock()
	s.log.Info("file changed outside the editor; the buffer adopted it",
		"workspace_id", d.workspaceID, "path", d.path, "revision", revision, "dropped_unsaved", dropped)
	s.outside(d, size, revision)
	return true, nil
}

// drop forgets a buffer whose file became something it cannot hold (binary, too
// large, a directory); the next read comes straight from the container.
func (s *Store) drop(d *document, size int64) {
	s.mu.Lock()
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
	if s.docs[key(d.workspaceID, d.path)] == d {
		delete(s.docs, key(d.workspaceID, d.path))
	}
	d.dirty = false
	s.mu.Unlock()
	s.outside(d, size, 0)
}

func (s *Store) outside(d *document, size, revision int64) {
	if s.onOutside != nil {
		s.onOutside(d.workspaceID, d.path, size, revision)
	}
}

// loadFlight is one container read that other callers may wait on instead of
// issuing their own.
//
// THE STAMPEDE THIS EXISTS FOR. `load` has always thrown the loser's read away:
// its second half re-checks the map and returns whoever installed the document
// first, discarding the bytes it has just spent a `docker exec` fetching. That
// is correct, and with two callers it is free. With twenty-five — which is what
// T116 measured when a room's connections all read the same file inside the
// same second — it is twenty-five processes spawned inside a container capped
// at half a core to produce one document and discard twenty-four. `file:read`
// p95 was 6,796 ms at that concurrency against single-digit milliseconds for
// one reader.
//
// WHY THIS IS NOT A CACHE, AND WHY IT CANNOT SERVE A STALE BUFFER. A waiter is
// handed the DOCUMENT the winning read installed — the identical pointer the
// map would have handed it one millisecond later, once the winner finished. The
// buffer is already the authority for an open path (see the package comment:
// every `file:read` of a held path is answered from it, however long ago it was
// loaded), so joining the read that creates it is that same answer taken
// slightly EARLIER, never anything older. Nothing here holds bytes past the
// life of the buffer, and nothing here answers from a completed read.
//
// A read that produced NO buffer — a PNG, or a file past MaxBytes — is not
// shared. There is no document to be the authority, so the raw bytes would be
// a genuine cached copy of a completed read, and a waiter falls through and
// reads for itself instead. internal/fs bounds how many of those can be in a
// container at once, which is the other half of this fix.
type loadFlight struct {
	// done is closed when doc is final.
	done chan struct{}
	// doc is the buffer the read installed, or nil if the file could not become
	// one (not UTF-8, or over MaxBytes) or the read failed.
	doc *document
}

// load returns the buffer for a path, reading the container exactly once per
// open file — and, while such a read is in flight, once for every caller
// waiting on it too (see loadFlight).
//
// A non-text or oversized file returns (nil, content, nil): there is no buffer,
// the raw read is the answer, and Apply turns the nil into ErrNotText.
func (s *Store) load(ctx context.Context, workspaceID, rel string) (*document, *fs.Content, error) {
	k := key(workspaceID, rel)
	// waited guards against a caller bouncing between other people's flights
	// forever: one wait is allowed, and after that this caller reads for itself.
	waited := false
	for {
		s.mu.Lock()
		if d, ok := s.docs[k]; ok {
			s.mu.Unlock()
			return d, nil, nil
		}
		fl, joined := s.loading[k]
		if waited {
			joined = false
		}
		if !joined {
			fl = &loadFlight{done: make(chan struct{})}
			s.loading[k] = fl
		}
		s.mu.Unlock()
		if !joined {
			return s.fill(ctx, fl, k, workspaceID, rel)
		}
		waited = true
		select {
		case <-fl.done:
			if fl.doc != nil {
				return fl.doc, nil, nil
			}
			// No buffer came of it — a binary file, an oversized one, or a
			// failed read. Nothing shareable, so go round again and read for
			// ourselves rather than repeat somebody else's error or hand back a
			// copy of bytes read before we asked.
		case <-ctx.Done():
			// A waiter is never held past its OWN deadline: the leader's
			// context is a different one and may be longer.
			return nil, nil, ctx.Err()
		}
	}
}

// fill performs the one container read a loadFlight represents and wakes
// whoever is waiting on it, however it leaves — including on a panic, where the
// alternative is every waiter blocked on a channel nobody will ever close.
func (s *Store) fill(ctx context.Context, fl *loadFlight, k, workspaceID, rel string) (*document, *fs.Content, error) {
	defer func() {
		s.mu.Lock()
		if s.loading[k] == fl {
			delete(s.loading, k)
		}
		s.mu.Unlock()
		close(fl.done)
	}()

	// OUTSIDE THE LOCK. This is a `docker exec` into somebody's container and it
	// can take hundreds of milliseconds; holding the store's mutex across it
	// would put every other workspace in the process behind it.
	raw, err := s.files.ReadFile(ctx, workspaceID, rel)
	if err != nil {
		return nil, nil, err
	}
	if raw.Encoding != "utf8" || int64(len(raw.Content)) > s.maxBytes {
		return nil, raw, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	// Somebody else may have loaded it while we were in the container. THEIRS
	// WINS: it is the same file, and replacing it would discard every edit
	// applied in between and reset the revision under a client that is already
	// using it.
	if d, ok := s.docs[k]; ok {
		fl.doc = d
		return d, nil, nil
	}
	d := &document{
		workspaceID: workspaceID,
		path:        raw.Path,
		mimeType:    raw.MimeType,
		content:     raw.Content,
		// THE FIRST REVISION IS THE FILE'S MTIME, in milliseconds — the number
		// internal/fs has always put on `file:content` — so a client that read
		// this file before the buffer existed is holding a revision this
		// document agrees with. After that the mtime is never consulted again:
		// the counter is the hub's, and a persist that changes the mtime must
		// not move a number clients are basing edits on.
		revision:  raw.Revision,
		disk:      raw.Content,
		seen:      map[string]int64{},
		lastTouch: map[string]time.Time{},
	}
	s.docs[k] = d
	fl.doc = d
	return d, nil, nil
}

// snapshot renders the buffer as `file:content`. Caller holds mu.
//
// SIZE IS THE BUFFER'S, not the file's. A document with unsaved edits is a
// different length from the thing on disk, and reporting the stat would hand a
// client a byte count that does not match the string beside it.
func (d *document) snapshot() Snapshot {
	return Snapshot{
		Path:     d.path,
		Content:  d.content,
		Encoding: "utf8",
		Size:     int64(len(d.content)),
		MimeType: d.mimeType,
		Revision: d.revision,
	}
}
