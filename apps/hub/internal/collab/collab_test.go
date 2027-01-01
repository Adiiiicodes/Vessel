package collab

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/contract"
)

// ─── fakes ───────────────────────────────────────────────────────────────────

type capture struct {
	mu     sync.Mutex
	frames []captured
}

type captured struct {
	workspaceID string
	except      string
	event       string
	payload     json.RawMessage
}

func (c *capture) Broadcast(_ context.Context, workspaceID string, frame []byte, except string) {
	var env struct {
		Event   string          `json:"event"`
		Payload json.RawMessage `json:"payload"`
	}
	if err := json.Unmarshal(frame, &env); err != nil {
		panic("broadcast frame is not an envelope: " + err.Error())
	}
	c.mu.Lock()
	c.frames = append(c.frames, captured{workspaceID, except, env.Event, env.Payload})
	c.mu.Unlock()
}

func (c *capture) all() []captured {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]captured, len(c.frames))
	copy(out, c.frames)
	return out
}

func (c *capture) of(event string) []captured {
	var out []captured
	for _, f := range c.all() {
		if f.event == event {
			out = append(out, f)
		}
	}
	return out
}

type touchLog struct {
	mu    sync.Mutex
	calls []string
	err   error
}

func (t *touchLog) Touch(_ context.Context, workspaceID, path, userID string) error {
	t.mu.Lock()
	t.calls = append(t.calls, fmt.Sprintf("%s|%s|%s", workspaceID, path, userID))
	t.mu.Unlock()
	return t.err
}

func (t *touchLog) count() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.calls)
}

type memStore struct {
	mu      sync.Mutex
	content string
	version int
	author  string
	name    string
	saves   int
	loadErr error
	saveErr error
}

func (m *memStore) LoadNotepad(_ context.Context, _ string) (string, int, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.loadErr != nil {
		return "", 0, "", m.loadErr
	}
	return m.content, m.version, m.name, nil
}

func (m *memStore) SaveNotepad(_ context.Context, _, content string, version int, author string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.saveErr != nil {
		return m.saveErr
	}
	m.saves++
	m.content, m.version, m.author = content, version, author
	return nil
}

func (m *memStore) snapshot() (string, int, string, int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.content, m.version, m.author, m.saves
}

var alice = Actor{UserID: "u1", Username: "alice", ConnectionID: "conn-a"}

func position(line int) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"line":%d,"column":1}`, line))
}

func lineOf(t *testing.T, payload json.RawMessage) int {
	t.Helper()
	var p struct {
		Position struct {
			Line int `json:"line"`
		} `json:"position"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		t.Fatalf("payload: %v", err)
	}
	return p.Position.Line
}

func eventually(t *testing.T, within time.Duration, cond func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// ─── the coalescer ───────────────────────────────────────────────────────────

// THE TASK THIS PACKAGE EXISTS FOR. The original design emitted a cursor frame per mouse
// move with no throttle; this asserts that a burst becomes a handful of frames
// and that the one the room ends up with is the LAST position, not an
// arbitrarily stale one.
func TestABurstOfCursorsIsCoalescedAndTheLastPositionSurvives(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: 400 * time.Millisecond})

	const burst = 500
	for i := 1; i <= burst; i++ {
		r.Cursor(context.Background(), "ws-1", alice, "a.ts", position(i))
	}

	// Every frame is accepted; almost none is relayed.
	eventually(t, 2*time.Second, func() bool {
		got := rooms.of(contract.ServerCursorUpdate)
		return len(got) > 0 && lineOf(t, got[len(got)-1].payload) == burst
	}, "the final position to be relayed")

	relayed := rooms.of(contract.ServerCursorUpdate)
	if len(relayed) > 6 {
		t.Fatalf("%d frames relayed for a %d-frame burst inside one window; the coalescer is not working", len(relayed), burst)
	}
	if got := lineOf(t, relayed[len(relayed)-1].payload); got != burst {
		t.Fatalf("the room ended on line %d, want the latest (%d)", got, burst)
	}
	st := r.Stats()
	if st.Received != burst {
		t.Fatalf("received=%d, want %d", st.Received, burst)
	}
	if st.Relayed != uint64(len(relayed)) {
		t.Fatalf("stats say %d relayed, the room saw %d", st.Relayed, len(relayed))
	}
}

