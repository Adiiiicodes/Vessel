package collab

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/fs"
	"vessel/apps/hub/internal/hub"
)

// Defaults. Every one of them is overridable from the environment (see
// internal/config) because every one of them is a judgement about a tradeoff
// somebody deploying this may weigh differently.
const (
	// DefaultInterval is the coalescing window for cursor and selection frames.
	//
	// 50 ms — 20 frames/second per sender — is chosen against the two things it
	// sits between. Below it, a caret moving smoothly is indistinguishable to
	// the eye from one moving at 60 Hz, and Monaco renders a remote cursor by
	// moving a DOM node, which browsers coalesce to the frame rate anyway. Above
	// it, a remote caret starts to feel like it is being dragged rather than
	// moving, which is the complaint that makes somebody remove the throttle
	// entirely and reintroduce the problem.
	DefaultInterval = 50 * time.Millisecond

	// DefaultTypingTimeout is how long an unrefreshed "X is typing" survives.
	//
	// 3 s, matching the source's `setTimeout(..., 3000)` in
	// v1/src/sockets/collaborationHandlers.js — with the difference that
	// the timer lives HERE and not in each browser. See Relay.Typing.
	DefaultTypingTimeout = 3 * time.Second

	// DefaultTouchInterval is the minimum gap between two lock-TTL refreshes for
	// one connection and one path. See Relay.touchLock: the refresh exists so an
	// editor who is demonstrably at the keyboard does not lose their lock to the
	// TTL, and it must not turn a 500-frame cursor burst into 500 UPDATEs.
	DefaultTouchInterval = time.Minute
)

// LockToucher pushes a file lock's expiry forward. *locks.Manager satisfies it.
//
// T068 left this hook unwired ON PURPOSE and said so: `expires_at` moved on
// acquire, re-acquire and write, but not on cursor or typing activity, so a
// holder who neither re-opened nor saved for ten minutes had a stealable lock
// while sitting at the keyboard editing. This is the other half.
type LockToucher interface {
	Touch(ctx context.Context, workspaceID, path, userID string) error
}

// Options configures a Relay. Every zero value falls back to a default above.
type Options struct {
	Rooms Broadcaster

	// Locks is optional. Nil means cursor and typing activity does not refresh
	// the sender's lock — the T068 behaviour — rather than a nil dereference.
	Locks LockToucher

	Interval      time.Duration
	TypingTimeout time.Duration
	TouchInterval time.Duration
	Log           *slog.Logger
}

// Relay coalesces cursor and selection updates and owns the typing indicator.
type Relay struct {
	rooms         Broadcaster
	locks         LockToucher
	interval      time.Duration
	typingTimeout time.Duration
	touchInterval time.Duration
	log           *slog.Logger

	mu    sync.Mutex
	conns map[string]*connState

	// Totals, for the boot summary and for measuring the throttle against the
	// raw emission rate. Under mu; these are read once per test run, not per
	// frame, so a mutex is cheaper than the cache-line traffic of atomics on
	// the hot path that already holds the mutex.
	received uint64
	relayed  uint64
}

// connState is one connection's ephemeral collaboration state.
type connState struct {
	// slots is keyed by EVENT NAME, so cursor and selection each get their own
	// budget: they carry different information and one must not starve the
	// other. It is NOT keyed by path — see relay().
	slots map[string]*slot

	actor Actor

	typing      bool
	typingPath  string
	typingWS    string
	typingTimer *time.Timer

	// lastTouch is the last lock-TTL refresh per path.
	lastTouch map[string]time.Time
}

// slot is one coalescing window.
type slot struct {
	// open reports that a frame was relayed less than `interval` ago and a timer
	// is pending. While it is false the next frame goes out immediately.
	open bool
	// pending is the LATEST frame received during the open window, or nil. Every
	// earlier one is dropped, which is the point: a caret is a point in time and
	// the intermediate positions are already wrong.
	pending     []byte
	workspaceID string
	timer       *time.Timer
}

