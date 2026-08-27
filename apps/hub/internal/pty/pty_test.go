package pty

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/fs"
)

// ─── fakes ───────────────────────────────────────────────────────────────────
//
// The backend is swapped after New() rather than injected through Options,
// because a Backend field on Options would be an exported seam that exists only
// for tests. These tests are in the package, so they can reach the field.

type capture struct {
	mu     sync.Mutex
	frames []captured
}

type captured struct {
	workspaceID string
	event       string
	payload     json.RawMessage
}

func (c *capture) Broadcast(_ context.Context, workspaceID string, frame []byte, _ string) {
	var env struct {
		Event   string          `json:"event"`
		Payload json.RawMessage `json:"payload"`
	}
	if err := json.Unmarshal(frame, &env); err != nil {
		panic("frame is not an envelope: " + err.Error())
	}
	c.mu.Lock()
	c.frames = append(c.frames, captured{workspaceID, env.Event, env.Payload})
	c.mu.Unlock()
}

func (c *capture) of(event string) []captured {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []captured
	for _, f := range c.frames {
		if f.event == event {
			out = append(out, f)
		}
	}
	return out
}

func (c *capture) outputText() string {
	var b strings.Builder
	for _, f := range c.of(contract.ServerTerminalOutput) {
		var p struct {
			Data string `json:"data"`
		}
		_ = json.Unmarshal(f.payload, &p)
		b.WriteString(p.Data)
	}
	return b.String()
}

type fakeResolver struct {
	target   fs.Target
	err      error
	forgot   int
	forgotMu sync.Mutex
}

func (f *fakeResolver) Resolve(_ context.Context, _ string) (fs.Target, error) {
	return f.target, f.err
}

func (f *fakeResolver) Forget(string) {
	f.forgotMu.Lock()
	f.forgot++
	f.forgotMu.Unlock()
}

type fakeBackend struct {
	mu    sync.Mutex
	conns []*fakeConn
	specs []Spec
	err   error
}

func (b *fakeBackend) Name() string { return "fake" }

func (b *fakeBackend) Open(_ context.Context, spec Spec) (Conn, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.err != nil {
		return nil, b.err
	}
	c := &fakeConn{out: make(chan string, 64), cols: spec.Cols, rows: spec.Rows}
	b.conns = append(b.conns, c)
	b.specs = append(b.specs, spec)
	return c, nil
}

func (b *fakeBackend) last() *fakeConn {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.conns[len(b.conns)-1]
}

type fakeConn struct {
	out chan string

	mu         sync.Mutex
	written    strings.Builder
	cols, rows int
	closed     bool
	exitCode   int
	signal     string
}

func (c *fakeConn) Read() (string, error) {
	chunk, ok := <-c.out
	if !ok {
		return "", io.EOF
	}
	return chunk, nil
}

func (c *fakeConn) Write(_ context.Context, data string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.written.WriteString(data)
	return nil
}

func (c *fakeConn) Resize(_ context.Context, cols, rows int) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cols, c.rows = cols, rows
	return nil
}

func (c *fakeConn) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.closed {
		c.closed = true
		close(c.out)
	}
	return nil
}

func (c *fakeConn) Exit() (int, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.exitCode, c.signal
}

func (c *fakeConn) input() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.written.String()
}

func (c *fakeConn) size() (int, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cols, c.rows
}

func (c *fakeConn) isClosed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

func newManager(t *testing.T, flush time.Duration) (*Manager, *fakeBackend, *capture) {
	t.Helper()
	rooms := &capture{}
	back := &fakeBackend{}
	m := New(Options{
		Resolver:      &fakeResolver{target: fs.Target{WorkspaceID: "ws-1", ContainerID: "c1", IP: "10.0.0.1"}},
		Rooms:         rooms,
		FlushInterval: flush,
	})
	m.agent = back
	t.Cleanup(m.Shutdown)
	return m, back, rooms
}

