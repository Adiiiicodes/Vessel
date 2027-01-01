package hub_test

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// ─── helpers ─────────────────────────────────────────────────────────────────

// drain takes everything currently queued for a client without blocking. Used
// instead of a reader goroutine so the tests stay deterministic: a goroutine
// racing the hub would make "did this client fall behind" a matter of timing.
func drain(c *hub.Client) [][]byte {
	var out [][]byte
	for {
		select {
		case f := <-c.Out():
			out = append(out, f)
		default:
			return out
		}
	}
}

func eventsOf(t *testing.T, frames [][]byte) []string {
	t.Helper()
	names := make([]string, 0, len(frames))
	for _, f := range frames {
		var env contract.Envelope
		if err := json.Unmarshal(f, &env); err != nil {
			t.Fatalf("frame is not an envelope: %v (%s)", err, f)
		}
		if env.V != contract.ContractVersion {
			t.Fatalf("frame carries v=%d, want %d: %s", env.V, contract.ContractVersion, f)
		}
		names = append(names, env.Event)
	}
	return names
}

func count(names []string, want string) int {
	n := 0
	for _, e := range names {
		if e == want {
			n++
		}
	}
	return n
}

func testFrame(i int) []byte {
	return hub.MustFrame(contract.ServerCursorUpdate, map[string]any{
		"userId": "u", "username": "u", "connectionId": "c",
		"path":     fmt.Sprintf("f%d.ts", i),
		"position": map[string]int{"line": i, "column": 1},
	})
}

// recordingBus captures what the hub publishes and lets a test inject what
// another replica would have published.
type recordingBus struct {
	mu        sync.Mutex
	published []hub.BusMessage
	deliver   map[string]func(hub.BusMessage)
	subCalls  int
}

func newRecordingBus() *recordingBus {
	return &recordingBus{deliver: map[string]func(hub.BusMessage){}}
}

func (b *recordingBus) Publish(_ context.Context, ws string, m hub.BusMessage) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.published = append(b.published, m)
	return nil
}

func (b *recordingBus) Subscribe(_ context.Context, ws string, deliver func(hub.BusMessage)) (func(), error) {
	b.mu.Lock()
	b.subCalls++
	b.deliver[ws] = deliver
	b.mu.Unlock()
	return func() {
		b.mu.Lock()
		delete(b.deliver, ws)
		b.mu.Unlock()
	}, nil
}

func (b *recordingBus) inject(ws string, m hub.BusMessage) bool {
	b.mu.Lock()
	fn := b.deliver[ws]
	b.mu.Unlock()
	if fn == nil {
		return false
	}
	fn(m)
	return true
}

func (b *recordingBus) publishedCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.published)
}

// recordingSessions is a hub.SessionStore that remembers what it was told.
type recordingSessions struct {
	mu     sync.Mutex
	opened []hub.Session
	closed []string
}

func (s *recordingSessions) OpenSession(_ context.Context, sess hub.Session) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.opened = append(s.opened, sess)
	return nil
}

func (s *recordingSessions) CloseSession(_ context.Context, connectionID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = append(s.closed, connectionID)
	return nil
}

func (s *recordingSessions) snapshot() ([]hub.Session, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]hub.Session(nil), s.opened...), append([]string(nil), s.closed...)
}

// ─── tests ───────────────────────────────────────────────────────────────────

// The roster arriving WITH the join is the defect this whole milestone exists
// to fix: the original `joined-project` carried the room name and nothing else,
// so a client discovered its peers only when one of them next moved.
func TestJoinDeliversRosterIncludingTheJoiner(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := hub.New(hub.Options{InstanceID: "test"})

	alice := hub.NewClient("conn-a", "user-a", "alice", 16)
	bob := hub.NewClient("conn-b", "user-b", "bob", 16)

	first := h.Join(ctx, alice, "ws-1")
	if len(first.Presence) != 1 || first.Presence[0].ConnectionID != "conn-a" {
		t.Fatalf("first joiner should see itself and only itself, got %+v", first.Presence)
	}

	second := h.Join(ctx, bob, "ws-1")
	if len(second.Presence) != 2 {
		t.Fatalf("second joiner should see both, got %+v", second.Presence)
	}
	seen := map[string]string{}
	for _, p := range second.Presence {
		seen[p.ConnectionID] = p.Username
		if p.Username == "" {
			t.Errorf("presence entry %s has no username; a nameless cursor is the bug this fixes", p.ConnectionID)
		}
		if p.JoinedAt == 0 {
			t.Errorf("presence entry %s has no joinedAt", p.ConnectionID)
		}
	}
	if seen["conn-a"] != "alice" || seen["conn-b"] != "bob" {
		t.Fatalf("roster names wrong: %+v", seen)
	}

	// And the incumbent is told, on the room, that somebody arrived.
	if got := eventsOf(t, drain(alice)); count(got, contract.ServerPresenceJoined) != 1 {
		t.Fatalf("alice should have received exactly one presence:joined, got %v", got)
	}
	// The joiner does NOT get its own presence:joined — it is in the roster it
	// was just handed, and a duplicate entry is how a UI grows two of you.
	if got := eventsOf(t, drain(bob)); len(got) != 0 {
		t.Fatalf("joiner should not receive its own presence:joined, got %v", got)
	}
}

