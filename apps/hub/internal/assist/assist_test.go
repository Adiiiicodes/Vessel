package assist_test

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/assist"
)

// ─── a sink that records what reached the client ─────────────────────────────

type frame struct {
	kind    string // chunk | done | error
	text    string
	code    string
	message string
	usage   assist.Usage
	model   string
}

type sink struct {
	mu     sync.Mutex
	frames []frame
	got    chan struct{}
}

func newSink() *sink { return &sink{got: make(chan struct{}, 64)} }

func (s *sink) push(f frame) {
	s.mu.Lock()
	s.frames = append(s.frames, f)
	s.mu.Unlock()
	select {
	case s.got <- struct{}{}:
	default:
	}
}

func (s *sink) Chunk(_, text string) { s.push(frame{kind: "chunk", text: text}) }
func (s *sink) Done(_ string, u assist.Usage, model string) {
	s.push(frame{kind: "done", usage: u, model: model})
}
func (s *sink) Fail(_, code, message string) {
	s.push(frame{kind: "error", code: code, message: message})
}

func (s *sink) snapshot() []frame {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]frame(nil), s.frames...)
}

// waitTerminal blocks until a `done` or an `error` has been delivered.
func (s *sink) waitTerminal(t *testing.T) frame {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		for _, f := range s.snapshot() {
			if f.kind == "done" || f.kind == "error" {
				return f
			}
		}
		select {
		case <-s.got:
		case <-deadline:
			t.Fatalf("no terminal frame; got %+v", s.snapshot())
		}
	}
}

func (s *sink) chunks() []string {
	var out []string
	for _, f := range s.snapshot() {
		if f.kind == "chunk" {
			out = append(out, f.text)
		}
	}
	return out
}

// ─── helpers ─────────────────────────────────────────────────────────────────

func manager(t *testing.T, h http.Handler) (*assist.Manager, *httptest.Server) {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return assist.New(assist.Options{
		BaseURL: srv.URL,
		Secret:  "the-shared-secret",
		Timeout: 5 * time.Second,
	}), srv
}

func req(kind assist.Kind, id string) assist.Request {
	return assist.Request{
		Kind:         kind,
		RequestID:    id,
		WorkspaceID:  "0d4e058b-767f-452c-b315-b755ce484cc0",
		ActingUserID: "00000000-0000-4000-8000-000000000001",
		File:         assist.File{Path: "src/billing.js", Language: "javascript"},
		Content:      "const RATE = 0.2;\n",
		Cursor:       assist.Cursor{Line: 1, Col: 5},
	}
}

func sse(w http.ResponseWriter, lines ...string) {
	w.Header().Set("content-type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	f, _ := w.(http.Flusher)
	for _, l := range lines {
		_, _ = io.WriteString(w, l+"\n")
		if f != nil {
			f.Flush()
		}
	}
}

// ─── tests ───────────────────────────────────────────────────────────────────

// The happy path, and the framing details that are easy to get wrong: a
// `: keepalive` comment is NOT a frame, `id:` lines are framing rather than
// content, and the terminal `done` carries the usage the API metered.
func TestAStreamIsRelayedFrameByFrame(t *testing.T) {
	t.Parallel()
	var body []byte
	var headers http.Header
	m, _ := manager(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ = io.ReadAll(r.Body)
		headers = r.Header.Clone()
		sse(w,
			": keepalive", "",
			"id: 1", "event: chunk", `data: {"requestId":"r1","text":"This"}`, "",
			"id: 2", "event: chunk", `data: {"requestId":"r1","text":" code"}`, "",
			": keepalive", "",
			"id: 3", "event: done",
			`data: {"requestId":"r1","usage":{"promptTokens":198,"completionTokens":44,"costUsd":0.0001694},"model":"google/gemini-2.5-flash"}`,
			"")
	}))

	s := newSink()
	m.Start("conn-1", req(assist.KindExplain, "r1"), s)
	final := s.waitTerminal(t)

	if got := strings.Join(s.chunks(), ""); got != "This code" {
		t.Fatalf("chunks reassembled to %q", got)
	}
	if final.kind != "done" || final.model != "google/gemini-2.5-flash" {
		t.Fatalf("terminal frame %+v", final)
	}
	if final.usage.PromptTokens != 198 || final.usage.CompletionTokens != 44 {
		t.Fatalf("usage %+v", final.usage)
	}
	if final.usage.CostUsd != 0.0001694 {
		t.Fatalf("cost %v", final.usage.CostUsd)
	}

	// The two headers, and the body the API's schema expects.
	if headers.Get("x-internal-token") != "the-shared-secret" {
		t.Errorf("x-internal-token %q", headers.Get("x-internal-token"))
	}
	if headers.Get("x-acting-user-id") != "00000000-0000-4000-8000-000000000001" {
		t.Errorf("x-acting-user-id %q", headers.Get("x-acting-user-id"))
	}
	var sent map[string]any
	if err := json.Unmarshal(body, &sent); err != nil {
		t.Fatalf("body: %v (%s)", err, body)
	}
	for _, k := range []string{"workspaceId", "requestId", "file", "content", "cursor"} {
		if _, ok := sent[k]; !ok {
			t.Errorf("body is missing %q: %s", k, body)
		}
	}
	// OPTIONAL FIELDS ARE OMITTED, not sent empty: the API defaults `level` per
	// flow and treats an empty `errorText` on /diagnose as a schema failure, so
	// `""` would turn "not supplied" into "supplied as nothing".
	for _, k := range []string{"selection", "errorText", "model", "level"} {
		if _, ok := sent[k]; ok {
			t.Errorf("body carries an empty %q: %s", k, body)
		}
	}
}

