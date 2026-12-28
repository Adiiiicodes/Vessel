// Package vcs answers the contract's `vcs:*` events by running git inside the
// workspace container.
//
// ── THE TRANSPORT DECISION, AND WHY IT IS NOT THE ONE fs/pty/search MADE ─────
//
// internal/fs, internal/pty and internal/search all reach the workspace agent on
// :8000 first and fall back to `docker exec`. The current agent (packages/astra)
// has no `/vcs` routes at all, so today there is nothing to relay to. The
// previous agent (vendored opencode) HAD a `/vcs` group — `/vcs`, `/vcs/status`,
// `/vcs/diff`, `/vcs/diff/raw` and `/vcs/apply` — so the obvious thing to do
// here was to relay to it. That was tried and rejected, on the schema, and the
// reason is kept because it is the bar a `/vcs` surface would have to clear
// before this decision is revisited.
//
// THAT AGENT'S STATUS COULD NOT EXPRESS THE STAGED/UNSTAGED SPLIT. Its reply
// type was `Vcs.FileStatus`:
//
//	export const FileStatus = Schema.Struct({
//	  file: Schema.String,
//	  additions: Schema.Finite,
//	  deletions: Schema.Finite,
//	  status: Schema.Literals(["added", "deleted", "modified"]),
//	})
//
// Three states, and no index field at all. `git status --porcelain` reports TWO
// letters per path — one for the index, one for the working tree — and the agent
// keeps neither; it collapses them into a single word before the value leaves
// the process. Its diff is the same shape: `GET /vcs/diff?mode=git` runs
// `git diff HEAD`, which is the index AND the worktree together, so a file that
// is staged and then edited again comes back as one patch with no way to tell
// which half is which.
//
// Relaying to it would therefore return a MERGED answer where a SPLIT one was
// asked for — the same failure internal/search refuses when it routes a globbed
// query away from `/find` ("a filtered answer returned as an unfiltered one").
// And the remaining seven events have no endpoint there at all: nothing stages,
// unstages, commits, lists branches, switches branches or pushes.
//
// So the transport is `docker exec -u vessel git` for every one of them, and
// there is no fallback because there is no second path to fall back to. That is
// a smaller surface than fs's, not a bigger one: one command builder, one exit
// code mapping, one place the argv is built.
//
// ── ARGV, NEVER A SHELL STRING ───────────────────────────────────────────────
//
// Every path a client sends reaches git as its own argv element, behind a `--`,
// so a file called `-f` or `a;rm -rf /` is a filename. Branch names are the one
// value git itself will read as an option (`git switch -c` takes its name
// positionally), so they are validated against `git check-ref-format`'s rules
// before they are sent at all — see validBranch.
//
// ── THE PUSH IS NOT HERE ─────────────────────────────────────────────────────
//
// `vcs:push` is forwarded to the API and relayed back. The hub holds no GitHub
// credential and must not: a token in this process would have to be read from an
// environment file, held in memory beside every socket, and written into a
// container by a service whose whole job is fan-out. The API already owns the
// installation-token layer, and it is where the pre-push secret scan lives. See
// push.go.
package vcs

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"vessel/apps/hub/internal/fs"
)

// Root is the workspace's working tree inside the container. The same constant
// internal/fs uses, re-read from there so a deployment that moves it moves both.
var Root = fs.Root

// ExecBackstopSeconds bounds the in-container half of one git command, so a
// repository that has become pathological (a huge diff, a lock held by a
// crashed process) cannot hold a `docker exec` open for as long as the hub's own
// timeout. The same number and the same reasoning as internal/fs's tree scan.
const ExecBackstopSeconds = 45

// MaxChanges caps one status reply per list.
//
// A source-control panel renders a few hundred rows before it is a wall of
// text, and the cap is a WIRE bound as much as a UI one: the whole status is one
// WebSocket frame and a repository with fifty thousand untracked files would
// otherwise produce a frame the read limit on the other end refuses. Beyond it
// `truncated` is true, which is the same honesty `file:tree.truncated` exists
// for — a client that cannot tell a complete answer from a clipped one shows the
// clipped one as complete.
const MaxChanges = 2000

// MaxDiffBytes caps one diff reply. A minified bundle's diff is megabytes and
// nobody reads it; the payload says `truncated` and the client says so too.
const MaxDiffBytes = 512 * 1024

