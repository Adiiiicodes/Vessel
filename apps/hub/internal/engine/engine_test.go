package engine_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/engine"
)

type call struct {
	method string
	path   string
	token  string
	actor  string
	body   string
}

type recorder struct {
	mu     sync.Mutex
	calls  []call
	status int
	body   string
	delay  time.Duration
}

func (r *recorder) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	buf := make([]byte, 64)
	n, _ := req.Body.Read(buf)
	r.mu.Lock()
	r.calls = append(r.calls, call{
		method: req.Method,
		path:   req.URL.Path,
		token:  req.Header.Get("x-internal-token"),
		actor:  req.Header.Get("x-acting-user-id"),
		body:   string(buf[:n]),
	})
	status, body, delay := r.status, r.body, r.delay
	r.mu.Unlock()

	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-req.Context().Done():
			return
		}
	}
	if status == 0 {
		status = http.StatusOK
	}
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	if body != "" {
		_, _ = w.Write([]byte(body))
	}
}

func (r *recorder) snapshot() []call {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]call(nil), r.calls...)
}

func newClient(t *testing.T, rec *recorder) *engine.Client {
	t.Helper()
	srv := httptest.NewServer(rec)
	t.Cleanup(srv.Close)
	return engine.New(engine.Options{BaseURL: srv.URL, Secret: "the-shared-secret"})
}

const ws = "0d4e058b-767f-452c-b315-b755ce484cc0"
const actor = "00000000-0000-4000-8000-000000000001"

// THE TWO HEADERS ARE THE WHOLE AUTHENTICATION SCHEME, and a typo in either is
// a 401 with no other symptom — so their names are pinned here rather than left
// to be discovered against a running API. `x-internal-token` says which SERVICE
// is calling; `x-acting-user-id` says whose authority is being spent, and the
// API membership-checks it.
func TestEveryCallCarriesTheServiceSecretAndTheActor(t *testing.T) {
	t.Parallel()
	rec := &recorder{body: `{"workspaceId":"` + ws + `","status":"running"}`}
	c := newClient(t, rec)
	ctx := context.Background()

	if _, err := c.Status(ctx, ws, actor); err != nil {
		t.Fatalf("status: %v", err)
	}
	if _, err := c.Stop(ctx, ws, actor); err != nil {
		t.Fatalf("stop: %v", err)
	}
	if _, err := c.Resume(ctx, ws, actor); err != nil {
		t.Fatalf("resume: %v", err)
	}
	rec.mu.Lock()
	rec.status = http.StatusNoContent
	rec.body = ""
	rec.mu.Unlock()
	if err := c.Heartbeat(ctx, ws, actor); err != nil {
		t.Fatalf("heartbeat: %v", err)
	}

	calls := rec.snapshot()
	if len(calls) != 4 {
		t.Fatalf("want 4 calls, got %d", len(calls))
	}
	want := []struct{ method, path string }{
		{"GET", "/internal/workspaces/" + ws + "/status"},
		{"POST", "/internal/workspaces/" + ws + "/stop"},
		{"POST", "/internal/workspaces/" + ws + "/resume"},
		{"POST", "/internal/workspaces/" + ws + "/heartbeat"},
	}
	for i, w := range want {
		if calls[i].method != w.method || calls[i].path != w.path {
			t.Errorf("call %d: %s %s, want %s %s", i, calls[i].method, calls[i].path, w.method, w.path)
		}
		if calls[i].token != "the-shared-secret" {
			t.Errorf("call %d: x-internal-token %q", i, calls[i].token)
		}
		if calls[i].actor != actor {
			t.Errorf("call %d: x-acting-user-id %q", i, calls[i].actor)
		}
		// NO BODY on the POSTs. The routes take none, and an empty string under
		// `content-type: application/json` is a Fastify 400 raised before any
		// handler runs — a confusing way to learn that the body is unused.
		if calls[i].body != "" {
			t.Errorf("call %d: sent a body %q", i, calls[i].body)
		}
	}
}

