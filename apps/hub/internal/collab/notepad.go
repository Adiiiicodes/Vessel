package collab

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// DefaultDebounce is how long the notepad waits after the last keystroke before
// it writes to Postgres.
//
// 2 s, the earlier value (the original design debounced its project-row write
// by exactly this), and for the same reason: a shared
// notepad is typed into, and one row write per character is a row write per
// character. What is different here is what happens in the meantime — see
// Notepad.Update. The original design's in-flight content lived only in the debounce
// closure, so a hub restart inside the window lost up to two seconds of typing
// with nothing anywhere that could tell. Here the authoritative value is in
// memory the instant it is accepted, it is what every joiner is handed, and the
// database write is a durability step behind it rather than the thing that makes
// it real.
const DefaultDebounce = 2 * time.Second

// MaxContentBytes caps one notepad.
//
// 256 KiB. The frame limit (1 MiB, internal/ws) bounds a single update; this
// bounds what the hub agrees to HOLD, per workspace, for as long as anybody is
// in it. A notepad is a scratchpad for a team's notes, and a client that puts a
// megabyte in one is either pasting a file — which belongs in the file tree,
// where it can be diffed and reviewed — or probing.
const MaxContentBytes = 256 << 10

// ErrStale is a notepad update based on a version the server has already passed.
//
// socket-contract.md §5 makes this the contract's rule, not a choice: "a server
// holding a version greater than or equal to the incoming one rejects the write
// with `file:error` rather than silently overwriting". The original design had no version
// at all, so two people typing was last-writer-wins with a two-second debounce
// in front of it and the loser was never told.
var ErrStale = errors.New("collab: the notepad has already moved past this version")

// ErrTooLarge is a notepad update over MaxContentBytes.
var ErrTooLarge = errors.New("collab: notepad content is too large")

// NotepadStore is the durable half. *pg.Store satisfies it.
//
// Load returns the DISPLAY NAME of the last writer, not their id: the id is what
// is stored (a handle change must not leave a stale label on a live note) and
// the join is done in SQL, exactly as internal/locks resolves a lock holder's
// name at read time.
type NotepadStore interface {
	LoadNotepad(ctx context.Context, workspaceID string) (content string, version int, updatedBy string, err error)
	SaveNotepad(ctx context.Context, workspaceID, content string, version int, updatedByUserID string) error
}

// NotepadOptions configures a Notepad.
type NotepadOptions struct {
	Store    NotepadStore
	Rooms    Broadcaster
	Debounce time.Duration
	Log      *slog.Logger
}

// Notepad is the workspace's shared notes: one authoritative value per
// workspace, held in memory, versioned by the server, and persisted on a
// debounce.
type Notepad struct {
	store    NotepadStore
	rooms    Broadcaster
	debounce time.Duration
	log      *slog.Logger

	mu    sync.Mutex
	state map[string]*noteState

	// writes counts completed Postgres writes, which is the number the
	// debounce exists to keep small and therefore the number worth asserting on.
	writes uint64
}

type noteState struct {
	content   string
	version   int
	updatedBy string // display name, for the wire
	authorID  string // user id, for the row

	// dirty reports memory ahead of Postgres.
	dirty bool
	timer *time.Timer
}

