// Package assist relays the API's metered assistant endpoints
// (`POST /internal/assist/{complete,explain,diagnose}`, T075a) onto the
// workspace socket.
//
// WHAT THIS PACKAGE DELIBERATELY DOES NOT DO. It does not build a prompt, cut a
// cursor window, choose a model, redact a secret, or count a token. All five
// live in the API, behind the same request, and the ordering that matters is
// theirs: the scrubber and the window run BEFORE the provider call, so "nothing
// leaves the machine unredacted" is a property of the API's handler and not of
// this relay. Re-implementing any of it here would be a second copy that
// silently keeps the old behaviour the day the first one changes — which is
// exactly how an earlier version ended up with a scrubber whose redaction only fired
// when the secret began at byte 0 of the file (T075a has the reproduction).
//
// WHAT IT DOES DO is the part that only the socket layer can: correlate a
// request id per connection, CANCEL THE PREVIOUS REQUEST OF THE SAME KIND, and
// abort the upstream HTTP request when it does — which is what makes the API's
// `request.raw.on('close')` handler fire and stops the provider generating
// output nobody will read. A completion endpoint is invoked on keystrokes; a
// hub that let every superseded request run to completion would bill the
// workspace for every abandoned one.
//
// ONE STREAM PER (CONNECTION, KIND), so a completion racing in the background
// does not cancel the explanation the user is reading. Cancellation is by kind
// rather than by connection for that reason alone.
//
// AUTHORISATION IS THE API'S. Every request names the connected user in
// `x-acting-user-id` and the API runs the same membership rule its public
// routes run — 404 for a non-member, which arrives here as a typed error frame.
// The hub does not pre-check: two copies of an access rule in two languages is
// how the wrong one becomes the one nobody reads.
package assist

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
	"strings"
	"sync"
	"time"
)

// Kind is which of the three flows a request is. The value is the last path
// segment of the API route, so an unknown kind cannot become a URL.
type Kind string

const (
	KindComplete Kind = "complete"
	KindExplain  Kind = "explain"
	KindDiagnose Kind = "diagnose"
)

// ValidKind reports whether k is one of the three, and is the ONLY thing
// standing between a client-supplied string and a path segment.
func ValidKind(k Kind) bool {
	switch k {
	case KindComplete, KindExplain, KindDiagnose:
		return true
	}
	return false
}

// BasePath is where the API mounts the assistant routes.
const BasePath = "/internal/assist"

// DefaultTimeout bounds one whole stream.
//
// Generous against the ~2 s the three flows measured (T075a) because it is the
// bound on a WEDGED provider, not on a slow one: the frames arrive
// incrementally, so a client sees progress long before this matters, and
// cutting a live stream that is still producing text is worse than waiting.
const DefaultTimeout = 60 * time.Second

// The two headers. Same scheme as internal/engine, same secret.
const (
	HeaderInternalToken = "x-internal-token"
	HeaderActingUser    = "x-acting-user-id"
)

// Error codes on `assist:error`.
//
// The first block is the API's own OpenRouterError union, relayed VERBATIM —
// re-spelling `rate_limited` as something hub-shaped would mean a client
// branching on it had to know both vocabularies. The second block is the hub's,
// for failures that never reached the provider.
const (
	CodeCancelled       = "cancelled"
	CodeNotFound        = "not_found"
	CodeInvalidPayload  = "invalid_payload"
	CodeNotConfigured   = "provider_not_configured"
	CodeModelNotAllowed = "model_not_allowed"
	CodeUnavailable     = "unavailable"
	CodeInternal        = "internal"
)

// File is the contract's `file`.
type File struct {
	Path     string `json:"path"`
	Language string `json:"language"`
}

// Cursor is 1-based, Monaco's convention, and the column is load-bearing: the
// API splices its `<CURSOR>` marker at the COLUMN, so a completion triggered
// mid-line describes the editing position the user is actually in. The earlier
// window builder had no column at all and showed the model the whole line,
// text to the right of the caret included.
type Cursor struct {
	Line int `json:"line"`
	Col  int `json:"col"`
}

// Usage is the API's billed usage, relayed unchanged onto `assist:done`.
type Usage struct {
	PromptTokens     int     `json:"promptTokens"`
	CompletionTokens int     `json:"completionTokens"`
	CostUsd          float64 `json:"costUsd"`
}

