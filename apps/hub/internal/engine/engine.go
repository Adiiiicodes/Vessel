// Package engine is the hub's client for the API's INTERNAL workspace lifecycle
// surface — `/internal/workspaces/:id/{status,stop,resume,heartbeat}` (T073a).
//
// THERE IS NO DOCKER IN THIS PACKAGE, AND THAT IS THE POINT. Stopping a
// workspace is a decision with a cost attached: it tears down a running
// container, it is authorisation-checked per user, it writes
// `project_containers`, and it has to agree with the reaper, the preview proxy
// and the REST API about what "stopped" means. The original design let its socket
// layer call the Docker daemon directly, which put that decision in two places —
// and the socket half knew nothing about ownership, quotas, or the row the
// other half was keeping. Here the hub asks the service that owns the
// lifecycle and reports what it is told. `grep -rn docker internal/engine`
// finds nothing.
//
// TWO CREDENTIALS, TWO JOBS. `x-internal-token` says WHICH SERVICE is calling
// and is the same INTERNAL_SHARED_SECRET the figma internal proxy uses;
// `x-acting-user-id` says WHOSE AUTHORITY is being spent, and the API runs the
// same membership rule on it that its public routes run. A trusted transport is
// not an authorisation decision — without the actor header the shared secret
// alone would let anything on the internal network stop any workspace by id.
//
// THIS REPLACES A STOPGAP. Until now the hub kept every connection's bearer
// token in memory and beat the PUBLIC heartbeat route with one of them (T067,
// "the credential is a stopgap"). That beat died the moment that user's access
// token expired mid-session — the socket survives on the handshake's
// verification, an HTTP call does not — and it attributed hub traffic to a
// person who had not made it. `internal/hub.Client` no longer holds a token at
// all.
package engine

import (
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
	"time"
)

// The two headers, named here because they are the whole authentication scheme
// and a typo in either is a 401 with no other symptom.
const (
	// HeaderInternalToken carries INTERNAL_SHARED_SECRET. Compared with
	// timingSafeEqual on the far side, after a length pre-check — see T073a.
	HeaderInternalToken = "x-internal-token"

	// HeaderActingUser names the connected user this call is made on behalf of.
	// Required on EVERY route; its absence is a 400, not a 401.
	HeaderActingUser = "x-acting-user-id"
)

// BasePath is where the API mounts these routes. `/internal/` is in the API's
// SELF_AUTH_PREFIXES, which is what keeps its global Bearer guard off them.
const BasePath = "/internal/workspaces"

// Defaults for the two timeout classes. They are different because the
// operations are: a status read is a SELECT and a Redis GET, and a resume boots
// a container.
const (
	// DefaultTimeout bounds status and heartbeat. Both are measured in
	// milliseconds against a healthy API (T073a: 0.012–0.018 s through the
	// edge); 5 s is the "the API is wedged" bound, not the expected latency.
	DefaultTimeout = 5 * time.Second

	// DefaultWakeTimeout bounds stop and resume. T073a measured resume at
	// 3.07 s launch-and-return and stop at 0.5 s, but a resume that has to pull
	// or unpack anything is slower, and a client that asked to be woken would
	// rather wait than be told the request failed while it succeeds anyway.
	DefaultWakeTimeout = 30 * time.Second
)

// Sentinel failures the socket layer branches on. Everything else arrives as
// *APIError, which carries the status and the API's own error code.
var (
	// ErrNotFound is the API's 404. It means "not a member" AND "no such
	// workspace" and never distinguishes the two, deliberately: whether a
	// workspace exists is not something a caller without access learns by
	// probing ids. The socket layer reports it verbatim as `not_found`.
	ErrNotFound = errors.New("engine: workspace not found or not permitted for this actor")

	// ErrUnauthorized is the API's 401: this hub's INTERNAL_SHARED_SECRET is
	// not the API's. It is a DEPLOYMENT fault, never a user's, which is why it
	// is logged at error level every time rather than counted quietly.
	ErrUnauthorized = errors.New("engine: the API rejected the hub's internal credential")

	// ErrNoActor is the API's 400 `missing_acting_user`. Reaching it means the
	// hub sent an empty user id, which is a bug here rather than anything the
	// operator can fix.
	ErrNoActor = errors.New("engine: no acting user")

	// ErrNotConfigured is returned WITHOUT a request when no internal secret is
	// set. Separate from ErrUnauthorized because the operator actions differ:
	// one is "set the variable", the other is "the two values disagree".
	ErrNotConfigured = errors.New("engine: no internal credential configured")

	// ErrUnreachable wraps a transport failure — the API is down, DNS is wrong,
	// the deadline passed. Retryable; the others are not.
	ErrUnreachable = errors.New("engine: the API is unreachable")
)

