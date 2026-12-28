package pty

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"vessel/apps/hub/internal/fs"
)

// agentBackend opens ptys through the sandbox agent's HTTP + WebSocket API.
type agentBackend struct {
	port    int
	timeout time.Duration
	log     *slog.Logger

	// api is for the short request/response calls and carries a Timeout.
	api *http.Client
	// stream is for the WebSocket upgrade and the SSE event stream, and
	// deliberately has NO Timeout: http.Client.Timeout covers the whole
	// response body, so a client with one would tear down a terminal — or the
	// event stream — after five seconds of working perfectly.
	stream *http.Client

	mu      sync.Mutex
	watches map[string]*exitWatch
}

func newAgentBackend(port int, timeout time.Duration, log *slog.Logger) *agentBackend {
	return &agentBackend{
		port:    port,
		timeout: timeout,
		log:     log,
		api: &http.Client{
			Timeout: timeout,
			Transport: &http.Transport{
				// No cross-workspace pooling: a container's address is reused by
				// the next container on the bridge, and a pooled connection to a
				// dead one hangs until timeout instead of failing into the
				// fallback. Same reasoning as internal/fs.
				MaxIdleConnsPerHost:   2,
				IdleConnTimeout:       20 * time.Second,
				ResponseHeaderTimeout: timeout,
			},
		},
		stream: &http.Client{
			Transport: &http.Transport{
				MaxIdleConnsPerHost:   4,
				IdleConnTimeout:       30 * time.Second,
				ResponseHeaderTimeout: timeout,
			},
		},
		watches: map[string]*exitWatch{},
	}
}

func (b *agentBackend) Name() string { return SourceAgent }

// agentInfo is the agent's `Pty.Info`
// (sandbox/agent/packages/schema/src/pty.ts).
type agentInfo struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Command string `json:"command"`
	Cwd     string `json:"cwd"`
	Status  string `json:"status"`
	PID     int    `json:"pid"`
}

// Open creates a pty, sizes it, and connects to it.
func (b *agentBackend) Open(ctx context.Context, spec Spec) (Conn, error) {
	if spec.Target.IP == "" {
		return nil, &unreachableError{err: errors.New("no container address for the agent")}
	}

	// `directory=/app` IS NOT OPTIONAL and its absence is a wrong answer, not an
	// error: the agent's own working directory is
	// /opt/vessel-agent/packages/opencode, so a pty created without it starts in
	// the agent's source tree. internal/fs found this the hard way on the file
	// routes; it is the same parameter and the same trap here.
	shell := spec.Shell
	if shell == "" {
		// /bin/bash, not the agent's own default. `Shell.preferred` reads the
		// agent's config and falls back to $SHELL, which inside this image is
		// whatever the base image set — the sandbox has bash, its dotfiles are
		// written for bash, and a terminal that silently lands in `sh` has no
		// history, no completion and a different prompt.
		shell = "/bin/bash"
	}
	body, _ := json.Marshal(map[string]any{
		"command": shell,
		"cwd":     spec.Cwd,
		"title":   spec.Title,
	})

	var info agentInfo
	if err := b.do(ctx, http.MethodPost, spec.Target, "/pty", nil, body, &info); err != nil {
		return nil, err
	}
	if info.ID == "" {
		return nil, fmt.Errorf("agent created no pty: %+v", info)
	}

	// The size is a SEPARATE CALL because the agent's CreateInput has no size
	// field at all — node-pty is spawned at its own default and the only way to
	// change it is the update route. A terminal that is never sized renders
	// every full-screen program at that default, which is the exact defect
	// `terminal:resize` was added to the contract to fix.
	if err := b.resize(ctx, spec.Target, info.ID, spec.Cols, spec.Rows); err != nil {
		b.remove(context.WithoutCancel(ctx), spec.Target, info.ID)
		return nil, err
	}

	watch := b.watch(spec.Target)

	q := url.Values{}
	q.Set("directory", fs.Root)
	// cursor=-1 tails from the CURRENT END. Without it the agent replays its
	// whole retained buffer (up to 2 MiB) on connect — which is right for
	// re-attaching to a terminal and wrong for one created a millisecond ago,
	// where it would replay the login banner twice.
	q.Set("cursor", "-1")
	wsURL := fmt.Sprintf("ws://%s:%d/pty/%s/connect?%s",
		spec.Target.IP, b.port, url.PathEscape(info.ID), q.Encode())

	dialCtx, cancel := context.WithTimeout(ctx, b.timeout)
	conn, resp, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{HTTPClient: b.stream, HTTPHeader: agentHeader(spec.Target)})
	cancel()
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		watch.release()
		b.remove(context.WithoutCancel(ctx), spec.Target, info.ID)
		return nil, &unreachableError{err: fmt.Errorf("pty connect (http %d): %w", status, err)}
	}
	// One frame carries at most a 64 KiB replay chunk; the default 32 KiB limit
	// would close the connection on the agent's own protocol.
	conn.SetReadLimit(1 << 20)

	sessionCtx, sessionCancel := context.WithCancel(context.WithoutCancel(ctx))
	return &agentConn{
		backend: b,
		target:  spec.Target,
		ptyID:   info.ID,
		ws:      conn,
		ctx:     sessionCtx,
		cancel:  sessionCancel,
		watch:   watch,
	}, nil
}