// A single deliberate click must not wait for a window. This is why the
// coalescer is leading-edge rather than a ticker.
func TestTheFirstCursorAfterAQuietPeriodIsNotDelayed(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: 5 * time.Second})

	r.Cursor(context.Background(), "ws-1", alice, "a.ts", position(7))

	got := rooms.of(contract.ServerCursorUpdate)
	if len(got) != 1 {
		t.Fatalf("got %d frames, want the first one relayed synchronously", len(got))
	}
	if lineOf(t, got[0].payload) != 7 {
		t.Fatalf("wrong position relayed: %s", got[0].payload)
	}
	if got[0].except != alice.ConnectionID {
		t.Fatalf("the sender was not excluded: except=%q", got[0].except)
	}
}

// Two different kinds of information must not starve each other.
func TestCursorAndSelectionCoalesceIndependently(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: 5 * time.Second})

	r.Cursor(context.Background(), "ws-1", alice, "a.ts", position(1))
	r.Selection(context.Background(), "ws-1", alice, "a.ts", json.RawMessage(`{"start":{"line":1,"column":1},"end":{"line":2,"column":2}}`))

	if n := len(rooms.of(contract.ServerCursorUpdate)); n != 1 {
		t.Fatalf("cursor frames: %d, want 1", n)
	}
	if n := len(rooms.of(contract.ServerSelectionUpdate)); n != 1 {
		t.Fatalf("selection frames: %d, want 1 — the cursor's window closed the selection's", n)
	}
}

// A cleared selection is an explicit null, not an absent field: the contract
// types it `Selection | null` and a client checking for the key must be able to
// tell the two apart.
func TestAClearedSelectionIsAnExplicitNull(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: time.Second})

	r.Selection(context.Background(), "ws-1", alice, "a.ts", nil)

	got := rooms.of(contract.ServerSelectionUpdate)
	if len(got) != 1 {
		t.Fatalf("got %d frames, want 1", len(got))
	}
	if !strings.Contains(string(got[0].payload), `"selection":null`) {
		t.Fatalf("selection was omitted rather than nulled: %s", got[0].payload)
	}
}

// The actor is the connection's, never the frame's. Asserted here as well as in
// internal/ws because this is where the payload is built.
func TestTheRelayedActorIsTheConnections(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: time.Second})

	r.Cursor(context.Background(), "ws-1", alice, "a.ts", position(1))

	var p struct {
		UserID       string `json:"userId"`
		Username     string `json:"username"`
		ConnectionID string `json:"connectionId"`
	}
	_ = json.Unmarshal(rooms.of(contract.ServerCursorUpdate)[0].payload, &p)
	if p.UserID != "u1" || p.Username != "alice" || p.ConnectionID != "conn-a" {
		t.Fatalf("actor: %+v", p)
	}
}

// ─── typing ──────────────────────────────────────────────────────────────────

// The frontend emits `typing` on every keystroke. Relaying edges turns a
// paragraph into one frame; coalescing it instead would risk dropping a STOP.
func TestTypingIsRelayedOnEdgesOnly(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: time.Millisecond, TypingTimeout: 5 * time.Second})

	for i := 0; i < 50; i++ {
		r.Typing(context.Background(), "ws-1", alice, "a.ts", true)
	}
	r.Typing(context.Background(), "ws-1", alice, "a.ts", false)
	// A stop for a path nobody was typing in says nothing.
	r.Typing(context.Background(), "ws-1", alice, "b.ts", false)

	got := rooms.of(contract.ServerTypingUpdate)
	if len(got) != 2 {
		t.Fatalf("got %d typing frames, want 2 (one start, one stop): %+v", len(got), got)
	}
	if !strings.Contains(string(got[0].payload), `"isTyping":true`) {
		t.Fatalf("first frame is not a start: %s", got[0].payload)
	}
	if !strings.Contains(string(got[1].payload), `"isTyping":false`) {
		t.Fatalf("second frame is not a stop: %s", got[1].payload)
	}
}

// THE DEFECT THIS FIXES: the original design left the stop to a setTimeout in every
// browser, so a sender that crashed mid-word left "alice is typing…" on every
// screen. The hub owns the clock.
func TestTypingStopsOnItsOwnWhenTheClientGoesQuiet(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: time.Millisecond, TypingTimeout: 60 * time.Millisecond})

	r.Typing(context.Background(), "ws-1", alice, "a.ts", true)

	eventually(t, 2*time.Second, func() bool {
		return len(rooms.of(contract.ServerTypingUpdate)) == 2
	}, "the automatic typing stop")

	got := rooms.of(contract.ServerTypingUpdate)
	if !strings.Contains(string(got[1].payload), `"isTyping":false`) {
		t.Fatalf("the automatic frame is not a stop: %s", got[1].payload)
	}
	if !strings.Contains(string(got[1].payload), `"path":"a.ts"`) {
		t.Fatalf("the automatic stop names the wrong path: %s", got[1].payload)
	}
}