// Request is one assistant call.
type Request struct {
	Kind         Kind
	RequestID    string
	WorkspaceID  string
	ActingUserID string

	File      File
	Content   string
	Cursor    Cursor
	Selection string
	ErrorText string
	Model     string
	Level     string
}

// wireBody is what goes to the API. A separate struct from Request because the
// optional fields must be OMITTED rather than sent empty: the API defaults
// `level` per flow and treats an empty `errorText` on /diagnose as a schema
// failure, so sending `""` would turn "not supplied" into "supplied as nothing".
type wireBody struct {
	WorkspaceID string `json:"workspaceId"`
	RequestID   string `json:"requestId"`
	File        File   `json:"file"`
	Content     string `json:"content"`
	Cursor      Cursor `json:"cursor"`
	Selection   string `json:"selection,omitempty"`
	ErrorText   string `json:"errorText,omitempty"`
	Model       string `json:"model,omitempty"`
	Level       string `json:"level,omitempty"`
}

// Sink receives the relayed frames. Implemented by internal/ws against ONE
// connection: an assistant answer belongs to the person who asked for it and is
// never broadcast to the room, unlike terminal output. It is somebody's
// half-written code and their question about it.
type Sink interface {
	Chunk(requestID, text string)
	Done(requestID string, usage Usage, model string)
	Fail(requestID, code, message string)
}

// Options configures a Manager.
type Options struct {
	BaseURL string
	Secret  string
	Timeout time.Duration
	HTTP    *http.Client
	Log     *slog.Logger
}

// Manager owns every in-flight assistant stream and the cancellation rule.
type Manager struct {
	baseURL string
	secret  string
	timeout time.Duration
	http    *http.Client
	log     *slog.Logger

	mu       sync.Mutex
	inflight map[string]*call // connectionID \x00 kind → call
}

// call is one running stream.
type call struct {
	requestID string
	cancel    context.CancelFunc
	// reason is why it was cancelled, read by the streaming goroutine to decide
	// whether anybody is still listening for a terminal frame.
	reason string
}

// New builds a Manager.
func New(o Options) *Manager {
	if o.Timeout <= 0 {
		o.Timeout = DefaultTimeout
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	if o.HTTP == nil {
		// NO client-level Timeout, and this one is not a preference: an
		// http.Client timeout applies to the WHOLE exchange including the body,
		// so it would guillotine a healthy stream mid-sentence. The bound is the
		// per-call context instead.
		o.HTTP = &http.Client{}
	}
	return &Manager{
		baseURL:  strings.TrimRight(o.BaseURL, "/"),
		secret:   o.Secret,
		timeout:  o.Timeout,
		http:     o.HTTP,
		log:      o.Log,
		inflight: map[string]*call{},
	}
}

// Configured reports whether the manager can call the API at all.
func (m *Manager) Configured() bool { return m.secret != "" && m.baseURL != "" }

// Count is how many streams are open, for /health/live.
func (m *Manager) Count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.inflight)
}

func key(connectionID string, kind Kind) string { return connectionID + "\x00" + string(kind) }

