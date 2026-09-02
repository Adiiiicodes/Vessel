package fs

import (
	"context"
	"sync"
)

// gate is a counting semaphore PER KEY — here, per workspace.
//
// WHY NOT ONE SEMAPHORE FOR THE PROCESS. Each workspace is its own container
// with its own half-core; a hub-wide bound would make two unrelated workspaces
// queue behind each other and invent a bottleneck the machine does not have.
// The unit of contention is the container, so the unit of the bound is too.
//
// WHY NOT A PLAIN `map[string]chan struct{}` LEFT TO GROW. The hub is long
// lived and workspaces come and go, so a semaphore that is never removed is a
// slow leak of one channel per workspace this process has ever served. Entries
// are reference counted and the last releaser deletes them, which costs one map
// operation on a path that is already about to spawn a process.
//
// A limit of zero or less is no bound at all: acquire returns immediately. That
// exists so a before/after measurement can be taken from one binary.
type gate struct {
	limit int

	mu    sync.Mutex
	slots map[string]*gateSlot
}

type gateSlot struct {
	// ch is the semaphore: `limit` buffered slots, one held per in-flight call.
	ch chan struct{}
	// refs counts everybody holding OR waiting for this slot, so it is removed
	// only when the workspace is genuinely idle. Counting only the holders would
	// delete a slot out from under the callers still queued on it, and they
	// would then create a second one and run unbounded.
	refs int
}

func newGate(limit int) *gate {
	return &gate{limit: limit, slots: map[string]*gateSlot{}}
}

// acquire blocks until a slot for key is free, and returns the release.
//
// It respects the caller's context: a read whose deadline expires while it is
// queued fails as a read whose deadline expired, not as one that eventually
// happened. The returned release is safe to call exactly once and is a no-op
// when the gate is unbounded.
func (g *gate) acquire(ctx context.Context, key string) (func(), error) {
	if g == nil || g.limit <= 0 {
		return func() {}, nil
	}

	g.mu.Lock()
	s, ok := g.slots[key]
	if !ok {
		s = &gateSlot{ch: make(chan struct{}, g.limit)}
		g.slots[key] = s
	}
	s.refs++
	g.mu.Unlock()

	// drop undoes the reference, and deletes the slot when this was the last
	// caller interested in the key.
	drop := func() {
		g.mu.Lock()
		s.refs--
		if s.refs == 0 && g.slots[key] == s {
			delete(g.slots, key)
		}
		g.mu.Unlock()
	}

	select {
	case s.ch <- struct{}{}:
		var once sync.Once
		return func() {
			once.Do(func() {
				<-s.ch
				drop()
			})
		}, nil
	case <-ctx.Done():
		drop()
		return nil, ctx.Err()
	}
}

// held reports how many slots for key are taken. Tests only.
func (g *gate) held(key string) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	s, ok := g.slots[key]
	if !ok {
		return 0
	}
	return len(s.ch)
}

// tracked reports how many keys the gate is holding state for. Tests only —
// it is what makes "the map does not grow forever" an assertion rather than a
// claim in a comment.
func (g *gate) tracked() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.slots)
}