// A repeat re-arms the timer without a frame, so somebody typing steadily is
// never auto-stopped mid-sentence.
func TestTypingRepeatsRearmTheTimeout(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: time.Millisecond, TypingTimeout: 600 * time.Millisecond})

	deadline := time.Now().Add(900 * time.Millisecond)
	for time.Now().Before(deadline) {
		r.Typing(context.Background(), "ws-1", alice, "a.ts", true)
		time.Sleep(30 * time.Millisecond)
	}

	if n := len(rooms.of(contract.ServerTypingUpdate)); n != 1 {
		t.Fatalf("got %d frames over 900ms of steady typing, want 1 start and no stop", n)
	}
}

// Switching file while typing has to close the label on the file being left, or
// a client keyed by (user, path) shows two people typing where there is one.
func TestTypingMovesBetweenPathsWithAStopForTheOldOne(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: time.Millisecond, TypingTimeout: 5 * time.Second})

	r.Typing(context.Background(), "ws-1", alice, "a.ts", true)
	r.Typing(context.Background(), "ws-1", alice, "b.ts", true)

	got := rooms.of(contract.ServerTypingUpdate)
	if len(got) != 3 {
		t.Fatalf("got %d frames, want start(a) stop(a) start(b): %+v", len(got), got)
	}
	if !strings.Contains(string(got[1].payload), `"path":"a.ts"`) ||
		!strings.Contains(string(got[1].payload), `"isTyping":false`) {
		t.Fatalf("the middle frame is not a stop for a.ts: %s", got[1].payload)
	}
	if !strings.Contains(string(got[2].payload), `"path":"b.ts"`) ||
		!strings.Contains(string(got[2].payload), `"isTyping":true`) {
		t.Fatalf("the last frame is not a start for b.ts: %s", got[2].payload)
	}
}

func TestDisconnectStopsALiveTypingIndicator(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: time.Millisecond, TypingTimeout: time.Hour})

	r.Typing(context.Background(), "ws-1", alice, "a.ts", true)
	r.Disconnect(context.Background(), alice)

	got := rooms.of(contract.ServerTypingUpdate)
	if len(got) != 2 || !strings.Contains(string(got[1].payload), `"isTyping":false`) {
		t.Fatalf("a disconnect left the indicator on: %+v", got)
	}

	// And a second disconnect says nothing more.
	r.Disconnect(context.Background(), alice)
	if n := len(rooms.of(contract.ServerTypingUpdate)); n != 2 {
		t.Fatalf("a repeated disconnect broadcast again: %d frames", n)
	}
}

func TestDisconnectDropsThePendingCursorAndItsTimer(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	r := New(Options{Rooms: rooms, Interval: 40 * time.Millisecond})

	r.Cursor(context.Background(), "ws-1", alice, "a.ts", position(1))
	r.Cursor(context.Background(), "ws-1", alice, "a.ts", position(2)) // pending
	r.Disconnect(context.Background(), alice)

	time.Sleep(120 * time.Millisecond)
	if n := len(rooms.of(contract.ServerCursorUpdate)); n != 1 {
		t.Fatalf("got %d frames; the caret of somebody who left was still relayed", n)
	}
	if st := r.Stats(); st.Connections != 0 {
		t.Fatalf("connection state survived the disconnect: %+v", st)
	}
}

// ─── the lock refresh ────────────────────────────────────────────────────────

// T068 left this hook out precisely because doing it naively is one UPDATE per
// cursor frame. This is the assertion that it is not.
func TestTheLockRefreshIsThrottledUnderACursorBurst(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	touch := &touchLog{}
	r := New(Options{Rooms: rooms, Locks: touch, Interval: time.Millisecond, TouchInterval: time.Hour})

	for i := 0; i < 500; i++ {
		r.Cursor(context.Background(), "ws-1", alice, "src/app.ts", position(i))
	}

	eventually(t, time.Second, func() bool { return touch.count() >= 1 }, "the first lock refresh")
	time.Sleep(100 * time.Millisecond)
	if n := touch.count(); n != 1 {
		t.Fatalf("%d lock refreshes for a 500-frame burst, want 1", n)
	}
	touch.mu.Lock()
	call := touch.calls[0]
	touch.mu.Unlock()
	if call != "ws-1|src/app.ts|u1" {
		t.Fatalf("refresh named %q; the path must be the CLEANED spelling the lock was taken under", call)
	}
}

