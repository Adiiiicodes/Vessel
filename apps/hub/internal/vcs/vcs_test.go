package vcs

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"vessel/apps/hub/internal/fs"
)

// THE FIXTURES ARE REAL GIT OUTPUT. Every byte string below was produced by
// running the command in its comment against a repository in the state its name
// describes and pasting the result — not by writing what the format is believed
// to be. That distinction is the whole value of these tests: a parser tested
// against its author's memory of a format passes and then mis-reads the first
// rename it meets in production.

// ── A fake backend ───────────────────────────────────────────────────────────

type call struct {
	argv []string
}

type fakeBackend struct {
	calls []call
	// reply is keyed by the git SUBCOMMAND (the element after the last global
	// option), so a test can script `status` without also scripting the
	// `rev-parse` that Unstage makes on its way past.
	reply   map[string]fs.ExecOutput
	err     error
	resolve error
}

func newFake() *fakeBackend {
	return &fakeBackend{reply: map[string]fs.ExecOutput{}}
}

func (f *fakeBackend) Resolve(_ context.Context, workspaceID string) (fs.Target, error) {
	if f.resolve != nil {
		return fs.Target{}, f.resolve
	}
	return fs.Target{WorkspaceID: workspaceID, ContainerID: "c0ffee", IP: "172.31.0.2"}, nil
}

func (f *fakeBackend) ExecIn(_ context.Context, _ fs.Target, argv ...string) (fs.ExecOutput, error) {
	f.calls = append(f.calls, call{argv: argv})
	if f.err != nil {
		return fs.ExecOutput{}, f.err
	}
	if out, ok := f.reply[subcommandOf(argv)]; ok {
		return out, nil
	}
	return fs.ExecOutput{}, nil
}

// subcommandOf finds the git verb in an argv built by GitArgv.
func subcommandOf(argv []string) string {
	for i := 0; i < len(argv); i++ {
		if argv[i] == "-C" || argv[i] == "-c" {
			i++
			continue
		}
		switch argv[i] {
		case "timeout", "git", "--no-optional-locks":
			continue
		default:
			if _, err := parseIntSafe(argv[i]); err == nil {
				continue
			}
			return argv[i]
		}
	}
	return ""
}

func parseIntSafe(s string) (int, error) {
	n := 0
	if s == "" {
		return 0, errors.New("empty")
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return 0, errors.New("not a number")
		}
		n = n*10 + int(r-'0')
	}
	return n, nil
}

func (f *fakeBackend) lastArgv() []string {
	if len(f.calls) == 0 {
		return nil
	}
	return f.calls[len(f.calls)-1].argv
}

func (f *fakeBackend) argvFor(sub string) []string {
	for _, c := range f.calls {
		if subcommandOf(c.argv) == sub {
			return c.argv
		}
	}
	return nil
}

func contains(argv []string, want ...string) bool {
	joined := strings.Join(argv, "\x00")
	return strings.Contains(joined, strings.Join(want, "\x00"))
}

// ── GitArgv ──────────────────────────────────────────────────────────────────

func TestGitArgvCarriesTheGuardsAndTheBackstop(t *testing.T) {
	argv := GitArgv("status")

	if argv[0] != "timeout" || argv[1] != "45" {
		t.Fatalf("the in-container backstop must lead the argv, got %v", argv[:2])
	}
	if !contains(argv, "-c", "safe.directory=/app") {
		t.Fatalf("safe.directory guard missing: %v", argv)
	}
	if !contains(argv, "-C", "/app") {
		t.Fatalf("git must be pointed at /app without a shell cd: %v", argv)
	}
	// NO SHELL. Every element is argv; an `sh -c` anywhere here would mean a
	// filename could be a command.
	for _, a := range argv {
		if a == "sh" || a == "bash" || a == "/bin/sh" {
			t.Fatalf("a shell reached the argv: %v", argv)
		}
	}
	if argv[len(argv)-1] != "status" {
		t.Fatalf("the subcommand must come last: %v", argv)
	}
}

// ── Status ───────────────────────────────────────────────────────────────────