// NewNotepad builds a Notepad. A nil Store makes it memory-only, which is a
// working degraded mode rather than a nil dereference: notes are shared live and
// lost on restart.
func NewNotepad(o NotepadOptions) *Notepad {
	if o.Debounce <= 0 {
		o.Debounce = DefaultDebounce
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	return &Notepad{
		store:    o.Store,
		rooms:    o.Rooms,
		debounce: o.Debounce,
		log:      o.Log,
		state:    map[string]*noteState{},
	}
}

// Debounce is the configured persist delay, for logging at boot.
func (n *Notepad) Debounce() time.Duration { return n.debounce }

// Writes is how many times this process has written a notepad to Postgres.
func (n *Notepad) Writes() uint64 {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.writes
}

// Current is the workspace's notepad, for `workspace:joined.notepad`.
//
// THE NOTE ARRIVES WITH THE JOIN, like the roster (T067) and the lock table
// (T068), and for the same reason: the contract put `notepad` in
// `WorkspaceJoinedPayload` so a client cannot render an empty notepad and then
// replace it a beat later. The original design sent the notes on
// `joined-project` too — the one part of its collaboration handling that was
// already right.
func (n *Notepad) Current(ctx context.Context, workspaceID string) (State, error) {
	st, err := n.load(ctx, workspaceID)
	if err != nil {
		return State{}, err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	return State{Content: st.content, Version: st.version, UpdatedBy: st.updatedBy}, nil
}

// Update applies one `notepad:update` and broadcasts the result.
//
// THE VERSION IS THE SERVER'S. `version` on the wire is "the version this update
// is based on, plus one"; anything at or below what the server holds is refused
// with ErrStale, and an accepted update becomes `held + 1` — NOT the number the
// client sent. A client that guesses ahead does not get to skip the queue, and a
// client that is exactly one ahead (the normal case) sees the number it sent
// come back, which is what makes "compare what you sent with what came back" a
// usable way to notice you lost.
//
// The broadcast goes to the WHOLE ROOM INCLUDING THE SENDER. There are no acks
// in this contract (§1 rule 5), so the echo is the sender's confirmation and the
// authoritative version number it must adopt.
func (n *Notepad) Update(ctx context.Context, workspaceID string, a Actor, content string, version int) (State, error) {
	if len(content) > MaxContentBytes {
		return State{}, fmt.Errorf("%w: %d bytes, limit %d", ErrTooLarge, len(content), MaxContentBytes)
	}
	st, err := n.load(ctx, workspaceID)
	if err != nil {
		return State{}, err
	}

	n.mu.Lock()
	if version <= st.version {
		held := State{Content: st.content, Version: st.version, UpdatedBy: st.updatedBy}
		n.mu.Unlock()
		return held, ErrStale
	}
	st.content = content
	st.version = st.version + 1
	st.updatedBy = a.Username
	st.authorID = a.UserID
	st.dirty = true
	out := State{Content: st.content, Version: st.version, UpdatedBy: st.updatedBy}

	// THE DEBOUNCE IS "2 s AFTER THE LAST UPDATE", not "at most one write every
	// 2 s": the timer is reset on every keystroke, so a paragraph typed without
	// pausing is ONE write when the typing stops. Resetting it is also why a
	// notepad that is being typed into continuously is never written — which is
	// the reason Release() flushes and the reason the value is authoritative in
	// memory rather than in the row.
	if st.timer != nil {
		st.timer.Stop()
	}
	st.timer = time.AfterFunc(n.debounce, func() { n.persist(workspaceID) })
	n.mu.Unlock()

	n.rooms.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerNotepadUpdate, notepadPayload{
		WorkspaceID: workspaceID,
		Content:     out.Content,
		Version:     out.Version,
		UpdatedBy:   out.UpdatedBy,
	}), "")
	return out, nil
}

// Frame renders a notepad state as the contract's `notepad:update`, for the
// private copy a rejected writer is sent so it can rebase.
func Frame(workspaceID string, s State) []byte {
	return hub.MustFrame(contract.ServerNotepadUpdate, notepadPayload{
		WorkspaceID: workspaceID,
		Content:     s.Content,
		Version:     s.Version,
		UpdatedBy:   s.UpdatedBy,
	})
}

