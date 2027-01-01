package ws

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"vessel/apps/hub/internal/auth"
	"vessel/apps/hub/internal/collab"
	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// ─── fakes ───────────────────────────────────────────────────────────────────

type fakeVerifier struct{ valid map[string]string } // token → user id

func (f fakeVerifier) Verify(_ context.Context, token string) (*auth.Claims, error) {
	if token == "" {
		return nil, auth.ErrNoToken
	}
	uid, ok := f.valid[token]
	if !ok {
		return nil, auth.ErrInvalidToken
	}
	return &auth.Claims{
		UserID:   uid,
		JTI:      "jti-" + uid,
		IssuedAt: time.Now().Unix(),
		Expires:  time.Now().Add(time.Hour).Unix(),
	}, nil
}

type fakeDir struct {
	allow    map[string]bool // "workspace|user" → allowed
	names    map[string]string
	state    string
	stateErr error
}

func (d fakeDir) CanAccessWorkspace(_ context.Context, ws, user string) (bool, error) {
	return d.allow[ws+"|"+user], nil
}

func (d fakeDir) Username(_ context.Context, user string) (string, error) {
	n, ok := d.names[user]
	if !ok {
		return "", errors.New("no such user")
	}
	return n, nil
}

func (d fakeDir) WorkspaceState(_ context.Context, _ string) (string, error) {
	if d.stateErr != nil {
		return "", d.stateErr
	}
	if d.state == "" {
		return hub.StateUnassigned, nil
	}
	return d.state, nil
}

// ─── harness ─────────────────────────────────────────────────────────────────

type harness struct {
	t    *testing.T
	url  string
	hub  *hub.Hub
	dir  fakeDir
	srv  *httptest.Server
	beat chan string
}

func newHarness(t *testing.T, dir fakeDir, valid map[string]string,
	tweak ...func(*Handler)) *harness {
	t.Helper()
	h := hub.New(hub.Options{InstanceID: "test", SendBuffer: 32})
	beats := make(chan string, 8)
	handler := &Handler{
		Hub:      h,
		Verifier: fakeVerifier{valid: valid},
		Dir:      dir,
		// A REAL relay, not a stub. Its coalescing is what these tests are
		// implicitly asserting still delivers a single cursor update promptly —
		// a leading-edge window that delayed the first frame would show up here
		// as every one of them timing out.
		Collab: collab.New(collab.Options{Rooms: h}),
		Heartbeat: func(_ context.Context, workspaceID, _ string) {
			select {
			case beats <- workspaceID:
			default:
			}
		},
	}
	// The collaborators a particular test needs. Variadic so every existing
	// call site stays a two-liner and the tests that care about the engine or
	// the assistant say so in one line rather than in a second harness.
	for _, fn := range tweak {
		fn(handler)
	}
	if err := handler.Validate(); err != nil {
		t.Fatalf("handler is incomplete: %v", err)
	}
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return &harness{
		t:    t,
		url:  "ws" + strings.TrimPrefix(srv.URL, "http"),
		hub:  h,
		dir:  dir,
		srv:  srv,
		beat: beats,
	}
}

type peer struct {
	t    *testing.T
	conn *websocket.Conn
}

func (hs *harness) dial(query string, opts *websocket.DialOptions) (*peer, error) {
	hs.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, hs.url+query, opts)
	if err != nil {
		return nil, err
	}
	hs.t.Cleanup(func() { _ = conn.CloseNow() })
	return &peer{t: hs.t, conn: conn}, nil
}

func (p *peer) send(event string, payload string) {
	p.t.Helper()
	frame := []byte(`{"v":1,"event":"` + event + `","payload":` + payload + `}`)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := p.conn.Write(ctx, websocket.MessageText, frame); err != nil {
		p.t.Fatalf("write %s: %v", event, err)
	}
}

func (p *peer) sendRaw(raw string) {
	p.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := p.conn.Write(ctx, websocket.MessageText, []byte(raw)); err != nil {
		p.t.Fatalf("write raw: %v", err)
	}
}