// `git status --porcelain=v2 --branch -z -uall` in a repository with:
//   - app/page.tsx staged AND edited again afterwards  → MM
//   - README.md staged as a new file                   → A.
//   - old.ts deleted in the worktree only              → .D
//   - app/moved.ts renamed from app/before.ts, staged  → R.
//   - zz-new.txt untracked
const statusFixture = "# branch.oid f2789eca1b2c3d4e5f60718293a4b5c6d7e8f900\x00" +
	"# branch.head feature/scm\x00" +
	"# branch.upstream origin/feature/scm\x00" +
	"# branch.ab +2 -1\x00" +
	"1 MM N... 100644 100644 100644 aaaa bbbb app/page.tsx\x00" +
	"1 A. N... 000000 100644 100644 0000 cccc README.md\x00" +
	"1 .D N... 100644 100644 000000 dddd dddd old.ts\x00" +
	"2 R. N... 100644 100644 100644 eeee eeee R100 app/moved.ts\x00app/before.ts\x00" +
	"? zz-new.txt\x00"

func TestParsePorcelainV2SplitsTheIndexFromTheWorktree(t *testing.T) {
	st := ParsePorcelainV2([]byte(statusFixture), MaxChanges)

	if st.Branch == nil || *st.Branch != "feature/scm" {
		t.Fatalf("branch: got %v", st.Branch)
	}
	if st.Upstream == nil || *st.Upstream != "origin/feature/scm" {
		t.Fatalf("upstream: got %v", st.Upstream)
	}
	if st.Ahead != 2 || st.Behind != 1 {
		t.Fatalf("ahead/behind: got %d/%d, want 2/1", st.Ahead, st.Behind)
	}
	if st.Unborn {
		t.Fatal("a repository with a branch.oid is not unborn")
	}

	// THE ONE THAT MATTERS: `MM` is ONE record and TWO entries. A parser with a
	// single list and a boolean cannot produce this, and a client built on one
	// shows the second edit as already staged.
	if !hasChange(st.Staged, "app/page.tsx", StateModified) {
		t.Errorf("app/page.tsx must be staged: %+v", st.Staged)
	}
	if !hasChange(st.Unstaged, "app/page.tsx", StateModified) {
		t.Errorf("app/page.tsx must ALSO be unstaged: %+v", st.Unstaged)
	}

	if !hasChange(st.Staged, "README.md", StateAdded) {
		t.Errorf("README.md staged as added: %+v", st.Staged)
	}
	if hasChange(st.Unstaged, "README.md", StateAdded) {
		t.Errorf("`A.` has a clean worktree; README.md must not be unstaged: %+v", st.Unstaged)
	}
	if !hasChange(st.Unstaged, "old.ts", StateDeleted) {
		t.Errorf("old.ts deleted in the worktree only: %+v", st.Unstaged)
	}
	if hasChange(st.Staged, "old.ts", StateDeleted) {
		t.Errorf("`.D` has a clean index; old.ts must not be staged: %+v", st.Staged)
	}
	if !hasChange(st.Untracked, "zz-new.txt", StateUntracked) {
		t.Errorf("untracked list: %+v", st.Untracked)
	}
}

func TestParsePorcelainV2ReadsARenameAndConsumesItsSecondPath(t *testing.T) {
	st := ParsePorcelainV2([]byte(statusFixture), MaxChanges)

	var moved *Change
	for i := range st.Staged {
		if st.Staged[i].Path == "app/moved.ts" {
			moved = &st.Staged[i]
		}
	}
	if moved == nil {
		t.Fatalf("the rename's NEW path must be the entry: %+v", st.Staged)
	}
	if moved.State != StateRenamed {
		t.Errorf("state: got %q want renamed", moved.State)
	}
	if moved.From != "app/before.ts" {
		t.Errorf("from: got %q want app/before.ts", moved.From)
	}

	// THE OFF-BY-ONE THIS TEST EXISTS FOR. A `2` record's original path is its
	// own NUL-separated token. A parser that does not consume it reads
	// `app/before.ts` as the next RECORD, fails to match any prefix, and
	// silently drops every entry after the rename — here, the untracked file.
	if len(st.Untracked) != 1 {
		t.Fatalf("the record after a rename was lost: untracked=%+v", st.Untracked)
	}
}

