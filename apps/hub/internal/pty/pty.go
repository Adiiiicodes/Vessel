// Package pty runs interactive shells inside a workspace's sandbox container
// and relays them over the socket.
//
// TWO WAYS IN, AND THE FIRST ONE IS REAL. The container runs the agent
// (packages/astra) on :8000, which has a PTY surface —
// `POST /pty` spawns one, `PUT /pty/{id}` resizes it, `DELETE /pty/{id}` kills
// it, and `GET /pty/{id}/connect` upgrades to a WebSocket carrying its bytes
// (packages/astra/src/server/vessel-workspace-routes.ts, over src/pty, built
// for this package when the agent was replaced). That is the path this
// package takes, because the alternative — `docker exec` from the host — needs
// the docker socket, costs a process per terminal, and puts the hub's own
// filesystem one typo away from a terminal that was supposed to be inside a
// container. The exec path exists anyway, as the FALLBACK for an agent that is
// unreachable, and is the same shape as internal/fs's: only a transport failure
// falls through, never an answer.
//
// THE AGENT'S WIRE PROTOCOL, which is the previous agent's, reproduced so that
// this package did not have to change
// (packages/astra/src/server/vessel-workspace-routes.ts):
//
//	server → client   TEXT frames are raw terminal output, UTF-8.
//	                  ONE BINARY frame, `0x00` followed by JSON `{"cursor":N}`,
//	                  is a control frame marking the end of the replay buffer.
//	                  It is NOT output and must never be relayed as such.
//	client → server   TEXT (or binary) frames are raw input, verbatim. There is
//	                  no framing, no escaping, and no resize message: a resize is
//	                  an HTTP PUT, out of band.
//	`?cursor=-1`      tail from the current end. Omitted, the agent replays its
//	                  whole retained buffer (up to 2 MiB) on connect.
//
// THE EXIT CODE COMES FROM THE EVENT STREAM, and it has to. The agent's PTY
// routes carry no exit code — there is no `GET /pty/{id}`, and the `Info` the
// other routes return has a status and nothing more — so a terminal that ends
// closes its WebSocket with a normal 1000 and tells the hub nothing else. `GET /event` publishes `pty.exited {id, exitCode}`; one SSE
// subscription per container, ref-counted across that container's terminals, is
// what makes `terminal:exit.exitCode` a real number instead of a placeholder.
// socket-contract.md §5 is explicit that an absent or wrong exit code is the
// drift this contract exists to fix, so a placeholder was not an option.
//
// OUTPUT IS COALESCED, INPUT IS NOT. `top`, a build, or `yes` produce output
// faster than any socket should carry frames, and internal/hub's answer to a
// client that falls behind is to disconnect it (close 4429) — so a terminal
// running `yes` would evict every observer in the room. Chunks are therefore
// batched into at most one frame per FlushInterval per terminal, with the FIRST
// chunk after a quiet period sent immediately so a keystroke echo pays nothing.
// Input is relayed byte for byte the instant it arrives: it is a human at a
// keyboard, the volume is trivial, and coalescing it would turn Ctrl-C into
// something that arrives after the thing it was meant to interrupt.
//
// WHO MAY WRITE. A terminal belongs to the CONNECTION that created it. The room
// SEES its output — that is the point of putting terminals on the workspace
// socket rather than on a private one — but only the owner may type into it,
// unless it was created with `shared: true`. Resize and kill are the owner's
// alone even when shared, because both are destructive to everybody watching: a
// resize garbles a full-screen program for every observer, and there is no
// reading of "shared" under which a bystander gets to kill your build.
package pty

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"

	"vessel/apps/hub/internal/fs"
)