func (b *agentBackend) resize(ctx context.Context, target fs.Target, ptyID string, cols, rows int) error {
	body, _ := json.Marshal(map[string]any{"size": map[string]int{"cols": cols, "rows": rows}})
	return b.do(ctx, http.MethodPut, target, "/pty/"+url.PathEscape(ptyID), nil, body, nil)
}

func (b *agentBackend) remove(ctx context.Context, target fs.Target, ptyID string) {
	c, cancel := context.WithTimeout(ctx, b.timeout)
	defer cancel()
	if err := b.do(c, http.MethodDelete, target, "/pty/"+url.PathEscape(ptyID), nil, nil, nil); err != nil {
		// A pty that is already gone answers 404, which is the common case when
		// the shell exited on its own and this is the tidy-up behind it.
		b.log.Debug("agent pty not removed", "err", err, "pty_id", ptyID)
	}
}

// do performs one agent request.
//
// A TRANSPORT FAILURE IS WRAPPED IN unreachableError and a STATUS IS NOT, which
// is the whole fallback rule: connection refused means try docker, and a 400
// means the agent said no and docker would too. A 5xx counts as unreachable —
// the agent is failing rather than refusing — and so does a 404 on the create
// route, because that is an agent build with no PTY surface at all rather than a
// missing pty.
func (b *agentBackend) do(ctx context.Context, method string, target fs.Target, route string, q url.Values, body []byte, out any) error {
	if q == nil {
		q = url.Values{}
	}
	q.Set("directory", fs.Root)
	endpoint := fmt.Sprintf("http://%s:%d%s?%s", target.IP, b.port, route, q.Encode())

	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("content-type", "application/json")
	}
	target.SetAgentAuth(req.Header)
	resp, err := b.api.Do(req)
	if err != nil {
		return &unreachableError{err: err}
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
		_ = resp.Body.Close()
	}()

	switch {
	case resp.StatusCode >= 500,
		resp.StatusCode == http.StatusNotFound && method == http.MethodPost:
		return &unreachableError{err: fmt.Errorf("agent %s %s: http %d", method, route, resp.StatusCode)}
	case resp.StatusCode >= 400:
		return fmt.Errorf("agent %s %s: http %d", method, route, resp.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(out)
}

// ── The connection ───────────────────────────────────────────────────────────

type agentConn struct {
	backend *agentBackend
	target  fs.Target
	ptyID   string
	ws      *websocket.Conn
	ctx     context.Context
	cancel  context.CancelFunc
	watch   *exitWatch

	// coder/websocket permits ONE concurrent writer. Input arrives from whichever
	// connection owns the terminal, on that connection's read loop, so the
	// serialisation has to be here.
	writeMu sync.Mutex

	closeOnce sync.Once
	exitOnce  sync.Once
	exitCode  int
	exitKnown bool
}

func (c *agentConn) Read() (string, error) {
	for {
		typ, data, err := c.ws.Read(c.ctx)
		if err != nil {
			c.resolveExit()
			return "", io.EOF
		}
		// THE CONTROL FRAME IS NOT OUTPUT. The agent sends exactly one binary
		// frame, `0x00` + JSON `{"cursor":N}`, marking the end of replay. Relayed
		// as terminal output it would put a NUL and a JSON object on the user's
		// screen — and, because it is the FIRST frame, at the top of every
		// terminal they open.
		if typ == websocket.MessageBinary {
			if len(data) > 0 && data[0] == 0x00 {
				continue
			}
			// Anything else binary is output the agent chose to send as bytes.
			return string(data), nil
		}
		if len(data) == 0 {
			continue
		}
		return string(data), nil
	}
}

func (c *agentConn) Write(ctx context.Context, data string) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	writeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return c.ws.Write(writeCtx, websocket.MessageText, []byte(data))
}