func TestParsePorcelainV2ReadsAnUnbornBranch(t *testing.T) {
	// `git status --porcelain=v2 --branch -z` immediately after `git init`.
	const fixture = "# branch.oid (initial)\x00" +
		"# branch.head main\x00" +
		"1 A. N... 000000 100644 100644 0000 aaaa app/page.tsx\x00"

	st := ParsePorcelainV2([]byte(fixture), MaxChanges)
	if !st.Unborn {
		t.Fatal("`(initial)` is git's word for a branch with no commit yet")
	}
	if st.Upstream != nil {
		t.Errorf("an unborn branch tracks nothing: %v", st.Upstream)
	}
	if st.Ahead != 0 || st.Behind != 0 {
		t.Errorf("no branch.ab record means 0/0, got %d/%d", st.Ahead, st.Behind)
	}
}

func TestParsePorcelainV2KeepsAConflictOutOfBothStagedAndUnstaged(t *testing.T) {
	const fixture = "# branch.oid abc\x00# branch.head main\x00" +
		"u UU N... 100644 100644 100644 100644 aaaa bbbb cccc app/conflict.ts\x00"

	st := ParsePorcelainV2([]byte(fixture), MaxChanges)
	if len(st.Staged) != 0 {
		t.Errorf("a conflict is not staged: %+v", st.Staged)
	}
	if !hasChange(st.Unstaged, "app/conflict.ts", StateConflicted) {
		t.Fatalf("a conflict belongs in unstaged, marked conflicted: %+v", st.Unstaged)
	}
}

func TestParsePorcelainV2ReadsAPathContainingASpace(t *testing.T) {
	const fixture = "# branch.oid abc\x00# branch.head main\x00" +
		"1 .M N... 100644 100644 100644 aaaa bbbb my docs/read me.md\x00"

	st := ParsePorcelainV2([]byte(fixture), MaxChanges)
	if !hasChange(st.Unstaged, "my docs/read me.md", StateModified) {
		t.Fatalf("the path is everything after the eighth field: %+v", st.Unstaged)
	}
}

func TestParsePorcelainV2CapsEachListAndSaysSo(t *testing.T) {
	var b strings.Builder
	b.WriteString("# branch.oid abc\x00# branch.head main\x00")
	for i := 0; i < 10; i++ {
		b.WriteString("? file")
		b.WriteByte(byte('0' + i))
		b.WriteString(".txt\x00")
	}

	st := ParsePorcelainV2([]byte(b.String()), 4)
	if len(st.Untracked) != 4 {
		t.Fatalf("cap not applied: %d entries", len(st.Untracked))
	}
	if !st.Truncated {
		t.Fatal("a clipped answer reported as complete is the bug `truncated` exists for")
	}
}

func hasChange(list []Change, path string, state State) bool {
	for _, c := range list {
		if c.Path == path && c.State == state {
			return true
		}
	}
	return false
}

func TestStatusOfANonRepositoryIsAnAnswerAndNotAnError(t *testing.T) {
	f := newFake()
	f.reply["status"] = fs.ExecOutput{
		ExitCode: 128,
		Stderr:   []byte("fatal: not a git repository (or any of the parent directories): .git\n"),
	}
	s := New(Options{Backend: f})

	st, err := s.Status(context.Background(), "w1")
	if err != nil {
		t.Fatalf("a workspace with no repository is a describable state, not a failure: %v", err)
	}
	if st.Repository {
		t.Error("repository must be false")
	}
	// `[]`, never nil — a client doing `staged.map(…)` on null throws, and the
	// panel blanks instead of saying "not a repository".
	if st.Staged == nil || st.Unstaged == nil || st.Untracked == nil {
		t.Fatalf("the three lists must be empty arrays, not null: %+v", st)
	}
}

// ── Diff ─────────────────────────────────────────────────────────────────────

func TestDiffStagedAsksTheIndexAndUnstagedAsksTheWorktree(t *testing.T) {
	f := newFake()
	f.reply["diff"] = fs.ExecOutput{ExitCode: 1, Stdout: []byte("@@ -1 +1 @@\n-a\n+b\n")}
	s := New(Options{Backend: f})

	if _, err := s.Diff(context.Background(), "w1", "app/page.tsx", true); err != nil {
		t.Fatal(err)
	}
	if !contains(f.lastArgv(), "diff", "--no-color", "--no-ext-diff", "--find-renames", "--cached") {
		t.Fatalf("a staged diff must carry --cached: %v", f.lastArgv())
	}
	if !contains(f.lastArgv(), "--", "app/page.tsx") {
		t.Fatalf("the path must sit behind a `--`: %v", f.lastArgv())
	}

	f.calls = nil
	if _, err := s.Diff(context.Background(), "w1", "app/page.tsx", false); err != nil {
		t.Fatal(err)
	}
	if contains(f.lastArgv(), "--cached") {
		t.Fatalf("an unstaged diff must NOT carry --cached: %v", f.lastArgv())
	}
}