// Start runs one request, superseding this connection's previous request OF THE
// SAME KIND.
//
// Returns immediately; the stream runs on its own goroutine and reports through
// the sink. The superseded request is aborted at the socket — the API sees a
// client disconnect and stops the provider — and gets one terminal
// `assist:error{cancelled}` so a client's per-request state machine can be
// closed without a timeout.
func (m *Manager) Start(connectionID string, req Request, sink Sink) {
	if !m.Configured() {
		sink.Fail(req.RequestID, CodeNotConfigured,
			"the hub has no internal credential for the assistant API")
		return
	}
	if !ValidKind(req.Kind) {
		sink.Fail(req.RequestID, CodeInvalidPayload, "unknown assistant kind")
		return
	}

	ctx, cancel := context.WithTimeout(context.WithoutCancel(context.Background()), m.timeout)
	k := key(connectionID, req.Kind)
	self := &call{requestID: req.RequestID, cancel: cancel}

	m.mu.Lock()
	prev := m.inflight[k]
	if prev != nil {
		prev.reason = CodeCancelled
	}
	m.inflight[k] = self
	m.mu.Unlock()

	if prev != nil {
		m.log.Debug("assist request superseded",
			"connection_id", connectionID, "kind", string(req.Kind),
			"cancelled_request_id", prev.requestID, "new_request_id", req.RequestID)
		prev.cancel()
	}

	go func() {
		defer cancel()
		defer func() {
			m.mu.Lock()
			if m.inflight[k] == self {
				delete(m.inflight, k)
			}
			m.mu.Unlock()
		}()

		err := m.stream(ctx, req, sink)
		if err == nil {
			return
		}

		// Cancelled: the terminal frame depends on WHY. A superseded or
		// explicitly cancelled request still has a client waiting on that id; a
		// disconnected one does not, and a frame for it would be written into a
		// closed socket's queue.
		m.mu.Lock()
		reason := self.reason
		m.mu.Unlock()
		if errors.Is(err, context.Canceled) {
			if reason != "" && reason != reasonGone {
				sink.Fail(req.RequestID, CodeCancelled, "superseded by a newer request")
			}
			return
		}
		if errors.Is(err, context.DeadlineExceeded) {
			sink.Fail(req.RequestID, CodeUnavailable, "the assistant took too long to answer")
			return
		}

		code, message := classify(err)
		if code == CodeInternal {
			m.log.Error("assist stream failed",
				"err", err, "kind", string(req.Kind), "request_id", req.RequestID,
				"workspace_id", req.WorkspaceID)
		} else {
			m.log.Info("assist stream refused",
				"code", code, "kind", string(req.Kind), "request_id", req.RequestID,
				"workspace_id", req.WorkspaceID, "user_id", req.ActingUserID)
		}
		sink.Fail(req.RequestID, code, message)
	}()
}

// reasonGone marks a cancellation nobody is listening to the answer for.
const reasonGone = "gone"

// Cancel aborts this connection's request with the given id, whichever kind it
// is. Reports whether anything was cancelled.
//
// By REQUEST ID rather than by kind, because that is what the client has: it
// sent an id and it wants that one stopped. A stale id — the request already
// finished — is a no-op and not an error; the race between a `done` in flight
// and a cancel crossing it is normal, and answering it with an error frame
// would make every cancelled-just-too-late request look like a failure.
func (m *Manager) Cancel(connectionID, requestID string) bool {
	m.mu.Lock()
	var found *call
	var foundKey string
	for k, c := range m.inflight {
		if strings.HasPrefix(k, connectionID+"\x00") && c.requestID == requestID {
			found, foundKey = c, k
			break
		}
	}
	if found != nil {
		found.reason = CodeCancelled
		delete(m.inflight, foundKey)
	}
	m.mu.Unlock()

	if found == nil {
		return false
	}
	m.log.Debug("assist request cancelled by the client",
		"connection_id", connectionID, "request_id", requestID)
	found.cancel()
	return true
}

// CloseConnection aborts everything this connection had running.
//
// Called from the transport's disconnect path AND from `workspace:leave`: an
// assist request is workspace-scoped (the API membership-checks the workspace
// it names), so a socket that has left the room has no business still
// generating against it.
func (m *Manager) CloseConnection(connectionID string) {
	m.mu.Lock()
	var doomed []*call
	for k, c := range m.inflight {
		if strings.HasPrefix(k, connectionID+"\x00") {
			c.reason = reasonGone
			doomed = append(doomed, c)
			delete(m.inflight, k)
		}
	}
	m.mu.Unlock()

	for _, c := range doomed {
		c.cancel()
	}
	if len(doomed) > 0 {
		m.log.Debug("assist streams closed with the connection",
			"connection_id", connectionID, "count", len(doomed))
	}
}

// Shutdown aborts every stream. Called on process shutdown so an in-flight
// generation is stopped rather than left to bill against a hub that is gone.
func (m *Manager) Shutdown() {
	m.mu.Lock()
	doomed := make([]*call, 0, len(m.inflight))
	for k, c := range m.inflight {
		c.reason = reasonGone
		doomed = append(doomed, c)
		delete(m.inflight, k)
	}
	m.mu.Unlock()
	for _, c := range doomed {
		c.cancel()
	}
}

// httpError is a non-200 from the API, before any stream was written.
type httpError struct {
	Status int
	Code   string
}