// MaxMessageBytes caps a commit message. Generous — a good commit message is
// paragraphs — and still a bound, because the message is one argv element.
const MaxMessageBytes = 16 * 1024

// DefaultAuthor is who a commit is attributed to when the connected user's
// profile carries nothing usable.
//
// The same identity T108's staging commit uses (`Vessel: staged the web-blank
// template`), so a workspace's history has one fallback author rather than two.
const (
	DefaultAuthorName  = "vessel"
	DefaultAuthorEmail = "agent@vessel.local"
)

// Sentinel failures the socket layer maps onto `vcs:error` codes.
var (
	// ErrNotRepository is a workspace whose /app has no .git. Not an error the
	// user caused, and the panel says so rather than showing an empty file list.
	ErrNotRepository = errors.New("vcs: /app is not a git repository")
	// ErrNothingStaged is a commit with an empty index. Its own error because it
	// is the one commit failure a user can fix without reading git's prose.
	ErrNothingStaged = errors.New("vcs: nothing is staged")
	// ErrEmptyMessage is a commit with no message.
	ErrEmptyMessage = errors.New("vcs: a commit message is required")
	// ErrNoPaths is a stage or unstage with an empty path list.
	ErrNoPaths = errors.New("vcs: no paths given")
	// ErrBadBranch is a branch name git would refuse, caught before it is sent.
	ErrBadBranch = errors.New("vcs: not a valid branch name")
	// ErrPushNotConfigured is a hub with no route to the API's push endpoint.
	ErrPushNotConfigured = errors.New("vcs: pushing is not configured on this hub")
)

// GitError is git answering with a non-zero exit code. It carries git's OWN
// first line, because "error: pathspec 'x' did not match any file known to git"
// is a better sentence than anything this package could paraphrase it into.
type GitError struct {
	Op       string
	ExitCode int
	Detail   string
}

func (e *GitError) Error() string {
	if e.Detail == "" {
		return fmt.Sprintf("vcs: git %s failed (exit %d)", e.Op, e.ExitCode)
	}
	return fmt.Sprintf("vcs: git %s failed: %s", e.Op, e.Detail)
}

// Backend is the container transport, implemented by *fs.Service.
//
// An interface for the same reason internal/search's is: this package's rules
// are about COMMAND SHAPES and OUTPUT PARSING, and testing them should not need
// a docker daemon, a container, or a git binary. The rules worth pinning are
// "what argv does a stage build", "what does porcelain=v2 mean", and "which exit
// code is an answer" — none of which needs a repository to be true.
type Backend interface {
	Resolve(ctx context.Context, workspaceID string) (fs.Target, error)
	ExecIn(ctx context.Context, target fs.Target, argv ...string) (fs.ExecOutput, error)
}

// Pusher forwards `vcs:push` to the API. See push.go; nil answers
// ErrPushNotConfigured rather than attempting a credential-less push.
type Pusher interface {
	Push(ctx context.Context, workspaceID, actingUserID string, req PushRequest) (PushResult, error)
}

// Author is who a commit is attributed to.
type Author struct {
	Name  string
	Email string
	// Source is `profile` when it came from the connected user and `default`
	// when it did not. Recorded on the wire and in the log, because "who is this
	// commit by" is a question somebody asks of the history later and the answer
	// has to be checkable.
	Source string
}

// String renders the git `Name <email>` form.
func (a Author) String() string { return a.Name + " <" + a.Email + ">" }

// AuthorFor picks a commit author for a connected user.
//
// THE PROFILE WINS WHEN IT HAS AN EMAIL, and only then. A commit with a name and
// no email is a commit git will refuse (`user.email` is required), and one with
// a fabricated email — `alice@vessel.local` for a user whose address this
// process never learned — is worse than the honest fallback, because it looks
// like a real address and is not.
func AuthorFor(username, email string) Author {
	name := strings.TrimSpace(username)
	addr := strings.TrimSpace(email)
	if name != "" && addr != "" && strings.Contains(addr, "@") {
		return Author{Name: name, Email: addr, Source: "profile"}
	}
	return Author{Name: DefaultAuthorName, Email: DefaultAuthorEmail, Source: "default"}
}

// Options configures a Service.
type Options struct {
	Backend Backend
	Pusher  Pusher
	Log     *slog.Logger
}

