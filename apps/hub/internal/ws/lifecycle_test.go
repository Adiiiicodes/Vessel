package ws

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/engine"
	"vessel/apps/hub/internal/hub"
)

// ─── fakes ───────────────────────────────────────────────────────────────────

type fakeEngine struct {
	mu sync.Mutex

	// statuses is walked one per Status call, the last one repeating — so a
	// transition (`resuming` → `running`) can be scripted.
	statuses  []string
	statusIdx int

	stopStatus   string
	resumeStatus string
	resumeDelay  time.Duration

	err error

	calls   []string
	actors  []string
	resumes int
}

func (f *fakeEngine) record(op, actor string) error {
	f.mu.Lock()
	f.calls = append(f.calls, op)
	f.actors = append(f.actors, actor)
	err := f.err
	f.mu.Unlock()
	return err
}

func (f *fakeEngine) Status(_ context.Context, ws, actor string) (engine.Status, error) {
	if err := f.record("status", actor); err != nil {
		return engine.Status{}, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	s := "running"
	if len(f.statuses) > 0 {
		if f.statusIdx >= len(f.statuses) {
			f.statusIdx = len(f.statuses) - 1
		}
		s = f.statuses[f.statusIdx]
		f.statusIdx++
	}
	return engine.Status{WorkspaceID: ws, Status: s}, nil
}

func (f *fakeEngine) Stop(_ context.Context, ws, actor string) (engine.StopResult, error) {
	if err := f.record("stop", actor); err != nil {
		return engine.StopResult{}, err
	}
	s := f.stopStatus
	if s == "" {
		s = "stopped"
	}
	return engine.StopResult{WorkspaceID: ws, Status: s, StoppedInMs: 480}, nil
}

func (f *fakeEngine) Resume(_ context.Context, ws, actor string) (engine.ResumeResult, error) {
	f.mu.Lock()
	f.resumes++
	delay := f.resumeDelay
	f.mu.Unlock()
	if delay > 0 {
		time.Sleep(delay)
	}
	if err := f.record("resume", actor); err != nil {
		return engine.ResumeResult{}, err
	}
	s := f.resumeStatus
	if s == "" {
		s = "running"
	}
	return engine.ResumeResult{
		WorkspaceID: ws, Status: s, PreviewPort: 3000,
		PreviewURL: "https://3000-ws.live.vessel.localhost/", WakeMs: 3058,
	}, nil
}

func (f *fakeEngine) ops() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

func (f *fakeEngine) resumeCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.resumes
}

// until reads frames until `want` arrives, so a test can assert on one event
// without having to enumerate the presence and roster traffic around it.
func (p *peer) until(want string) json.RawMessage {
	p.t.Helper()
	for i := 0; i < 12; i++ {
		event, payload := p.next()
		if event == want {
			return payload
		}
	}
	p.t.Fatalf("never saw %q", want)
	return nil
}

func statusOf(t *testing.T, raw json.RawMessage) hub.WorkspaceStatus {
	t.Helper()
	var s hub.WorkspaceStatus
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatalf("workspace:status is not the contract's payload: %v (%s)", err, raw)
	}
	return s
}

// ─── lifecycle ───────────────────────────────────────────────────────────────