// The URL is one of exactly three, and the kind is the last path segment — so
// an unvalidated kind would be a client-chosen path. ValidKind is the only
// thing between the two.
func TestTheKindIsThePathAndOnlyThreeAreAccepted(t *testing.T) {
	t.Parallel()
	var paths []string
	var mu sync.Mutex
	m, _ := manager(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.Path)
		mu.Unlock()
		sse(w, "event: done", `data: {"requestId":"r","usage":{},"model":"m"}`, "")
	}))

	for _, k := range []assist.Kind{assist.KindComplete, assist.KindExplain, assist.KindDiagnose} {
		s := newSink()
		m.Start("conn-1", req(k, "r-"+string(k)), s)
		if f := s.waitTerminal(t); f.kind != "done" {
			t.Fatalf("%s: %+v", k, f)
		}
	}
	mu.Lock()
	got := strings.Join(paths, " ")
	mu.Unlock()
	want := "/internal/assist/complete /internal/assist/explain /internal/assist/diagnose"
	if got != want {
		t.Fatalf("paths %q, want %q", got, want)
	}

	s := newSink()
	m.Start("conn-1", req(assist.Kind("../../workspaces"), "r-bad"), s)
	if f := s.waitTerminal(t); f.code != assist.CodeInvalidPayload {
		t.Fatalf("an unknown kind reached the network: %+v", f)
	}
}

// EVERYTHING THAT CAN FAIL WITH A STATUS CODE fails before a byte of stream —
// the API decides all of it above its SSE headers — and each one has to arrive
// as a typed frame rather than a generic failure, because the client's response
// to each differs: retry, tell the user, or disable the feature.
func TestNonStreamFailuresAreTypedFrames(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   string
	}{
		{"non-member", 404, `{"error":"not_found"}`, assist.CodeNotFound},
		{"bad secret", 401, `{"error":"Invalid internal credentials"}`, assist.CodeInternal},
		{"no provider", 503, `{"error":{"code":"ASSIST_PROVIDER_NOT_CONFIGURED"}}`, assist.CodeNotConfigured},
		{"bad model", 400, `{"error":{"code":"ASSIST_MODEL_NOT_ALLOWED"}}`, assist.CodeModelNotAllowed},
		{"schema", 400, `{"error":{"code":"VALIDATION_ERROR"}}`, assist.CodeInvalidPayload},
		{"too large", 413, `{"error":"too big"}`, assist.CodeInvalidPayload},
		{"rate limited", 429, `{"error":"slow down"}`, assist.CodeUnavailable},
		{"other", 502, `{"error":"upstream"}`, assist.CodeInternal},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			m, _ := manager(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			s := newSink()
			m.Start("conn-1", req(assist.KindExplain, "r1"), s)
			f := s.waitTerminal(t)
			if f.kind != "error" || f.code != tc.want {
				t.Fatalf("got %+v, want code %q", f, tc.want)
			}
			// A 401 is a DEPLOYMENT fault; the browser is told the feature is
			// unavailable and never that a secret does not match.
			if tc.status == 401 && strings.Contains(strings.ToLower(f.message), "credential") {
				t.Fatalf("the message names the credential: %q", f.message)
			}
		})
	}
}

// An `error` frame mid-stream is the API's only way to report a problem once
// its SSE headers are out, and its `code` is relayed VERBATIM — re-spelling
// `rate_limited` as something hub-shaped would make a client learn two
// vocabularies for one condition.
func TestAnErrorFrameIsRelayedWithItsOwnCode(t *testing.T) {
	t.Parallel()
	m, _ := manager(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		sse(w,
			"event: chunk", `data: {"text":"partial"}`, "",
			"event: error", `data: {"code":"rate_limited","message":"upstream said no"}`, "")
	}))
	s := newSink()
	m.Start("conn-1", req(assist.KindComplete, "r1"), s)
	f := s.waitTerminal(t)
	if f.kind != "error" || f.code != "rate_limited" || f.message != "upstream said no" {
		t.Fatalf("%+v", f)
	}
	if len(s.chunks()) != 1 {
		t.Fatalf("the chunk before the error was lost: %+v", s.snapshot())
	}
}