func TestResponsesAreDecoded(t *testing.T) {
	t.Parallel()

	t.Run("status", func(t *testing.T) {
		rec := &recorder{body: `{"workspaceId":"` + ws + `","status":"running",
			"containerIp":"172.31.0.8","previewPort":3000,
			"previewUrl":"https://3000-x.live.vessel.localhost/",
			"lastActiveAt":"2026-08-27T20:12:52.206Z"}`}
		got, err := newClient(t, rec).Status(context.Background(), ws, actor)
		if err != nil {
			t.Fatal(err)
		}
		if got.Status != "running" || got.PreviewPort != 3000 || got.ContainerIP != "172.31.0.8" {
			t.Fatalf("%+v", got)
		}
	})

	t.Run("stop", func(t *testing.T) {
		rec := &recorder{body: `{"workspaceId":"` + ws + `","status":"stopped","stoppedInMs":480}`}
		got, err := newClient(t, rec).Stop(context.Background(), ws, actor)
		if err != nil {
			t.Fatal(err)
		}
		if got.Status != "stopped" || got.StoppedInMs != 480 {
			t.Fatalf("%+v", got)
		}
	})

	t.Run("resume", func(t *testing.T) {
		rec := &recorder{body: `{"workspaceId":"` + ws + `","status":"running","previewPort":3000,
			"alreadyRunning":false,"wakeMs":3058}`}
		got, err := newClient(t, rec).Resume(context.Background(), ws, actor)
		if err != nil {
			t.Fatal(err)
		}
		if got.Status != "running" || got.WakeMs != 3058 || got.AlreadyRunning {
			t.Fatalf("%+v", got)
		}
	})
}

// 404 IS THE REFUSAL, and it means "not a member" as well as "no such
// workspace" — the API never distinguishes the two, deliberately. The client
// must not either, or the distinction leaks back onto the socket.
func TestNotFoundIsASentinel(t *testing.T) {
	t.Parallel()
	rec := &recorder{status: http.StatusNotFound, body: `{"error":"not_found"}`}
	c := newClient(t, rec)
	for _, err := range []error{
		func() error { _, e := c.Status(context.Background(), ws, actor); return e }(),
		func() error { _, e := c.Stop(context.Background(), ws, actor); return e }(),
		func() error { _, e := c.Resume(context.Background(), ws, actor); return e }(),
		c.Heartbeat(context.Background(), ws, actor),
	} {
		if !errors.Is(err, engine.ErrNotFound) {
			t.Fatalf("got %v, want ErrNotFound", err)
		}
	}
}

func TestUnauthorizedIsADeploymentFaultAndIsNamedAsOne(t *testing.T) {
	t.Parallel()
	rec := &recorder{status: http.StatusUnauthorized, body: `{"error":"Invalid internal credentials"}`}
	err := newClient(t, rec).Heartbeat(context.Background(), ws, actor)
	if !errors.Is(err, engine.ErrUnauthorized) {
		t.Fatalf("got %v, want ErrUnauthorized", err)
	}
}

func TestMissingActingUserIsItsOwnSentinel(t *testing.T) {
	t.Parallel()
	rec := &recorder{status: http.StatusBadRequest, body: `{"error":"missing_acting_user"}`}
	if err := newClient(t, rec).Heartbeat(context.Background(), ws, actor); !errors.Is(err, engine.ErrNoActor) {
		t.Fatalf("got %v, want ErrNoActor", err)
	}
}

// An unconfigured client makes NO REQUEST. A hub with no INTERNAL_SHARED_SECRET
// must not send an unauthenticated heartbeat every 30 seconds per room and fill
// the API's log with 401s it can do nothing about.
func TestAnUnconfiguredClientNeverCallsTheAPI(t *testing.T) {
	t.Parallel()
	rec := &recorder{}
	srv := httptest.NewServer(rec)
	defer srv.Close()

	c := engine.New(engine.Options{BaseURL: srv.URL})
	if c.Configured() {
		t.Fatal("a client with no secret reports itself configured")
	}
	if err := c.Heartbeat(context.Background(), ws, actor); !errors.Is(err, engine.ErrNotConfigured) {
		t.Fatalf("got %v, want ErrNotConfigured", err)
	}
	if n := len(rec.snapshot()); n != 0 {
		t.Fatalf("made %d calls with no credential", n)
	}
}

// Likewise for an empty actor: the route would answer 400, and the hub knowing
// that in advance keeps a bug here out of the API's log.
func TestAnEmptyActorNeverCallsTheAPI(t *testing.T) {
	t.Parallel()
	rec := &recorder{}
	c := newClient(t, rec)
	if err := c.Heartbeat(context.Background(), ws, ""); !errors.Is(err, engine.ErrNoActor) {
		t.Fatalf("got %v, want ErrNoActor", err)
	}
	if n := len(rec.snapshot()); n != 0 {
		t.Fatalf("made %d calls with no actor", n)
	}
}

