package ws

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
	"vessel/apps/hub/internal/vcs"
)

// ─── a fake source-control service ───────────────────────────────────────────

type vcsCall struct {
	op      string
	paths   []string
	message string
	author  vcs.Author
	branch  string
	create  bool
	path    string
	staged  bool
	actor   string
	push    vcs.PushRequest
}

type fakeVCS struct {
	mu     sync.Mutex
	calls  []vcsCall
	status *vcs.Status
	diff   *vcs.Diff
	brs    *vcs.Branches
	commit *vcs.Commit
	pushed vcs.PushResult
	err    error
}

func (f *fakeVCS) record(c vcsCall) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, c)
}

func (f *fakeVCS) seen() []vcsCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]vcsCall(nil), f.calls...)
}

func (f *fakeVCS) Status(context.Context, string) (*vcs.Status, error) {
	f.record(vcsCall{op: "status"})
	if f.status != nil {
		return f.status, nil
	}
	return &vcs.Status{Repository: true, Staged: []vcs.Change{}, Unstaged: []vcs.Change{}, Untracked: []vcs.Change{}}, nil
}

func (f *fakeVCS) Diff(_ context.Context, _, path string, staged bool) (*vcs.Diff, error) {
	f.record(vcsCall{op: "diff", path: path, staged: staged})
	if f.err != nil {
		return nil, f.err
	}
	if f.diff != nil {
		return f.diff, nil
	}
	return &vcs.Diff{Path: path, Staged: staged}, nil
}

func (f *fakeVCS) Stage(_ context.Context, _ string, paths []string) error {
	f.record(vcsCall{op: "stage", paths: paths})
	return f.err
}

func (f *fakeVCS) Unstage(_ context.Context, _ string, paths []string) error {
	f.record(vcsCall{op: "unstage", paths: paths})
	return f.err
}

func (f *fakeVCS) Commit(_ context.Context, _, message string, author vcs.Author) (*vcs.Commit, error) {
	f.record(vcsCall{op: "commit", message: message, author: author})
	if f.err != nil {
		return nil, f.err
	}
	if f.commit != nil {
		return f.commit, nil
	}
	return &vcs.Commit{SHA: "abc123", Subject: message, Author: author.String(), AuthorSource: author.Source}, nil
}

func (f *fakeVCS) Branches(context.Context, string) (*vcs.Branches, error) {
	f.record(vcsCall{op: "branches"})
	if f.brs != nil {
		return f.brs, nil
	}
	return &vcs.Branches{Branches: []vcs.Branch{}}, nil
}

func (f *fakeVCS) Checkout(_ context.Context, _, branch string, create bool) (*vcs.Branches, error) {
	f.record(vcsCall{op: "checkout", branch: branch, create: create})
	if f.err != nil {
		return nil, f.err
	}
	name := branch
	return &vcs.Branches{Branches: []vcs.Branch{{Name: branch, Current: true}}, Current: &name}, nil
}

func (f *fakeVCS) Push(_ context.Context, _, actingUserID string, req vcs.PushRequest) (vcs.PushResult, error) {
	f.record(vcsCall{op: "push", actor: actingUserID, push: req})
	if f.err != nil {
		return vcs.PushResult{}, f.err
	}
	return f.pushed, nil
}

// fakeIdentity is a profile that HAS an email, so the "the profile wins" branch
// is exercised rather than only its fallback.
type fakeIdentity struct{ name, email string }

func (i fakeIdentity) CommitAuthor(_ context.Context, _, fallback string) vcs.Author {
	if i.name == "" {
		return vcs.AuthorFor(fallback, "")
	}
	return vcs.AuthorFor(i.name, i.email)
}