func (c *agentConn) Resize(ctx context.Context, cols, rows int) error {
	return c.backend.resize(ctx, c.target, c.ptyID, cols, rows)
}

func (c *agentConn) Close() error {
	c.closeOnce.Do(func() {
		// DELETE FIRST, THEN THE SOCKET. Closing the WebSocket only detaches this
		// viewer: the agent keeps the pty running (that is what makes re-attach
		// possible), so a hub that closed the socket and walked away would leave
		// a shell per terminal per session alive in every container.
		c.backend.remove(context.Background(), c.target, c.ptyID)
		_ = c.ws.Close(websocket.StatusNormalClosure, "closed")
		c.cancel()
	})
	return nil
}

func (c *agentConn) Exit() (int, string) {
	c.resolveExit()
	if !c.exitKnown {
		// The transport could not find out. Reported as -1 with no signal, and
		// the caller turns a -1 into a signalled exit only when the hub is the
		// one that killed it.
		return -1, ""
	}
	return c.exitCode, ""
}

// resolveExit waits briefly for the agent's `pty.exited` event.
//
// The wait is short because by the time the WebSocket has closed the event has
// almost always already been published — the agent's `onExit` handler publishes
// it and notifies subscribers in the same tick — and because a terminal's exit
// frame is worth nothing to a user who has already closed the tab.
func (c *agentConn) resolveExit() {
	c.exitOnce.Do(func() {
		if code, ok := c.watch.wait(c.ptyID, time.Second); ok {
			c.exitCode, c.exitKnown = code, true
		}
		c.watch.release()
	})
}

// ── The exit watcher ─────────────────────────────────────────────────────────

// exitWatch is one SSE subscription to a container's agent event stream,
// ref-counted across that container's terminals.
//
// ONE PER CONTAINER, NOT ONE PER TERMINAL: the stream carries every event the
// agent publishes, so a second subscription would be a second copy of the same
// bytes. It starts with the first terminal on that container and stops with the
// last, because a hub with ten thousand idle workspaces must not hold ten
// thousand HTTP responses open — the same rule internal/hub applies to its Redis
// room subscriptions.
type exitWatch struct {
	backend *agentBackend
	key     string
	url     string
	target  fs.Target

	mu      sync.Mutex
	refs    int
	cancel  context.CancelFunc
	codes   map[string]int
	waiters map[string][]chan int
}

func (b *agentBackend) watch(target fs.Target) *exitWatch {
	key := fmt.Sprintf("%s:%d", target.IP, b.port)
	b.mu.Lock()
	defer b.mu.Unlock()
	w := b.watches[key]
	if w == nil {
		ctx, cancel := context.WithCancel(context.Background())
		w = &exitWatch{
			backend: b,
			key:     key,
			url:     fmt.Sprintf("http://%s:%d/event?directory=%s", target.IP, b.port, url.QueryEscape(fs.Root)),
			target:  target,
			cancel:  cancel,
			codes:   map[string]int{},
			waiters: map[string][]chan int{},
		}
		b.watches[key] = w
		go w.run(ctx)
	}
	w.mu.Lock()
	w.refs++
	w.mu.Unlock()
	return w
}