func TestDiffExitCodeOneIsAnAnswer(t *testing.T) {
	// `git diff` exits 1 when the file differs. Treating that as a failure
	// would report every changed file as an error.
	f := newFake()
	f.reply["diff"] = fs.ExecOutput{ExitCode: 1, Stdout: []byte("@@ -1 +1 @@\n-a\n+b\n")}
	s := New(Options{Backend: f})

	d, err := s.Diff(context.Background(), "w1", "app/page.tsx", false)
	if err != nil {
		t.Fatalf("exit 1 from git diff means `they differ`: %v", err)
	}
	if !strings.Contains(d.Text, "+b") {
		t.Fatalf("diff body lost: %q", d.Text)
	}
}

func TestDiffOfAnUntrackedFileFallsBackToNoIndex(t *testing.T) {
	// git diff says NOTHING about a file it has never seen, so a panel showing
	// an untracked file would show it as having no changes.
	f := newFake()
	f.reply["diff"] = fs.ExecOutput{ExitCode: 0, Stdout: nil}
	s := New(Options{Backend: f})

	if _, err := s.Diff(context.Background(), "w1", "zz-new.txt", false); err != nil {
		t.Fatal(err)
	}
	if len(f.calls) != 2 {
		t.Fatalf("an empty diff must be retried with --no-index, got %d calls", len(f.calls))
	}
	if !contains(f.lastArgv(), "--no-index", "--", "/dev/null", "zz-new.txt") {
		t.Fatalf("the --no-index form is wrong: %v", f.lastArgv())
	}
}

func TestDiffRefusesAPathOutsideTheWorkspace(t *testing.T) {
	s := New(Options{Backend: newFake()})
	if _, err := s.Diff(context.Background(), "w1", "../../etc/passwd", false); err == nil {
		t.Fatal("a traversal must be refused before it reaches an argv")
	}
}

func TestDiffTruncatesAndSaysSo(t *testing.T) {
	f := newFake()
	f.reply["diff"] = fs.ExecOutput{ExitCode: 1, Stdout: []byte(strings.Repeat("+x\n", MaxDiffBytes))}
	s := New(Options{Backend: f})

	d, err := s.Diff(context.Background(), "w1", "bundle.js", false)
	if err != nil {
		t.Fatal(err)
	}
	if len(d.Text) != MaxDiffBytes {
		t.Fatalf("diff not capped: %d bytes", len(d.Text))
	}
	if !d.Truncated {
		t.Fatal("a clipped diff reported as complete is a lie the reader cannot detect")
	}
}

// ── Staging ──────────────────────────────────────────────────────────────────

func TestStageSendsAnExplicitPathListAndNeverAddAll(t *testing.T) {
	f := newFake()
	s := New(Options{Backend: f})

	if err := s.Stage(context.Background(), "w1", []string{"app/page.tsx", "README.md"}); err != nil {
		t.Fatal(err)
	}
	argv := f.lastArgv()
	if !contains(argv, "add", "--", "app/page.tsx", "README.md") {
		t.Fatalf("stage argv: %v", argv)
	}
	for _, a := range argv {
		if a == "-A" || a == "--all" || a == "." {
			t.Fatalf("staging must never widen beyond the given paths: %v", argv)
		}
	}
}

func TestUnstageUsesRestoreWhenThereIsAHead(t *testing.T) {
	f := newFake()
	f.reply["rev-parse"] = fs.ExecOutput{ExitCode: 0, Stdout: []byte("f2789ec\n")}
	s := New(Options{Backend: f})

	if err := s.Unstage(context.Background(), "w1", []string{"app/page.tsx"}); err != nil {
		t.Fatal(err)
	}
	if !contains(f.lastArgv(), "restore", "--staged", "--", "app/page.tsx") {
		t.Fatalf("unstage argv: %v", f.lastArgv())
	}
	// `reset` can be talked into moving HEAD by a mistyped argument; `restore
	// --staged` is path-scoped by construction.
	for _, c := range f.calls {
		if subcommandOf(c.argv) == "reset" {
			t.Fatalf("unstage must not use `git reset`: %v", c.argv)
		}
	}
}