func TestBroadcastReachesPeersAndSkipsTheSender(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := hub.New(hub.Options{InstanceID: "test"})

	a := hub.NewClient("a", "ua", "alice", 16)
	b := hub.NewClient("b", "ub", "bob", 16)
	c := hub.NewClient("c", "uc", "carol", 16)
	for _, cl := range []*hub.Client{a, b, c} {
		h.Join(ctx, cl, "ws-1")
	}
	drain(a)
	drain(b)
	drain(c)

	h.Broadcast(ctx, "ws-1", testFrame(1), a.ID)

	if got := eventsOf(t, drain(a)); len(got) != 0 {
		t.Fatalf("sender should not receive its own broadcast, got %v", got)
	}
	for name, cl := range map[string]*hub.Client{"bob": b, "carol": c} {
		got := eventsOf(t, drain(cl))
		if count(got, contract.ServerCursorUpdate) != 1 {
			t.Fatalf("%s should have received the broadcast, got %v", name, got)
		}
	}
}

// THE TEST THIS PACKAGE EXISTS FOR.
//
// One client stops reading. It must be disconnected with CloseSlowConsumer and
// removed from the room, and — the part that matters — every other member must
// keep receiving throughout. Socket.io's unbounded buffering turned this exact
// scenario (a backgrounded tab, a suspended laptop) into an OOM; blocking on the
// send would turn it into a room-wide freeze.
func TestSlowConsumerIsEvictedAndTheRoomKeepsFlowing(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	const buffer = 4
	h := hub.New(hub.Options{InstanceID: "test", SendBuffer: buffer})

	stuck := hub.NewClient("stuck", "u1", "stuck", h.SendBuffer())
	healthy := hub.NewClient("healthy", "u2", "healthy", h.SendBuffer())
	h.Join(ctx, stuck, "ws-1")
	h.Join(ctx, healthy, "ws-1")

	const broadcasts = 10
	var received [][]byte
	for i := 0; i < broadcasts; i++ {
		// `stuck` never drains. `healthy` drains after every broadcast, which is
		// what a real reader does.
		h.Broadcast(ctx, "ws-1", testFrame(i), "")
		received = append(received, drain(healthy)...)
	}
	received = append(received, drain(healthy)...)

	select {
	case <-stuck.Done():
		code, reason := stuck.CloseInfo()
		if code != hub.CloseSlowConsumer {
			t.Fatalf("slow client closed with %d, want %d (%s)", code, hub.CloseSlowConsumer, reason)
		}
	default:
		t.Fatal("slow client was never disconnected; the room would have blocked on it")
	}

	names := eventsOf(t, received)
	if n := count(names, contract.ServerCursorUpdate); n != broadcasts {
		t.Fatalf("healthy client received %d of %d broadcasts: %v", n, broadcasts, names)
	}
	if n := count(names, contract.ServerPresenceLeft); n != 1 {
		t.Fatalf("healthy client should have been told the slow one left exactly once, got %v", names)
	}

	roster := h.Participants("ws-1")
	if len(roster) != 1 || roster[0].ConnectionID != "healthy" {
		t.Fatalf("evicted client is still in the room: %+v", roster)
	}
	if _, still := h.WorkspaceOf("stuck"); still {
		t.Fatal("evicted client still maps to a workspace")
	}
}