// next reads one frame and returns its event name and raw payload.
func (p *peer) next() (string, json.RawMessage) {
	p.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, data, err := p.conn.Read(ctx)
	if err != nil {
		p.t.Fatalf("read: %v", err)
	}
	var env contract.Envelope
	if err := json.Unmarshal(data, &env); err != nil {
		p.t.Fatalf("not an envelope: %v (%s)", err, data)
	}
	if env.V != contract.ContractVersion {
		p.t.Fatalf("frame carries v=%d: %s", env.V, data)
	}
	return env.Event, env.Payload
}

// closeCode reads until the connection closes and returns the code.
func (p *peer) closeCode() int {
	p.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for {
		_, _, err := p.conn.Read(ctx)
		if err == nil {
			continue
		}
		code := websocket.CloseStatus(err)
		if code == -1 {
			p.t.Fatalf("connection ended without a close frame: %v", err)
		}
		return int(code)
	}
}

// ─── tests ───────────────────────────────────────────────────────────────────

// THE CLOSE CODE IS THE CONTRACT. A browser cannot read an HTTP status off a
// failed WebSocket handshake — it gets a bare `error` event and cannot tell "bad
// token" from "hub is down". So the hub upgrades and then closes with 4401,
// which IS readable, and this test pins the number.
func TestUnauthenticatedConnectionsAreClosedWith4401(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{names: map[string]string{"u1": "alice"}}, map[string]string{"good": "u1"})

	for _, q := range []string{"", "?token=", "?token=garbage"} {
		p, err := hs.dial(q, nil)
		if err != nil {
			t.Fatalf("dial %q: %v", q, err)
		}
		if code := p.closeCode(); code != hub.CloseUnauthorized {
			t.Fatalf("dial %q closed with %d, want %d", q, code, hub.CloseUnauthorized)
		}
	}
}

// A token that verifies but names a user row that is gone is a deleted account
// whose token has not expired. Same answer, not a 500.
func TestTokenForAMissingUserIsAlsoUnauthorized(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{names: map[string]string{}}, map[string]string{"good": "ghost"})
	p, err := hs.dial("?token=good", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if code := p.closeCode(); code != hub.CloseUnauthorized {
		t.Fatalf("closed with %d, want %d", code, hub.CloseUnauthorized)
	}
}

func TestTokenViaSubprotocol(t *testing.T) {
	t.Parallel()
	hs := newHarness(t,
		fakeDir{names: map[string]string{"u1": "alice"}, allow: map[string]bool{"ws-1|u1": true}},
		map[string]string{"good": "u1"})

	p, err := hs.dial("", &websocket.DialOptions{Subprotocols: []string{Subprotocol, "good"}})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if got := p.conn.Subprotocol(); got != Subprotocol {
		t.Fatalf("server selected %q, want %q — and it must never echo the token", got, Subprotocol)
	}
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	if event, _ := p.next(); event != contract.ServerWorkspaceJoined {
		t.Fatalf("first frame was %q", event)
	}
}

func TestTokenFrom(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		build  func(*http.Request)
		expect string
	}{
		{"query", func(r *http.Request) { r.URL.RawQuery = "token=abc" }, "abc"},
		{"subprotocol", func(r *http.Request) {
			r.Header.Set("Sec-WebSocket-Protocol", "bearer, abc")
		}, "abc"},
		{"subprotocol without spaces", func(r *http.Request) {
			r.Header.Set("Sec-WebSocket-Protocol", "bearer,abc")
		}, "abc"},
		{"subprotocol split across headers", func(r *http.Request) {
			r.Header.Add("Sec-WebSocket-Protocol", "bearer, abc")
			r.Header.Add("Sec-WebSocket-Protocol", "something-else")
		}, "abc"},
		{"bearer alone yields nothing", func(r *http.Request) {
			r.Header.Set("Sec-WebSocket-Protocol", "bearer")
		}, ""},
		// The subprotocol wins: a client that went to the trouble of using the
		// form that stays out of access logs should not have the leakier one win.
		{"subprotocol beats query", func(r *http.Request) {
			r.URL.RawQuery = "token=from-query"
			r.Header.Set("Sec-WebSocket-Protocol", "bearer, from-protocol")
		}, "from-protocol"},
		{"neither", func(r *http.Request) {}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/ws", nil)
			tc.build(r)
			if got := tokenFrom(r); got != tc.expect {
				t.Fatalf("got %q, want %q", got, tc.expect)
			}
		})
	}
}