func vcsHarness(t *testing.T, fake *fakeVCS, tweak ...func(*Handler)) *harness {
	t.Helper()
	all := append([]func(*Handler){func(h *Handler) { h.VCS = fake }}, tweak...)
	return newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice", "u2": "bob"},
		allow: map[string]bool{"ws-1|u1": true, "ws-1|u2": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1", "t2": "u2"}, all...)
}

func joinRoom(t *testing.T, hs *harness, token string) *peer {
	t.Helper()
	p, err := hs.dial("?token="+token, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	p.send(contract.ClientWorkspaceJoin, `{"workspaceId":"ws-1"}`)
	p.until(contract.ServerWorkspaceJoined)
	return p
}

// ─── the gate ────────────────────────────────────────────────────────────────

func TestVcsBeforeJoinIsRefused(t *testing.T) {
	t.Parallel()
	hs := vcsHarness(t, &fakeVCS{})
	p, err := hs.dial("?token=t1", nil)
	if err != nil {
		t.Fatal(err)
	}

	p.send(contract.ClientVcsStatus, `{"workspaceId":"ws-1"}`)
	event, raw := p.next()
	if event != contract.ServerError {
		t.Fatalf("got %q", event)
	}
	var e hub.ErrorPayload
	_ = json.Unmarshal(raw, &e)
	if e.Code != hub.CodeNotJoined {
		t.Fatalf("code: %q", e.Code)
	}
}

func TestVcsWithoutAServiceAnswersNotImplemented(t *testing.T) {
	t.Parallel()
	// A hub with no docker socket serves collaboration and answers this
	// honestly, rather than dropping the frame — which a client cannot tell
	// apart from a lost one and retries forever.
	hs := newHarness(t, fakeDir{
		names: map[string]string{"u1": "alice"},
		allow: map[string]bool{"ws-1|u1": true},
		state: hub.StateRunning,
	}, map[string]string{"t1": "u1"})
	p := joinRoom(t, hs, "t1")

	p.send(contract.ClientVcsStatus, `{}`)
	event, raw := p.next()
	var e hub.ErrorPayload
	_ = json.Unmarshal(raw, &e)
	if event != contract.ServerError || e.Code != hub.CodeNotImplemented {
		t.Fatalf("got %q / %q", event, e.Code)
	}
}

// ─── status and diff ─────────────────────────────────────────────────────────

func TestVcsStatusAnswersTheRequesterOnly(t *testing.T) {
	t.Parallel()
	branch := "main"
	fake := &fakeVCS{status: &vcs.Status{
		Repository: true, Branch: &branch, Ahead: 1,
		Staged:    []vcs.Change{{Path: "a.ts", State: vcs.StateModified}},
		Unstaged:  []vcs.Change{},
		Untracked: []vcs.Change{{Path: "b.ts", State: vcs.StateUntracked}},
	}}
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")
	b := joinRoom(t, hs, "t2")
	a.until(contract.ServerPresenceJoined)

	a.send(contract.ClientVcsStatus, `{"workspaceId":"ws-1"}`)
	var st vcs.Status
	if err := json.Unmarshal(a.until(contract.ServerVcsStatus), &st); err != nil {
		t.Fatal(err)
	}
	if st.Branch == nil || *st.Branch != "main" || len(st.Staged) != 1 || len(st.Untracked) != 1 {
		t.Fatalf("status: %+v", st)
	}

	// A STATUS IS AN ANSWER TO ONE PERSON'S QUESTION. Broadcasting it would put
	// a payload in front of every peer that it cannot tell apart from its own.
	b.send(contract.ClientPresenceList, `{"workspaceId":"ws-1"}`)
	if event, _ := b.next(); event != contract.ServerPresenceList {
		t.Fatalf("the room received a status frame: %q", event)
	}
}

func TestVcsDiffCarriesThePathAndTheStagedFlag(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{diff: &vcs.Diff{Path: "app/page.tsx", Staged: true, Text: "@@ -1 +1 @@\n-a\n+b\n"}}
	hs := vcsHarness(t, fake)
	p := joinRoom(t, hs, "t1")

	p.send(contract.ClientVcsDiff, `{"path":"app/page.tsx","staged":true}`)
	var d vcs.Diff
	if err := json.Unmarshal(p.until(contract.ServerVcsDiff), &d); err != nil {
		t.Fatal(err)
	}
	if d.Path != "app/page.tsx" || !d.Staged || d.Text == "" {
		t.Fatalf("diff: %+v", d)
	}
	calls := fake.seen()
	if len(calls) != 1 || calls[0].path != "app/page.tsx" || !calls[0].staged {
		t.Fatalf("calls: %+v", calls)
	}
}

func TestVcsDiffWithoutAPathIsRefused(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{}
	hs := vcsHarness(t, fake)
	p := joinRoom(t, hs, "t1")

	p.send(contract.ClientVcsDiff, `{"staged":true}`)
	event, raw := p.next()
	var e hub.ErrorPayload
	_ = json.Unmarshal(raw, &e)
	if event != contract.ServerError || e.Code != hub.CodeInvalidPayload {
		t.Fatalf("got %q / %q", event, e.Code)
	}
	if len(fake.seen()) != 0 {
		t.Fatal("a malformed request must not reach the service")
	}
}

// ─── staging ─────────────────────────────────────────────────────────────────

func TestVcsStageSendsThePathsAndBroadcastsChanged(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{}
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")
	b := joinRoom(t, hs, "t2")
	a.until(contract.ServerPresenceJoined)

	a.send(contract.ClientVcsStage, `{"paths":["app/page.tsx","README.md"]}`)

	// The caller gets the fresh status without a round trip of its own.
	a.until(contract.ServerVcsStatus)

	// THE SECOND CLIENT IS TOLD SOMETHING HAPPENED. This is the whole point of
	// `vcs:changed`: the other person's panel is now wrong and nothing else on
	// this socket would tell it so.
	var changed vcsChangedPayload
	if err := json.Unmarshal(b.until(contract.ServerVcsChanged), &changed); err != nil {
		t.Fatal(err)
	}
	if changed.Operation != "stage" || changed.By.UserID != "u1" || changed.By.Username != "alice" {
		t.Fatalf("changed: %+v", changed)
	}
	if changed.WorkspaceID != "ws-1" {
		t.Fatalf("workspaceId: %q", changed.WorkspaceID)
	}

	var staged []string
	for _, c := range fake.seen() {
		if c.op == "stage" {
			staged = c.paths
		}
	}
	if len(staged) != 2 || staged[0] != "app/page.tsx" || staged[1] != "README.md" {
		t.Fatalf("paths: %v", staged)
	}
}

func TestVcsChangedReachesTheActorToo(t *testing.T) {
	t.Parallel()
	// The OPPOSITE of `file:changed`, which excludes its sender because an echo
	// would apply the same keystroke twice. This frame carries no state to
	// apply — only "ask again" — so excluding the actor would give the panel two
	// refresh paths and let the rarer one rot.
	hs := vcsHarness(t, &fakeVCS{})
	a := joinRoom(t, hs, "t1")

	a.send(contract.ClientVcsUnstage, `{"paths":["a.ts"]}`)
	var changed vcsChangedPayload
	if err := json.Unmarshal(a.until(contract.ServerVcsChanged), &changed); err != nil {
		t.Fatal(err)
	}
	if changed.Operation != "unstage" {
		t.Fatalf("operation: %q", changed.Operation)
	}
}

// ─── commit ──────────────────────────────────────────────────────────────────

func TestVcsCommitUsesTheProfileIdentityAndBroadcastsTheResult(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{}
	hs := vcsHarness(t, fake, func(h *Handler) {
		h.Identity = fakeIdentity{name: "alice", email: "alice@example.com"}
	})
	a := joinRoom(t, hs, "t1")
	b := joinRoom(t, hs, "t2")
	a.until(contract.ServerPresenceJoined)

	a.send(contract.ClientVcsCommit, `{"message":"feat: the thing"}`)

	// THE COMMIT ITSELF GOES TO THE ROOM, not just the fact of it: the sha and
	// the subject are what a collaborator needs, and four peers each running
	// `git log` for one fact the hub already holds is four executions.
	var committed vcsCommittedPayload
	if err := json.Unmarshal(b.until(contract.ServerVcsCommitted), &committed); err != nil {
		t.Fatal(err)
	}
	if committed.SHA != "abc123" || committed.By.UserID != "u1" {
		t.Fatalf("committed: %+v", committed)
	}
	if committed.Author != "alice <alice@example.com>" || committed.AuthorSource != "profile" {
		t.Fatalf("author: %q / %q", committed.Author, committed.AuthorSource)
	}

	var msg string
	for _, c := range fake.seen() {
		if c.op == "commit" {
			msg = c.message
		}
	}
	if msg != "feat: the thing" {
		t.Fatalf("message: %q", msg)
	}
}

func TestVcsCommitWithoutAProfileEmailUsesTheVesselIdentity(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{}
	// No Identity at all — the hub with no database, and the case a fabricated
	// `alice@vessel.local` would have papered over.
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")

	a.send(contract.ClientVcsCommit, `{"message":"chore: x"}`)
	a.until(contract.ServerVcsCommitted)

	for _, c := range fake.seen() {
		if c.op == "commit" {
			if c.author.Name != vcs.DefaultAuthorName || c.author.Email != vcs.DefaultAuthorEmail {
				t.Fatalf("author: %s", c.author)
			}
			if c.author.Source != "default" {
				t.Fatalf("authorSource: %q", c.author.Source)
			}
			return
		}
	}
	t.Fatal("no commit was attempted")
}

func TestVcsCommitWithNothingStagedGetsItsOwnCode(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{err: vcs.ErrNothingStaged}
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")

	a.send(contract.ClientVcsCommit, `{"message":"nothing"}`)
	var e vcsErrorPayload
	if err := json.Unmarshal(a.until(contract.ServerVcsError), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != vcsCodeNothingStaged || e.Operation != "commit" {
		t.Fatalf("error: %+v", e)
	}
	if e.Retryable {
		t.Error("an empty index is not fixed by retrying")
	}
}

// ─── branches ────────────────────────────────────────────────────────────────

func TestVcsCheckoutBroadcastsTheNewBranchToTheRoom(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{}
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")
	b := joinRoom(t, hs, "t2")
	a.until(contract.ServerPresenceJoined)

	a.send(contract.ClientVcsCheckout, `{"branch":"feature/scm","create":true}`)

	// A CHECKOUT CHANGES WHAT EVERY OPEN EDITOR IS LOOKING AT. The files on disk
	// are different now, so this is the one read whose answer is everybody's.
	var brs vcs.Branches
	if err := json.Unmarshal(b.until(contract.ServerVcsBranches), &brs); err != nil {
		t.Fatal(err)
	}
	if brs.Current == nil || *brs.Current != "feature/scm" {
		t.Fatalf("branches: %+v", brs)
	}

	for _, c := range fake.seen() {
		if c.op == "checkout" {
			if c.branch != "feature/scm" || !c.create {
				t.Fatalf("checkout: %+v", c)
			}
			return
		}
	}
	t.Fatal("no checkout was attempted")
}

func TestVcsCheckoutOfAnInvalidBranchIsRefusedWithItsOwnCode(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{err: vcs.ErrBadBranch}
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")

	a.send(contract.ClientVcsCheckout, `{"branch":"--force"}`)
	var e vcsErrorPayload
	if err := json.Unmarshal(a.until(contract.ServerVcsError), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != vcsCodeBadBranch {
		t.Fatalf("code: %q", e.Code)
	}
}

// ─── push ────────────────────────────────────────────────────────────────────

func TestVcsPushNamesTheConnectedUserAsTheActor(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{pushed: vcs.PushResult{
		Remote: "origin", Branch: "main", RemoteRef: "refs/heads/main", SHA: "abc123", Scanned: 4,
	}}
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")

	a.send(contract.ClientVcsPush, `{"remote":"origin","branch":"main"}`)
	var pushed vcsPushedPayload
	if err := json.Unmarshal(a.until(contract.ServerVcsPushed), &pushed); err != nil {
		t.Fatal(err)
	}
	if pushed.RemoteRef != "refs/heads/main" || pushed.SHA != "abc123" || pushed.By.UserID != "u1" {
		t.Fatalf("pushed: %+v", pushed)
	}

	for _, c := range fake.seen() {
		if c.op == "push" {
			// THE ACTOR IS THE CONNECTION'S, never the payload's. The API spends
			// this user's authority and runs its own ownership rule on it.
			if c.actor != "u1" {
				t.Fatalf("actor: %q", c.actor)
			}
			if c.push.Remote != "origin" || c.push.Branch != "main" {
				t.Fatalf("request: %+v", c.push)
			}
			return
		}
	}
	t.Fatal("no push was attempted")
}

func TestVcsPushRelaysSecretFindingsToTheRequesterAloneAndRedacted(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{err: &vcs.PushRefused{
		Status:  409,
		Code:    "SECRET_DETECTED",
		Message: "the push was blocked",
		Findings: []vcs.SecretFinding{
			{Path: "src/keys.ts", Line: 12, Rule: "private_key", Preview: "-----BEGIN RSA PRIVATE KEY-----…[redacted]"},
		},
	}}
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")
	b := joinRoom(t, hs, "t2")
	a.until(contract.ServerPresenceJoined)

	a.send(contract.ClientVcsPush, `{}`)
	var e vcsErrorPayload
	if err := json.Unmarshal(a.until(contract.ServerVcsError), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != "SECRET_DETECTED" || len(e.Findings) != 1 {
		t.Fatalf("error: %+v", e)
	}
	f := e.Findings[0]
	if f.Path != "src/keys.ts" || f.Line != 12 || f.Rule != "private_key" {
		t.Fatalf("finding: %+v", f)
	}
	if e.Retryable {
		t.Error("the same change-set scans the same way every time")
	}

	// A REFUSAL NAMES FILES AND LINES IN SOMEBODY'S WORKING TREE. Broadcasting
	// it would tell four other people that alice tried to push a private key.
	b.send(contract.ClientPresenceList, `{"workspaceId":"ws-1"}`)
	if event, _ := b.next(); event != contract.ServerPresenceList {
		t.Fatalf("the room received a push refusal: %q", event)
	}
}

func TestVcsPushWithNoGitHubAppRelaysTheDeploymentsAnswer(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{err: &vcs.PushRefused{
		Status: 503, Code: "GITHUB_NOT_CONFIGURED",
		Message: "pushing is not configured on this deployment",
	}}
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")

	a.send(contract.ClientVcsPush, `{}`)
	var e vcsErrorPayload
	if err := json.Unmarshal(a.until(contract.ServerVcsError), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != "GITHUB_NOT_CONFIGURED" {
		t.Fatalf("code: %q", e.Code)
	}
	// A 503 that a retry cannot fix. Marked so a client does not put a spinner
	// in front of somebody whose deployment simply has no credentials.
	if e.Retryable {
		t.Error("a missing GitHub App is not retryable")
	}
}

func TestVcsErrorMapsAServiceFailureRatherThanLeakingIt(t *testing.T) {
	t.Parallel()
	fake := &fakeVCS{err: errors.New("boom")}
	hs := vcsHarness(t, fake)
	a := joinRoom(t, hs, "t1")

	a.send(contract.ClientVcsStage, `{"paths":["a.ts"]}`)
	var e vcsErrorPayload
	if err := json.Unmarshal(a.until(contract.ServerVcsError), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != vcsCodeInternal || e.Operation != "stage" {
		t.Fatalf("error: %+v", e)
	}
}

func TestVcsOperationIsDerivedFromTheEventName(t *testing.T) {
	t.Parallel()
	for event, want := range map[string]string{
		contract.ClientVcsStatus:   "status",
		contract.ClientVcsDiff:     "diff",
		contract.ClientVcsStage:    "stage",
		contract.ClientVcsUnstage:  "unstage",
		contract.ClientVcsCommit:   "commit",
		contract.ClientVcsBranches: "branches",
		contract.ClientVcsCheckout: "checkout",
		contract.ClientVcsPush:     "push",
	} {
		if got := vcsOperationOf(event); got != want {
			t.Errorf("%s → %q, want %q", event, got, want)
		}
	}
}