func TestLeaveAnnouncesAndEmptiesTheRoom(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	sessions := &recordingSessions{}
	h := hub.New(hub.Options{InstanceID: "test", Sessions: sessions})

	a := hub.NewClient("a", "ua", "alice", 16)
	b := hub.NewClient("b", "ub", "bob", 16)
	h.Join(ctx, a, "ws-1")
	h.Join(ctx, b, "ws-1")
	drain(a)
	drain(b)

	h.Leave(ctx, a, hub.ReasonLeft)

	frames := drain(b)
	if got := eventsOf(t, frames); count(got, contract.ServerPresenceLeft) != 1 {
		t.Fatalf("bob should have been told alice left, got %v", got)
	}
	var env contract.Envelope
	_ = json.Unmarshal(frames[0], &env)
	var left hub.PresenceLeft
	if err := json.Unmarshal(env.Payload, &left); err != nil {
		t.Fatalf("presence:left payload: %v", err)
	}
	if left.Reason != hub.ReasonLeft || left.ConnectionID != "a" || left.UserID != "ua" {
		t.Fatalf("presence:left payload wrong: %+v", left)
	}

	// Leaving twice is a no-op, not a second announcement: the transport calls
	// Leave on disconnect regardless of whether the client already left.
	h.Leave(ctx, a, hub.ReasonDisconnected)
	if got := eventsOf(t, drain(b)); len(got) != 0 {
		t.Fatalf("a second Leave announced something: %v", got)
	}

	h.Leave(ctx, b, hub.ReasonDisconnected)
	if roster := h.Participants("ws-1"); len(roster) != 0 {
		t.Fatalf("room should be gone, got %+v", roster)
	}
	if s := h.Stats(); s.Rooms != 0 {
		t.Fatalf("empty room was not reclaimed: %+v", s)
	}

	opened, closed := sessions.snapshot()
	if len(opened) != 2 || len(closed) != 2 {
		t.Fatalf("session rows: opened %d, closed %d, want 2 and 2", len(opened), len(closed))
	}
}

func TestJoiningASecondWorkspaceLeavesTheFirst(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := hub.New(hub.Options{InstanceID: "test"})

	stayer := hub.NewClient("s", "us", "stayer", 16)
	mover := hub.NewClient("m", "um", "mover", 16)
	h.Join(ctx, stayer, "ws-1")
	h.Join(ctx, mover, "ws-1")
	drain(stayer)

	h.Join(ctx, mover, "ws-2")

	got := eventsOf(t, drain(stayer))
	if count(got, contract.ServerPresenceLeft) != 1 {
		t.Fatalf("ws-1 was not told the mover left: %v", got)
	}
	if roster := h.Participants("ws-1"); len(roster) != 1 || roster[0].ConnectionID != "s" {
		t.Fatalf("ws-1 roster wrong after the move: %+v", roster)
	}
	if roster := h.Participants("ws-2"); len(roster) != 1 || roster[0].ConnectionID != "m" {
		t.Fatalf("ws-2 roster wrong after the move: %+v", roster)
	}
	if ws, _ := h.WorkspaceOf("m"); ws != "ws-2" {
		t.Fatalf("mover is recorded in %q, want ws-2", ws)
	}
}

// The fan-out seam: what this replica delivers locally it also publishes, and
// what comes back wearing its own origin is DROPPED. Without the drop, a
// two-replica deployment delivers every local frame twice.
func TestBusPublishesLocallyDeliveredFramesAndDropsItsOwnEcho(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	b := newRecordingBus()
	h := hub.New(hub.Options{InstanceID: "replica-1", Bus: b})

	client := hub.NewClient("a", "ua", "alice", 16)
	h.Join(ctx, client, "ws-1")
	drain(client)

	if b.subCalls != 1 {
		t.Fatalf("room creation should subscribe exactly once, got %d", b.subCalls)
	}

	h.Broadcast(ctx, "ws-1", testFrame(1), "")
	if got := eventsOf(t, drain(client)); count(got, contract.ServerCursorUpdate) != 1 {
		t.Fatalf("local delivery missing: %v", got)
	}
	if b.publishedCount() != 2 { // presence:joined from the Join, plus this one
		t.Fatalf("broadcast was not published to the bus: %d messages", b.publishedCount())
	}

	// Our own echo, as Redis would hand it back to us.
	if !b.inject("ws-1", hub.BusMessage{Origin: "replica-1", Frame: testFrame(2)}) {
		t.Fatal("no subscription for ws-1")
	}
	if got := eventsOf(t, drain(client)); len(got) != 0 {
		t.Fatalf("this replica's own echo was delivered a second time: %v", got)
	}

	// A genuinely remote message IS delivered.
	if !b.inject("ws-1", hub.BusMessage{Origin: "replica-2", Frame: testFrame(3)}) {
		t.Fatal("no subscription for ws-1")
	}
	if got := eventsOf(t, drain(client)); count(got, contract.ServerCursorUpdate) != 1 {
		t.Fatalf("remote replica's frame was not delivered: %v", got)
	}

	// And the subscription is released when the room empties.
	h.Leave(ctx, client, hub.ReasonLeft)
	if b.inject("ws-1", hub.BusMessage{Origin: "replica-2", Frame: testFrame(4)}) {
		t.Fatal("subscription outlived the room")
	}
}