// A path no lock could exist for must not become a refresh — the UPDATE would
// match nothing and report success.
func TestAnInvalidPathIsNotRefreshed(t *testing.T) {
	t.Parallel()
	touch := &touchLog{}
	r := New(Options{Rooms: &capture{}, Locks: touch, Interval: time.Millisecond, TouchInterval: time.Nanosecond})

	r.Cursor(context.Background(), "ws-1", alice, "../../etc/passwd", position(1))
	r.Cursor(context.Background(), "ws-1", alice, "/etc/passwd", position(1))

	time.Sleep(100 * time.Millisecond)
	if n := touch.count(); n != 0 {
		t.Fatalf("%d refreshes for paths the lock table can never hold", n)
	}
}

func TestTypingAlsoRefreshesTheLock(t *testing.T) {
	t.Parallel()
	touch := &touchLog{}
	r := New(Options{Rooms: &capture{}, Locks: touch, Interval: time.Millisecond, TouchInterval: time.Hour})

	r.Typing(context.Background(), "ws-1", alice, "src/app.ts", true)

	eventually(t, time.Second, func() bool { return touch.count() == 1 }, "a refresh from typing")
}

// ─── the notepad ─────────────────────────────────────────────────────────────

func TestTheNotepadArrivesWithTheJoin(t *testing.T) {
	t.Parallel()
	store := &memStore{content: "team notes", version: 4, name: "bob"}
	n := NewNotepad(NotepadOptions{Store: store, Rooms: &capture{}})

	got, err := n.Current(context.Background(), "ws-1")
	if err != nil {
		t.Fatalf("Current: %v", err)
	}
	if got.Content != "team notes" || got.Version != 4 || got.UpdatedBy != "bob" {
		t.Fatalf("join state: %+v", got)
	}
}

// socket-contract.md §5: a server holding a version >= the incoming one refuses.
// This is the whole difference from the original design, which had no version at all.
func TestAnUpdateBasedOnAPassedVersionIsRefused(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	n := NewNotepad(NotepadOptions{Store: &memStore{}, Rooms: rooms, Debounce: time.Hour})

	if _, err := n.Update(context.Background(), "ws-1", alice, "first", 1); err != nil {
		t.Fatalf("the first update was refused: %v", err)
	}
	held, err := n.Update(context.Background(), "ws-1", alice, "loser", 1)
	if !errors.Is(err, ErrStale) {
		t.Fatalf("a second update at version 1 was accepted: %v", err)
	}
	if held.Content != "first" || held.Version != 1 {
		t.Fatalf("the loser was not handed the winner: %+v", held)
	}
	if n := len(rooms.of(contract.ServerNotepadUpdate)); n != 1 {
		t.Fatalf("%d broadcasts; a refused update must not reach the room", n)
	}
}

// The version on the wire is the SERVER's, incremented by one — a client that
// guesses ahead does not get to skip the queue.
func TestTheVersionIsTheServersAndIncrementsByOne(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	n := NewNotepad(NotepadOptions{Store: &memStore{}, Rooms: rooms, Debounce: time.Hour})

	st, err := n.Update(context.Background(), "ws-1", alice, "a", 900)
	if err != nil {
		t.Fatalf("Update: %v", err)
	}
	if st.Version != 1 {
		t.Fatalf("version %d, want 1 — the client's 900 was adopted", st.Version)
	}
	if st.UpdatedBy != "alice" {
		t.Fatalf("updatedBy=%q, want the authenticated actor", st.UpdatedBy)
	}
	// The broadcast goes to the WHOLE room including the sender: there are no
	// acks in this contract, so the echo is the sender's confirmation.
	got := rooms.of(contract.ServerNotepadUpdate)
	if len(got) != 1 || got[0].except != "" {
		t.Fatalf("broadcast excluded somebody: %+v", got)
	}
}