func mustCreate(t *testing.T, m *Manager, req CreateRequest) Info {
	t.Helper()
	info, err := m.Create(context.Background(), req)
	if err != nil {
		t.Fatalf("Create(%s): %v", req.TerminalID, err)
	}
	return info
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

var owner = CreateRequest{
	WorkspaceID: "ws-1", TerminalID: "t1", ConnectionID: "conn-a", UserID: "u1",
	Name: "build", Cols: 120, Rows: 40,
}

// ─── ownership ───────────────────────────────────────────────────────────────

// THE RULE THE ROOM RUNS ON: everybody watches, one person types.
func TestOnlyTheOwnerMayWriteToAnUnsharedTerminal(t *testing.T) {
	t.Parallel()
	m, back, _ := newManager(t, time.Millisecond)
	mustCreate(t, m, owner)

	if err := m.Input(context.Background(), "ws-1", "t1", "conn-a", "ls\n"); err != nil {
		t.Fatalf("the owner was refused: %v", err)
	}
	err := m.Input(context.Background(), "ws-1", "t1", "conn-b", "rm -rf /\n")
	if !errors.Is(err, ErrForbidden) {
		t.Fatalf("a bystander wrote to somebody else's terminal: %v", err)
	}
	if got := back.last().input(); got != "ls\n" {
		t.Fatalf("the refused input reached the pty anyway: %q", got)
	}
}

func TestASharedTerminalAcceptsTheRoomsInput(t *testing.T) {
	t.Parallel()
	req := owner
	req.Shared = true
	m, back, _ := newManager(t, time.Millisecond)
	mustCreate(t, m, req)

	if err := m.Input(context.Background(), "ws-1", "t1", "conn-b", "echo hi\n"); err != nil {
		t.Fatalf("a shared terminal refused a room-mate: %v", err)
	}
	if got := back.last().input(); got != "echo hi\n" {
		t.Fatalf("input not delivered: %q", got)
	}
}

// Both are destructive to every observer, so `shared` does not extend to them.
func TestResizeAndKillStayWithTheOwnerEvenWhenShared(t *testing.T) {
	t.Parallel()
	req := owner
	req.Shared = true
	m, back, _ := newManager(t, time.Millisecond)
	mustCreate(t, m, req)

	if err := m.Resize(context.Background(), "ws-1", "t1", "conn-b", 200, 60); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a bystander resized a shared terminal: %v", err)
	}
	if err := m.Kill(context.Background(), "ws-1", "t1", "conn-b", "SIGHUP"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a bystander killed a shared terminal: %v", err)
	}
	if c, r := back.last().size(); c != 120 || r != 40 {
		t.Fatalf("size changed: %dx%d", c, r)
	}
	if back.last().isClosed() {
		t.Fatal("the terminal was destroyed by a bystander")
	}
}

func TestResizeReachesTheBackend(t *testing.T) {
	t.Parallel()
	m, back, _ := newManager(t, time.Millisecond)
	mustCreate(t, m, owner)

	if err := m.Resize(context.Background(), "ws-1", "t1", "conn-a", 200, 60); err != nil {
		t.Fatalf("Resize: %v", err)
	}
	if c, r := back.last().size(); c != 200 || r != 60 {
		t.Fatalf("size is %dx%d, want 200x60", c, r)
	}
}

// ─── the id and the limits ───────────────────────────────────────────────────

func TestADuplicateTerminalIdIsRefused(t *testing.T) {
	t.Parallel()
	m, _, _ := newManager(t, time.Millisecond)
	mustCreate(t, m, owner)

	if _, err := m.Create(context.Background(), owner); !errors.Is(err, ErrExists) {
		t.Fatalf("a duplicate id was accepted: %v", err)
	}
	// Scoped to the WORKSPACE: the same id in another one is a different
	// terminal, exactly as a file lock is scoped per workspace (0005's bug).
	other := owner
	other.WorkspaceID = "ws-2"
	if _, err := m.Create(context.Background(), other); err != nil {
		t.Fatalf("the same id in another workspace was refused: %v", err)
	}
}

func TestTheWorkspaceTerminalLimitIsEnforced(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	m := New(Options{
		Resolver:        &fakeResolver{target: fs.Target{ContainerID: "c1", IP: "10.0.0.1"}},
		Rooms:           rooms,
		MaxPerWorkspace: 2,
		FlushInterval:   time.Millisecond,
	})
	m.agent = &fakeBackend{}
	t.Cleanup(m.Shutdown)

	for i := 0; i < 2; i++ {
		req := owner
		req.TerminalID = string(rune('a' + i))
		mustCreate(t, m, req)
	}
	third := owner
	third.TerminalID = "z"
	if _, err := m.Create(context.Background(), third); !errors.Is(err, ErrTooMany) {
		t.Fatalf("the limit was not enforced: %v", err)
	}
}