// Defaults.
const (
	// DefaultMaxPerWorkspace bounds terminals per workspace. Each one is a shell
	// process in the container plus a WebSocket out of the hub; a client that
	// loops `terminal:create` should hit a number rather than the container's
	// process limit.
	DefaultMaxPerWorkspace = 8

	// DefaultFlushInterval is the output coalescing window. 10 ms — 100
	// frames/second per terminal at worst — is under the ~16 ms a browser needs
	// to paint one, so xterm.js cannot tell it from unbatched output, while a
	// flood is bounded.
	DefaultFlushInterval = 10 * time.Millisecond

	// DefaultMaxChunkBytes forces a flush before the window expires. 32 KiB
	// keeps one frame comfortably under internal/ws's 1 MiB limit even after
	// JSON escaping of a screen full of escape sequences.
	DefaultMaxChunkBytes = 32 << 10

	// DefaultCols / DefaultRows are the size a client that names none gets. The
	// classic terminal, and the size every full-screen program renders at when
	// nothing tells it otherwise — which is exactly what v1's tty-less
	// exec left every one of them at, permanently.
	DefaultCols = 80
	DefaultRows = 24

	// maxTerminalIDLength bounds the client-chosen id. It is a map key and it
	// goes back on the wire, so it is bounded like any other client string.
	maxTerminalIDLength = 64
	maxNameLength       = 128
	maxDimension        = 2000
	// maxInputBytes bounds one `terminal:input`. A keystroke is one byte and a
	// paste is a few thousand; a megabyte is not typing.
	maxInputBytes = 64 << 10
)

// Refusals. internal/ws maps these onto the contract's error codes.
var (
	// ErrNotFound — no such terminal in this workspace.
	ErrNotFound = errors.New("pty: no such terminal")
	// ErrExists — the client chose a terminalId that is already live here.
	ErrExists = errors.New("pty: a terminal with that id already exists")
	// ErrForbidden — the caller is in the room but does not own this terminal.
	ErrForbidden = errors.New("pty: only the terminal's owner may do that")
	// ErrTooMany — the workspace is at its terminal limit.
	ErrTooMany = errors.New("pty: too many terminals in this workspace")
	// ErrInvalid — a payload the hub will not act on.
	ErrInvalid = errors.New("pty: invalid terminal request")
)

// Broadcaster is internal/hub's room fan-out. *hub.Hub satisfies it.
type Broadcaster interface {
	Broadcast(ctx context.Context, workspaceID string, frame []byte, exceptConnID string)
}

// Resolver turns a workspace id into a container. *fs.Resolver satisfies it,
// and reusing it is the point: the address on the sandbox bridge, its cache and
// its Redis→Postgres→`docker inspect` order are one problem, solved once.
type Resolver interface {
	Resolve(ctx context.Context, workspaceID string) (fs.Target, error)
	Forget(workspaceID string)
}

// Source selects a transport, mirroring HUB_FS_*_SOURCE.
const (
	SourceAuto  = "auto"  // agent, falling back to docker exec
	SourceAgent = "agent" // agent only; a failure is a failure
	SourceExec  = "exec"  // docker exec only
)

// Spec is one pty to open, as a backend needs it.
type Spec struct {
	Target     fs.Target
	Cwd        string
	Shell      string
	Title      string
	Cols, Rows int
	User       string
}

// Conn is one live pseudo-terminal, whichever transport produced it.
type Conn interface {
	// Read blocks for the next chunk of output and returns io.EOF when the pty
	// is gone.
	Read() (string, error)
	// Write sends input verbatim.
	Write(ctx context.Context, data string) error
	// Resize changes the window size.
	Resize(ctx context.Context, cols, rows int) error
	// Close destroys the pty. Idempotent.
	Close() error
	// Exit is how the pty ended, once Read has returned io.EOF. A code of -1
	// with an empty signal means this transport could not find out.
	Exit() (code int, signal string)
}

// Backend opens a pty.
type Backend interface {
	Open(ctx context.Context, spec Spec) (Conn, error)
	Name() string
}