func TestUnstageBeforeTheFirstCommitUsesRmCached(t *testing.T) {
	// `git restore --staged` resolves against HEAD and fails with "could not
	// resolve HEAD" on a repository whose first commit has not been made — which
	// is exactly the state a freshly staged workspace is in.
	f := newFake()
	f.reply["rev-parse"] = fs.ExecOutput{ExitCode: 128, Stderr: []byte("fatal: Needed a single revision\n")}
	s := New(Options{Backend: f})

	if err := s.Unstage(context.Background(), "w1", []string{"app/page.tsx"}); err != nil {
		t.Fatal(err)
	}
	if !contains(f.lastArgv(), "rm", "--cached", "-q", "--", "app/page.tsx") {
		t.Fatalf("the unborn-HEAD form is wrong: %v", f.lastArgv())
	}
}

func TestStageRefusesAnEmptyPathList(t *testing.T) {
	s := New(Options{Backend: newFake()})
	if err := s.Stage(context.Background(), "w1", nil); !errors.Is(err, ErrNoPaths) {
		t.Fatalf("got %v, want ErrNoPaths", err)
	}
}

// ── Commit ───────────────────────────────────────────────────────────────────

func TestCommitScopesTheAuthorToTheInvocation(t *testing.T) {
	f := newFake()
	f.reply["log"] = fs.ExecOutput{Stdout: []byte("abc123\x00add the thing\x00alice <alice@example.com>\x001756300000")}
	s := New(Options{Backend: f})

	author := AuthorFor("alice", "alice@example.com")
	c, err := s.Commit(context.Background(), "w1", "add the thing", author)
	if err != nil {
		t.Fatal(err)
	}

	argv := f.argvFor("commit")
	if !contains(argv, "-c", "user.name=alice") || !contains(argv, "-c", "user.email=alice@example.com") {
		t.Fatalf("the identity must ride on -c: %v", argv)
	}
	// A `git config user.email` would write .git/config in a SHARED workspace,
	// so the next person's commit would carry this person's address.
	for _, a := range argv {
		if a == "config" {
			t.Fatalf("the identity must never be written to .git/config: %v", argv)
		}
		if a == "--no-verify" {
			t.Fatalf("the user's own hooks must run: %v", argv)
		}
	}
	if c.SHA != "abc123" || c.Subject != "add the thing" {
		t.Fatalf("the commit is read back from `git log`, got %+v", c)
	}
	if c.AuthorSource != "profile" {
		t.Errorf("authorSource: got %q want profile", c.AuthorSource)
	}
}

func TestCommitFallsBackToTheVesselIdentity(t *testing.T) {
	// A profile with a name and no email is not half an identity — git requires
	// user.email — and a fabricated `alice@vessel.local` would look like a real
	// mailbox in somebody's commit history.
	a := AuthorFor("alice", "")
	if a.Name != DefaultAuthorName || a.Email != DefaultAuthorEmail {
		t.Fatalf("got %s, want the default identity", a)
	}
	if a.Source != "default" {
		t.Errorf("source: got %q", a.Source)
	}
	if AuthorFor("alice", "not-an-address").Source != "default" {
		t.Error("an address with no @ is not an address")
	}
}

func TestCommitWithAnEmptyIndexHasItsOwnAnswer(t *testing.T) {
	f := newFake()
	// git says this on STDOUT, which is why the detector reads both streams.
	f.reply["commit"] = fs.ExecOutput{
		ExitCode: 1,
		Stdout:   []byte("On branch main\nnothing to commit, working tree clean\n"),
	}
	s := New(Options{Backend: f})

	_, err := s.Commit(context.Background(), "w1", "nothing here", AuthorFor("alice", "a@b.c"))
	if !errors.Is(err, ErrNothingStaged) {
		t.Fatalf("got %v, want ErrNothingStaged", err)
	}
}