// The same validator every file path goes through. A terminal that starts
// outside /app is a terminal in the agent's own installation.
func TestACwdOutsideTheWorkspaceRootIsRefused(t *testing.T) {
	t.Parallel()
	m, _, _ := newManager(t, time.Millisecond)

	for _, cwd := range []string{"../../etc", "/etc", "a/../../b"} {
		req := owner
		req.Cwd = cwd
		if _, err := m.Create(context.Background(), req); err == nil {
			t.Fatalf("cwd %q was accepted", cwd)
		}
	}
}

// An absolute cwd UNDER the root is accepted, because a UI may know either
// spelling and this event should not care.
func TestAnAbsoluteCwdUnderTheRootIsAccepted(t *testing.T) {
	t.Parallel()
	m, back, _ := newManager(t, time.Millisecond)

	req := owner
	req.Cwd = "/app/src"
	info := mustCreate(t, m, req)
	if info.Cwd != "/app/src" {
		t.Fatalf("cwd resolved to %q", info.Cwd)
	}
	back.mu.Lock()
	spec := back.specs[0]
	back.mu.Unlock()
	if spec.Cwd != "/app/src" {
		t.Fatalf("the backend was given %q", spec.Cwd)
	}
}

func TestAMissingTerminalIdIsRefused(t *testing.T) {
	t.Parallel()
	m, _, _ := newManager(t, time.Millisecond)
	req := owner
	req.TerminalID = ""
	if _, err := m.Create(context.Background(), req); !errors.Is(err, ErrInvalid) {
		t.Fatalf("an empty terminalId was accepted: %v", err)
	}
}

func TestAnAbsentSizeFallsBackToEightyByTwentyFour(t *testing.T) {
	t.Parallel()
	m, back, _ := newManager(t, time.Millisecond)
	req := owner
	req.Cols, req.Rows = 0, 0
	info := mustCreate(t, m, req)
	if info.Cols != DefaultCols || info.Rows != DefaultRows {
		t.Fatalf("size %dx%d, want %dx%d", info.Cols, info.Rows, DefaultCols, DefaultRows)
	}
	if c, r := back.last().size(); c != DefaultCols || r != DefaultRows {
		t.Fatalf("the backend was sized %dx%d", c, r)
	}
}

// ─── output ──────────────────────────────────────────────────────────────────

// A flood must not become a frame per chunk: internal/hub's answer to a client
// that falls behind is to disconnect it, so `yes` would evict every observer.
func TestOutputIsCoalescedUnderAFlood(t *testing.T) {
	t.Parallel()
	m, back, rooms := newManager(t, 50*time.Millisecond)
	mustCreate(t, m, owner)
	conn := back.last()

	const chunks = 300
	for i := 0; i < chunks; i++ {
		conn.out <- "y\n"
	}

	eventually(t, 2*time.Second, func() bool {
		return len(rooms.outputText()) == chunks*2
	}, "every byte to arrive")

	frames := rooms.of(contract.ServerTerminalOutput)
	if len(frames) > 10 {
		t.Fatalf("%d frames for %d chunks inside a few windows; output is not coalesced", len(frames), chunks)
	}
	// NOT ONE BYTE LOST OR REORDERED: coalescing concatenates, it does not drop.
	if got := rooms.outputText(); got != strings.Repeat("y\n", chunks) {
		t.Fatalf("output was mangled: %d bytes", len(got))
	}
	// seq is per-terminal and monotonic, so a client can detect a gap.
	for i, f := range frames {
		var p struct {
			Seq    uint64 `json:"seq"`
			Stream string `json:"stream"`
		}
		_ = json.Unmarshal(f.payload, &p)
		if p.Seq != uint64(i+1) {
			t.Fatalf("frame %d has seq %d", i, p.Seq)
		}
		if p.Stream != "stdout" {
			t.Fatalf("stream=%q; a pty has one file descriptor", p.Stream)
		}
	}
}

// A keystroke echo must not wait for a window.
func TestTheFirstOutputAfterAQuietPeriodIsNotDelayed(t *testing.T) {
	t.Parallel()
	m, back, rooms := newManager(t, 2*time.Second)
	mustCreate(t, m, owner)

	back.last().out <- "x"
	eventually(t, 500*time.Millisecond, func() bool {
		return rooms.outputText() == "x"
	}, "the first chunk to be relayed immediately")
}

