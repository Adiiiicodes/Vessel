package doc

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"vessel/apps/hub/internal/fs"
)

// THE STAMPEDE, AS A TEST.
//
// T116 measured `file:read` p95 at 6,796 ms with twenty-five connections
// reading the same file in the same second, against single-digit milliseconds
// for one. The cause was not the container being slow: it was twenty-five
// simultaneous `docker exec`s producing one document, twenty-four of which the
// existing "theirs wins" re-check then discarded. What follows pins the fix and
// its boundary — what is shared, what is deliberately not, and that a waiter is
// never held past its own deadline.

// gatedFiles blocks inside ReadFile until it is released, and counts calls.
type gatedFiles struct {
	content  string
	encoding string
	revision int64

	calls   atomic.Int64
	entered chan struct{} // one send per call that reached the block
	release chan struct{} // closed to let every blocked call finish
	err     error
}

func newGatedFiles(content string) *gatedFiles {
	return &gatedFiles{
		content: content, encoding: "utf8", revision: 1700000000000,
		entered: make(chan struct{}, 64),
		release: make(chan struct{}),
	}
}

func (g *gatedFiles) ReadFile(ctx context.Context, _, path string) (*fs.Content, error) {
	g.calls.Add(1)
	select {
	case g.entered <- struct{}{}:
	default:
	}
	select {
	case <-g.release:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if g.err != nil {
		return nil, g.err
	}
	return &fs.Content{
		Path: path, Content: g.content, Encoding: g.encoding,
		Size: int64(len(g.content)), MimeType: "text/plain", Revision: g.revision,
	}, nil
}

func (g *gatedFiles) OverwriteFile(context.Context, string, string, string) (int64, error) {
	return 0, nil
}

func (g *gatedFiles) WriteFile(context.Context, string, string, string, string) (*fs.WriteResult, error) {
	return nil, errors.New("not used")
}

// readers fires n concurrent Reads of one path and returns their snapshots.
func readers(t *testing.T, s *Store, n int, path string) []Snapshot {
	t.Helper()
	var (
		wg    sync.WaitGroup
		mu    sync.Mutex
		out   []Snapshot
		ready sync.WaitGroup
	)
	ready.Add(n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ready.Done()
			snap, err := s.Read(context.Background(), "ws-1", path, "conn-"+string(rune('a'+i)))
			if err != nil {
				t.Errorf("read %d: %v", i, err)
				return
			}
			mu.Lock()
			out = append(out, snap)
			mu.Unlock()
		}(i)
	}
	ready.Wait()
	// The readers are in flight; give the ones that are not the leader time to
	// reach the wait before the leader is allowed to finish. Without the pause
	// the test would still pass, it would simply be measuring less.
	time.Sleep(50 * time.Millisecond)
	wg.Wait()
	return out
}

func TestConcurrentReadsOfOneFileCostOneRead(t *testing.T) {
	const n = 25
	f := newGatedFiles("package.json\n")
	s := New(Options{Files: f})

	go func() {
		<-f.entered
		// One read has started. Everybody else must be waiting on it rather
		// than spawning their own.
		time.Sleep(80 * time.Millisecond)
		close(f.release)
	}()

	snaps := readers(t, s, n, "package.json")
	if len(snaps) != n {
		t.Fatalf("%d readers came back, want %d", len(snaps), n)
	}
	if got := f.calls.Load(); got != 1 {
		t.Fatalf("the container was read %d times, want 1", got)
	}
	for i, snap := range snaps {
		if snap.Content != "package.json\n" {
			t.Fatalf("reader %d got %q", i, snap.Content)
		}
		if snap.Revision != 1700000000000 {
			t.Fatalf("reader %d got revision %d", i, snap.Revision)
		}
		if snap.Encoding != "utf8" || snap.Size != int64(len("package.json\n")) {
			t.Fatalf("reader %d got encoding %q size %d", i, snap.Encoding, snap.Size)
		}
	}
	if s.Open() != 1 {
		t.Fatalf("%d buffers open, want 1", s.Open())
	}
}

func TestBufferedPathStillReadsTheContainerOnce(t *testing.T) {
	// The property the buffer already had must survive the coalescer: once a
	// document exists, no later read touches the container at all.
	f := newGatedFiles("hello\n")
	close(f.release)
	s := New(Options{Files: f})

	for i := 0; i < 5; i++ {
		if _, err := s.Read(context.Background(), "ws-1", "a.txt", "conn-1"); err != nil {
			t.Fatalf("read %d: %v", i, err)
		}
	}
	if got := f.calls.Load(); got != 1 {
		t.Fatalf("the container was read %d times, want 1", got)
	}
}

func TestNonTextReadsAreNotShared(t *testing.T) {
	// A file that cannot become a buffer has no authority to be shared FROM:
	// handing a waiter the bytes of a read that finished before it asked would
	// be a cache, and this is not one. Each caller reads for itself.
	const n = 4
	f := newGatedFiles("iVBORw0KGgo=")
	f.encoding = "base64"
	close(f.release)
	s := New(Options{Files: f})

	snaps := readers(t, s, n, "logo.png")
	if len(snaps) != n {
		t.Fatalf("%d readers came back, want %d", len(snaps), n)
	}
	if got := f.calls.Load(); got != n {
		t.Fatalf("the container was read %d times, want %d — a binary read must "+
			"not be answered from somebody else's completed one", got, n)
	}
	if s.Open() != 0 {
		t.Fatalf("%d buffers open for a binary file, want 0", s.Open())
	}
}

func TestAWaiterIsNotHeldPastItsOwnDeadline(t *testing.T) {
	f := newGatedFiles("slow\n")
	s := New(Options{Files: f})

	leaderDone := make(chan struct{})
	go func() {
		defer close(leaderDone)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = s.Read(ctx, "ws-1", "a.txt", "leader")
	}()
	<-f.entered

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := s.Read(ctx, "ws-1", "a.txt", "waiter")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want context.DeadlineExceeded", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("the waiter was held for %s", elapsed)
	}
	close(f.release)
	<-leaderDone
}

func TestAFailedReadIsNotSharedWithWaiters(t *testing.T) {
	// A waiter must not inherit somebody else's failure: it goes round again
	// and reads for itself, which is what it would have done without the
	// coalescer.
	f := newGatedFiles("recovered\n")
	f.err = errors.New("docker exec: no such container")
	s := New(Options{Files: f})

	go func() {
		<-f.entered
		time.Sleep(50 * time.Millisecond)
		close(f.release)
	}()

	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, errs[i] = s.Read(context.Background(), "ws-1", "a.txt", "conn")
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		if err == nil {
			t.Fatalf("reader %d succeeded against a failing container", i)
		}
	}
	if got := f.calls.Load(); got < 2 {
		t.Fatalf("the container was read %d times; a waiter must retry rather "+
			"than repeat the leader's error", got)
	}
}