// Service answers every `vcs:*` event.
type Service struct {
	opt Options
	log *slog.Logger
}

// New builds a Service.
func New(o Options) *Service {
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	return &Service{opt: o, log: o.Log}
}

// ── The command builder ──────────────────────────────────────────────────────

// GitArgv prefixes one git invocation.
//
// `-C /app` rather than a `cd`, so there is no shell. `safe.directory` because
// the workspace's files can be owned by a uid the exec's user does not match on
// an imported repository — the same guard T108's clone carries, for the same
// reason and with the same one-command scope (never a `git config --global`,
// which would write into the container's home and outlive the request).
//
// `core.pager=cat` and `--no-optional-locks`: a pager attached to a non-tty is
// usually a no-op and occasionally is not, and an optional lock taken for a
// status read is a lock a concurrent agent turn can collide with.
func GitArgv(args ...string) []string {
	argv := []string{
		"timeout", strconv.Itoa(ExecBackstopSeconds),
		"git",
		"-c", "safe.directory=" + Root,
		"-c", "core.pager=cat",
		"--no-optional-locks",
		"-C", Root,
	}
	return append(argv, args...)
}

// run executes one git command and classifies the result.
//
// A NON-ZERO EXIT IS AN ANSWER, NOT A FAILURE, for the commands where it is:
// `git diff` exits 1 when there are differences, and `git status` exits 0
// always. The caller says which codes it accepts; anything else becomes a
// *GitError carrying git's own first stderr line.
func (s *Service) run(ctx context.Context, target fs.Target, op string, ok []int, args ...string) (fs.ExecOutput, error) {
	out, err := s.opt.Backend.ExecIn(ctx, target, GitArgv(args...)...)
	if err != nil {
		return out, err
	}
	for _, code := range ok {
		if out.ExitCode == code {
			return out, nil
		}
	}
	if out.ExitCode == 124 {
		return out, fmt.Errorf("vcs: git %s timed out after %ds", op, ExecBackstopSeconds)
	}
	detail := firstLine(out.Stderr)
	if isNotARepository(detail) {
		return out, ErrNotRepository
	}
	return out, &GitError{Op: op, ExitCode: out.ExitCode, Detail: detail}
}

// isNotARepository recognises the one git refusal that is a WORKSPACE fact
// rather than a user error. A template workspace made before T108 has no `.git`
// at all, and telling somebody "exit 128" about it helps nobody.
func isNotARepository(detail string) bool {
	d := strings.ToLower(detail)
	return strings.Contains(d, "not a git repository") ||
		strings.Contains(d, "detected dubious ownership")
}