func (w *exitWatch) release() {
	w.mu.Lock()
	w.refs--
	last := w.refs <= 0
	w.mu.Unlock()
	if !last {
		return
	}
	w.backend.mu.Lock()
	if w.backend.watches[w.key] == w {
		delete(w.backend.watches, w.key)
	}
	w.backend.mu.Unlock()
	w.cancel()
}

// wait blocks for a pty's exit code, or gives up.
func (w *exitWatch) wait(ptyID string, timeout time.Duration) (int, bool) {
	w.mu.Lock()
	if code, ok := w.codes[ptyID]; ok {
		delete(w.codes, ptyID)
		w.mu.Unlock()
		return code, true
	}
	ch := make(chan int, 1)
	w.waiters[ptyID] = append(w.waiters[ptyID], ch)
	w.mu.Unlock()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case code := <-ch:
		return code, true
	case <-timer.C:
		w.mu.Lock()
		delete(w.waiters, ptyID)
		w.mu.Unlock()
		return 0, false
	}
}

func (w *exitWatch) deliver(ptyID string, code int) {
	w.mu.Lock()
	chans := w.waiters[ptyID]
	delete(w.waiters, ptyID)
	if len(chans) == 0 {
		// The exit arrived before anybody asked — the usual order, since the
		// event and the socket close race. Held for whoever asks next; the map
		// is bounded by the terminals this container has actually run and every
		// entry is deleted on the read.
		w.codes[ptyID] = code
	}
	w.mu.Unlock()
	for _, ch := range chans {
		ch <- code
	}
}

// run reads the agent's SSE stream until the last terminal on this container
// goes away, reconnecting on failure.
//
// A FAILURE HERE IS NOT A TERMINAL FAILURE. Everything a terminal needs — bytes
// in, bytes out, resize, kill — is on the WebSocket and the HTTP routes; this
// stream contributes one number to one frame. So it retries quietly and, if it
// never connects, `terminal:exit` carries -1 and says so rather than the
// terminal failing to open.
func (w *exitWatch) run(ctx context.Context) {
	backoff := 250 * time.Millisecond
	for ctx.Err() == nil {
		if err := w.readStream(ctx); err != nil && ctx.Err() == nil {
			w.backend.log.Debug("agent event stream ended; retrying",
				"err", err, "agent", w.key, "backoff", backoff.String())
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 5*time.Second {
			backoff *= 2
		}
	}
}

func (w *exitWatch) readStream(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, w.url, nil)
	if err != nil {
		return err
	}
	w.target.SetAgentAuth(req.Header)
	req.Header.Set("accept", "text/event-stream")
	resp, err := w.backend.stream.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("event stream: http %d", resp.StatusCode)
	}

	sc := bufio.NewScanner(resp.Body)
	// One SSE line, bounded. The agent's events are small; a megabyte cap stops
	// a stream with no newlines from growing without limit.
	sc.Buffer(make([]byte, 0, 8<<10), 1<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		var ev struct {
			Type       string `json:"type"`
			Properties struct {
				ID       string `json:"id"`
				ExitCode int    `json:"exitCode"`
			} `json:"properties"`
		}
		if json.Unmarshal([]byte(strings.TrimSpace(line[len("data:"):])), &ev) != nil {
			continue
		}
		if ev.Type == "pty.exited" && ev.Properties.ID != "" {
			w.deliver(ev.Properties.ID, ev.Properties.ExitCode)
		}
	}
	return sc.Err()
}

// agentHeader is the workspace agent's credentials as a header set, for the
// websocket dial, which takes headers rather than a request.
func agentHeader(t fs.Target) http.Header {
	h := http.Header{}
	t.SetAgentAuth(h)
	return h
}