func (e *httpError) Error() string {
	return fmt.Sprintf("assist: HTTP %d (%s)", e.Status, e.Code)
}

// stream makes the call and relays it frame by frame.
func (m *Manager) stream(ctx context.Context, req Request, sink Sink) error {
	body, err := json.Marshal(wireBody{
		WorkspaceID: req.WorkspaceID,
		RequestID:   req.RequestID,
		File:        req.File,
		Content:     req.Content,
		Cursor:      req.Cursor,
		Selection:   req.Selection,
		ErrorText:   req.ErrorText,
		Model:       req.Model,
		Level:       req.Level,
	})
	if err != nil {
		return err
	}

	endpoint := m.baseURL + BasePath + "/" + string(req.Kind)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	httpReq.Header.Set(HeaderInternalToken, m.secret)
	httpReq.Header.Set(HeaderActingUser, req.ActingUserID)
	httpReq.Header.Set("content-type", "application/json")
	httpReq.Header.Set("accept", "text/event-stream")

	resp, err := m.http.Do(httpReq)
	if err != nil {
		// A cancelled context surfaces here as a wrapped *url.Error; unwrap it
		// so the caller can tell "superseded" from "the API is down".
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		return err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
		_ = resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusOK {
		// EVERYTHING THAT CAN FAIL WITH A STATUS CODE fails here, before a byte
		// of stream — the API decides all of it above its SSE headers. Once
		// those headers are out the response is a 200 forever and the only way
		// left to report a problem is an `error` frame.
		return &httpError{Status: resp.StatusCode, Code: sseErrorCode(resp.Body)}
	}

	return m.relay(ctx, resp.Body, req, sink)
}

// relay parses the SSE response INCREMENTALLY and forwards each frame.
//
// Incrementally is the whole feature: the API flushes a `: keepalive` at t=0
// and then one `chunk` per provider delta, and a relay that waited for the body
// would turn a stream a user watches appear into a two-second pause followed by
// a wall of text.
func (m *Manager) relay(ctx context.Context, body io.Reader, req Request, sink Sink) error {
	r := bufio.NewReaderSize(body, 8<<10)

	var event string
	var data strings.Builder
	chunks := 0

	dispatch := func() error {
		defer func() {
			event = ""
			data.Reset()
		}()
		if event == "" || data.Len() == 0 {
			return nil
		}
		payload := data.String()
		switch event {
		case "chunk":
			var f struct {
				RequestID string `json:"requestId"`
				Text      string `json:"text"`
			}
			if err := json.Unmarshal([]byte(payload), &f); err != nil {
				return fmt.Errorf("assist: unreadable chunk frame: %w", err)
			}
			chunks++
			// The API's requestId is echoed from what the hub sent, but the
			// hub's own id is what the CLIENT correlates on — relay ours, so a
			// confused upstream cannot address a frame at a request the client
			// never made.
			sink.Chunk(req.RequestID, f.Text)
			return nil

		case "done":
			var f struct {
				Usage Usage  `json:"usage"`
				Model string `json:"model"`
			}
			if err := json.Unmarshal([]byte(payload), &f); err != nil {
				return fmt.Errorf("assist: unreadable done frame: %w", err)
			}
			m.log.Info("assist complete",
				"kind", string(req.Kind), "request_id", req.RequestID,
				"workspace_id", req.WorkspaceID, "user_id", req.ActingUserID,
				"model", f.Model, "chunks", chunks,
				"prompt_tokens", f.Usage.PromptTokens,
				"completion_tokens", f.Usage.CompletionTokens,
				"cost_usd", f.Usage.CostUsd)
			sink.Done(req.RequestID, f.Usage, f.Model)
			return errStreamEnded

		case "error":
			var f struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			}
			if err := json.Unmarshal([]byte(payload), &f); err != nil {
				return fmt.Errorf("assist: unreadable error frame: %w", err)
			}
			if f.Code == "" {
				f.Code = CodeInternal
			}
			m.log.Info("assist error frame",
				"kind", string(req.Kind), "request_id", req.RequestID,
				"code", f.Code, "message", f.Message)
			sink.Fail(req.RequestID, f.Code, f.Message)
			return errStreamEnded

		default:
			// An event this hub does not know is DROPPED, not relayed. The
			// socket contract's rule 1 applies in this direction too: a name the
			// hub cannot vouch for must not become a frame in somebody's editor.
			m.log.Debug("assist: ignoring unknown SSE event", "event", event)
			return nil
		}
	}

	for {
		line, err := r.ReadString('\n')
		if line != "" {
			line = strings.TrimRight(line, "\r\n")
			switch {
			case line == "":
				if derr := dispatch(); derr != nil {
					if errors.Is(derr, errStreamEnded) {
						return nil
					}
					return derr
				}
			case strings.HasPrefix(line, ":"):
				// `: keepalive`. A comment, and the reason a proxy does not
				// close an idle stream. Never a frame.
			case strings.HasPrefix(line, "event:"):
				event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			case strings.HasPrefix(line, "data:"):
				if data.Len() > 0 {
					data.WriteByte('\n')
				}
				data.WriteString(strings.TrimPrefix(strings.TrimPrefix(line, "data:"), " "))
			default:
				// `id:` and anything else framing-related. The hub does not
				// resume streams, so the id is not useful to it.
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				// A final frame with no trailing blank line still counts.
				derr := dispatch()
				switch {
				case errors.Is(derr, errStreamEnded):
					return nil
				case derr != nil:
					return derr
				}
				if ctxErr := ctx.Err(); ctxErr != nil {
					return ctxErr
				}
				// THE STREAM ENDED WITHOUT A TERMINAL FRAME. The API promises a
				// `done` on every path, so reaching here is the API dying
				// mid-answer or a proxy truncating the response — and the client
				// is left holding a request id it would wait on forever. One
				// terminal frame per request, always, even when the reason for
				// it is that there wasn't one.
				return errNoTerminalFrame
			}
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			return err
		}
	}
}