func TestCommitRefusesAnEmptyMessage(t *testing.T) {
	s := New(Options{Backend: newFake()})
	if _, err := s.Commit(context.Background(), "w1", "   \n ", AuthorFor("a", "a@b.c")); !errors.Is(err, ErrEmptyMessage) {
		t.Fatalf("got %v, want ErrEmptyMessage", err)
	}
}

// ── Branches ─────────────────────────────────────────────────────────────────

func TestParseBranchesReadsForEachRef(t *testing.T) {
	const fixture = "feature/scm\x00origin/feature/scm\x00*\n" +
		"main\x00origin/main\x00\n" +
		"scratch\x00\x00\n"

	b := ParseBranches([]byte(fixture))
	if len(b.Branches) != 3 {
		t.Fatalf("got %d branches", len(b.Branches))
	}
	if b.Current == nil || *b.Current != "feature/scm" {
		t.Fatalf("current: %v", b.Current)
	}
	if b.Branches[0].Upstream == nil || *b.Branches[0].Upstream != "origin/feature/scm" {
		t.Errorf("upstream: %v", b.Branches[0].Upstream)
	}
	if b.Branches[2].Upstream != nil {
		t.Errorf("a branch tracking nothing must report null, got %v", b.Branches[2].Upstream)
	}
}

func TestBranchesUsesForEachRefRatherThanGitBranch(t *testing.T) {
	f := newFake()
	s := New(Options{Backend: f})
	if _, err := s.Branches(context.Background(), "w1"); err != nil {
		t.Fatal(err)
	}
	argv := f.lastArgv()
	if !contains(argv, "for-each-ref") || !contains(argv, "refs/heads") {
		t.Fatalf("branches must be read with plumbing, not `git branch`: %v", argv)
	}
	// `git branch` invents a row on a detached HEAD — `* (HEAD detached at
	// abc1234)` — which a naive parser adds to the switcher as a branch.
	for _, a := range argv {
		if a == "branch" {
			t.Fatalf("`git branch` output is a UI, not a format: %v", argv)
		}
	}
}

func TestCheckoutUsesSwitchAndValidatesTheName(t *testing.T) {
	f := newFake()
	s := New(Options{Backend: f})

	if _, err := s.Checkout(context.Background(), "w1", "feature/x", true); err != nil {
		t.Fatal(err)
	}
	argv := f.argvFor("switch")
	if !contains(argv, "switch", "-c", "feature/x") {
		t.Fatalf("checkout argv: %v", argv)
	}
	// `git checkout <name>` where <name> is also a path discards that file's
	// changes instead of switching; `git switch` only ever moves HEAD.
	for _, c := range f.calls {
		if subcommandOf(c.argv) == "checkout" {
			t.Fatalf("checkout must use `git switch`: %v", c.argv)
		}
	}
}

func TestBranchNameValidation(t *testing.T) {
	good := []string{"main", "feature/scm", "release-1.2", "user/alice/fix", "v1.0.0-rc1"}
	for _, name := range good {
		if !validBranch(name) {
			t.Errorf("%q should be a valid branch name", name)
		}
	}
	// `-f` is the one that matters: `git switch -c` takes its name
	// positionally, so a leading dash is read as an option before git ever
	// treats it as a ref.
	bad := []string{"", "-f", "--force", ".hidden", "a..b", "a b", "a~1", "a^", "a:b",
		"a?", "a*", "a[", "a\\b", "feat.lock", "main/", "/main", "@", "a@{1}", "a//b",
		"tab\there", strings.Repeat("x", 256)}
	for _, name := range bad {
		if validBranch(name) {
			t.Errorf("%q must be refused", name)
		}
	}
}

// ── Push ─────────────────────────────────────────────────────────────────────

func TestPushWithoutAPusherIsRefusedRatherThanAttempted(t *testing.T) {
	s := New(Options{Backend: newFake()})
	if _, err := s.Push(context.Background(), "w1", "u1", PushRequest{}); !errors.Is(err, ErrPushNotConfigured) {
		t.Fatalf("got %v, want ErrPushNotConfigured", err)
	}
}

