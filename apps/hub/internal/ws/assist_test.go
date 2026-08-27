package ws

import (
	"encoding/json"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/assist"
	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

type fakeAssist struct {
	mu        sync.Mutex
	started   []assist.Request
	conns     []string
	cancelled []string
	closed    []string
	reply     func(assist.Request, assist.Sink)
}

func (f *fakeAssist) Start(connectionID string, req assist.Request, sink assist.Sink) {
	f.mu.Lock()
	f.started = append(f.started, req)
	f.conns = append(f.conns, connectionID)
	reply := f.reply
	f.mu.Unlock()
	if reply != nil {
		reply(req, sink)
	}
}

func (f *fakeAssist) Cancel(_, requestID string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cancelled = append(f.cancelled, requestID)
	return true
}

func (f *fakeAssist) CloseConnection(connectionID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = append(f.closed, connectionID)
}

func (f *fakeAssist) requests() []assist.Request {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]assist.Request(nil), f.started...)
}

func (f *fakeAssist) cancels() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.cancelled...)
}

// ─── the assistant ───────────────────────────────────────────────────────────

func TestAssistRequestCarriesTheRoomAndTheActingUser(t *testing.T) {
	t.Parallel()
	fake := &fakeAssist{reply: func(r assist.Request, s assist.Sink) {
		s.Chunk(r.RequestID, "const ")
		s.Done(r.RequestID, assist.Usage{PromptTokens: 198, CompletionTokens: 44, CostUsd: 0.00017}, "google/gemini-2.5-flash")
	}}
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice", "u2": "bob"},
		allow: map[string]bool{"ws-1|u1": true, "ws-1|u2": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1", "t2": "u2"}, func(h *Handler) { h.Assist = fake })

	a, _ := hs.dial("?token=t1", nil)
	a.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	a.until(contract.ServerWorkspaceJoined)
	b, _ := hs.dial("?token=t2", nil)
	b.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	b.until(contract.ServerWorkspaceJoined)
	a.until(contract.ServerPresenceJoined)

	a.send(contract.ClientAssistRequest,
		`{"requestId":"r1","kind":"complete","file":{"path":"a.ts","language":"typescript"},`+
			`"content":"const x = 1;","cursor":{"line":1,"col":7}}`)

	var chunk assist.ChunkPayload
	if err := json.Unmarshal(a.until(contract.ServerAssistChunk), &chunk); err != nil {
		t.Fatal(err)
	}
	if chunk.RequestID != "r1" || chunk.Text != "const " {
		t.Fatalf("%+v", chunk)
	}
	var done assist.DonePayload
	if err := json.Unmarshal(a.until(contract.ServerAssistDone), &done); err != nil {
		t.Fatal(err)
	}
	if done.Usage.PromptTokens != 198 || done.Model != "google/gemini-2.5-flash" {
		t.Fatalf("%+v", done)
	}

	reqs := fake.requests()
	if len(reqs) != 1 {
		t.Fatalf("%d requests", len(reqs))
	}
	// The WORKSPACE comes from the room and the ACTOR from the connection —
	// neither is anything the client sent.
	if reqs[0].WorkspaceID != "ws-1" || reqs[0].ActingUserID != "u1" {
		t.Fatalf("%+v", reqs[0])
	}
	if reqs[0].Cursor.Line != 1 || reqs[0].Cursor.Col != 7 {
		t.Fatalf("the column was dropped: %+v", reqs[0].Cursor)
	}

	// TO THE ASKER, NEVER THE ROOM. An assistant answer is a reply to somebody's
	// question about half-written code, and it is metered against them by name.
	b.send(contract.ClientPresenceList, `{"workspaceId":"ws-1"}`)
	if event, _ := b.next(); event != contract.ServerPresenceList {
		t.Fatalf("the room received an assistant frame: %q", event)
	}
}

func TestAssistRefusalsAreTyped(t *testing.T) {
	t.Parallel()
	fake := &fakeAssist{}
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1"}, func(h *Handler) { h.Assist = fake })

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.until(contract.ServerWorkspaceJoined)

	// A MISSING REQUEST ID cannot be an `assist:error`: that frame is addressed
	// by request id, so an error naming no request is un-routable in a client
	// with three of them open. It goes back on the generic `error`.
	p.send(contract.ClientAssistRequest, `{"kind":"explain","file":{"path":"a.ts"},"content":"x"}`)
	var generic hub.ErrorPayload
	if err := json.Unmarshal(p.until(contract.ServerError), &generic); err != nil {
		t.Fatal(err)
	}
	if generic.Code != hub.CodeInvalidPayload {
		t.Fatalf("%+v", generic)
	}

	for _, tc := range []struct{ name, payload string }{
		{"unknown kind", `{"requestId":"r","kind":"summarise","file":{"path":"a.ts"},"content":"x"}`},
		{"no path", `{"requestId":"r","kind":"explain","file":{},"content":"x"}`},
		{"no content", `{"requestId":"r","kind":"explain","file":{"path":"a.ts"},"content":""}`},
		{"diagnose without an error", `{"requestId":"r","kind":"diagnose","file":{"path":"a.ts"},"content":"x"}`},
	} {
		p.send(contract.ClientAssistRequest, tc.payload)
		var e assist.ErrorPayload
		if err := json.Unmarshal(p.until(contract.ServerAssistError), &e); err != nil {
			t.Fatal(err)
		}
		if e.Code != assist.CodeInvalidPayload || e.RequestID != "r" {
			t.Fatalf("%s: %+v", tc.name, e)
		}
	}

	if n := len(fake.requests()); n != 0 {
		t.Fatalf("%d invalid requests reached the manager", n)
	}
}

func TestAssistCancelReachesTheManager(t *testing.T) {
	t.Parallel()
	fake := &fakeAssist{}
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1"}, func(h *Handler) { h.Assist = fake })

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.until(contract.ServerWorkspaceJoined)

	p.send(contract.ClientAssistCancel, `{"requestId":"r1"}`)
	// A round trip to order the assertion behind the cancel.
	p.send(contract.ClientPresenceList, `{"workspaceId":"ws-1"}`)
	p.until(contract.ServerPresenceList)

	if got := fake.cancels(); len(got) != 1 || got[0] != "r1" {
		t.Fatalf("cancels %v", got)
	}
}

func TestAssistWithoutAManagerIsNotImplemented(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1"})

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.until(contract.ServerWorkspaceJoined)

	p.send(contract.ClientAssistRequest,
		`{"requestId":"r1","kind":"explain","file":{"path":"a.ts"},"content":"x"}`)
	var e hub.ErrorPayload
	if err := json.Unmarshal(p.until(contract.ServerError), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != hub.CodeNotImplemented || e.Event != contract.ClientAssistRequest {
		t.Fatalf("%+v", e)
	}
}

// A dropped connection aborts its assistant streams, which aborts the upstream
// request, which is what stops the API generating output nobody will read.
func TestDisconnectClosesTheConnectionsAssistStreams(t *testing.T) {
	t.Parallel()
	fake := &fakeAssist{}
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1"}, func(h *Handler) { h.Assist = fake })

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.until(contract.ServerWorkspaceJoined)
	_ = p.conn.CloseNow()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		fake.mu.Lock()
		n := len(fake.closed)
		fake.mu.Unlock()
		if n == 1 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the connection's assistant streams were never closed")
}
