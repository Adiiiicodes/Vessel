package vcs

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

// THE PUSH IS THE ONE `vcs:*` EVENT THIS PROCESS DOES NOT PERFORM.
//
// Everything else in this package is `docker exec git`, which needs no
// credential at all. A push needs one, and the argument for keeping it out of
// the hub is the same argument internal/engine makes for keeping docker out of
// itself: pushing to somebody's repository is a decision with an owner, a
// membership rule, a secret scan and a token lifecycle attached, and the service
// that owns those is the API. A GitHub token in this process would have to be
// read from an environment file it does not read today, held in memory beside
// every open socket, and written into a container by a service whose whole job
// is fan-out. `grep -rn 'GITHUB' apps/hub` finds nothing, and this file is what
// keeps that true.
//
// TWO CREDENTIALS, TWO JOBS — the same pair internal/engine uses, and
// deliberately the same values: `x-internal-token` says WHICH SERVICE is calling
// and `x-acting-user-id` says WHOSE AUTHORITY is being spent. The API runs its
// own membership AND ownership rule on the actor; a trusted transport is not an
// authorisation decision.
//
// WHY NOT internal/engine.Client. It is a client for `/internal/workspaces/:id/
// {status,stop,resume,heartbeat}` — four routes with two timeout classes, both
// measured in seconds. A push is a scan over the whole change-set followed by a
// network round trip to GitHub over the sandbox's egress proxy, and its honest
// deadline is minutes. Bolting a third timeout class and a body-carrying route
// onto that client would make one struct serve two very different failure
// profiles; ninety lines here keeps each one's bounds legible.

// Push headers. Byte-identical to internal/engine's, because they are the same
// scheme and a second spelling of either is a 401 with no other symptom.
const (
	HeaderInternalToken = "x-internal-token"
	HeaderActingUser    = "x-acting-user-id"
)

// PushBasePath is where the API mounts the internal push route.
const PushBasePath = "/internal/workspaces"

// DefaultPushTimeout bounds one push.
//
// Three minutes, against internal/engine's thirty seconds for a container wake.
// The API's half is a secret scan over every commit being pushed plus a
// `git push` through the sandbox's egress proxy to github.com, and a first push
// of a whole repository is the slow case. A client that asked to push would
// rather wait than be told the request failed while it succeeds anyway — which
// is exactly what a short deadline produces here, because a cancelled HTTP
// request does not cancel a push already in flight.
const DefaultPushTimeout = 3 * time.Minute

// PushRequest is the client's `vcs:push`, minus the workspace (which comes from
// the room, never from the payload).
type PushRequest struct {
	Remote string `json:"remote,omitempty"`
	Branch string `json:"branch,omitempty"`
}

// SecretFinding is one thing the API's pre-push scan found.
//
// `Preview` IS REDACTED ON THE API SIDE and this package never widens it. The
// whole value of naming file and line is that somebody can go and look; putting
// the matched secret on a WebSocket to every client that asked would make the
// scan itself the leak.
type SecretFinding struct {
	Path    string `json:"path"`
	Line    int    `json:"line"`
	Rule    string `json:"rule"`
	Preview string `json:"preview"`
}

// PushResult is the API's answer to a push that happened.
type PushResult struct {
	WorkspaceID string `json:"workspaceId"`
	Remote      string `json:"remote"`
	Branch      string `json:"branch"`
	RemoteRef   string `json:"remoteRef"`
	SHA         string `json:"sha"`
	Forced      bool   `json:"forced"`
	// Scanned is how many changed files the pre-push scan read. Reported so a
	// "0 files scanned" push is visible rather than reassuring.
	Scanned int `json:"scanned"`
}

// PushRefused is the API answering with a REASON rather than a result.
//
// It is not a transport failure and not a bug: a 409 with findings, a 503 with
// no GitHub App, a 404 for a non-owner. The socket layer turns it into
// `vcs:error` with the API's own code, so the panel can branch on
// `SECRET_DETECTED` to render the findings list and on `GITHUB_NOT_CONFIGURED`
// to say the deployment has no credentials rather than blaming the user.
type PushRefused struct {
	Status   int
	Code     string
	Message  string
	Findings []SecretFinding
}

func (e *PushRefused) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("vcs: push refused: %s (%s)", e.Message, e.Code)
	}
	return fmt.Sprintf("vcs: push refused: HTTP %d", e.Status)
}

// ErrPushUnreachable wraps a transport failure reaching the API. Retryable,
// unlike every *PushRefused.
var ErrPushUnreachable = errors.New("vcs: the API is unreachable")