// errStreamEnded is the internal signal that a terminal frame was dispatched.
var errStreamEnded = errors.New("assist: stream ended")

// errNoTerminalFrame is a truncated stream: chunks arrived, `done` never did.
var errNoTerminalFrame = errors.New("assist: the stream ended without a terminal frame")

// classify maps a stream failure onto an `assist:error` code and a message that
// is safe to send.
//
// The underlying text is deliberately NOT forwarded on the internal cases: it
// carries the API's URL, its container name and occasionally a provider's own
// prose about an account. It is logged, where it is useful.
func classify(err error) (code, message string) {
	var he *httpError
	if errors.As(err, &he) {
		switch he.Status {
		case http.StatusNotFound:
			return CodeNotFound, "workspace not found"
		case http.StatusUnauthorized:
			return CodeInternal, "the assistant is not available on this deployment"
		case http.StatusServiceUnavailable:
			if he.Code == "ASSIST_PROVIDER_NOT_CONFIGURED" {
				return CodeNotConfigured,
					"the assistant has no model provider configured on this deployment"
			}
			return CodeUnavailable, "the assistant is temporarily unavailable"
		case http.StatusBadRequest:
			if he.Code == "ASSIST_MODEL_NOT_ALLOWED" {
				return CodeModelNotAllowed, "that model is not available on this deployment"
			}
			return CodeInvalidPayload, "the assistant rejected this request"
		case http.StatusRequestEntityTooLarge:
			return CodeInvalidPayload, "the file is too large for the assistant"
		case http.StatusTooManyRequests:
			return CodeUnavailable, "the assistant is rate limited"
		}
		return CodeInternal, "the assistant request failed"
	}
	if errors.Is(err, errNoTerminalFrame) {
		return CodeUnavailable, "the assistant stream ended early"
	}
	return CodeInternal, "the assistant request failed"
}

// sseErrorCode reads the API's error envelope off a non-200.
func sseErrorCode(r io.Reader) string {
	var env struct {
		Error json.RawMessage `json:"error"`
	}
	if err := json.NewDecoder(io.LimitReader(r, 1<<16)).Decode(&env); err != nil {
		return ""
	}
	var flat string
	if json.Unmarshal(env.Error, &flat) == nil {
		return flat
	}
	var nested struct {
		Code string `json:"code"`
	}
	if json.Unmarshal(env.Error, &nested) == nil {
		return nested.Code
	}
	return ""
}