// THE RESULT GOES TO THE ROOM. A workspace is shared: when one collaborator
// stops the container, everybody else's terminals die and their next file read
// fails. Learning that from the failure is how the original UI ended up showing four
// people four different container states.
func TestStopBroadcastsTheNewStateToTheWholeRoom(t *testing.T) {
	t.Parallel()
	eng := &fakeEngine{}
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice", "u2": "bob"},
		allow: map[string]bool{"ws-1|u1": true, "ws-1|u2": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1", "t2": "u2"}, func(h *Handler) { h.Engine = eng })

	a, _ := hs.dial("?token=t1", nil)
	a.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	a.until(contract.ServerWorkspaceJoined)

	b, _ := hs.dial("?token=t2", nil)
	b.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	b.until(contract.ServerWorkspaceJoined)

	a.send(contract.ClientWorkspaceStop, `{"workspaceId":"ws-1"}`)

	for _, p := range []*peer{a, b} {
		st := statusOf(t, p.until(contract.ServerWorkspaceStatus))
		if st.WorkspaceID != "ws-1" {
			t.Fatalf("workspaceId %q", st.WorkspaceID)
		}
		// `stopped` from the API is `hibernated` on the wire — the container is
		// kept and is resumable, which is what the contract's `hibernated` means.
		if st.State != hub.StateHibernated {
			t.Fatalf("state %q, want hibernated", st.State)
		}
		if st.ActedBy == nil || st.ActedBy.UserID != "u1" || st.ActedBy.Username != "alice" {
			t.Fatalf("actedBy %+v, want alice", st.ActedBy)
		}
		if st.PreviewURL != nil {
			t.Fatalf("a stopped workspace reported a preview url %q", *st.PreviewURL)
		}
	}

	if ops := eng.ops(); len(ops) != 1 || ops[0] != "stop" {
		t.Fatalf("engine calls %v", ops)
	}
}

// A REFUSAL GOES TO THE CALLER ONLY. Broadcasting a 404 would tell the room who
// had tried and failed — and the 404 is itself the answer to "are you a
// member", which is not something the room is owed.
func TestARefusalGoesToTheCallerAndNeverToTheRoom(t *testing.T) {
	t.Parallel()
	eng := &fakeEngine{err: engine.ErrNotFound}
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice", "u2": "bob"},
		allow: map[string]bool{"ws-1|u1": true, "ws-1|u2": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1", "t2": "u2"}, func(h *Handler) { h.Engine = eng })

	a, _ := hs.dial("?token=t1", nil)
	a.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	a.until(contract.ServerWorkspaceJoined)
	b, _ := hs.dial("?token=t2", nil)
	b.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	b.until(contract.ServerWorkspaceJoined)
	a.until(contract.ServerPresenceJoined)

	a.send(contract.ClientWorkspaceStop, `{"workspaceId":"ws-1"}`)

	var e hub.WorkspaceError
	if err := json.Unmarshal(a.until(contract.ServerWorkspaceError), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != hub.CodeNotFound || e.WorkspaceID != "ws-1" {
		t.Fatalf("%+v", e)
	}
	// `event` and `retryable` are the two optional fields this task added, and
	// they are the difference between a client that can retry correctly and one
	// that guesses.
	if e.Event != contract.ClientWorkspaceStop || e.Retryable {
		t.Fatalf("a not_found refusal must name its event and not be retryable: %+v", e)
	}

	// B's next frame is the reply to its OWN request, which it could not be if a
	// broadcast had gone out.
	b.send(contract.ClientPresenceList, `{"workspaceId":"ws-1"}`)
	if event, _ := b.next(); event != contract.ServerPresenceList {
		t.Fatalf("the room saw the refusal: %q", event)
	}
}

// RESUMED ONCE, however many people open it at the same moment. Three people
// opening a hibernated workspace in the same second is what happens when a team
// starts work, not an edge case.
func TestJoiningAHibernatedWorkspaceResumesItExactlyOnce(t *testing.T) {
	t.Parallel()
	eng := &fakeEngine{resumeDelay: 250 * time.Millisecond}
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice", "u2": "bob"},
		allow: map[string]bool{"ws-1|u1": true, "ws-1|u2": true},
		state: hub.StateHibernated,
	}, map[string]string{"t1": "u1", "t2": "u2"},
		func(h *Handler) { h.Engine = eng; h.ResumeOnJoin = true })

	a, _ := hs.dial("?token=t1", nil)
	a.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)

	// The join payload's `state` is what the client renders its first screen
	// from, and the transition must arrive AFTER it — never as a change out of a
	// state the client was never told it was in.
	var joined hub.WorkspaceJoined
	if err := json.Unmarshal(a.until(contract.ServerWorkspaceJoined), &joined); err != nil {
		t.Fatal(err)
	}
	if joined.State != hub.StateHibernated {
		t.Fatalf("join state %q", joined.State)
	}

	first := statusOf(t, a.until(contract.ServerWorkspaceStatus))
	if first.State != hub.StateStarting {
		t.Fatalf("first transition %q, want starting", first.State)
	}
	if first.ActedBy == nil || first.ActedBy.UserID != "u1" {
		t.Fatalf("the resume is attributed to nobody: %+v", first.ActedBy)
	}

	// B joins WHILE the resume is in flight and must be told where it is rather
	// than starting a second one.
	b, _ := hs.dial("?token=t2", nil)
	b.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	b.until(contract.ServerWorkspaceJoined)
	if st := statusOf(t, b.until(contract.ServerWorkspaceStatus)); st.State != hub.StateStarting {
		t.Fatalf("the late joiner was told %q", st.State)
	}

	// And both see it come up.
	for _, p := range []*peer{a, b} {
		st := statusOf(t, p.until(contract.ServerWorkspaceStatus))
		if st.State != hub.StateRunning {
			t.Fatalf("final state %q, want running", st.State)
		}
		if st.PreviewURL == nil || *st.PreviewURL == "" {
			t.Fatal("a running workspace reported no preview url")
		}
	}

	if n := eng.resumeCount(); n != 1 {
		t.Fatalf("%d resumes for one workspace", n)
	}
}

