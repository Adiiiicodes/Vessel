package heartbeat_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/engine"
	"vessel/apps/hub/internal/heartbeat"
	"vessel/apps/hub/internal/hub"
)

type beat struct {
	workspaceID string
	actor       string
}

type fakeEngine struct {
	mu   sync.Mutex
	hits []beat
	err  error
}

func (f *fakeEngine) Heartbeat(_ context.Context, workspaceID, actingUserID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hits = append(f.hits, beat{workspaceID: workspaceID, actor: actingUserID})
	return f.err
}

func (f *fakeEngine) snapshot() []beat {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]beat(nil), f.hits...)
}

type touchCounter struct {
	mu sync.Mutex
	n  int
}

func (t *touchCounter) TouchSessions(context.Context, string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.n++
	return nil
}

func (t *touchCounter) count() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.n
}

// THE CUT-OVER, PINNED. T067 beat the public route with a connected user's
// BEARER TOKEN; there is no token on this path at all. What crosses the seam is
// the workspace and the id of the user whose authority is being spent, and the
// service credential rides in internal/engine's header — so this test asserts
// the actor is a USER ID and nothing resembling a credential is passed.
func TestBeatNamesTheConnectedUserAsTheActor(t *testing.T) {
	t.Parallel()
	eng := &fakeEngine{}
	d := heartbeat.New(heartbeat.Driver{Engine: eng, Hub: hub.New(hub.Options{})})
	d.Beat(context.Background(), "6f1d8e2c-0000-4000-8000-000000000001", "user-42")

	hits := eng.snapshot()
	if len(hits) != 1 {
		t.Fatalf("want one call, got %d", len(hits))
	}
	if hits[0].workspaceID != "6f1d8e2c-0000-4000-8000-000000000001" {
		t.Fatalf("workspace %q", hits[0].workspaceID)
	}
	if hits[0].actor != "user-42" {
		t.Fatalf("actor %q", hits[0].actor)
	}
}

// A room with nobody to attribute the beat to is not beaten. The route
// membership-checks the actor precisely so an unattributed heartbeat cannot hold
// somebody else's container awake, so a beat naming nobody is one the API would
// refuse anyway — and sending it would put a 400 in its log every 30 seconds.
func TestBeatIsANoOpWithoutAnActor(t *testing.T) {
	t.Parallel()
	eng := &fakeEngine{}
	d := heartbeat.New(heartbeat.Driver{Engine: eng, Hub: hub.New(hub.Options{})})
	d.Beat(context.Background(), "ws-1", "")
	if n := len(eng.snapshot()); n != 0 {
		t.Fatalf("beat with no actor made %d calls", n)
	}
}

// A rejected heartbeat is logged and swallowed. The cost of a missed one is a
// fraction of an idle window; the cost of propagating it would be tearing down a
// working socket because a bookkeeping call did not land.
func TestBeatSwallowsRejections(t *testing.T) {
	t.Parallel()
	for _, err := range []error{
		engine.ErrNotFound,
		engine.ErrUnauthorized,
		engine.ErrNotConfigured,
		engine.ErrUnreachable,
		errors.New("something else entirely"),
	} {
		eng := &fakeEngine{err: err}
		d := heartbeat.New(heartbeat.Driver{Engine: eng, Hub: hub.New(hub.Options{})})
		d.Beat(context.Background(), "ws-1", "user-1") // must not panic
		if n := len(eng.snapshot()); n != 1 {
			t.Fatalf("%v: want the call to have been made, got %d", err, n)
		}
	}
}

// One beat per OCCUPIED room per tick, and the session rows re-stamped on the
// same tick — without which `last_seen_at` never moves and the staleness sweep
// would delete rows for connections that are very much alive.
func TestTickBeatsEveryOccupiedRoomAndTouchesSessions(t *testing.T) {
	t.Parallel()
	eng := &fakeEngine{}

	h := hub.New(hub.Options{InstanceID: "test"})
	ctx := context.Background()
	h.Join(ctx, hub.NewClient("c1", "u1", "alice", 8), "ws-a")
	h.Join(ctx, hub.NewClient("c2", "u2", "bob", 8), "ws-a")
	h.Join(ctx, hub.NewClient("c3", "u3", "carol", 8), "ws-b")

	touches := &touchCounter{}
	d := heartbeat.New(heartbeat.Driver{
		Engine:   eng,
		Hub:      h,
		Sessions: touches,
		Instance: "test",
		Interval: 20 * time.Millisecond,
	})

	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { d.Run(runCtx); close(done) }()

	deadline := time.After(3 * time.Second)
	for {
		if len(eng.snapshot()) >= 2 && touches.count() >= 1 {
			break
		}
		select {
		case <-deadline:
			cancel()
			<-done
			t.Fatalf("driver never beat: %d calls, %d touches", len(eng.snapshot()), touches.count())
		case <-time.After(5 * time.Millisecond):
		}
	}
	cancel()
	<-done

	// TWO rooms, not three clients: a room is beaten once regardless of how many
	// people are in it. The API throttles the write anyway, but sending N
	// requests for one workspace would be a self-inflicted herd.
	seen := map[string]string{}
	for _, hit := range eng.snapshot() {
		seen[hit.workspaceID] = hit.actor
	}
	if len(seen) != 2 {
		t.Fatalf("unexpected rooms beaten: %+v", seen)
	}
	// The stable pick is the lowest connection id, so ws-a is always attributed
	// to c1's user and never flaps between members every 30 seconds.
	if seen["ws-a"] != "u1" || seen["ws-b"] != "u3" {
		t.Fatalf("attribution is not the stable pick: %+v", seen)
	}
}