// The number the debounce exists to keep small.
func TestManyUpdatesPersistOnce(t *testing.T) {
	t.Parallel()
	store := &memStore{}
	n := NewNotepad(NotepadOptions{Store: store, Rooms: &capture{}, Debounce: 400 * time.Millisecond})

	for i := 1; i <= 200; i++ {
		if _, err := n.Update(context.Background(), "ws-1", alice, fmt.Sprintf("draft %d", i), i); err != nil {
			t.Fatalf("update %d: %v", i, err)
		}
	}

	eventually(t, 2*time.Second, func() bool {
		_, _, _, saves := store.snapshot()
		return saves >= 1
	}, "the debounced write")
	time.Sleep(300 * time.Millisecond)

	content, version, author, saves := store.snapshot()
	if saves != 1 {
		t.Fatalf("%d writes for 200 updates, want 1", saves)
	}
	if content != "draft 200" || version != 200 {
		t.Fatalf("persisted %q at version %d, want the latest", content, version)
	}
	if author != "u1" {
		t.Fatalf("persisted author %q, want the user id", author)
	}
	if got := n.Writes(); got != 1 {
		t.Fatalf("Writes()=%d, want 1", got)
	}
}

func TestReleaseFlushesWhatTheDebounceHasNotWrittenYet(t *testing.T) {
	t.Parallel()
	store := &memStore{}
	n := NewNotepad(NotepadOptions{Store: store, Rooms: &capture{}, Debounce: time.Hour})

	if _, err := n.Update(context.Background(), "ws-1", alice, "unsaved", 1); err != nil {
		t.Fatalf("Update: %v", err)
	}
	if _, _, _, saves := store.snapshot(); saves != 0 {
		t.Fatalf("the debounce wrote early")
	}

	n.Release(context.Background(), "ws-1")

	content, version, _, saves := store.snapshot()
	if saves != 1 || content != "unsaved" || version != 1 {
		t.Fatalf("release did not flush: content=%q version=%d saves=%d", content, version, saves)
	}
	// And the state is forgotten: the next Current re-reads the row.
	store.mu.Lock()
	store.content, store.version = "changed elsewhere", 9
	store.mu.Unlock()
	got, err := n.Current(context.Background(), "ws-1")
	if err != nil || got.Version != 9 {
		t.Fatalf("state survived Release: %+v (%v)", got, err)
	}
}

func TestContentOverTheCapIsRefusedWithoutTouchingTheStore(t *testing.T) {
	t.Parallel()
	store := &memStore{}
	n := NewNotepad(NotepadOptions{Store: store, Rooms: &capture{}, Debounce: time.Millisecond})

	_, err := n.Update(context.Background(), "ws-1", alice, strings.Repeat("x", MaxContentBytes+1), 1)
	if !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversized content was accepted: %v", err)
	}
	time.Sleep(50 * time.Millisecond)
	if _, _, _, saves := store.snapshot(); saves != 0 {
		t.Fatalf("an oversized update reached the store")
	}
}

// A notepad that cannot be READ is an error, not an empty note: an empty one
// would be overwritten at version 1 by the first person to type.
func TestAReadFailureIsReportedRatherThanReturningAnEmptyNote(t *testing.T) {
	t.Parallel()
	store := &memStore{loadErr: errors.New("postgres is down")}
	n := NewNotepad(NotepadOptions{Store: store, Rooms: &capture{}})

	if _, err := n.Current(context.Background(), "ws-1"); err == nil {
		t.Fatal("a failed load reported an empty notepad as success")
	}
	if _, err := n.Update(context.Background(), "ws-1", alice, "x", 1); err == nil {
		t.Fatal("an update proceeded on a notepad that could not be read")
	}
}

// A failed WRITE keeps the value authoritative in memory and retries on the
// next flush, rather than dropping it.
func TestAFailedWriteIsRetriedByTheNextFlush(t *testing.T) {
	t.Parallel()
	store := &memStore{saveErr: errors.New("postgres is down")}
	n := NewNotepad(NotepadOptions{Store: store, Rooms: &capture{}, Debounce: 20 * time.Millisecond})

	if _, err := n.Update(context.Background(), "ws-1", alice, "kept", 1); err != nil {
		t.Fatalf("Update: %v", err)
	}
	time.Sleep(80 * time.Millisecond)
	if got := n.Writes(); got != 0 {
		t.Fatalf("a failed write was counted: %d", got)
	}

	store.mu.Lock()
	store.saveErr = nil
	store.mu.Unlock()
	n.Flush(context.Background())

	content, _, _, saves := store.snapshot()
	if saves != 1 || content != "kept" {
		t.Fatalf("the retry did not happen: content=%q saves=%d", content, saves)
	}
}