// Options configures a Manager.
type Options struct {
	Resolver Resolver
	Rooms    Broadcaster
	Log      *slog.Logger

	AgentPort    int
	AgentTimeout time.Duration
	DockerBin    string
	// User is the uid to run the shell as. `vessel` (1100) owns /app; a root
	// shell leaves root-owned files in the user's project.
	User string

	Source          string
	MaxPerWorkspace int
	FlushInterval   time.Duration
	MaxChunkBytes   int

	// OnFallback is called the FIRST time the exec fallback is taken. main uses
	// it to write the note .agent/memory.md asks for, because "the fallback is
	// active" is an operational fact about a deployment and not a log line to be
	// found later.
	OnFallback func(reason string)
}

// Manager owns every live terminal on this hub.
type Manager struct {
	opt    Options
	agent  Backend
	exec   Backend
	log    *slog.Logger
	source string

	mu       sync.Mutex
	sessions map[string]*Session // workspaceID \x00 terminalID
	byConn   map[string][]string // owning connectionId → keys
	perWS    map[string]int

	fellBack bool
}

// New builds a Manager.
func New(o Options) *Manager {
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	if o.AgentPort == 0 {
		o.AgentPort = 8000
	}
	if o.AgentTimeout <= 0 {
		o.AgentTimeout = 5 * time.Second
	}
	if o.DockerBin == "" {
		o.DockerBin = "docker"
	}
	if o.User == "" {
		o.User = "vessel"
	}
	if o.MaxPerWorkspace <= 0 {
		o.MaxPerWorkspace = DefaultMaxPerWorkspace
	}
	if o.FlushInterval <= 0 {
		o.FlushInterval = DefaultFlushInterval
	}
	if o.MaxChunkBytes <= 0 {
		o.MaxChunkBytes = DefaultMaxChunkBytes
	}
	source := o.Source
	if source == "" {
		source = SourceAuto
	}
	return &Manager{
		opt:      o,
		agent:    newAgentBackend(o.AgentPort, o.AgentTimeout, o.Log),
		exec:     newExecBackend(o.DockerBin, o.Log),
		log:      o.Log,
		source:   source,
		sessions: map[string]*Session{},
		byConn:   map[string][]string{},
		perWS:    map[string]int{},
	}
}

// Source is the configured transport preference, for logging at boot.
func (m *Manager) Source() string { return m.source }

// CreateRequest is `terminal:create`, validated.
type CreateRequest struct {
	WorkspaceID  string
	TerminalID   string
	ConnectionID string
	UserID       string
	Name         string
	Shared       bool
	Cwd          string
	Shell        string
	Cols, Rows   int
}

// Info is what `terminal:created` reports.
type Info struct {
	TerminalID string
	Name       string
	Shared     bool
	Cwd        string
	Cols, Rows int
	// Source is "agent" or "exec". Not on the wire; logged, because which
	// transport served a terminal is the first question when one misbehaves.
	Source string
}

// Session is one live terminal.
type Session struct {
	m *Manager

	key         string
	workspaceID string
	terminalID  string
	name        string
	shared      bool
	ownerConn   string
	ownerUser   string
	cwd         string
	source      string

	conn Conn

	mu         sync.Mutex
	cols, rows int
	closing    bool
	// killSignal is set when the hub destroyed the pty rather than the pty
	// ending on its own, and becomes `terminal:exit.signal`.
	killSignal string

	out  chan string
	seq  uint64
	done chan struct{}
}