// ─── the end of a terminal ───────────────────────────────────────────────────

// The contract's default: an omitted signal is the Ctrl+C the source's
// `terminal-kill` sent, and the shell survives it.
func TestKillWithNoSignalInterruptsRatherThanDestroys(t *testing.T) {
	t.Parallel()
	m, back, rooms := newManager(t, time.Millisecond)
	mustCreate(t, m, owner)

	if err := m.Kill(context.Background(), "ws-1", "t1", "conn-a", ""); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if got := back.last().input(); got != "\x03" {
		t.Fatalf("input is %q, want a Ctrl-C", got)
	}
	if back.last().isClosed() {
		t.Fatal("an omitted signal destroyed the pty")
	}
	if n := len(rooms.of(contract.ServerTerminalExit)); n != 0 {
		t.Fatalf("%d exit frames for an interrupt", n)
	}
	if m.Count() != 1 {
		t.Fatalf("the terminal is gone: %d live", m.Count())
	}
}

func TestKillWithASignalDestroysAndReportsIt(t *testing.T) {
	t.Parallel()
	m, back, rooms := newManager(t, time.Millisecond)
	mustCreate(t, m, owner)

	if err := m.Kill(context.Background(), "ws-1", "t1", "conn-a", "SIGHUP"); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	eventually(t, time.Second, func() bool {
		return len(rooms.of(contract.ServerTerminalExit)) == 1
	}, "terminal:exit")

	var p struct {
		TerminalID string  `json:"terminalId"`
		ExitCode   int     `json:"exitCode"`
		Signal     *string `json:"signal"`
	}
	_ = json.Unmarshal(rooms.of(contract.ServerTerminalExit)[0].payload, &p)
	if p.TerminalID != "t1" || p.ExitCode != -1 || p.Signal == nil || *p.Signal != "SIGHUP" {
		t.Fatalf("exit payload: %+v", p)
	}
	if !back.last().isClosed() {
		t.Fatal("the pty was not destroyed")
	}
	eventually(t, time.Second, func() bool { return m.Count() == 0 }, "the terminal to be forgotten")
}

// A shell that ends on its own reports its CODE and a null signal. The contract
// spends a whole section (§5) on exit codes being real numbers.
func TestANaturalExitReportsTheCodeAndANullSignal(t *testing.T) {
	t.Parallel()
	m, back, rooms := newManager(t, time.Millisecond)
	mustCreate(t, m, owner)

	conn := back.last()
	conn.mu.Lock()
	conn.exitCode = 7
	conn.mu.Unlock()
	conn.out <- "logout\r\n"
	_ = conn.Close()

	eventually(t, time.Second, func() bool {
		return len(rooms.of(contract.ServerTerminalExit)) == 1
	}, "terminal:exit")

	// The last output is flushed BEFORE the exit frame, so a client does not
	// lose the final line of a build to its own exit handler.
	if !strings.Contains(rooms.outputText(), "logout") {
		t.Fatalf("the final output was dropped: %q", rooms.outputText())
	}
	raw := string(rooms.of(contract.ServerTerminalExit)[0].payload)
	if !strings.Contains(raw, `"exitCode":7`) || !strings.Contains(raw, `"signal":null`) {
		t.Fatalf("exit payload: %s", raw)
	}
}

// A terminal dies with the connection that made it, and with that one only.
func TestADisconnectClosesOnlyThatConnectionsTerminals(t *testing.T) {
	t.Parallel()
	m, back, rooms := newManager(t, time.Millisecond)

	mine := owner
	mustCreate(t, m, mine)
	theirs := owner
	theirs.TerminalID = "t2"
	theirs.ConnectionID = "conn-b"
	mustCreate(t, m, theirs)

	back.mu.Lock()
	first, second := back.conns[0], back.conns[1]
	back.mu.Unlock()

	m.CloseConnection("conn-a")

	eventually(t, 2*time.Second, func() bool {
		return len(rooms.of(contract.ServerTerminalExit)) == 1
	}, "one terminal:exit")
	if m.Count() != 1 {
		t.Fatalf("%d terminals live, want 1", m.Count())
	}
	if !first.isClosed() {
		t.Fatal("the disconnecting connection's terminal survived")
	}
	if second.isClosed() {
		t.Fatal("somebody else's terminal was closed")
	}
	exits := rooms.of(contract.ServerTerminalExit)
	if len(exits) != 1 || !strings.Contains(string(exits[0].payload), `"t1"`) {
		t.Fatalf("exit frames: %+v", exits)
	}
}