// APIError is a non-2xx the sentinels above do not cover.
type APIError struct {
	Op     string
	Status int
	// Code is the API's own error code when the body carried one
	// (`{"error":"resume_failed"}` or `{"error":{"code":"…"}}`).
	Code string
	Body string
}

func (e *APIError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("engine: %s: HTTP %d (%s)", e.Op, e.Status, e.Code)
	}
	return fmt.Sprintf("engine: %s: HTTP %d", e.Op, e.Status)
}

// Status is the API's InternalWorkspaceStatus.
//
// `Status` is `project_containers.status` VERBATIM — provisioning | running |
// resuming | stopped | failed | destroyed — plus `unassigned` when there is no
// container row. It is NOT the contract's WorkspaceState: that mapping lives in
// internal/hub (StateForContainerStatus) so there is exactly one translation and
// it sits with the wire contract it serves.
type Status struct {
	WorkspaceID string `json:"workspaceId"`
	Status      string `json:"status"`
	// ContainerIP comes from the Redis container-state cache rather than the
	// row, so it can be STALE — a stopped container may still report the address
	// it had. Harmless, because the status beside it is the truth.
	ContainerIP string `json:"containerIp,omitempty"`
	PreviewPort int    `json:"previewPort,omitempty"`
	PreviewURL  string `json:"previewUrl,omitempty"`
	// LastActiveAt is ISO-8601, or empty when there is no container row.
	LastActiveAt string `json:"lastActiveAt,omitempty"`
}

// StopResult is the API's InternalWorkspaceStopResult.
type StopResult struct {
	WorkspaceID string `json:"workspaceId"`
	Status      string `json:"status"`
	StoppedInMs int    `json:"stoppedInMs"`
}

// ResumeResult is the API's InternalWorkspaceResumeResult.
//
// `AlreadyRunning` matters to the socket layer: a resume of a running workspace
// is a 200 with nothing having happened, and announcing a state change to the
// room for it would be a lie.
type ResumeResult struct {
	WorkspaceID    string `json:"workspaceId"`
	Status         string `json:"status"`
	PreviewPort    int    `json:"previewPort"`
	PreviewURL     string `json:"previewUrl,omitempty"`
	AlreadyRunning bool   `json:"alreadyRunning"`
	WakeMs         int    `json:"wakeMs"`
}

// Options configures a Client.
type Options struct {
	// BaseURL is the API origin — `http://api:3000` in the compose network.
	// BasePath is appended by this package, so the two cannot drift.
	BaseURL string
	// Secret is INTERNAL_SHARED_SECRET. Empty disables the client entirely: see
	// Configured, and the boot warning in cmd/hubd.
	Secret      string
	Timeout     time.Duration
	WakeTimeout time.Duration
	HTTP        *http.Client
	Log         *slog.Logger
}

// Client calls the internal lifecycle API. Safe for concurrent use.
type Client struct {
	baseURL     string
	secret      string
	timeout     time.Duration
	wakeTimeout time.Duration
	http        *http.Client
	log         *slog.Logger
}