// Create opens a terminal.
func (m *Manager) Create(ctx context.Context, req CreateRequest) (Info, error) {
	if err := validateCreate(&req); err != nil {
		return Info{}, err
	}

	key := sessionKey(req.WorkspaceID, req.TerminalID)
	m.mu.Lock()
	if _, live := m.sessions[key]; live {
		m.mu.Unlock()
		return Info{}, ErrExists
	}
	if m.perWS[req.WorkspaceID] >= m.opt.MaxPerWorkspace {
		m.mu.Unlock()
		return Info{}, fmt.Errorf("%w (limit %d)", ErrTooMany, m.opt.MaxPerWorkspace)
	}
	m.mu.Unlock()

	target, err := m.opt.Resolver.Resolve(ctx, req.WorkspaceID)
	if err != nil {
		return Info{}, err
	}

	spec := Spec{
		Target: target,
		Cwd:    req.Cwd,
		Shell:  req.Shell,
		Title:  req.Name,
		Cols:   req.Cols,
		Rows:   req.Rows,
		User:   m.opt.User,
	}

	conn, source, err := m.open(ctx, req.WorkspaceID, spec)
	if err != nil {
		// A container that moved takes a new address on the bridge, and every
		// subsequent open would go to whatever took the old one.
		m.opt.Resolver.Forget(req.WorkspaceID)
		return Info{}, err
	}

	s := &Session{
		m:           m,
		key:         key,
		workspaceID: req.WorkspaceID,
		terminalID:  req.TerminalID,
		name:        req.Name,
		shared:      req.Shared,
		ownerConn:   req.ConnectionID,
		ownerUser:   req.UserID,
		cwd:         spec.Cwd,
		source:      source,
		conn:        conn,
		cols:        req.Cols,
		rows:        req.Rows,
		out:         make(chan string, 64),
		done:        make(chan struct{}),
	}

	m.mu.Lock()
	// Re-check under the lock: two `terminal:create` frames with the same id can
	// both have passed the first check while the slower one was in the agent.
	if _, live := m.sessions[key]; live {
		m.mu.Unlock()
		_ = conn.Close()
		return Info{}, ErrExists
	}
	m.sessions[key] = s
	m.byConn[req.ConnectionID] = append(m.byConn[req.ConnectionID], key)
	m.perWS[req.WorkspaceID]++
	m.mu.Unlock()

	go s.read()
	go s.write()

	m.log.Info("terminal opened",
		"workspace_id", req.WorkspaceID, "terminal_id", req.TerminalID,
		"name", req.Name, "shared", req.Shared, "source", source,
		"cwd", spec.Cwd, "shell", spec.Shell, "cols", req.Cols, "rows", req.Rows,
		"owner_connection_id", req.ConnectionID, "container_id", short(target.ContainerID))

	return Info{
		TerminalID: req.TerminalID,
		Name:       req.Name,
		Shared:     req.Shared,
		Cwd:        spec.Cwd,
		Cols:       req.Cols,
		Rows:       req.Rows,
		Source:     source,
	}, nil
}

// open picks a transport and takes the fallback when the agent cannot be
// reached.
//
// ONLY A TRANSPORT FAILURE FALLS THROUGH, the same rule internal/fs applies: a
// 400 from the agent is the agent ANSWERING, and retrying it through docker
// would run a shell the agent had just refused to run.
func (m *Manager) open(ctx context.Context, workspaceID string, spec Spec) (Conn, string, error) {
	if m.source != SourceExec {
		conn, err := m.agent.Open(ctx, spec)
		if err == nil {
			return conn, m.agent.Name(), nil
		}
		if m.source == SourceAgent || !isUnreachable(err) {
			return nil, "", err
		}
		m.log.Warn("agent pty unreachable; falling back to docker exec",
			"workspace_id", workspaceID, "container_ip", spec.Target.IP,
			"agent_port", m.opt.AgentPort, "err", err)
		m.noteFallback(err.Error())
	}
	conn, err := m.exec.Open(ctx, spec)
	if err != nil {
		return nil, "", err
	}
	return conn, m.exec.Name(), nil
}

func (m *Manager) noteFallback(reason string) {
	m.mu.Lock()
	first := !m.fellBack
	m.fellBack = true
	m.mu.Unlock()
	if first && m.opt.OnFallback != nil {
		m.opt.OnFallback(reason)
	}
}

// UsingFallback reports whether any terminal has been served by `docker exec`.
func (m *Manager) UsingFallback() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.fellBack
}

// Input writes to a terminal.
func (m *Manager) Input(ctx context.Context, workspaceID, terminalID, connectionID, data string) error {
	if len(data) > maxInputBytes {
		return fmt.Errorf("%w: input is %d bytes, limit %d", ErrInvalid, len(data), maxInputBytes)
	}
	s, err := m.lookup(workspaceID, terminalID)
	if err != nil {
		return err
	}
	// THE ONE PLACE `shared` MATTERS. Everything else about a shared terminal is
	// identical; the room already sees the output either way.
	if s.ownerConn != connectionID && !s.shared {
		return ErrForbidden
	}
	return s.conn.Write(ctx, data)
}