func TestOperationsOnAnUnknownTerminalAreRefused(t *testing.T) {
	t.Parallel()
	m, _, _ := newManager(t, time.Millisecond)
	if err := m.Input(context.Background(), "ws-1", "nope", "conn-a", "x"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Input: %v", err)
	}
	if err := m.Resize(context.Background(), "ws-1", "nope", "conn-a", 1, 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Resize: %v", err)
	}
	if err := m.Kill(context.Background(), "ws-1", "nope", "conn-a", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Kill: %v", err)
	}
}

// ─── the fallback ────────────────────────────────────────────────────────────

// ONLY A TRANSPORT FAILURE FALLS THROUGH. An agent that answered — a 400, a
// refusal — must not be retried through docker, which would run a shell the
// agent had just declined to run.
func TestOnlyAnUnreachableAgentFallsBackToExec(t *testing.T) {
	t.Parallel()
	rooms := &capture{}
	fellBack := make(chan string, 1)
	m := New(Options{
		Resolver:      &fakeResolver{target: fs.Target{ContainerID: "c1", IP: "10.0.0.1"}},
		Rooms:         rooms,
		FlushInterval: time.Millisecond,
		OnFallback:    func(reason string) { fellBack <- reason },
	})
	t.Cleanup(m.Shutdown)

	answered := &fakeBackend{err: errors.New("agent POST /pty: http 400")}
	fallback := &fakeBackend{}
	m.agent, m.exec = answered, fallback

	if _, err := m.Create(context.Background(), owner); err == nil {
		t.Fatal("a refusal from the agent was retried through docker")
	}
	if m.UsingFallback() {
		t.Fatal("an answered request counted as a fallback")
	}

	answered.mu.Lock()
	answered.err = &unreachableError{err: errors.New("connection refused")}
	answered.mu.Unlock()

	info, err := m.Create(context.Background(), owner)
	if err != nil {
		t.Fatalf("the fallback did not run: %v", err)
	}
	if info.Source != "fake" {
		t.Fatalf("source=%q", info.Source)
	}
	select {
	case reason := <-fellBack:
		if !strings.Contains(reason, "connection refused") {
			t.Fatalf("the fallback notice does not say why: %q", reason)
		}
	case <-time.After(time.Second):
		t.Fatal("OnFallback was never called")
	}
	if !m.UsingFallback() {
		t.Fatal("UsingFallback is false after a fallback")
	}
}

// A container that could not be resolved is dropped from the cache, because the
// usual cause is that it moved and took a new address on the bridge.
func TestAFailedOpenForgetsTheResolvedContainer(t *testing.T) {
	t.Parallel()
	res := &fakeResolver{target: fs.Target{ContainerID: "c1", IP: "10.0.0.1"}}
	m := New(Options{Resolver: res, Rooms: &capture{}, FlushInterval: time.Millisecond, Source: SourceAgent})
	m.agent = &fakeBackend{err: errors.New("boom")}
	t.Cleanup(m.Shutdown)

	if _, err := m.Create(context.Background(), owner); err == nil {
		t.Fatal("Create succeeded")
	}
	res.forgotMu.Lock()
	defer res.forgotMu.Unlock()
	if res.forgot != 1 {
		t.Fatalf("Forget called %d times", res.forgot)
	}
}

func TestShutdownClosesEverything(t *testing.T) {
	t.Parallel()
	m, back, _ := newManager(t, time.Millisecond)
	mustCreate(t, m, owner)
	second := owner
	second.TerminalID = "t2"
	mustCreate(t, m, second)

	m.Shutdown()
	eventually(t, time.Second, func() bool { return m.Count() == 0 }, "every terminal to close")
	back.mu.Lock()
	defer back.mu.Unlock()
	for i, c := range back.conns {
		if !c.isClosed() {
			t.Fatalf("terminal %d survived shutdown", i)
		}
	}
}