// New builds a Relay.
func New(o Options) *Relay {
	if o.Interval <= 0 {
		o.Interval = DefaultInterval
	}
	if o.TypingTimeout <= 0 {
		o.TypingTimeout = DefaultTypingTimeout
	}
	if o.TouchInterval <= 0 {
		o.TouchInterval = DefaultTouchInterval
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	return &Relay{
		rooms:         o.Rooms,
		locks:         o.Locks,
		interval:      o.Interval,
		typingTimeout: o.TypingTimeout,
		touchInterval: o.TouchInterval,
		log:           o.Log,
		conns:         map[string]*connState{},
	}
}

// Interval is the configured coalescing window, for logging at boot.
func (r *Relay) Interval() time.Duration { return r.interval }

// TypingTimeout is the configured auto-stop delay, for logging at boot.
func (r *Relay) TypingTimeout() time.Duration { return r.typingTimeout }

// Stats is what the relay has seen and what it let through.
type Stats struct {
	// Received is every cursor and selection frame accepted from a client.
	Received uint64
	// Relayed is how many of them were broadcast. The difference is the frames
	// that were superseded before their window expired.
	Relayed uint64
	// Connections is how many connections currently hold relay state.
	Connections int
}

// Stats snapshots the counters. Cheap; not on any hot path.
func (r *Relay) Stats() Stats {
	r.mu.Lock()
	defer r.mu.Unlock()
	return Stats{Received: r.received, Relayed: r.relayed, Connections: len(r.conns)}
}

// Cursor relays one `cursor:update`, coalesced.
//
// `path` is relayed VERBATIM. The hub has no opinion about a client's path
// spelling on a pure-relay event and never has had; the cleaned spelling is used
// only for the lock refresh, where it has to match the key the lock was taken
// under. Refusing a cursor frame because its path failed validation would turn a
// cosmetic event into an error frame for no gain.
func (r *Relay) Cursor(ctx context.Context, workspaceID string, a Actor, path string, position json.RawMessage) {
	frame := hub.MustFrame(contract.ServerCursorUpdate, cursorPayload{
		UserID:       a.UserID,
		Username:     a.Username,
		ConnectionID: a.ConnectionID,
		Path:         path,
		Position:     position,
	})
	r.relay(ctx, workspaceID, a, contract.ServerCursorUpdate, frame)
	r.touchLock(ctx, workspaceID, a, path)
}

// Selection relays one `selection:update`, coalesced.
//
// A cleared selection is an explicit JSON `null`, not an absent field: the
// contract types it `Selection | null` and a client that checks for the key has
// to be able to tell "no selection" from "this event does not carry one".
func (r *Relay) Selection(ctx context.Context, workspaceID string, a Actor, path string, selection json.RawMessage) {
	if len(selection) == 0 {
		selection = json.RawMessage("null")
	}
	frame := hub.MustFrame(contract.ServerSelectionUpdate, selectionPayload{
		UserID:       a.UserID,
		Username:     a.Username,
		ConnectionID: a.ConnectionID,
		Path:         path,
		Selection:    selection,
	})
	r.relay(ctx, workspaceID, a, contract.ServerSelectionUpdate, frame)
}

// relay is the coalescer: leading edge immediate, trailing edge at the window.
//
// THE FIRST FRAME AFTER A QUIET PERIOD IS NEVER DELAYED. A single deliberate
// click into a file must reach the room now, not in 50 ms — a plain
// "one frame per interval" ticker adds latency to the interaction that needs it
// least while doing nothing extra for the burst that needs it most. So the first
// frame goes straight out and OPENS a window; frames arriving inside the window
// replace each other; when it expires the survivor (if any) is sent and a new
// window opens behind it.
//
// The key is the connection and the event, NOT the path. Keying by path would
// let a client defeat the whole mechanism by spraying 500 distinct paths — and
// buys nothing real, because a caret is in one file at a time and the latest
// frame is the true one whichever file it names.
func (r *Relay) relay(ctx context.Context, workspaceID string, a Actor, event string, frame []byte) {
	r.mu.Lock()
	cs := r.stateLocked(a)
	s := cs.slots[event]
	if s == nil {
		s = &slot{}
		cs.slots[event] = s
	}
	r.received++
	s.workspaceID = workspaceID

	if s.open {
		// Superseded. The frame we are dropping is a position that has already
		// been overtaken by this one.
		s.pending = frame
		r.mu.Unlock()
		return
	}

	s.open = true
	s.pending = nil
	s.timer = time.AfterFunc(r.interval, func() { r.flush(a.ConnectionID, event) })
	r.relayed++
	r.mu.Unlock()

	r.rooms.Broadcast(ctx, workspaceID, frame, a.ConnectionID)
}

// flush sends the frame that survived a window, or closes the window.
func (r *Relay) flush(connectionID, event string) {
	r.mu.Lock()
	cs := r.conns[connectionID]
	if cs == nil {
		r.mu.Unlock()
		return
	}
	s := cs.slots[event]
	if s == nil {
		r.mu.Unlock()
		return
	}
	if s.pending == nil {
		// Nothing arrived during the window: close it, so the next frame after
		// a quiet period is immediate again.
		s.open = false
		s.timer = nil
		r.mu.Unlock()
		return
	}
	frame, workspaceID := s.pending, s.workspaceID
	s.pending = nil
	s.timer = time.AfterFunc(r.interval, func() { r.flush(connectionID, event) })
	r.relayed++
	r.mu.Unlock()

	// context.Background(), not the request's: the connection that produced this
	// frame may have gone away in the 50 ms since, and the room it was addressed
	// to has not.
	r.rooms.Broadcast(context.Background(), workspaceID, frame, connectionID)
}

// Typing relays `typing:update` on STATE CHANGES ONLY, and stops it on a timer.
//
// TWO DEFECTS OF THE SOURCE ARE FIXED HERE, and they are the reason this is not
// a plain relay:
//
//  1. THE STOP LIVED IN THE BROWSER. v1 broadcast `typing` and left each
//     receiving client to run its own `setTimeout` to clear the label. A sender
//     that crashed, closed the lid, or drove into a tunnel mid-word left "Alice
//     is typing…" on every screen until each of them independently timed out —
//     and any client that forgot the timeout showed it forever. Here the hub
//     owns the timer and broadcasts a real `typing:update {isTyping:false}`, so
//     there is one clock and every client agrees with it.
//
//  2. EVERY KEYSTROKE WAS A FRAME. The frontend emits `typing` on every input
//     event, so a paragraph is hundreds of identical "still typing" frames. This
//     relays EDGES: a repeat of the state a connection is already in re-arms the
//     timer and sends nothing. Coalescing it like a cursor would be wrong —
//     dropping the last frame of a burst would drop a STOP — but deduplicating
//     it is exact.
//
// Moving from typing in one file to typing in another emits the stop for the old
// path before the start for the new one, so a client keyed by (user, path) does
// not leak a label on the file the user left.
func (r *Relay) Typing(ctx context.Context, workspaceID string, a Actor, path string, isTyping bool) {
	r.mu.Lock()
	cs := r.stateLocked(a)

	var frames [][]byte
	switch {
	case isTyping && cs.typing && cs.typingPath == path:
		// No change. Re-arm below and send nothing.
	case isTyping:
		if cs.typing {
			frames = append(frames, r.typingFrame(a, cs.typingPath, false))
		}
		frames = append(frames, r.typingFrame(a, path, true))
		cs.typing, cs.typingPath, cs.typingWS = true, path, workspaceID
	case cs.typing && cs.typingPath == path:
		frames = append(frames, r.typingFrame(a, path, false))
		cs.typing = false
	default:
		// A stop for a path this connection was not typing in. Nothing to say.
	}

	r.armTypingLocked(cs, a, isTyping)
	r.mu.Unlock()

	for _, f := range frames {
		r.rooms.Broadcast(ctx, workspaceID, f, a.ConnectionID)
	}
	if isTyping {
		r.touchLock(ctx, workspaceID, a, path)
	}
}

// armTypingLocked (re)arms or cancels the auto-stop. Caller holds r.mu.
func (r *Relay) armTypingLocked(cs *connState, a Actor, isTyping bool) {
	if cs.typingTimer != nil {
		cs.typingTimer.Stop()
		cs.typingTimer = nil
	}
	if !isTyping {
		return
	}
	connectionID := a.ConnectionID
	cs.typingTimer = time.AfterFunc(r.typingTimeout, func() { r.typingExpired(connectionID) })
}

// typingExpired broadcasts the stop the client never sent.
func (r *Relay) typingExpired(connectionID string) {
	r.mu.Lock()
	cs := r.conns[connectionID]
	if cs == nil || !cs.typing {
		r.mu.Unlock()
		return
	}
	frame := r.typingFrame(cs.actor, cs.typingPath, false)
	workspaceID := cs.typingWS
	cs.typing = false
	cs.typingTimer = nil
	r.mu.Unlock()

	r.log.Debug("typing indicator expired",
		"connection_id", connectionID, "workspace_id", workspaceID,
		"timeout", r.typingTimeout.String())
	r.rooms.Broadcast(context.Background(), workspaceID, frame, connectionID)
}

func (r *Relay) typingFrame(a Actor, path string, isTyping bool) []byte {
	return hub.MustFrame(contract.ServerTypingUpdate, typingPayload{
		UserID:       a.UserID,
		Username:     a.Username,
		ConnectionID: a.ConnectionID,
		Path:         path,
		IsTyping:     isTyping,
	})
}

// Disconnect drops a connection's relay state.
//
// A LIVE TYPING INDICATOR IS STOPPED EXPLICITLY. `presence:left` also arrives
// and a client that keys its labels by connection id could infer it — but a
// client that keys them by (user, path), which is the natural shape for "who is
// editing this file", cannot, and would keep the label until the timeout it does
// not own. One extra frame per disconnect is a cheaper answer than requiring
// every client to derive this.
func (r *Relay) Disconnect(ctx context.Context, a Actor) {
	r.mu.Lock()
	cs := r.conns[a.ConnectionID]
	if cs == nil {
		r.mu.Unlock()
		return
	}
	delete(r.conns, a.ConnectionID)

	// Every pending coalesced frame is DROPPED, deliberately: it is a caret
	// belonging to somebody who is no longer here.
	for _, s := range cs.slots {
		if s.timer != nil {
			s.timer.Stop()
		}
	}
	if cs.typingTimer != nil {
		cs.typingTimer.Stop()
	}
	var frame []byte
	var workspaceID string
	if cs.typing {
		frame, workspaceID = r.typingFrame(cs.actor, cs.typingPath, false), cs.typingWS
	}
	r.mu.Unlock()

	if frame != nil {
		r.rooms.Broadcast(ctx, workspaceID, frame, a.ConnectionID)
	}
}

// touchLock refreshes the sender's file lock, at most once per TouchInterval per
// path.
//
// THE THROTTLE IS THE WHOLE POINT. Without it this is one Postgres UPDATE per
// cursor frame — 500 writes/second from one dragging mouse, against the table
// every open, save and disconnect also writes. The refresh only has to beat the
// TTL, which is ten minutes, so a minute between writes is three orders of
// magnitude more often than it needs to be and still costs one UPDATE per active
// editor per minute.
//
// A FAILURE IS LOGGED AND FORGOTTEN. The consequence of a missed refresh is a
// lock that expires a minute early and is then STEALABLE — not lost, not
// silently transferred. Failing the cursor update instead would make a Postgres
// hiccup look like the editor freezing.
func (r *Relay) touchLock(ctx context.Context, workspaceID string, a Actor, path string) {
	if r.locks == nil || path == "" {
		return
	}
	rel, ok := lockPath(path)
	if !ok {
		return
	}

	r.mu.Lock()
	cs := r.stateLocked(a)
	if last, seen := cs.lastTouch[rel]; seen && time.Since(last) < r.touchInterval {
		r.mu.Unlock()
		return
	}
	cs.lastTouch[rel] = time.Now()
	// One path per connection is enough state. A client that opens a hundred
	// files in a session would otherwise accumulate a hundred timestamps for a
	// lock it can only hold one of (T068 rule 1: one lock per user per
	// workspace, and opening a second file MOVES it).
	if len(cs.lastTouch) > 1 {
		for k := range cs.lastTouch {
			if k != rel {
				delete(cs.lastTouch, k)
			}
		}
	}
	r.mu.Unlock()

	// OFF THE READ LOOP and on a context that outlives it: the write is a
	// round trip to Postgres, and a connection that drops mid-refresh must not
	// leave the lock un-refreshed when the UPDATE was already in flight.
	go func() {
		c, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if err := r.locks.Touch(c, workspaceID, rel, a.UserID); err != nil {
			r.log.Warn("lock ttl not refreshed on activity",
				"err", err, "workspace_id", workspaceID, "path", rel, "user_id", a.UserID)
		}
	}()
}

// stateLocked returns (creating if needed) a connection's state and refreshes
// the actor, so a handle change mid-session does not leave a stale label on the
// auto-stop frame the hub sends later. Caller holds r.mu.
func (r *Relay) stateLocked(a Actor) *connState {
	cs := r.conns[a.ConnectionID]
	if cs == nil {
		cs = &connState{slots: map[string]*slot{}, lastTouch: map[string]time.Time{}}
		r.conns[a.ConnectionID] = cs
	}
	cs.actor = a
	return cs
}

// lockPath renders a client's path in the spelling the lock table uses, or
// reports that no lock could ever have been taken on it.
//
// The SAME validator internal/ws runs before acquiring a lock (T068), because a
// refresh keyed on a different spelling than the acquire refreshes nothing and
// does it silently — the UPDATE matches no row and reports success.
func lockPath(p string) (string, bool) {
	rel, _, err := fs.CleanFilePath(p)
	if err != nil {
		return "", false
	}
	return rel, true
}