// The three states that are NOT a hibernation are left alone: `unassigned` has
// no container to wake, `stopped` is a real teardown, and `error` would become
// a retry loop on every join.
func TestOnlyAHibernatedWorkspaceIsResumedOnJoin(t *testing.T) {
	t.Parallel()
	for _, state := range []string{hub.StateUnassigned, hub.StateRunning, hub.StateStopped, hub.StateError} {
		state := state
		t.Run(state, func(t *testing.T) {
			t.Parallel()
			eng := &fakeEngine{}
			hs := newHarness(t, fakeDir{
				names: map[string]string{"u1": "alice"},
				allow: map[string]bool{"ws-1|u1": true},
				state: state,
			}, map[string]string{"t1": "u1"},
				func(h *Handler) { h.Engine = eng; h.ResumeOnJoin = true })

			p, _ := hs.dial("?token=t1", nil)
			p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
			p.until(contract.ServerWorkspaceJoined)

			// A round trip that proves nothing else was queued behind the join.
			p.send(contract.ClientPresenceList, `{"workspaceId":"ws-1"}`)
			if event, _ := p.next(); event != contract.ServerPresenceList {
				t.Fatalf("%s produced a %q", state, event)
			}
			if n := eng.resumeCount(); n != 0 {
				t.Fatalf("%s triggered %d resumes", state, n)
			}
		})
	}
}

// `hibernate:false` IS REFUSED, not quietly reinterpreted. The internal API has
// no teardown — stop keeps the container and its filesystem for everybody — so
// the only thing this hub can do is the hibernate, and doing it while reporting
// success would answer a different question than the one asked.
func TestAFullTeardownIsRefusedRatherThanReinterpreted(t *testing.T) {
	t.Parallel()
	eng := &fakeEngine{}
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1"}, func(h *Handler) { h.Engine = eng })

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.until(contract.ServerWorkspaceJoined)

	p.send(contract.ClientWorkspaceStop, `{"workspaceId":"ws-1","hibernate":false}`)
	var e hub.WorkspaceError
	if err := json.Unmarshal(p.until(contract.ServerWorkspaceError), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != hub.CodeNotImplemented {
		t.Fatalf("%+v", e)
	}
	if ops := eng.ops(); len(ops) != 0 {
		t.Fatalf("the API was called anyway: %v", ops)
	}

	// The default is still a hibernate, and an explicit `true` is the same
	// thing — the contract's default (T046's non-destructive stop).
	p.send(contract.ClientWorkspaceStop, `{"workspaceId":"ws-1","hibernate":true}`)
	if st := statusOf(t, p.until(contract.ServerWorkspaceStatus)); st.State != hub.StateHibernated {
		t.Fatalf("state %q", st.State)
	}
}

// A hub with no INTERNAL_SHARED_SECRET has a nil Engine, and the honest answer
// is `not_implemented` — not an internal error per command and a 401 in the
// API's log for each one.
func TestLifecycleWithoutAnEngineIsNotImplemented(t *testing.T) {
	t.Parallel()
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
		state: hub.StateHibernated,
	}, map[string]string{"t1": "u1"}, func(h *Handler) { h.ResumeOnJoin = true })

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.until(contract.ServerWorkspaceJoined)

	for _, event := range []string{
		contract.ClientWorkspaceStop, contract.ClientWorkspaceResume, contract.ClientWorkspaceStatus,
	} {
		p.send(event, `{"workspaceId":"ws-1"}`)
		var e hub.ErrorPayload
		if err := json.Unmarshal(p.until(contract.ServerError), &e); err != nil {
			t.Fatal(err)
		}
		if e.Code != hub.CodeNotImplemented || e.Event != event {
			t.Fatalf("%s → %+v", event, e)
		}
	}
}