// Resize changes a terminal's window size. OWNER ONLY, shared or not: the size
// is shared state, and an observer resizing it redraws it wrongly for everybody.
func (m *Manager) Resize(ctx context.Context, workspaceID, terminalID, connectionID string, cols, rows int) error {
	s, err := m.lookup(workspaceID, terminalID)
	if err != nil {
		return err
	}
	if s.ownerConn != connectionID {
		return ErrForbidden
	}
	cols, rows = clampSize(cols, rows)
	if err := s.conn.Resize(ctx, cols, rows); err != nil {
		return err
	}
	s.mu.Lock()
	s.cols, s.rows = cols, rows
	s.mu.Unlock()
	m.log.Debug("terminal resized",
		"workspace_id", workspaceID, "terminal_id", terminalID, "cols", cols, "rows", rows)
	return nil
}

// Kill acts on `terminal:kill`. OWNER ONLY.
//
// THE DEFAULT INTERRUPTS; IT DOES NOT DESTROY. The contract is explicit —
// "`signal` omitted ⇒ SIGINT (the Ctrl+C the source's `terminal-kill` sent)" —
// so an omitted signal writes 0x03 into the pty and the terminal stays. That is
// not a technicality: it is the difference between Ctrl-C on a runaway build and
// losing the shell, the directory you were in, and the environment you set up.
// A client closing a terminal TAB sends an explicit signal (SIGHUP is the honest
// one), and that destroys the pty and produces `terminal:exit`.
func (m *Manager) Kill(ctx context.Context, workspaceID, terminalID, connectionID, signal string) error {
	s, err := m.lookup(workspaceID, terminalID)
	if err != nil {
		return err
	}
	if s.ownerConn != connectionID {
		return ErrForbidden
	}

	sig := strings.ToUpper(strings.TrimSpace(signal))
	if sig == "" || sig == "SIGINT" || sig == "INT" {
		m.log.Debug("terminal interrupted",
			"workspace_id", workspaceID, "terminal_id", terminalID, "signal", "SIGINT")
		return s.conn.Write(ctx, "\x03")
	}
	m.log.Info("terminal killed",
		"workspace_id", workspaceID, "terminal_id", terminalID, "signal", sig)
	s.destroy(sig)
	return nil
}

// CloseConnection destroys every terminal a connection owned.
//
// A TERMINAL DIES WITH ITS OWNER, and that is a decision worth arguing with
// later. The alternative — outliving the socket so a reconnecting client can
// re-attach — is genuinely better for a flaky network, and the agent supports it
// (the pty and its 2 MiB replay buffer survive a dropped WebSocket, and
// `?cursor=` exists to resume from). What it needs is an owner identity that
// survives a reconnect, which `connectionId` is not: it is minted per socket. So
// re-attachment needs a durable terminal→user binding this hub does not have
// yet, and until it does, leaving shells running in a container for a browser
// that closed is a resource leak nobody is counting.
func (m *Manager) CloseConnection(connectionID string) {
	m.mu.Lock()
	keys := m.byConn[connectionID]
	delete(m.byConn, connectionID)
	victims := make([]*Session, 0, len(keys))
	for _, k := range keys {
		if s := m.sessions[k]; s != nil {
			victims = append(victims, s)
		}
	}
	m.mu.Unlock()

	for _, s := range victims {
		m.log.Info("terminal closed: its owner disconnected",
			"workspace_id", s.workspaceID, "terminal_id", s.terminalID,
			"connection_id", connectionID)
		s.destroy("SIGHUP")
	}
}

// Shutdown destroys every terminal. Called on SIGTERM, before the sockets close,
// so a rolling restart does not leave orphaned shells in every container.
func (m *Manager) Shutdown() {
	m.mu.Lock()
	victims := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		victims = append(victims, s)
	}
	m.mu.Unlock()
	for _, s := range victims {
		s.destroy("SIGHUP")
	}
}

