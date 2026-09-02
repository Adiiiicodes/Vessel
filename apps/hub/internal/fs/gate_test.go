package fs

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestGateBoundsConcurrencyPerKey(t *testing.T) {
	const limit = 4
	g := newGate(limit)

	var (
		live int64
		peak int64
		wg   sync.WaitGroup
	)
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			release, err := g.acquire(context.Background(), "ws-1")
			if err != nil {
				t.Errorf("acquire: %v", err)
				return
			}
			defer release()
			n := atomic.AddInt64(&live, 1)
			for {
				p := atomic.LoadInt64(&peak)
				if n <= p || atomic.CompareAndSwapInt64(&peak, p, n) {
					break
				}
			}
			time.Sleep(time.Millisecond)
			atomic.AddInt64(&live, -1)
		}()
	}
	wg.Wait()

	if peak > limit {
		t.Fatalf("peak concurrency = %d, want at most %d", peak, limit)
	}
	if peak < limit {
		t.Fatalf("peak concurrency = %d; the gate is serialising more than it should", peak)
	}
	if n := g.tracked(); n != 0 {
		t.Fatalf("gate is still tracking %d keys after everybody released", n)
	}
}

func TestGateIsPerWorkspace(t *testing.T) {
	// TWO CONTAINERS ARE TWO HALF-CORES. A workspace at its limit must not hold
	// up a read in a different one.
	g := newGate(1)
	release, err := g.acquire(context.Background(), "ws-1")
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	defer release()

	done := make(chan struct{})
	go func() {
		r2, err := g.acquire(context.Background(), "ws-2")
		if err == nil {
			r2()
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("a read in ws-2 queued behind one in ws-1")
	}
}

func TestGateRespectsTheCallersDeadline(t *testing.T) {
	g := newGate(1)
	release, err := g.acquire(context.Background(), "ws-1")
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := g.acquire(ctx, "ws-1"); err != context.DeadlineExceeded {
		t.Fatalf("err = %v, want context.DeadlineExceeded", err)
	}
	// A caller that gave up must not have left its reference behind.
	release()
	if n := g.tracked(); n != 0 {
		t.Fatalf("gate is still tracking %d keys", n)
	}
}

func TestGateUnboundedWhenLimitIsNotPositive(t *testing.T) {
	g := newGate(-1)
	for i := 0; i < 3; i++ {
		if _, err := g.acquire(context.Background(), "ws-1"); err != nil {
			t.Fatalf("acquire %d: %v", i, err)
		}
	}
	if n := g.tracked(); n != 0 {
		t.Fatalf("an unbounded gate allocated state for %d keys", n)
	}
}

func TestServiceDefaultsToTheReadBound(t *testing.T) {
	s := New(Options{})
	if s.opt.ReadConcurrency != DefaultReadConcurrency {
		t.Fatalf("ReadConcurrency = %d, want %d", s.opt.ReadConcurrency, DefaultReadConcurrency)
	}
	if s.readGate == nil {
		t.Fatal("no read gate was built")
	}
	if s.readGate.held("ws-1") != 0 {
		t.Fatal("a fresh gate is holding slots")
	}
}