// PushClientOptions configures a PushClient.
type PushClientOptions struct {
	// BaseURL is the API origin — `http://api:3000` on the compose network.
	BaseURL string
	// Secret is INTERNAL_SHARED_SECRET. Empty disables the client: see
	// Configured, and the boot warning in cmd/hubd.
	Secret  string
	Timeout time.Duration
	HTTP    *http.Client
	Log     *slog.Logger
}

// PushClient calls the API's internal push route.
type PushClient struct {
	baseURL string
	secret  string
	timeout time.Duration
	http    *http.Client
	log     *slog.Logger
}

// NewPushClient builds a PushClient with working defaults.
func NewPushClient(o PushClientOptions) *PushClient {
	if o.Timeout <= 0 {
		o.Timeout = DefaultPushTimeout
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	if o.HTTP == nil {
		// NO client-level Timeout: the deadline is the context's, so a caller
		// that already has a shorter one is not overridden by a longer one here.
		o.HTTP = &http.Client{}
	}
	return &PushClient{
		baseURL: strings.TrimRight(o.BaseURL, "/"),
		secret:  o.Secret,
		timeout: o.Timeout,
		http:    o.HTTP,
		log:     o.Log,
	}
}

// Configured reports whether this client can make a call at all. A hub with no
// INTERNAL_SHARED_SECRET serves every other `vcs:*` event and answers
// `vcs:push` with `not_implemented`, which is the honest reply.
func (c *PushClient) Configured() bool { return c.secret != "" && c.baseURL != "" }

// Push forwards one push and relays the answer.
func (c *PushClient) Push(ctx context.Context, workspaceID, actingUserID string, req PushRequest) (PushResult, error) {
	if !c.Configured() {
		return PushResult{}, ErrPushNotConfigured
	}
	if actingUserID == "" {
		return PushResult{}, errors.New("vcs: no acting user")
	}

	body, err := json.Marshal(req)
	if err != nil {
		return PushResult{}, err
	}

	endpoint := fmt.Sprintf("%s%s/%s/scm/push", c.baseURL, PushBasePath, url.PathEscape(workspaceID))
	callCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(callCtx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return PushResult{}, err
	}
	httpReq.Header.Set(HeaderInternalToken, c.secret)
	httpReq.Header.Set(HeaderActingUser, actingUserID)
	httpReq.Header.Set("content-type", "application/json")
	httpReq.Header.Set("accept", "application/json")

	resp, err := c.http.Do(httpReq)
	if err != nil {
		return PushResult{}, fmt.Errorf("%w: %w", ErrPushUnreachable, err)
	}
	defer func() {
		// Drain before close, or the connection cannot be reused.
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
		_ = resp.Body.Close()
	}()

	// The findings list is the reason the cap is a megabyte rather than the
	// 64 KiB the lifecycle client uses: a scan that found a hundred things in a
	// generated file is a legitimate, large answer.
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return PushResult{}, fmt.Errorf("vcs: push: unreadable response: %w", err)
	}

	if resp.StatusCode == http.StatusOK {
		var out PushResult
		if err := json.Unmarshal(raw, &out); err != nil {
			return PushResult{}, fmt.Errorf("vcs: push: unreadable response: %w", err)
		}
		return out, nil
	}
	return PushResult{}, refusalFrom(resp.StatusCode, raw)
}

// refusalFrom reads the API's error envelope.
//
// BEST EFFORT, AND NEVER FATAL. A 502 from a proxy is HTML and a 401 from the
// route guard is `{"error":"Invalid internal credentials"}`; neither should turn
// into "the hub could not parse the failure". An unreadable body still yields a
// *PushRefused carrying the status, which is the one fact that is always there.
func refusalFrom(status int, raw []byte) error {
	out := &PushRefused{Status: status}

	var env struct {
		Error json.RawMessage `json:"error"`
	}
	if json.Unmarshal(raw, &env) == nil && len(env.Error) > 0 {
		var flat string
		if json.Unmarshal(env.Error, &flat) == nil {
			out.Code = flat
			out.Message = flat
		} else {
			var nested struct {
				Code     string          `json:"code"`
				Message  string          `json:"message"`
				Findings []SecretFinding `json:"findings"`
			}
			if json.Unmarshal(env.Error, &nested) == nil {
				out.Code = nested.Code
				out.Message = nested.Message
				out.Findings = nested.Findings
			}
		}
	}
	if out.Code == "" {
		out.Code = "push_failed"
	}
	if out.Message == "" {
		out.Message = fmt.Sprintf("the API answered HTTP %d", status)
	}
	return out
}