// EXACTLY ONE TERMINAL FRAME PER REQUEST, even when the stream is truncated.
// The API promises a `done` on every path, so a stream that just stops is the
// API dying mid-answer — and a client with no terminal frame waits on that
// request id forever.
func TestATruncatedStreamStillTerminates(t *testing.T) {
	t.Parallel()
	m, _ := manager(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		sse(w, "event: chunk", `data: {"text":"half a sen"}`, "")
	}))
	s := newSink()
	m.Start("conn-1", req(assist.KindExplain, "r1"), s)
	if f := s.waitTerminal(t); f.code != assist.CodeUnavailable {
		t.Fatalf("%+v", f)
	}
}

// An SSE event this hub does not know is DROPPED, not relayed. Rule 1 of the
// socket contract applies in this direction too: a name the hub cannot vouch
// for must not become a frame in somebody's editor.
func TestUnknownSseEventsAreDropped(t *testing.T) {
	t.Parallel()
	m, _ := manager(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		sse(w,
			"event: thinking", `data: {"text":"hmm"}`, "",
			"event: chunk", `data: {"text":"real"}`, "",
			"event: done", `data: {"usage":{},"model":"m"}`, "")
	}))
	s := newSink()
	m.Start("conn-1", req(assist.KindExplain, "r1"), s)
	s.waitTerminal(t)
	if got := strings.Join(s.chunks(), ""); got != "real" {
		t.Fatalf("chunks %q", got)
	}
}

// ─── cancellation ────────────────────────────────────────────────────────────

// blockingManager builds a manager whose upstream streams one chunk and then
// waits for the client to go away, reporting when it does. That report is the
// ONLY way to assert the thing that matters: the upstream request is ABORTED,
// which is what makes the API's `request.raw.on('close')` fire and stops the
// provider generating output nobody will read.
//
// The handler also unblocks when the test ends, because httptest's Close waits
// for outstanding requests and a test that leaves one parked is a test that
// takes its whole timeout.
func blockingManager(t *testing.T) (*assist.Manager, chan string) {
	t.Helper()
	aborted := make(chan string, 8)
	stop := make(chan struct{})
	var once sync.Once
	release := func() { once.Do(func() { close(stop) }) }

	var n int
	var mu sync.Mutex
	m, _ := manager(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		n++
		id := fmt.Sprintf("upstream-%d", n)
		mu.Unlock()
		sse(w, "event: chunk", fmt.Sprintf(`data: {"text":"start-%s"}`, id), "")
		select {
		case <-r.Context().Done():
			select {
			case aborted <- id:
			default:
			}
		case <-stop:
		}
	}))
	// Registered AFTER manager(), so it runs BEFORE srv.Close in the LIFO
	// cleanup order.
	t.Cleanup(release)
	return m, aborted
}

// CANCEL-PREVIOUS-PER-CONNECTION, which is the rule the whole feature turns on:
// completion fires on keystrokes, and without this every superseded request
// generates to completion and bills for output nobody reads.
func TestANewRequestOfTheSameKindCancelsTheOneInFlight(t *testing.T) {
	t.Parallel()
	m, aborted := blockingManager(t)

	first := newSink()
	m.Start("conn-1", req(assist.KindComplete, "r1"), first)
	// Wait for the first to have actually reached the server, or the second
	// could supersede a request that has not been made and the abort would
	// never be observable.
	waitChunk(t, first)

	second := newSink()
	m.Start("conn-1", req(assist.KindComplete, "r2"), second)

	// The superseded request STILL GETS A TERMINAL FRAME, so a client can free
	// its state without a timeout.
	if f := first.waitTerminal(t); f.kind != "error" || f.code != assist.CodeCancelled {
		t.Fatalf("superseded request got %+v", f)
	}
	select {
	case <-aborted:
	case <-time.After(5 * time.Second):
		t.Fatal("the upstream request was never aborted")
	}
}

// …but only of the SAME KIND. A completion racing in the background must not
// cancel the explanation the user is reading.
func TestADifferentKindDoesNotCancel(t *testing.T) {
	t.Parallel()
	m, aborted := blockingManager(t)

	explain := newSink()
	m.Start("conn-1", req(assist.KindExplain, "r1"), explain)
	waitChunk(t, explain)

	complete := newSink()
	m.Start("conn-1", req(assist.KindComplete, "r2"), complete)
	waitChunk(t, complete)

	select {
	case id := <-aborted:
		t.Fatalf("a different kind aborted a live stream (%s)", id)
	case <-time.After(300 * time.Millisecond):
	}
	if got := len(explain.snapshot()); got != 1 {
		t.Fatalf("the explain stream was disturbed: %+v", explain.snapshot())
	}
}