// Count is how many terminals are live, for /health/live and for tests.
func (m *Manager) Count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sessions)
}

func (m *Manager) lookup(workspaceID, terminalID string) (*Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.sessions[sessionKey(workspaceID, terminalID)]
	if s == nil {
		return nil, ErrNotFound
	}
	return s, nil
}

func (m *Manager) forget(s *Session) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sessions[s.key] != s {
		return false
	}
	delete(m.sessions, s.key)
	if n := m.perWS[s.workspaceID]; n <= 1 {
		delete(m.perWS, s.workspaceID)
	} else {
		m.perWS[s.workspaceID] = n - 1
	}
	if keys := m.byConn[s.ownerConn]; len(keys) > 0 {
		kept := keys[:0]
		for _, k := range keys {
			if k != s.key {
				kept = append(kept, k)
			}
		}
		if len(kept) == 0 {
			delete(m.byConn, s.ownerConn)
		} else {
			m.byConn[s.ownerConn] = kept
		}
	}
	return true
}

// destroy kills the pty and records why. Idempotent.
func (s *Session) destroy(signal string) {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return
	}
	s.closing = true
	s.killSignal = signal
	s.mu.Unlock()
	_ = s.conn.Close()
}

// read pumps the backend into the coalescing writer.
func (s *Session) read() {
	defer close(s.out)
	for {
		chunk, err := s.conn.Read()
		if chunk != "" {
			// A BLOCKING SEND, on purpose. write() drains this channel until it
			// is closed, so this cannot deadlock — and when the room is slow the
			// back pressure has to land somewhere. Landing it here stops reading
			// the agent's socket, which stops the agent reading the pty, which is
			// how a `yes` loop is throttled by the thing consuming it instead of
			// by an unbounded buffer in this process.
			s.out <- chunk
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				s.m.log.Debug("terminal read ended",
					"workspace_id", s.workspaceID, "terminal_id", s.terminalID, "err", err)
			}
			return
		}
	}
}

// write is the coalescer, and the only goroutine that emits this terminal's
// frames.
//
// Leading edge immediate, trailing edge at the window — the same shape
// internal/collab uses for cursors, for the same reason: the first byte after a
// pause is a person's keystroke echo and must not be delayed, and the thousandth
// byte in a burst is one the eye will never see on its own.
func (s *Session) write() {
	defer close(s.done)

	var buf strings.Builder
	timer := time.NewTimer(time.Hour)
	if !timer.Stop() {
		<-timer.C
	}
	defer timer.Stop()
	pending := false
	var last time.Time

	flush := func() {
		if buf.Len() == 0 {
			return
		}
		data := buf.String()
		buf.Reset()
		last = time.Now()
		s.seq++
		s.m.rooms().Broadcast(context.Background(), s.workspaceID, outputFrame(s.terminalID, data, s.seq), "")
	}

	for {
		select {
		case chunk, ok := <-s.out:
			if !ok {
				if pending && !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				flush()
				s.finish()
				return
			}
			buf.WriteString(chunk)
			if buf.Len() >= s.m.opt.MaxChunkBytes {
				if pending {
					pending = false
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
				}
				flush()
				continue
			}
			if pending {
				continue
			}
			if wait := s.m.opt.FlushInterval - time.Since(last); wait > 0 {
				pending = true
				timer.Reset(wait)
				continue
			}
			flush()
		case <-timer.C:
			pending = false
			flush()
		}
	}
}

// finish announces the terminal's end, exactly once.
func (s *Session) finish() {
	if !s.m.forget(s) {
		return
	}
	s.mu.Lock()
	signal := s.killSignal
	s.mu.Unlock()

	code, backendSignal := s.conn.Exit()
	if signal == "" {
		signal = backendSignal
	}
	if signal != "" {
		// The contract: a process that was killed reports exitCode -1 and a
		// non-null signal, never an absent field.
		code = -1
	}
	s.m.log.Info("terminal exited",
		"workspace_id", s.workspaceID, "terminal_id", s.terminalID,
		"exit_code", code, "signal", signal, "source", s.source)
	s.m.rooms().Broadcast(context.Background(), s.workspaceID,
		exitFrame(s.terminalID, code, signal), "")
}