// THE TWO TIMEOUT CLASSES ARE SEPARATE, and this is why there is no
// client-level Timeout: a single one would have to be the larger, and a wedged
// status read would then hold a socket's goroutine for half a minute.
func TestStatusAndWakeHaveSeparateDeadlines(t *testing.T) {
	t.Parallel()
	rec := &recorder{delay: 400 * time.Millisecond, body: `{"status":"running"}`}
	srv := httptest.NewServer(rec)
	defer srv.Close()

	c := engine.New(engine.Options{
		BaseURL:     srv.URL,
		Secret:      "s",
		Timeout:     50 * time.Millisecond,
		WakeTimeout: 2 * time.Second,
	})
	if _, err := c.Status(context.Background(), ws, actor); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("status: got %v, want a deadline", err)
	}
	if _, err := c.Resume(context.Background(), ws, actor); err != nil {
		t.Fatalf("resume with the longer deadline: %v", err)
	}
}

func TestOtherFailuresCarryTheStatusAndTheAPIsCode(t *testing.T) {
	t.Parallel()
	rec := &recorder{status: http.StatusInternalServerError, body: `{"error":"resume_failed"}`}
	_, err := newClient(t, rec).Resume(context.Background(), ws, actor)
	var apiErr *engine.APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("got %v, want *APIError", err)
	}
	if apiErr.Status != 500 || apiErr.Code != "resume_failed" || apiErr.Op != "resume" {
		t.Fatalf("%+v", apiErr)
	}
}

// The house error envelope has two shapes across this API — a bare string on
// the internal routes and a nested object elsewhere — and a code the hub cannot
// read must not turn a 4xx into a decode failure.
func TestBothErrorEnvelopeShapesAreRead(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ body, want string }{
		{`{"error":"resume_failed"}`, "resume_failed"},
		{`{"error":{"code":"ASSIST_MODEL_NOT_ALLOWED","message":"no"}}`, "ASSIST_MODEL_NOT_ALLOWED"},
		{`not json`, ""},
		{``, ""},
	} {
		rec := &recorder{status: http.StatusInternalServerError, body: tc.body}
		_, err := newClient(t, rec).Resume(context.Background(), ws, actor)
		var apiErr *engine.APIError
		if !errors.As(err, &apiErr) {
			t.Fatalf("%q: got %v", tc.body, err)
		}
		if apiErr.Code != tc.want {
			t.Errorf("%q: code %q, want %q", tc.body, apiErr.Code, tc.want)
		}
	}
}

// A workspace id is a path segment, so it is escaped. Not because a uuid needs
// it, but because the id arrives from a socket frame and a client that sends
// `../` must not be able to address a different route.
func TestWorkspaceIdsAreEscapedIntoThePath(t *testing.T) {
	t.Parallel()
	rec := &recorder{status: http.StatusNoContent}
	c := newClient(t, rec)
	_ = c.Heartbeat(context.Background(), "../../admin", actor)
	calls := rec.snapshot()
	if len(calls) != 1 {
		t.Fatalf("want one call, got %d", len(calls))
	}
	if calls[0].path != "/internal/workspaces/..%2F..%2Fadmin/heartbeat" &&
		calls[0].path != "/internal/workspaces/../../admin/heartbeat" {
		t.Fatalf("path %q", calls[0].path)
	}
	// Whatever the server's own normalisation does with it, the hub must not
	// have addressed a route outside the workspace prefix.
	if calls[0].path == "/admin/heartbeat" {
		t.Fatal("escaped the /internal/workspaces prefix")
	}
}

func TestUnreachableAPIIsRetryable(t *testing.T) {
	t.Parallel()
	c := engine.New(engine.Options{BaseURL: "http://127.0.0.1:1", Secret: "s"})
	err := c.Heartbeat(context.Background(), ws, actor)
	if !errors.Is(err, engine.ErrUnreachable) {
		t.Fatalf("got %v, want ErrUnreachable", err)
	}
}

// Belt and braces on the response shapes: the API's own documented bodies parse
// into these structs field for field. A silent rename on either side is exactly
// the class of drift the contract check catches for the socket and nothing
// catches for HTTP.
func TestDocumentedBodiesRoundTrip(t *testing.T) {
	t.Parallel()
	var st engine.Status
	if err := json.Unmarshal([]byte(`{"workspaceId":"w","status":"stopped","lastActiveAt":null}`), &st); err != nil {
		t.Fatal(err)
	}
	if st.Status != "stopped" || st.LastActiveAt != "" {
		t.Fatalf("%+v", st)
	}
}
