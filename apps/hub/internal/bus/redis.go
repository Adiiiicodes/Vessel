// Package bus is the cross-replica fan-out, over Redis pub/sub.
//
// ONE REPLICA RUNS TODAY. This exists anyway, and it is wired up rather than
// stubbed, because the alternative — adding it when a second replica is needed —
// means discovering the double-delivery bug (a frame arriving once directly and
// once through Redis) in production, under load, where it looks like duplicated
// keystrokes rather than a transport fault. A seam that has never carried a
// message is a seam that does not work; this one carries every broadcast the hub
// makes, so the day a second replica appears the only new thing is the second
// replica.
//
// PUB/SUB, NOT STREAMS, DELIBERATELY. Redis pub/sub is at-most-once and drops
// messages for a disconnected subscriber, which is the right guarantee here:
// these frames are ephemeral collaboration state (a cursor position, a presence
// entry) whose value expires in milliseconds. A client that missed frames
// resyncs by rejoining. Paying for a persistent log to replay a stale cursor
// position would be the wrong trade.
package bus

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sync"

	"github.com/redis/go-redis/v9"

	"vessel/apps/hub/internal/hub"
)

// Channel is the pub/sub channel for one workspace's broadcasts.
//
// Namespaced under `hub:` so it cannot collide with the auth service's
// `revoked:*` keys or the API's `preview:*` keys in the SHARED Redis this
// deployment runs.
func Channel(workspaceID string) string { return "hub:room:" + workspaceID }

// Bus implements hub.Bus.
type Bus struct {
	client redis.UniversalClient
	log    *slog.Logger
}

var _ hub.Bus = (*Bus)(nil)

// New wraps a Redis client.
func New(c redis.UniversalClient, log *slog.Logger) *Bus {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &Bus{client: c, log: log}
}

// Publish sends one broadcast to every other replica.
func (b *Bus) Publish(ctx context.Context, workspaceID string, m hub.BusMessage) error {
	payload, err := json.Marshal(m)
	if err != nil {
		return fmt.Errorf("encode bus message: %w", err)
	}
	return b.client.Publish(ctx, Channel(workspaceID), payload).Err()
}

// Subscribe starts delivering this workspace's broadcasts to `deliver`, and
// returns the func that stops it.
//
// It waits for Redis to CONFIRM the subscription before returning. go-redis
// subscribes lazily otherwise, and a Subscribe that returns before the server
// has registered it silently drops everything published in the window — a race
// that only bites when two clients join a room at the same instant, which is
// exactly when it matters.
func (b *Bus) Subscribe(ctx context.Context, workspaceID string, deliver func(hub.BusMessage)) (func(), error) {
	ch := Channel(workspaceID)
	sub := b.client.Subscribe(ctx, ch)
	if _, err := sub.Receive(ctx); err != nil {
		_ = sub.Close()
		return nil, fmt.Errorf("subscribe %s: %w", ch, err)
	}

	// Cancellation is owned by this function, not by the caller's ctx: the hub
	// unsubscribes when a room empties, which is a lifecycle event of its own and
	// unrelated to whatever request context happened to create the room.
	subCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	var once sync.Once
	done := make(chan struct{})

	go func() {
		defer close(done)
		msgs := sub.Channel()
		for {
			select {
			case <-subCtx.Done():
				return
			case msg, ok := <-msgs:
				if !ok {
					return
				}
				var m hub.BusMessage
				if err := json.Unmarshal([]byte(msg.Payload), &m); err != nil {
					// A malformed message on a shared channel is somebody else's
					// bug or somebody's probe. Drop it and say so; never let it
					// reach the fan-out, which would forward unvalidated bytes to
					// every browser in the room.
					b.log.Warn("dropping malformed bus message", "err", err, "channel", ch)
					continue
				}
				deliver(m)
			}
		}
	}()

	return func() {
		once.Do(func() {
			cancel()
			_ = sub.Close()
			<-done
		})
	}, nil
}