func firstLine(b []byte) string {
	s := strings.TrimSpace(string(b))
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

// ── Status ───────────────────────────────────────────────────────────────────

// Status reads the working tree.
//
// ONE COMMAND FOR ALL OF IT. `--porcelain=v2 --branch` carries the branch, the
// upstream and the ahead/behind counts in its header lines and the two-letter
// index/worktree state per path in its body, so the branch and the file lists
// cannot be read at two different instants and disagree — which they would if
// this were `git branch` followed by `git status`, with an agent turn writing
// files in between.
//
// `-z` because a filename may contain a newline. porcelain v1 quotes such names
// with C escapes and the parser then has to un-escape them; v2 with -z does not
// quote at all, so the bytes on the wire are the bytes on disk.
func (s *Service) Status(ctx context.Context, workspaceID string) (*Status, error) {
	target, err := s.opt.Backend.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	started := time.Now()

	out, err := s.run(ctx, target, "status", []int{0},
		"status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all")
	if err != nil {
		if errors.Is(err, ErrNotRepository) {
			// NOT AN ERROR ON THE WIRE. A workspace with no repository is a
			// normal, describable state and the panel renders a sentence for it;
			// raising an error banner would make it look broken.
			return &Status{WorkspaceID: workspaceID, Repository: false,
				Staged: []Change{}, Unstaged: []Change{}, Untracked: []Change{}}, nil
		}
		return nil, err
	}

	st := ParsePorcelainV2(out.Stdout, MaxChanges)
	st.WorkspaceID = workspaceID
	st.Repository = true
	st.DurationMS = time.Since(started).Milliseconds()
	return st, nil
}

// ── Diff ─────────────────────────────────────────────────────────────────────

// Diff renders one path's change as a unified diff.
//
// THE UNTRACKED CASE IS THE ONE THAT NEEDS A DIFFERENT COMMAND. `git diff` knows
// nothing about a file git has never seen, so it answers an untracked path with
// silence — which a client renders as "no changes" for a file it can see in the
// panel with content in it. `--no-index` against `/dev/null` produces the
// addition diff that file actually is, and its exit code 1 means "they differ",
// which is the whole point rather than a failure.
func (s *Service) Diff(ctx context.Context, workspaceID, path string, staged bool) (*Diff, error) {
	rel, _, err := fs.CleanFilePath(path)
	if err != nil {
		return nil, err
	}
	target, err := s.opt.Backend.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}

	args := []string{"diff", "--no-color", "--no-ext-diff", "--find-renames"}
	op := "diff"
	if staged {
		args = append(args, "--cached")
		op = "diff --cached"
	}
	args = append(args, "--", rel)

	// `git diff` exits 0 with no differences and 1 with them; both are answers.
	out, err := s.run(ctx, target, op, []int{0, 1}, args...)
	if err != nil {
		return nil, err
	}

	text := string(out.Stdout)
	if text == "" && !staged {
		// Either the path is untracked or it genuinely has no worktree change.
		// Asking git which costs one more exec and only in this branch.
		untracked, uerr := s.untrackedDiff(ctx, target, rel)
		if uerr != nil {
			return nil, uerr
		}
		text = untracked
	}

	truncated := false
	if len(text) > MaxDiffBytes {
		text = text[:MaxDiffBytes]
		truncated = true
	}

	return &Diff{
		WorkspaceID: workspaceID,
		Path:        rel,
		Staged:      staged,
		Text:        text,
		Binary:      strings.Contains(text, "\nBinary files ") || strings.HasPrefix(text, "Binary files "),
		Truncated:   truncated,
	}, nil
}

// untrackedDiff produces the addition diff for a file git has never seen.
//
// Empty — not an error — when the path is simply unchanged: `--no-index` exits 0
// when the two inputs are identical, which for /dev/null means an empty file,
// and 128 when the path does not exist at all. A deleted-and-unstaged path takes
// that branch and an empty diff is the honest answer for it, because `git diff`
// above would already have carried the deletion if git knew about the file.
func (s *Service) untrackedDiff(ctx context.Context, target fs.Target, rel string) (string, error) {
	out, err := s.opt.Backend.ExecIn(ctx, target,
		GitArgv("diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", rel)...)
	if err != nil {
		return "", err
	}
	switch out.ExitCode {
	case 0, 1:
		return string(out.Stdout), nil
	default:
		return "", nil
	}
}

// ── Staging ──────────────────────────────────────────────────────────────────

// Stage adds paths to the index.
//
// `git add -- <paths>` and never `git add -A`: the event carries a path list and
// staging anything not in it would be a mutation nobody asked for. A DELETED
// path is staged by the same command — `git add` has recorded removals since
// 2.0 — so the panel does not need a second event for "stage this deletion".
func (s *Service) Stage(ctx context.Context, workspaceID string, paths []string) error {
	rels, target, err := s.prepare(ctx, workspaceID, paths)
	if err != nil {
		return err
	}
	_, err = s.run(ctx, target, "add", []int{0}, append([]string{"add", "--"}, rels...)...)
	return err
}

// Unstage takes paths back out of the index.
//
// TWO COMMANDS, AND WHICH ONE DEPENDS ON WHETHER THERE IS A HEAD. `git restore
// --staged` resolves the path against HEAD, so before the first commit it fails
// with "could not resolve HEAD" — which is exactly the state a freshly staged
// template workspace is in when somebody unstages the wrong file. `git rm
// --cached` is the unborn-HEAD form: it removes the entry from the index and
// leaves the file on disk.
//
// `restore --staged` rather than `reset`: it is path-scoped by construction and
// cannot be talked into moving HEAD, which `git reset` with a mistyped argument
// can.
func (s *Service) Unstage(ctx context.Context, workspaceID string, paths []string) error {
	rels, target, err := s.prepare(ctx, workspaceID, paths)
	if err != nil {
		return err
	}
	unborn, err := s.unborn(ctx, target)
	if err != nil {
		return err
	}
	if unborn {
		_, err = s.run(ctx, target, "rm --cached", []int{0},
			append([]string{"rm", "--cached", "-q", "--"}, rels...)...)
		return err
	}
	_, err = s.run(ctx, target, "restore --staged", []int{0},
		append([]string{"restore", "--staged", "--"}, rels...)...)
	return err
}