// Release flushes and forgets a workspace's notepad. Called when the last
// member of a room leaves, so a hub that has served ten thousand workspaces is
// not holding ten thousand notepads for rooms nobody is in.
func (n *Notepad) Release(ctx context.Context, workspaceID string) {
	n.mu.Lock()
	st := n.state[workspaceID]
	if st == nil {
		n.mu.Unlock()
		return
	}
	if st.timer != nil {
		st.timer.Stop()
		st.timer = nil
	}
	dirty, content, version, author := st.dirty, st.content, st.version, st.authorID
	delete(n.state, workspaceID)
	n.mu.Unlock()

	if !dirty {
		return
	}
	// The write outlives the connection that triggered it: the last person left
	// the room, and losing their last two seconds of notes because their socket
	// closed first is exactly the failure the debounce must not introduce.
	n.write(context.WithoutCancel(ctx), workspaceID, content, version, author)
}

// Flush persists every dirty notepad. Called at shutdown.
func (n *Notepad) Flush(ctx context.Context) {
	n.mu.Lock()
	type pending struct {
		id, content, author string
		version             int
	}
	var out []pending
	for id, st := range n.state {
		if st.timer != nil {
			st.timer.Stop()
			st.timer = nil
		}
		if st.dirty {
			out = append(out, pending{id, st.content, st.authorID, st.version})
		}
	}
	n.mu.Unlock()

	for _, p := range out {
		n.write(ctx, p.id, p.content, p.version, p.author)
	}
}

// persist is the debounce timer firing.
func (n *Notepad) persist(workspaceID string) {
	n.mu.Lock()
	st := n.state[workspaceID]
	if st == nil || !st.dirty {
		n.mu.Unlock()
		return
	}
	content, version, author := st.content, st.version, st.authorID
	st.timer = nil
	n.mu.Unlock()

	n.write(context.Background(), workspaceID, content, version, author)
}

// write is the one place a notepad reaches Postgres.
//
// The dirty flag is cleared only on SUCCESS, so a failed write is retried by the
// next update or by Release rather than being forgotten. It is not retried on a
// timer: a notepad whose write keeps failing is a workspace whose row is gone or
// whose database is down, and neither is fixed by writing again in a second.
func (n *Notepad) write(ctx context.Context, workspaceID, content string, version int, authorID string) {
	if n.store == nil {
		return
	}
	c, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := n.store.SaveNotepad(c, workspaceID, content, version, authorID); err != nil {
		n.log.Warn("notepad not persisted; it is still authoritative in memory",
			"err", err, "workspace_id", workspaceID, "version", version)
		return
	}
	n.mu.Lock()
	n.writes++
	if st := n.state[workspaceID]; st != nil && st.version == version {
		st.dirty = false
	}
	n.mu.Unlock()
	n.log.Debug("notepad persisted",
		"workspace_id", workspaceID, "version", version, "bytes", len(content))
}

// load returns the workspace's state, reading Postgres exactly once per room.
//
// A READ FAILURE IS AN ERROR, unlike the lock snapshot's, and the difference is
// what a wrong answer costs. An empty lock list costs a client one refused open;
// an empty NOTEPAD is a client that renders a blank note, and the first person
// to type in it sends version 1, which the server — having also loaded nothing —
// accepts, and the team's notes are gone. So a notepad that cannot be read is
// reported, and the join degrades to an empty one at the call site with a WARN
// rather than silently pretending.
func (n *Notepad) load(ctx context.Context, workspaceID string) (*noteState, error) {
	n.mu.Lock()
	if st, ok := n.state[workspaceID]; ok {
		n.mu.Unlock()
		return st, nil
	}
	n.mu.Unlock()

	var content, updatedBy string
	var version int
	if n.store != nil {
		c, cancel := context.WithTimeout(ctx, 5*time.Second)
		var err error
		content, version, updatedBy, err = n.store.LoadNotepad(c, workspaceID)
		cancel()
		if err != nil {
			return nil, err
		}
	}

	n.mu.Lock()
	defer n.mu.Unlock()
	// Somebody else may have loaded it while we were in Postgres. Theirs wins:
	// it is the same row, and replacing it would discard any update applied in
	// between.
	if st, ok := n.state[workspaceID]; ok {
		return st, nil
	}
	st := &noteState{content: content, version: version, updatedBy: updatedBy}
	n.state[workspaceID] = st
	return st, nil
}