// The join reply is the roster. This is the roster defect being closed: the
// second client must see the first one in the payload it is handed, without
// waiting for anybody to move.
func TestJoinDeliversTheRosterAndAnnouncesToPeers(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice", "u2": "bob"},
		allow: map[string]bool{"ws-1|u1": true, "ws-1|u2": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1", "t2": "u2"})

	alice, err := hs.dial("?token=t1", nil)
	if err != nil {
		t.Fatalf("dial alice: %v", err)
	}
	alice.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)

	event, payload := alice.next()
	if event != contract.ServerWorkspaceJoined {
		t.Fatalf("alice got %q first, want workspace:joined", event)
	}
	var joinedA hub.WorkspaceJoined
	if err := json.Unmarshal(payload, &joinedA); err != nil {
		t.Fatalf("payload: %v", err)
	}
	if joinedA.State != hub.StateRunning {
		t.Errorf("state %q, want running", joinedA.State)
	}
	if joinedA.You.Username != "alice" {
		t.Errorf("you.username %q, want alice", joinedA.You.Username)
	}
	if len(joinedA.Presence) != 1 {
		t.Fatalf("first joiner's roster: %+v", joinedA.Presence)
	}
	// Non-nil empty collections, or `presence.map` / `locks.map` throws on null.
	if joinedA.Locks == nil {
		t.Error("locks marshalled as null; it must be an empty array")
	}

	select {
	case ws := <-hs.beat:
		if ws != "ws-1" {
			t.Errorf("heartbeat kicked for %q", ws)
		}
	case <-time.After(2 * time.Second):
		t.Error("no heartbeat was kicked on join; a workspace can be seconds from the reaper")
	}

	bob, err := hs.dial("?token=t2", nil)
	if err != nil {
		t.Fatalf("dial bob: %v", err)
	}
	bob.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)

	event, payload = bob.next()
	if event != contract.ServerWorkspaceJoined {
		t.Fatalf("bob got %q first", event)
	}
	var joinedB hub.WorkspaceJoined
	_ = json.Unmarshal(payload, &joinedB)
	if len(joinedB.Presence) != 2 {
		t.Fatalf("bob's roster does not contain alice: %+v", joinedB.Presence)
	}
	names := map[string]bool{}
	for _, p := range joinedB.Presence {
		names[p.Username] = true
	}
	if !names["alice"] || !names["bob"] {
		t.Fatalf("roster carries ids without names: %+v", joinedB.Presence)
	}

	// And alice is told, on the room.
	event, payload = alice.next()
	if event != contract.ServerPresenceJoined {
		t.Fatalf("alice got %q, want presence:joined", event)
	}
	var pj hub.PresenceJoined
	_ = json.Unmarshal(payload, &pj)
	if pj.Presence.Username != "bob" {
		t.Fatalf("presence:joined names %q", pj.Presence.Username)
	}

	// Disconnect bob; alice must be told, with reason `disconnected`.
	_ = bob.conn.Close(websocket.StatusNormalClosure, "bye")
	event, payload = alice.next()
	if event != contract.ServerPresenceLeft {
		t.Fatalf("alice got %q, want presence:left", event)
	}
	var pl hub.PresenceLeft
	_ = json.Unmarshal(payload, &pl)
	if pl.Reason != hub.ReasonDisconnected || pl.UserID != "u2" {
		t.Fatalf("presence:left payload: %+v", pl)
	}
}