// prepare validates a path list and resolves the container. Shared by Stage and
// Unstage so the two cannot disagree about what a legal path is.
func (s *Service) prepare(ctx context.Context, workspaceID string, paths []string) ([]string, fs.Target, error) {
	if len(paths) == 0 {
		return nil, fs.Target{}, ErrNoPaths
	}
	if len(paths) > MaxChanges {
		return nil, fs.Target{}, fmt.Errorf("vcs: too many paths (%d, max %d)", len(paths), MaxChanges)
	}
	rels := make([]string, 0, len(paths))
	for _, p := range paths {
		rel, _, err := fs.CleanFilePath(p)
		if err != nil {
			return nil, fs.Target{}, err
		}
		rels = append(rels, rel)
	}
	target, err := s.opt.Backend.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, fs.Target{}, err
	}
	return rels, target, nil
}

// unborn reports whether HEAD points at a branch with no commit yet.
func (s *Service) unborn(ctx context.Context, target fs.Target) (bool, error) {
	out, err := s.opt.Backend.ExecIn(ctx, target, GitArgv("rev-parse", "--verify", "-q", "HEAD")...)
	if err != nil {
		return false, err
	}
	return out.ExitCode != 0, nil
}

// ── Commit ───────────────────────────────────────────────────────────────────

// Commit writes the index, attributed to the given author.
//
// THE AUTHOR IS PASSED WITH `-c`, NOT CONFIGURED. `git -c user.name=… -c
// user.email=… commit` scopes the identity to this one invocation; a
// `git config user.email` would write `.git/config` in a SHARED workspace, so
// the next person's commit would be attributed to whoever committed last. That
// is not a hypothetical: a workspace is a room, and two people in it commit
// minutes apart.
//
// `--no-verify` is NOT passed. If the user's repository has a pre-commit hook,
// it is theirs and it runs; a platform that silently skipped hooks would be a
// platform that silently skipped the lint gate somebody put there on purpose.
// A hook that fails is reported with its own output, which is what the author
// needs to see.
func (s *Service) Commit(ctx context.Context, workspaceID, message string, author Author) (*Commit, error) {
	msg := strings.TrimSpace(message)
	if msg == "" {
		return nil, ErrEmptyMessage
	}
	if len(msg) > MaxMessageBytes {
		return nil, fmt.Errorf("vcs: commit message is %d bytes, over the %d byte limit",
			len(msg), MaxMessageBytes)
	}
	target, err := s.opt.Backend.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}

	out, err := s.run(ctx, target, "commit", []int{0},
		"-c", "user.name="+author.Name,
		"-c", "user.email="+author.Email,
		"commit", "-m", msg)
	if err != nil {
		var gerr *GitError
		if errors.As(err, &gerr) && isNothingStaged(out) {
			return nil, ErrNothingStaged
		}
		return nil, err
	}

	return s.readCommit(ctx, target, workspaceID, author)
}

// isNothingStaged recognises the one commit refusal that has its own answer.
// git says it on STDOUT, not stderr, which is why this reads both.
func isNothingStaged(out fs.ExecOutput) bool {
	s := strings.ToLower(string(out.Stdout) + "\n" + string(out.Stderr))
	return strings.Contains(s, "nothing to commit") ||
		strings.Contains(s, "no changes added to commit") ||
		strings.Contains(s, "nothing added to commit")
}

// readCommit describes the commit that was just written.
//
// READ BACK RATHER THAN ASSUMED. `git commit` prints a summary, but its format
// is human prose that has changed across versions; `git log -1` with an explicit
// format is a contract. The NUL separators are there because a subject line can
// contain anything, tabs and pipes included.
func (s *Service) readCommit(ctx context.Context, target fs.Target, workspaceID string, author Author) (*Commit, error) {
	out, err := s.run(ctx, target, "log", []int{0},
		"log", "-1", "--format=%H%x00%s%x00%an <%ae>%x00%ct")
	if err != nil {
		return nil, err
	}
	parts := strings.Split(strings.TrimRight(string(out.Stdout), "\n"), "\x00")
	c := &Commit{WorkspaceID: workspaceID, AuthorSource: author.Source}
	if len(parts) > 0 {
		c.SHA = parts[0]
	}
	if len(parts) > 1 {
		c.Subject = parts[1]
	}
	if len(parts) > 2 {
		c.Author = parts[2]
	}

	// The file count is a second command because `git log --stat` renders it as
	// prose and `--numstat` on a root commit needs `--root` to say anything at
	// all. `diff-tree --root` is the one form that answers for both.
	files, ferr := s.run(ctx, target, "diff-tree", []int{0},
		"diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-z", "HEAD")
	if ferr == nil {
		for _, name := range strings.Split(string(files.Stdout), "\x00") {
			if name != "" {
				c.FilesChanged++
			}
		}
	}
	return c, nil
}