// The same connection's requests are cancelled; ANOTHER connection's are not.
// Two people in one workspace are two connections, and one of them typing must
// not cancel the other's question.
func TestAnotherConnectionIsUnaffected(t *testing.T) {
	t.Parallel()
	m, aborted := blockingManager(t)

	a := newSink()
	m.Start("conn-a", req(assist.KindComplete, "r1"), a)
	waitChunk(t, a)

	b := newSink()
	m.Start("conn-b", req(assist.KindComplete, "r2"), b)
	waitChunk(t, b)

	select {
	case <-aborted:
		t.Fatal("one connection's request cancelled another's")
	case <-time.After(300 * time.Millisecond):
	}
}

func TestExplicitCancelStopsTheStream(t *testing.T) {
	t.Parallel()
	m, aborted := blockingManager(t)

	s := newSink()
	m.Start("conn-1", req(assist.KindDiagnose, "r1"), s)
	waitChunk(t, s)

	if !m.Cancel("conn-1", "r1") {
		t.Fatal("Cancel reported nothing to cancel")
	}
	if f := s.waitTerminal(t); f.code != assist.CodeCancelled {
		t.Fatalf("%+v", f)
	}
	select {
	case <-aborted:
	case <-time.After(5 * time.Second):
		t.Fatal("the upstream request was never aborted")
	}

	// A STALE ID IS A NO-OP, not an error: a `done` in flight crossing a cancel
	// is normal, and answering it would make every just-too-late cancel look
	// like a failure.
	if m.Cancel("conn-1", "r1") {
		t.Fatal("cancelling a finished request reported success")
	}
	if m.Cancel("conn-1", "never-existed") {
		t.Fatal("cancelling an unknown id reported success")
	}
}

// A disconnect aborts the stream and sends NOTHING: there is nobody left to
// deliver a terminal frame to, and writing one into a closed connection's queue
// is noise in the eviction path.
func TestClosingAConnectionAbortsWithoutAFrame(t *testing.T) {
	t.Parallel()
	m, aborted := blockingManager(t)

	s := newSink()
	m.Start("conn-1", req(assist.KindExplain, "r1"), s)
	waitChunk(t, s)
	if m.Count() != 1 {
		t.Fatalf("Count() = %d, want 1", m.Count())
	}

	m.CloseConnection("conn-1")
	select {
	case <-aborted:
	case <-time.After(5 * time.Second):
		t.Fatal("the upstream request was never aborted")
	}

	time.Sleep(150 * time.Millisecond)
	for _, f := range s.snapshot() {
		if f.kind == "error" || f.kind == "done" {
			t.Fatalf("a terminal frame was sent to a gone connection: %+v", f)
		}
	}
	if m.Count() != 0 {
		t.Fatalf("Count() = %d after the connection closed", m.Count())
	}
}

func TestShutdownAbortsEverything(t *testing.T) {
	t.Parallel()
	m, aborted := blockingManager(t)

	a, b := newSink(), newSink()
	m.Start("conn-a", req(assist.KindExplain, "r1"), a)
	m.Start("conn-b", req(assist.KindComplete, "r2"), b)
	waitChunk(t, a)
	waitChunk(t, b)

	m.Shutdown()
	for i := 0; i < 2; i++ {
		select {
		case <-aborted:
		case <-time.After(5 * time.Second):
			t.Fatalf("only %d of 2 streams were aborted", i)
		}
	}
	if m.Count() != 0 {
		t.Fatalf("Count() = %d after shutdown", m.Count())
	}
}

// An unconfigured manager makes no request and says why, rather than producing
// a 401 per keystroke against the API.
func TestAnUnconfiguredManagerNeverCallsTheAPI(t *testing.T) {
	t.Parallel()
	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { calls++ }))
	defer srv.Close()

	m := assist.New(assist.Options{BaseURL: srv.URL})
	if m.Configured() {
		t.Fatal("a manager with no secret reports itself configured")
	}
	s := newSink()
	m.Start("conn-1", req(assist.KindExplain, "r1"), s)
	if f := s.waitTerminal(t); f.code != assist.CodeNotConfigured {
		t.Fatalf("%+v", f)
	}
	if calls != 0 {
		t.Fatalf("made %d calls with no credential", calls)
	}
}

func waitChunk(t *testing.T, s *sink) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		if len(s.chunks()) > 0 {
			return
		}
		select {
		case <-s.got:
		case <-deadline:
			t.Fatalf("no chunk arrived; got %+v", s.snapshot())
		}
	}
}
