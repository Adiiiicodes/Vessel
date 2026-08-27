package heartbeat_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/heartbeat"
	"vessel/apps/hub/internal/hub"
)

type recorded struct {
	path string
	auth string
}

type recorder struct {
	mu     sync.Mutex
	hits   []recorded
	status int
}

func (r *recorder) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	r.mu.Lock()
	r.hits = append(r.hits, recorded{path: req.URL.Path, auth: req.Header.Get("authorization")})
	status := r.status
	r.mu.Unlock()
	if status == 0 {
		status = http.StatusNoContent
	}
	w.WriteHeader(status)
}

func (r *recorder) snapshot() []recorded {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]recorded(nil), r.hits...)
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

// The credential is the CONNECTED USER'S. The endpoint is membership-checked per
// user precisely so an unchecked heartbeat cannot be used to hold somebody
// else's container awake, and the hub has no service credential of its own yet —
// so this test pins the fact that the bearer on the wire is the client's.
func TestBeatUsesTheConnectedUsersBearerToken(t *testing.T) {
	t.Parallel()
	rec := &recorder{}
	srv := httptest.NewServer(rec)
	defer srv.Close()

	d := heartbeat.New(heartbeat.Driver{BaseURL: srv.URL, Hub: hub.New(hub.Options{})})
	d.Beat(context.Background(), "6f1d8e2c-0000-4000-8000-000000000001", "the-users-token")

	hits := rec.snapshot()
	if len(hits) != 1 {
		t.Fatalf("want one call, got %d", len(hits))
	}
	if hits[0].path != "/workspaces/6f1d8e2c-0000-4000-8000-000000000001/heartbeat" {
		t.Fatalf("path %q", hits[0].path)
	}
	if hits[0].auth != "Bearer the-users-token" {
		t.Fatalf("authorization %q", hits[0].auth)
	}
}

func TestBeatIsANoOpWithoutACredential(t *testing.T) {
	t.Parallel()
	rec := &recorder{}
	srv := httptest.NewServer(rec)
	defer srv.Close()

	d := heartbeat.New(heartbeat.Driver{BaseURL: srv.URL, Hub: hub.New(hub.Options{})})
	d.Beat(context.Background(), "ws-1", "")
	if n := len(rec.snapshot()); n != 0 {
		t.Fatalf("beat with no token made %d calls", n)
	}
}

// A rejected heartbeat is logged and swallowed. The cost of a missed one is a
// fraction of an idle window; the cost of propagating it would be tearing down a
// working socket because a bookkeeping call did not land.
func TestBeatSwallowsRejections(t *testing.T) {
	t.Parallel()
	for _, status := range []int{http.StatusNotFound, http.StatusUnauthorized, http.StatusInternalServerError} {
		rec := &recorder{status: status}
		srv := httptest.NewServer(rec)
		d := heartbeat.New(heartbeat.Driver{BaseURL: srv.URL, Hub: hub.New(hub.Options{})})
		d.Beat(context.Background(), "ws-1", "tok") // must not panic
		srv.Close()
	}
}

// One beat per OCCUPIED room per tick, and the session rows re-stamped on the
// same tick — without which `last_seen_at` never moves and the staleness sweep
// would delete rows for connections that are very much alive.
func TestTickBeatsEveryOccupiedRoomAndTouchesSessions(t *testing.T) {
	t.Parallel()
	rec := &recorder{}
	srv := httptest.NewServer(rec)
	defer srv.Close()

	h := hub.New(hub.Options{InstanceID: "test"})
	ctx := context.Background()
	h.Join(ctx, hub.NewClient("c1", "u1", "alice", "tok-a", 8), "ws-a")
	h.Join(ctx, hub.NewClient("c2", "u2", "bob", "tok-b", 8), "ws-a")
	h.Join(ctx, hub.NewClient("c3", "u3", "carol", "tok-c", 8), "ws-b")

	touches := &touchCounter{}
	d := heartbeat.New(heartbeat.Driver{
		BaseURL:  srv.URL,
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
		if len(rec.snapshot()) >= 2 && touches.count() >= 1 {
			break
		}
		select {
		case <-deadline:
			cancel()
			<-done
			t.Fatalf("driver never beat: %d calls, %d touches", len(rec.snapshot()), touches.count())
		case <-time.After(5 * time.Millisecond):
		}
	}
	cancel()
	<-done

	// TWO rooms, not three clients: a room is beaten once regardless of how many
	// people are in it. The API throttles the write anyway, but sending N
	// requests for one workspace would be a self-inflicted herd.
	seen := map[string]int{}
	for _, hit := range rec.snapshot() {
		seen[hit.path]++
	}
	if seen["/workspaces/ws-a/heartbeat"] == 0 || seen["/workspaces/ws-b/heartbeat"] == 0 {
		t.Fatalf("not every occupied room was beaten: %+v", seen)
	}
	if len(seen) != 2 {
		t.Fatalf("unexpected paths: %+v", seen)
	}
}