// New builds a Client with working defaults.
func New(o Options) *Client {
	if o.Timeout <= 0 {
		o.Timeout = DefaultTimeout
	}
	if o.WakeTimeout <= 0 {
		o.WakeTimeout = DefaultWakeTimeout
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	if o.HTTP == nil {
		// NO client-level Timeout. Every call sets its own deadline through the
		// context, and the two classes differ by 6x — a single client timeout
		// would have to be the larger one, which would let a wedged status read
		// hold a socket's goroutine for half a minute.
		o.HTTP = &http.Client{}
	}
	return &Client{
		baseURL:     strings.TrimRight(o.BaseURL, "/"),
		secret:      o.Secret,
		timeout:     o.Timeout,
		wakeTimeout: o.WakeTimeout,
		http:        o.HTTP,
		log:         o.Log,
	}
}

// Configured reports whether this client can make a call at all.
//
// A hub with no INTERNAL_SHARED_SECRET still serves collaboration, files,
// terminals and voice; it cannot serve lifecycle commands, heartbeats or the
// assistant. The socket layer answers those three `not_implemented` rather than
// producing a 401 per keystroke, and cmd/hubd says so once, loudly, at boot.
func (c *Client) Configured() bool { return c.secret != "" && c.baseURL != "" }

// Status reads the workspace's container state.
func (c *Client) Status(ctx context.Context, workspaceID, actingUserID string) (Status, error) {
	var out Status
	err := c.do(ctx, http.MethodGet, workspaceID, actingUserID, "status", c.timeout, &out)
	return out, err
}

// Stop hibernates the workspace: the container is stopped, its filesystem is
// kept, and a resume brings it back.
//
// THE INTERNAL ROUTE HAS NO `hibernate` PARAMETER, and the contract's
// `workspace:stop {hibernate?}` therefore has exactly one honest value here.
// T046 made stop non-destructive for everybody, so this IS the hibernate; a
// real teardown is not reachable from this surface at all. The socket layer
// refuses `hibernate:false` rather than quietly doing the other thing.
func (c *Client) Stop(ctx context.Context, workspaceID, actingUserID string) (StopResult, error) {
	var out StopResult
	err := c.do(ctx, http.MethodPost, workspaceID, actingUserID, "stop", c.wakeTimeout, &out)
	return out, err
}

// Resume wakes the workspace. Launch-and-return: it comes back when the
// container is up (~3 s measured), not when the app inside it is listening.
func (c *Client) Resume(ctx context.Context, workspaceID, actingUserID string) (ResumeResult, error) {
	var out ResumeResult
	err := c.do(ctx, http.MethodPost, workspaceID, actingUserID, "resume", c.wakeTimeout, &out)
	return out, err
}

// Heartbeat holds the workspace awake. 204, no body.
//
// The acting user is still the CONNECTED USER rather than a service identity,
// even though the hub now authenticates as a service: the API is
// membership-checking the actor, and a heartbeat that named nobody would be a
// resource-exhaustion primitive against somebody else's account.
func (c *Client) Heartbeat(ctx context.Context, workspaceID, actingUserID string) error {
	return c.do(ctx, http.MethodPost, workspaceID, actingUserID, "heartbeat", c.timeout, nil)
}

// do is the whole HTTP conversation: one request, one status mapping.
func (c *Client) do(ctx context.Context, method, workspaceID, actingUserID, action string,
	timeout time.Duration, out any) error {

	if !c.Configured() {
		return ErrNotConfigured
	}
	if actingUserID == "" {
		return ErrNoActor
	}

	endpoint := fmt.Sprintf("%s%s/%s/%s", c.baseURL, BasePath, url.PathEscape(workspaceID), action)

	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// An EMPTY BODY, not `{}`. The routes take no body, and an empty string
	// under `content-type: application/json` is a Fastify 400 before any handler
	// runs — which is a confusing way to learn that the body is unused. Sending
	// no body and no content-type sidesteps the question.
	var body io.Reader
	if method == http.MethodPost {
		body = bytes.NewReader(nil)
	}
	req, err := http.NewRequestWithContext(callCtx, method, endpoint, body)
	if err != nil {
		return fmt.Errorf("engine: %s: %w", action, err)
	}
	req.Header.Set(HeaderInternalToken, c.secret)
	req.Header.Set(HeaderActingUser, actingUserID)
	req.Header.Set("accept", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %s: %w", ErrUnreachable, action, err)
	}
	defer func() {
		// Drain before close, or the connection cannot be reused and a hub
		// beating every 30 s per room leaks ephemeral ports.
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
		_ = resp.Body.Close()
	}()

	switch resp.StatusCode {
	case http.StatusOK:
		if out == nil {
			return nil
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(out); err != nil {
			return fmt.Errorf("engine: %s: unreadable response: %w", action, err)
		}
		return nil

	case http.StatusNoContent:
		return nil

	case http.StatusNotFound:
		return ErrNotFound

	case http.StatusUnauthorized:
		// LOUD, AND EVERY TIME. This is a misconfigured deployment, not a user
		// error: nothing a client does can cause it and nothing a client does
		// will fix it. The frequency is bounded by the heartbeat interval, so
		// "every time" is one line per 30 s per room — which is exactly the
		// visibility a broken secret should have.
		c.log.Error("THE API REJECTED THE HUB'S INTERNAL CREDENTIAL — "+
			"INTERNAL_SHARED_SECRET does not match the API's. "+
			"Workspace lifecycle commands, heartbeats and assistant features are all failing "+
			"until the two files agree (infra/compose/env/api.env).",
			"op", action, "workspace_id", workspaceID, "url", endpoint,
			"header", HeaderInternalToken)
		return ErrUnauthorized

	case http.StatusBadRequest:
		if code := errorCode(resp.Body); code == "missing_acting_user" {
			return ErrNoActor
		}
		return &APIError{Op: action, Status: resp.StatusCode}

	default:
		return &APIError{Op: action, Status: resp.StatusCode, Code: errorCode(resp.Body)}
	}
}

// errorCode pulls the API's code out of either error envelope it uses:
// `{"error":"not_found"}` on the internal routes and
// `{"error":{"code":"…"}}` in the house shape. Best-effort — a code the hub
// could not read must not turn a 4xx into a decode failure.
func errorCode(r io.Reader) string {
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