func TestUnauthorisedJoinIsNotFoundAndGrantsNoMembership(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{}, // nothing is allowed
	}, map[string]string{"t1": "u1"})

	p, err := hs.dial("?token=t1", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"someone-elses-workspace"}`)

	event, payload := p.next()
	if event != contract.ServerError {
		t.Fatalf("got %q, want error", event)
	}
	var e hub.ErrorPayload
	_ = json.Unmarshal(payload, &e)
	// 404-shaped, never 403: whether a workspace exists is not something a
	// caller without access learns by probing ids.
	if e.Code != hub.CodeNotFound {
		t.Fatalf("error code %q, want %q", e.Code, hub.CodeNotFound)
	}
	if e.Retryable {
		t.Error("a denied join is not retryable")
	}
	if e.Event != contract.ClientWorkspaceJoin {
		t.Errorf("error does not name the causing event: %+v", e)
	}
	if len(hs.hub.Participants("someone-elses-workspace")) != 0 {
		t.Fatal("a denied join still put the client in the room")
	}

	// And a subsequent collaboration frame is refused rather than routed.
	p.send(contract.ClientCursorUpdate, `{"path":"a.ts","position":{"line":1,"column":1}}`)
	event, payload = p.next()
	_ = json.Unmarshal(payload, &e)
	if event != contract.ServerError || e.Code != hub.CodeNotJoined {
		t.Fatalf("got %q/%q, want error/not_joined", event, e.Code)
	}
}

// The fan-out proof at the transport level: one client sends a cursor, the peer
// receives it enriched with the ACTOR, and the sender does not get it back.
func TestCursorFanOutEnrichesTheActorAndSkipsTheSender(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice", "u2": "bob"},
		allow: map[string]bool{"ws-1|u1": true, "ws-1|u2": true},
	}, map[string]string{"t1": "u1", "t2": "u2"})

	alice, _ := hs.dial("?token=t1", nil)
	alice.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	alice.next() // workspace:joined

	bob, _ := hs.dial("?token=t2", nil)
	bob.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	bob.next()   // workspace:joined
	alice.next() // presence:joined

	// A forged actor in the payload must be ignored: the hub takes identity from
	// the authenticated connection, never from the frame.
	bob.send(contract.ClientCursorUpdate,
		`{"path":"src/app.ts","position":{"line":12,"column":4},"userId":"u1","username":"alice"}`)

	event, payload := alice.next()
	if event != contract.ServerCursorUpdate {
		t.Fatalf("alice got %q, want cursor:update", event)
	}
	var got struct {
		UserID       string `json:"userId"`
		Username     string `json:"username"`
		ConnectionID string `json:"connectionId"`
		Path         string `json:"path"`
		Position     struct {
			Line   int `json:"line"`
			Column int `json:"column"`
		} `json:"position"`
	}
	if err := json.Unmarshal(payload, &got); err != nil {
		t.Fatalf("payload: %v", err)
	}
	if got.UserID != "u2" || got.Username != "bob" {
		t.Fatalf("the hub trusted the client's claimed identity: %+v", got)
	}
	if got.ConnectionID == "" {
		t.Error("no connectionId on the broadcast")
	}
	if got.Path != "src/app.ts" || got.Position.Line != 12 || got.Position.Column != 4 {
		t.Fatalf("position was mangled: %+v", got)
	}

	// The sender gets nothing back — its own caret is already rendered.
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if _, _, err := bob.conn.Read(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("sender received an echo of its own cursor: %v", err)
	}
}

func TestPresenceListAnswersTheRoomTheConnectionIsActuallyIn(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
	}, map[string]string{"t1": "u1"})

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.next()

	// The payload names a DIFFERENT workspace. Trusting it would be an
	// authorization bypass, so the reply is about ws-1 regardless.
	p.send(contract.ClientPresenceList, `{"workspaceId":"ws-somebody-else"}`)
	event, payload := p.next()
	if event != contract.ServerPresenceList {
		t.Fatalf("got %q", event)
	}
	var pl hub.PresenceList
	_ = json.Unmarshal(payload, &pl)
	if pl.WorkspaceID != "ws-1" || len(pl.Presence) != 1 {
		t.Fatalf("presence:list answered about the wrong room: %+v", pl)
	}
}

func TestExplicitLeaveIsAcknowledged(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
	}, map[string]string{"t1": "u1"})

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.next()

	p.send(contract.ClientWorkspaceLeave, `{"workspaceId":"ws-1"}`)
	event, payload := p.next()
	if event != contract.ServerWorkspaceLeft {
		t.Fatalf("got %q, want workspace:left", event)
	}
	var left hub.WorkspaceLeft
	_ = json.Unmarshal(payload, &left)
	if left.Reason != hub.ReasonLeft || left.WorkspaceID != "ws-1" {
		t.Fatalf("workspace:left payload: %+v", left)
	}
	if len(hs.hub.Participants("ws-1")) != 0 {
		t.Fatal("the room still holds the client that left")
	}
}

func TestUnknownAndUnimplementedEventsAreAnsweredNotRouted(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
	}, map[string]string{"t1": "u1"})

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.next()

	// Rule 1: an unknown name is answered with `error`, NEVER forwarded — the
	// hub fans out by name, so routing one would let a client invent an event
	// and have every peer receive it.
	p.send("totally:made:up", `{}`)
	event, payload := p.next()
	var e hub.ErrorPayload
	_ = json.Unmarshal(payload, &e)
	if event != contract.ServerError || e.Code != hub.CodeUnknownEvent {
		t.Fatalf("got %q/%q, want error/unknown_event", event, e.Code)
	}

	// A known event this milestone does not serve gets an honest answer rather
	// than silence, which a client cannot distinguish from a dropped frame.
	p.send(contract.ClientTerminalCreate, `{"terminalId":"t1","cols":80,"rows":24}`)
	event, payload = p.next()
	_ = json.Unmarshal(payload, &e)
	if event != contract.ServerError || e.Code != hub.CodeNotImplemented {
		t.Fatalf("got %q/%q, want error/not_implemented", event, e.Code)
	}
	if e.Retryable {
		t.Error("not_implemented is not retryable")
	}
}

func TestMalformedFramesAndBadVersions(t *testing.T) {
	t.Parallel()
	hs := newHarness(t,
		fakeDir{names: map[string]string{"u1": "alice"}, allow: map[string]bool{"ws-1|u1": true}},
		map[string]string{"t1": "u1"})

	p, _ := hs.dial("?token=t1", nil)
	p.sendRaw(`not json at all`)
	event, payload := p.next()
	var e hub.ErrorPayload
	_ = json.Unmarshal(payload, &e)
	if event != contract.ServerError || e.Code != hub.CodeBadFrame {
		t.Fatalf("got %q/%q, want error/bad_frame", event, e.Code)
	}

	p.send(contract.ClientWorkspaceJoin, `"a bare string"`)
	event, payload = p.next()
	_ = json.Unmarshal(payload, &e)
	if event != contract.ServerError || e.Code != hub.CodeInvalidPayload {
		t.Fatalf("got %q/%q, want error/invalid_payload", event, e.Code)
	}

	// Rule 2: an unimplemented `v` CLOSES with 1002. Not an error frame — a
	// receiver that does not implement the version cannot safely interpret any
	// of the peer's frames, including whether it understood the error.
	p2, _ := hs.dial("?token=t1", nil)
	p2.sendRaw(`{"v":2,"event":"workspace:join","payload":{"workspaceId":"ws-1"}}`)
	if code := p2.closeCode(); code != int(websocket.StatusProtocolError) {
		t.Fatalf("closed with %d, want 1002", code)
	}
}

// A workspace whose container state cannot be read still joins: the roster and
// the fan-out are what the client came for, and a Postgres blip must not read
// as a permissions failure.
func TestJoinSurvivesAnUnreadableWorkspaceState(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{
		names:    map[string]string{"u1": "alice"},
		allow:    map[string]bool{"ws-1|u1": true},
		stateErr: errors.New("postgres is having a moment"),
	}, map[string]string{"t1": "u1"})

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	event, payload := p.next()
	if event != contract.ServerWorkspaceJoined {
		t.Fatalf("got %q", event)
	}
	var joined hub.WorkspaceJoined
	_ = json.Unmarshal(payload, &joined)
	if joined.State != hub.StateUnassigned {
		t.Fatalf("state %q, want the unassigned fallback", joined.State)
	}
}

func TestValidateNamesTheMissingCollaborator(t *testing.T) {
	t.Parallel()
	if err := (&Handler{}).Validate(); err == nil {
		t.Fatal("an empty handler validated")
	}
	h := &Handler{Hub: hub.New(hub.Options{}), Verifier: fakeVerifier{}}
	if err := h.Validate(); !errors.Is(err, ErrNoDirectory) {
		t.Fatalf("got %v, want ErrNoDirectory", err)
	}
}
