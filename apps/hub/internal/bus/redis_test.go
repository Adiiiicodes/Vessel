package bus_test

import (
	"context"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"vessel/apps/hub/internal/bus"
	"vessel/apps/hub/internal/hub"
)

// Against a REAL Redis, because the only thing worth checking here is the part a
// fake cannot have: that a publish from one hub reaches a subscription opened by
// another, on the channel name both of them derive independently. Skipped when
// REDIS_URL is unset.
func clientForTest(t *testing.T) redis.UniversalClient {
	t.Helper()
	url := os.Getenv("REDIS_URL")
	if url == "" {
		t.Skip("REDIS_URL not set; skipping the live fan-out checks")
	}
	opts, err := redis.ParseURL(url)
	if err != nil {
		t.Fatalf("REDIS_URL: %v", err)
	}
	c := redis.NewClient(opts)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := c.Ping(ctx).Err(); err != nil {
		t.Skipf("redis at %s unreachable: %v", url, err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func TestChannelName(t *testing.T) {
	t.Parallel()
	// Namespaced under `hub:` so it cannot collide with the auth service's
	// `revoked:*` keys or the API's `preview:*` keys in the SHARED Redis.
	if got := bus.Channel("ws-1"); got != "hub:room:ws-1" {
		t.Fatalf("got %q", got)
	}
}

func TestPublishReachesASubscriberOnAnotherReplica(t *testing.T) {
	c := clientForTest(t)
	ctx := context.Background()
	ws := "bustest-" + strconv.FormatInt(time.Now().UnixNano(), 10)

	// Two Bus values standing in for two hub processes on one Redis.
	replicaA := bus.New(c, nil)
	replicaB := bus.New(c, nil)

	got := make(chan hub.BusMessage, 4)
	stop, err := replicaB.Subscribe(ctx, ws, func(m hub.BusMessage) { got <- m })
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}

	frame := hub.MustFrame("cursor:update", map[string]any{"path": "a.ts"})
	if err := replicaA.Publish(ctx, ws, hub.BusMessage{Origin: "replica-a", Frame: frame}); err != nil {
		t.Fatalf("publish: %v", err)
	}

	select {
	case m := <-got:
		if m.Origin != "replica-a" {
			t.Fatalf("origin %q — without it, a second replica double-delivers", m.Origin)
		}
		if string(m.Frame) != string(frame) {
			t.Fatalf("frame was mangled in transit:\n got %s\nwant %s", m.Frame, frame)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("nothing arrived: the fan-out seam does not carry messages")
	}

	// Stopping actually stops: a publish after it must not be delivered, or a
	// hub with 10,000 idle workspaces would hold 10,000 live subscriptions.
	stop()
	stop() // idempotent
	_ = replicaA.Publish(ctx, ws, hub.BusMessage{Origin: "replica-a", Frame: frame})
	select {
	case m := <-got:
		t.Fatalf("a message arrived after unsubscribe: %+v", m)
	case <-time.After(300 * time.Millisecond):
	}
}