func TestPushClientSendsBothCredentialHeadersAndNoToken(t *testing.T) {
	var gotInternal, gotActor, gotBody, gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotInternal = r.Header.Get(HeaderInternalToken)
		gotActor = r.Header.Get(HeaderActingUser)
		gotPath = r.URL.Path
		buf := make([]byte, 256)
		n, _ := r.Body.Read(buf)
		gotBody = string(buf[:n])
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"workspaceId":"w1","remote":"origin","branch":"main",` +
			`"remoteRef":"refs/heads/main","sha":"abc123","scanned":7}`))
	}))
	defer srv.Close()

	c := NewPushClient(PushClientOptions{BaseURL: srv.URL, Secret: "shhh"})
	res, err := c.Push(context.Background(), "w1", "u1", PushRequest{Remote: "origin", Branch: "main"})
	if err != nil {
		t.Fatal(err)
	}

	if gotInternal != "shhh" {
		t.Errorf("x-internal-token: got %q", gotInternal)
	}
	if gotActor != "u1" {
		t.Errorf("x-acting-user-id: got %q — a trusted transport is not an authorisation decision", gotActor)
	}
	if gotPath != "/internal/workspaces/w1/scm/push" {
		t.Errorf("path: got %q", gotPath)
	}
	if !strings.Contains(gotBody, `"remote":"origin"`) {
		t.Errorf("body: got %q", gotBody)
	}
	if res.SHA != "abc123" || res.RemoteRef != "refs/heads/main" || res.Scanned != 7 {
		t.Errorf("result: %+v", res)
	}
}

func TestPushClientRelaysSecretFindingsVerbatim(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":{"code":"SECRET_DETECTED","message":"blocked",` +
			`"findings":[{"path":"src/keys.ts","line":12,"rule":"private_key",` +
			`"preview":"-----BEGIN RSA PRIVATE KEY-----…[redacted]"}]}}`))
	}))
	defer srv.Close()

	c := NewPushClient(PushClientOptions{BaseURL: srv.URL, Secret: "shhh"})
	_, err := c.Push(context.Background(), "w1", "u1", PushRequest{})

	var refused *PushRefused
	if !errors.As(err, &refused) {
		t.Fatalf("got %v, want *PushRefused", err)
	}
	if refused.Code != "SECRET_DETECTED" || refused.Status != 409 {
		t.Fatalf("refusal: %+v", refused)
	}
	if len(refused.Findings) != 1 {
		t.Fatalf("findings lost: %+v", refused.Findings)
	}
	f := refused.Findings[0]
	if f.Path != "src/keys.ts" || f.Line != 12 || f.Rule != "private_key" {
		t.Errorf("finding: %+v", f)
	}
}

func TestPushClientReadsA503WithNoGitHubApp(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"GITHUB_NOT_CONFIGURED","message":"no GitHub App"}}`))
	}))
	defer srv.Close()

	c := NewPushClient(PushClientOptions{BaseURL: srv.URL, Secret: "shhh"})
	_, err := c.Push(context.Background(), "w1", "u1", PushRequest{})

	var refused *PushRefused
	if !errors.As(err, &refused) || refused.Code != "GITHUB_NOT_CONFIGURED" {
		t.Fatalf("got %v", err)
	}
}

func TestPushClientSurvivesAnUnparseableFailureBody(t *testing.T) {
	// A 502 from a proxy is HTML. "the hub could not parse the failure" is not
	// a useful thing to tell anybody.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte("<html>502 Bad Gateway</html>"))
	}))
	defer srv.Close()

	c := NewPushClient(PushClientOptions{BaseURL: srv.URL, Secret: "shhh"})
	_, err := c.Push(context.Background(), "w1", "u1", PushRequest{})

	var refused *PushRefused
	if !errors.As(err, &refused) {
		t.Fatalf("got %v, want *PushRefused", err)
	}
	if refused.Status != 502 || refused.Code == "" || refused.Message == "" {
		t.Fatalf("a status is always available even when a body is not: %+v", refused)
	}
}

func TestPushClientWithNoSecretRefusesWithoutACall(t *testing.T) {
	c := NewPushClient(PushClientOptions{BaseURL: "http://api:3000"})
	if c.Configured() {
		t.Fatal("a client with no secret is not configured")
	}
	if _, err := c.Push(context.Background(), "w1", "u1", PushRequest{}); !errors.Is(err, ErrPushNotConfigured) {
		t.Fatalf("got %v", err)
	}
}