func TestOccupiedReportsOneActorPerRoom(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := hub.New(hub.Options{InstanceID: "test"})

	h.Join(ctx, hub.NewClient("b-conn", "ub", "bob", 8), "ws-1")
	h.Join(ctx, hub.NewClient("a-conn", "ua", "alice", 8), "ws-1")
	h.Join(ctx, hub.NewClient("z-conn", "uz", "zoe", 8), "ws-2")

	got := h.Occupied()
	if len(got) != 2 {
		t.Fatalf("want 2 occupied rooms, got %+v", got)
	}
	// Stable pick (lowest connection id) so the API's logs do not show the
	// heartbeat's attribution flapping between members every 30 seconds.
	if got[0].WorkspaceID != "ws-1" || got[0].UserID != "ua" {
		t.Fatalf("ws-1 pick is not stable: %+v", got[0])
	}
	if got[1].WorkspaceID != "ws-2" || got[1].UserID != "uz" {
		t.Fatalf("ws-2 pick wrong: %+v", got[1])
	}
}

// EVERY occupied room is beatable now. Before T073 a room whose members had no
// bearer token was skipped, because the token WAS the credential; the hub
// authenticates as a service now and only needs somebody to attribute the beat
// to, and every member of a room has an id.
func TestOccupiedReportsARoomWhoseMembersHaveNoCredential(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := hub.New(hub.Options{InstanceID: "test"})
	h.Join(ctx, hub.NewClient("a", "ua", "alice", 8), "ws-1")
	got := h.Occupied()
	if len(got) != 1 || got[0].UserID != "ua" {
		t.Fatalf("want ws-1 attributed to ua, got %+v", got)
	}
}

func TestShutdownClosesEveryConnection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := hub.New(hub.Options{InstanceID: "test"})
	a := hub.NewClient("a", "ua", "alice", 8)
	b := hub.NewClient("b", "ub", "bob", 8)
	h.Join(ctx, a, "ws-1")
	h.Register(b) // connected but never joined — must still be closed

	h.Shutdown("bye")

	for name, c := range map[string]*hub.Client{"a": a, "b": b} {
		select {
		case <-c.Done():
			if code, _ := c.CloseInfo(); code != 1001 {
				t.Errorf("%s closed with %d, want 1001 going-away", name, code)
			}
		default:
			t.Errorf("%s was not closed by shutdown", name)
		}
	}
}

// Hammers the hub from many goroutines so `-race` has something to find. It
// asserts only that nothing deadlocks or races: the ORDER of anything under
// concurrent join/leave/broadcast is genuinely unspecified, and asserting one
// would be asserting a coincidence.
func TestConcurrentJoinBroadcastLeaveIsRaceFree(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := hub.New(hub.Options{InstanceID: "test", SendBuffer: 8})

	const workers = 24
	var wg sync.WaitGroup
	stop := make(chan struct{})

	// Readers that actually read, so they are not evicted.
	for i := 0; i < workers; i++ {
		c := hub.NewClient(fmt.Sprintf("c%02d", i), fmt.Sprintf("u%02d", i), "u", h.SendBuffer())
		ws := fmt.Sprintf("ws-%d", i%3)
		wg.Add(1)
		go func() {
			defer wg.Done()
			h.Join(ctx, c, ws)
			for {
				select {
				case <-stop:
					h.Unregister(ctx, c, hub.ReasonDisconnected)
					return
				case <-c.Out():
				case <-time.After(time.Millisecond):
				}
			}
		}()
	}

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for n := 0; n < 50; n++ {
				h.Broadcast(ctx, fmt.Sprintf("ws-%d", i%3), testFrame(n), "")
				h.Participants(fmt.Sprintf("ws-%d", i%3))
				h.Occupied()
				h.Stats()
			}
		}(i)
	}

	time.Sleep(75 * time.Millisecond)
	close(stop)
	wg.Wait()

	if s := h.Stats(); s.Connections != 0 {
		t.Fatalf("connections leaked: %+v", s)
	}
}