// A lifecycle command from a socket that is in no room is refused before
// anything is called: the room is where the workspace id comes from.
func TestLifecycleRequiresARoom(t *testing.T) {
	t.Parallel()
	eng := &fakeEngine{}
	hs := newHarness(t, fakeDir{names: map[string]string{"u1": "alice"}},
		map[string]string{"t1": "u1"}, func(h *Handler) { h.Engine = eng })

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceStop, `{"workspaceId":"ws-1"}`)
	var e hub.ErrorPayload
	if err := json.Unmarshal(p.until(contract.ServerError), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != hub.CodeNotJoined {
		t.Fatalf("%+v", e)
	}
	if ops := eng.ops(); len(ops) != 0 {
		t.Fatalf("the API was called for a socket in no room: %v", ops)
	}
}

// THE PAYLOAD'S `workspaceId` IS IGNORED. Trusting it would let a member of
// workspace A stop workspace B, and the API would authorise it whenever they
// were a member of both — the same rule presence:list follows.
func TestTheRoomDecidesTheWorkspaceNotThePayload(t *testing.T) {
	t.Parallel()
	eng := &fakeEngine{}
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true, "ws-2|u1": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1"}, func(h *Handler) { h.Engine = eng })

	p, _ := hs.dial("?token=t1", nil)
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.until(contract.ServerWorkspaceJoined)

	p.send(contract.ClientWorkspaceStop, `{"workspaceId":"ws-2"}`)
	st := statusOf(t, p.until(contract.ServerWorkspaceStatus))
	if st.WorkspaceID != "ws-1" {
		t.Fatalf("stopped %q — the payload's id was trusted", st.WorkspaceID)
	}
}

// ─── the mapping, directly ───────────────────────────────────────────────────

// ONE TRANSLATION of `project_containers.status`, shared by the join payload
// and every `workspace:status` frame. The `stopped` → `hibernated` line is the
// one that matters: getting it backwards is what let the original UI offer "resume"
// on a workspace that no longer existed.
func TestStateMapping(t *testing.T) {
	t.Parallel()
	for status, want := range map[string]string{
		"running":      hub.StateRunning,
		"provisioning": hub.StateStarting,
		"resuming":     hub.StateStarting,
		"stopped":      hub.StateHibernated,
		"failed":       hub.StateError,
		"destroyed":    hub.StateStopped,
		"unassigned":   hub.StateUnassigned,
		"":             hub.StateUnassigned,
		"who knows":    hub.StateUnassigned,
	} {
		if got := hub.StateForContainerStatus(status); got != want {
			t.Errorf("%q → %q, want %q", status, got, want)
		}
	}
}

func TestLifecycleErrorClassification(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		err       error
		code      string
		retryable bool
	}{
		{engine.ErrNotFound, hub.CodeNotFound, false},
		{engine.ErrNotConfigured, hub.CodeNotImplemented, false},
		{engine.ErrUnauthorized, hub.CodeNotImplemented, false},
		{engine.ErrUnreachable, hub.CodeInternal, true},
		{context.DeadlineExceeded, hub.CodeInternal, true},
		{errors.New("something else"), hub.CodeInternal, true},
	} {
		code, message, retryable := classifyLifecycle(tc.err)
		if code != tc.code || retryable != tc.retryable {
			t.Errorf("%v → %q/%v, want %q/%v", tc.err, code, retryable, tc.code, tc.retryable)
		}
		// The underlying text carries the API's URL and container ids; it is
		// logged, never sent.
		if message == tc.err.Error() {
			t.Errorf("%v: the raw error text was put on the wire", tc.err)
		}
	}
}