// ── Branches ─────────────────────────────────────────────────────────────────

// Branches lists local branches and says which one HEAD is on.
//
// LOCAL ONLY. A remote-tracking ref is not a branch anybody can commit to, and a
// switcher that offered `origin/main` would create a detached HEAD for the one
// user who picked it. The upstream of each local branch IS reported, because
// that is what the ahead/behind counts are measured against.
func (s *Service) Branches(ctx context.Context, workspaceID string) (*Branches, error) {
	target, err := s.opt.Backend.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	out, err := s.run(ctx, target, "branch", []int{0},
		"for-each-ref", "--format=%(refname:short)%00%(upstream:short)%00%(HEAD)", "refs/heads")
	if err != nil {
		if errors.Is(err, ErrNotRepository) {
			return &Branches{WorkspaceID: workspaceID, Branches: []Branch{}}, nil
		}
		return nil, err
	}
	b := ParseBranches(out.Stdout)
	b.WorkspaceID = workspaceID
	return b, nil
}

// Checkout switches to a branch, optionally creating it.
//
// `git switch` rather than `git checkout`, and the difference is the whole
// safety argument: `checkout` is overloaded — the same verb moves HEAD, restores
// files and detaches — so `git checkout <name>` where `<name>` is also a path
// silently discards that file's changes instead of switching. `switch` only ever
// moves HEAD and refuses ambiguity.
//
// The name is validated HERE and not only by git, because `switch -c` takes its
// branch positionally and a name beginning with `-` would be read as an option
// before git ever looked at it as a ref.
func (s *Service) Checkout(ctx context.Context, workspaceID, branch string, create bool) (*Branches, error) {
	name := strings.TrimSpace(branch)
	if !validBranch(name) {
		return nil, ErrBadBranch
	}
	target, err := s.opt.Backend.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	args := []string{"switch"}
	if create {
		args = append(args, "-c")
	}
	args = append(args, name)
	if _, err := s.run(ctx, target, "switch", []int{0}, args...); err != nil {
		return nil, err
	}
	return s.Branches(ctx, workspaceID)
}

// validBranch applies `git check-ref-format --branch`'s rules, locally.
//
// Locally rather than by asking git, because the check has to happen BEFORE the
// name reaches an argv, and a round trip to answer "is this a name" for every
// switch is a round trip for nothing. The rules encoded: no leading `-` or `.`,
// no `..`, no ASCII control characters, none of ` ~^:?*[\`, no trailing `.lock`
// or `/`, no `@{`, and not the single character `@`.
func validBranch(name string) bool {
	if name == "" || len(name) > 255 {
		return false
	}
	if name == "@" || strings.HasPrefix(name, "-") || strings.HasPrefix(name, ".") ||
		strings.HasPrefix(name, "/") || strings.HasSuffix(name, "/") ||
		strings.HasSuffix(name, ".") || strings.HasSuffix(name, ".lock") {
		return false
	}
	if strings.Contains(name, "..") || strings.Contains(name, "@{") ||
		strings.Contains(name, "//") {
		return false
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return false
		}
		if strings.ContainsRune(" ~^:?*[\\", r) {
			return false
		}
	}
	return true
}

// ── Push ─────────────────────────────────────────────────────────────────────

// Push forwards to the API and relays what it says. See push.go for the client
// and for why the credential is not in this process.
func (s *Service) Push(ctx context.Context, workspaceID, actingUserID string, req PushRequest) (PushResult, error) {
	if s.opt.Pusher == nil {
		return PushResult{}, ErrPushNotConfigured
	}
	return s.opt.Pusher.Push(ctx, workspaceID, actingUserID, req)
}