func (m *Manager) rooms() Broadcaster { return m.opt.Rooms }

func sessionKey(workspaceID, terminalID string) string {
	return workspaceID + "\x00" + terminalID
}

// validateCreate normalises a create request and refuses the ones the hub will
// not act on.
//
// The SHELL is validated as a path and otherwise trusted, deliberately. A
// terminal is arbitrary code execution in the container by design — that is what
// it IS — so refusing an unusual shell buys nothing a `/bin/bash` and one typed
// command does not already give away. What is refused is a shell that is not an
// absolute path, or carries a NUL or a newline, because those are argv
// corruption rather than a choice of shell.
func validateCreate(req *CreateRequest) error {
	req.TerminalID = strings.TrimSpace(req.TerminalID)
	if req.TerminalID == "" {
		return fmt.Errorf("%w: terminalId is required", ErrInvalid)
	}
	if len(req.TerminalID) > maxTerminalIDLength {
		return fmt.Errorf("%w: terminalId is longer than %d bytes", ErrInvalid, maxTerminalIDLength)
	}
	if strings.ContainsAny(req.TerminalID, "\x00\n\r") {
		return fmt.Errorf("%w: terminalId contains a control character", ErrInvalid)
	}
	if len(req.Name) > maxNameLength {
		req.Name = req.Name[:maxNameLength]
	}
	req.Name = strings.Map(func(r rune) rune {
		if r == '\x00' || r == '\n' || r == '\r' {
			return -1
		}
		return r
	}, req.Name)

	req.Cols, req.Rows = clampSize(req.Cols, req.Rows)

	// THE CWD IS VALIDATED BY THE SAME VALIDATOR EVERY FILE PATH IS. A terminal
	// that starts outside /app is a terminal in the agent's own installation —
	// which is exactly what the agent hands out when nothing says otherwise, so
	// this is a real default and not a theoretical one (see internal/fs on
	// `directory=/app`).
	//
	// An ABSOLUTE cwd under the root is accepted by stripping the root first,
	// because a client that has the absolute path of a directory — the file tree
	// carries relative paths but a terminal is opened from a UI that may know
	// either — should not have to know which spelling this event wants. Anything
	// still absolute after that is refused, as everywhere else.
	cwd := strings.TrimSpace(req.Cwd)
	switch {
	case cwd == fs.Root:
		cwd = ""
	case strings.HasPrefix(cwd, fs.Root+"/"):
		cwd = strings.TrimPrefix(cwd, fs.Root+"/")
	}
	_, abs, err := fs.CleanPath(cwd)
	if err != nil {
		return err
	}
	req.Cwd = abs

	if shell := strings.TrimSpace(req.Shell); shell != "" {
		if !strings.HasPrefix(shell, "/") || strings.ContainsAny(shell, "\x00\n\r") {
			return fmt.Errorf("%w: shell must be an absolute path", ErrInvalid)
		}
		req.Shell = shell
	}
	return nil
}

func clampSize(cols, rows int) (int, int) {
	if cols <= 0 || cols > maxDimension {
		cols = DefaultCols
	}
	if rows <= 0 || rows > maxDimension {
		rows = DefaultRows
	}
	return cols, rows
}

func short(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}

// unreachableError marks a failure to reach a transport at all, as opposed to a
// transport that answered with a refusal. Same distinction, same reason, as
// internal/fs's transportError.
type unreachableError struct{ err error }

func (e *unreachableError) Error() string { return e.err.Error() }
func (e *unreachableError) Unwrap() error { return e.err }

func isUnreachable(err error) bool {
	if err == nil {
		return false
	}
	var u *unreachableError
	return errors.As(err, &u)
}
