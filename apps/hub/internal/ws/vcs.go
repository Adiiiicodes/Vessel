package ws

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/fs"
	"vessel/apps/hub/internal/hub"
	"vessel/apps/hub/internal/vcs"
)

// The `vcs:*` events (T109) — the frame boundary in front of internal/vcs.
//
// THREE RULES, and each of them is a decision this file owns rather than the
// service underneath it.
//
// ONE: ROOM-AUTHORISED, LIKE EVERY OTHER FILE EVENT. Membership was resolved on
// `workspace:join` and is not re-resolved per event (socket-contract §1 rule 4);
// a connection in the room may read and mutate this workspace's repository and
// one that is not may not. The payload's `workspaceId` is IGNORED in favour of
// the room, the same rule `presence:list` and the lifecycle events follow, and
// for the same reason: trusting it would let a member of workspace A commit to
// workspace B.
//
// TWO: THE RESULT GOES TO THE REQUESTER; THE FACT THAT SOMETHING CHANGED GOES TO
// THE ROOM. A status, a diff and a branch list are answers to a question ONE
// person asked, and broadcasting them would put a payload in front of every peer
// that it did not request and cannot tell apart from its own. But a commit, a
// stage and a branch switch change what everybody else's panel is showing, so
// every mutation is followed by `vcs:changed` to the WHOLE room including the
// actor — including, deliberately, the actor: a client that refreshed only on
// its own success would have two code paths for one refresh, and the one that
// runs less often is the one that rots.
//
// THREE: EVERY OPERATION IS DETACHED FROM THE READ LOOP. Each is at least one
// `docker exec` into a container that may be mid-build, and running one inline
// would stop this connection reading its own cursor updates for the duration —
// the same reason `file:tree` and `file:search` are detached. The context is
// deliberately not the connection's, so a client that navigates away mid-commit
// does not leave a half-written index behind; its reply simply reaches nobody.

// VCSService is internal/vcs's Service, as an interface — the same reason
// FileService, Searcher and LockManager are: this handler's rules are about
// FRAMES, and testing them should not need a docker daemon or a git binary.
type VCSService interface {
	Status(ctx context.Context, workspaceID string) (*vcs.Status, error)
	Diff(ctx context.Context, workspaceID, path string, staged bool) (*vcs.Diff, error)
	Stage(ctx context.Context, workspaceID string, paths []string) error
	Unstage(ctx context.Context, workspaceID string, paths []string) error
	Commit(ctx context.Context, workspaceID, message string, author vcs.Author) (*vcs.Commit, error)
	Branches(ctx context.Context, workspaceID string) (*vcs.Branches, error)
	Checkout(ctx context.Context, workspaceID, branch string, create bool) (*vcs.Branches, error)
	Push(ctx context.Context, workspaceID, actingUserID string, req vcs.PushRequest) (vcs.PushResult, error)
}

// CommitIdentity resolves the connected user's git author. Implemented by
// *vcs.Identity; nil means every commit is `vessel <agent@vessel.local>`, which
// is a hub with no database rather than a broken one.
type CommitIdentity interface {
	CommitAuthor(ctx context.Context, userID, fallbackUsername string) vcs.Author
}

// vcsOpTimeout bounds one read or one local mutation.
//
// Sixty seconds, matching `fileOpTimeout` rather than search's thirty: a stage
// or a commit is a thing the user is BLOCKED on and will wait for, where a
// search is a thing they will retype. The in-container backstop is 45 s, so this
// leaves the docker round trip its own margin.
const vcsOpTimeout = 60 * time.Second

// vcsPushTimeout bounds one push, which is a scan over every commit being pushed
// plus a network round trip to GitHub through the sandbox's egress proxy. The
// API's own client (internal/vcs.DefaultPushTimeout) is three minutes; this is
// the outer bound so a goroutine cannot outlive the process's interest in it.
const vcsPushTimeout = 4 * time.Minute

// `vcs:error` codes. Stable strings a client branches on, and the reason this
// is not `file:error`: a source-control refusal is not a filesystem refusal, its
// `operation` vocabulary is different, and `SECRET_DETECTED` carries a findings
// list that `file:error`'s shape has nowhere to put.
const (
	vcsCodeNotRepository   = "not_a_repository"
	vcsCodeNothingStaged   = "nothing_staged"
	vcsCodeEmptyMessage    = "empty_message"
	vcsCodeNoPaths         = "no_paths"
	vcsCodeBadBranch       = "invalid_branch"
	vcsCodeNotRunning      = "workspace_not_running"
	vcsCodeGit             = "git_failed"
	vcsCodeSecretDetected  = "SECRET_DETECTED"
	vcsCodeNotConfigured   = "not_implemented"
	vcsCodeInternal        = "internal"
	vcsCodePathInvalid     = "invalid_path"
	vcsCodeUnreachable     = "unreachable"
	vcsCodeGitHubNotSetUp  = "GITHUB_NOT_CONFIGURED"
	vcsCodeForbidden       = "forbidden"
	vcsCodePushUnavailable = "push_unavailable"
)

// The contract's `vcs:error` payload.
type vcsErrorPayload struct {
	Operation string `json:"operation"`
	Code      string `json:"code"`
	Message   string `json:"message"`
	// Findings is present ONLY on SECRET_DETECTED. `omitempty` rather than an
	// always-present empty list, because "the scan found nothing" is not a thing
	// this event ever reports — a clean scan produces `vcs:pushed`.
	Findings  []vcs.SecretFinding `json:"findings,omitempty"`
	Retryable bool                `json:"retryable"`
}

// The contract's `vcs:changed` payload.
type vcsChangedPayload struct {
	WorkspaceID string       `json:"workspaceId"`
	Operation   string       `json:"operation"`
	By          hub.ActorRef `json:"by"`
}

// The contract's `vcs:committed` payload — internal/vcs's Commit plus the actor,
// which is the connection's and not git's.
type vcsCommittedPayload struct {
	*vcs.Commit
	By hub.ActorRef `json:"by"`
}

// The contract's `vcs:pushed` payload.
type vcsPushedPayload struct {
	vcs.PushResult
	By hub.ActorRef `json:"by"`
}

// handleVCS routes every `vcs:*` client event.
func (h *Handler) handleVCS(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined, "not in a workspace", env.Event, false))
		return
	}
	if h.VCS == nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"source control is not configured on this hub", env.Event, false))
		return
	}

	op := vcsOperationOf(env.Event)
	actor := hub.ActorRef{UserID: c.UserID, Username: c.Username}

	timeout := vcsOpTimeout
	if env.Event == contract.ClientVcsPush {
		timeout = vcsPushTimeout
	}

	// The payload is decoded HERE, on the read loop, so a malformed frame is
	// answered before a goroutine is spawned for it — and so the goroutine below
	// closes over parsed values rather than over bytes it would have to re-parse.
	var p struct {
		Path    string   `json:"path"`
		Staged  bool     `json:"staged"`
		Paths   []string `json:"paths"`
		Message string   `json:"message"`
		Branch  string   `json:"branch"`
		Create  bool     `json:"create"`
		Remote  string   `json:"remote"`
	}
	if len(env.Payload) > 0 {
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
				"payload is not an object", env.Event, false))
			return
		}
	}

	opCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeout)
	go func() {
		defer cancel()

		switch env.Event {
		case contract.ClientVcsStatus:
			res, err := h.VCS.Status(opCtx, workspaceID)
			if err != nil {
				h.vcsFail(opCtx, c, op, err, workspaceID, log)
				return
			}
			h.Hub.SendTo(opCtx, c, hub.MustFrame(contract.ServerVcsStatus, res))

		case contract.ClientVcsDiff:
			if p.Path == "" {
				h.Hub.SendTo(opCtx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
					"path is required", env.Event, false))
				return
			}
			res, err := h.VCS.Diff(opCtx, workspaceID, p.Path, p.Staged)
			if err != nil {
				h.vcsFail(opCtx, c, op, err, workspaceID, log)
				return
			}
			h.Hub.SendTo(opCtx, c, hub.MustFrame(contract.ServerVcsDiff, res))

		case contract.ClientVcsStage, contract.ClientVcsUnstage:
			mutate := h.VCS.Stage
			if env.Event == contract.ClientVcsUnstage {
				mutate = h.VCS.Unstage
			}
			if err := mutate(opCtx, workspaceID, p.Paths); err != nil {
				h.vcsFail(opCtx, c, op, err, workspaceID, log)
				return
			}
			log.Info("vcs staged", "op", op, "workspace_id", workspaceID, "paths", len(p.Paths))
			// THE STATUS FOLLOWS THE MUTATION, TO THE CALLER, before the room's
			// `vcs:changed`. The caller is the one whose checkbox just moved and
			// it must not have to round-trip for the truth; the room is told
			// something happened and asks for itself.
			h.sendStatus(opCtx, c, workspaceID, log)
			h.broadcastChanged(opCtx, workspaceID, op, actor)

		case contract.ClientVcsCommit:
			author := vcs.AuthorFor(c.Username, "")
			if h.Identity != nil {
				author = h.Identity.CommitAuthor(opCtx, c.UserID, c.Username)
			}
			res, err := h.VCS.Commit(opCtx, workspaceID, p.Message, author)
			if err != nil {
				h.vcsFail(opCtx, c, op, err, workspaceID, log)
				return
			}
			log.Info("vcs committed", "workspace_id", workspaceID, "sha", res.SHA,
				"files", res.FilesChanged, "author", author.String(),
				"author_source", author.Source, "user_id", c.UserID)
			// THE COMMIT IS BROADCAST WHOLE, not just announced. A commit is the
			// one mutation whose RESULT the whole room wants — the sha and the
			// subject are what a collaborator needs to know what just landed,
			// and making four peers each fetch it would be four `git log`s for
			// one fact the hub already has.
			h.Hub.Broadcast(opCtx, workspaceID,
				hub.MustFrame(contract.ServerVcsCommitted, vcsCommittedPayload{Commit: res, By: actor}), "")
			h.sendStatus(opCtx, c, workspaceID, log)
			h.broadcastChanged(opCtx, workspaceID, op, actor)

		case contract.ClientVcsBranches:
			res, err := h.VCS.Branches(opCtx, workspaceID)
			if err != nil {
				h.vcsFail(opCtx, c, op, err, workspaceID, log)
				return
			}
			h.Hub.SendTo(opCtx, c, hub.MustFrame(contract.ServerVcsBranches, res))

		case contract.ClientVcsCheckout:
			res, err := h.VCS.Checkout(opCtx, workspaceID, p.Branch, p.Create)
			if err != nil {
				h.vcsFail(opCtx, c, op, err, workspaceID, log)
				return
			}
			log.Info("vcs branch switched", "workspace_id", workspaceID,
				"branch", p.Branch, "created", p.Create, "user_id", c.UserID)
			// THE BRANCH LIST GOES TO THE ROOM. A checkout changes what every
			// open editor in this workspace is looking at — the files on disk
			// are different now — so this is the one read whose answer is
			// everybody's business.
			h.Hub.Broadcast(opCtx, workspaceID, hub.MustFrame(contract.ServerVcsBranches, res), "")
			h.broadcastChanged(opCtx, workspaceID, op, actor)

		case contract.ClientVcsPush:
			res, err := h.VCS.Push(opCtx, workspaceID, c.UserID, vcs.PushRequest{
				Remote: p.Remote, Branch: p.Branch,
			})
			if err != nil {
				h.vcsFail(opCtx, c, op, err, workspaceID, log)
				return
			}
			log.Info("vcs pushed", "workspace_id", workspaceID, "remote", res.Remote,
				"branch", res.Branch, "ref", res.RemoteRef, "sha", res.SHA,
				"scanned", res.Scanned, "user_id", c.UserID)
			h.Hub.Broadcast(opCtx, workspaceID,
				hub.MustFrame(contract.ServerVcsPushed, vcsPushedPayload{PushResult: res, By: actor}), "")
			h.broadcastChanged(opCtx, workspaceID, op, actor)
		}
	}()
}

// sendStatus re-reads the working tree and sends it to one client.
//
// BEST EFFORT, AND NEVER TURNS A SUCCESS INTO A FAILURE. The mutation already
// happened; a status read that fails afterwards is a stale panel, not a lost
// stage, and reporting it as an error would tell the user their stage did not
// work when it did.
func (h *Handler) sendStatus(ctx context.Context, c *hub.Client, workspaceID string, log *slog.Logger) {
	res, err := h.VCS.Status(ctx, workspaceID)
	if err != nil {
		log.Warn("vcs status after a mutation failed", "err", err, "workspace_id", workspaceID)
		return
	}
	h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerVcsStatus, res))
}

// broadcastChanged tells the room the repository moved.
//
// TO EVERYBODY, INCLUDING THE ACTOR — the opposite of `file:changed`, which
// excludes its sender because the sender's buffer already holds the edit and an
// echo would apply it twice. Here there is nothing to apply: the frame carries
// no state at all, only "ask again". Excluding the actor would mean the panel
// refreshed by two different routes depending on who moved, and the rarer one
// would be the one that breaks unnoticed.
func (h *Handler) broadcastChanged(ctx context.Context, workspaceID, op string, actor hub.ActorRef) {
	h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerVcsChanged, vcsChangedPayload{
		WorkspaceID: workspaceID,
		Operation:   op,
		By:          actor,
	}), "")
}

// vcsFail maps a failure onto `vcs:error` and sends it to the requester only.
//
// TO THE REQUESTER, NEVER THE ROOM. A refusal names what the caller did wrong —
// or, in the push's case, names FILES AND LINE NUMBERS in their working tree —
// and broadcasting that would tell four other people that Alice tried to push a
// private key.
func (h *Handler) vcsFail(ctx context.Context, c *hub.Client, op string, err error, workspaceID string, log *slog.Logger) {
	payload := vcsErrorPayload{Operation: op, Code: vcsCodeInternal, Message: err.Error()}

	var refused *vcs.PushRefused
	var gitErr *vcs.GitError
	var tooLarge *fs.TooLargeError

	switch {
	case errors.As(err, &refused):
		payload.Code = refused.Code
		payload.Message = refused.Message
		payload.Findings = refused.Findings
		// A push refusal is DETERMINISTIC unless the API itself was the problem.
		// The same change-set scans the same way every time, so `retryable` is
		// false for a 4xx and true for the 5xx band a redeploy fixes.
		payload.Retryable = refused.Status >= 500 && refused.Code != vcsCodeGitHubNotSetUp

	case errors.Is(err, vcs.ErrNotRepository):
		payload.Code = vcsCodeNotRepository
		payload.Message = "this workspace's /app is not a git repository"

	case errors.Is(err, vcs.ErrNothingStaged):
		payload.Code = vcsCodeNothingStaged
		payload.Message = "there is nothing staged to commit"

	case errors.Is(err, vcs.ErrEmptyMessage):
		payload.Code = vcsCodeEmptyMessage
		payload.Message = "a commit message is required"

	case errors.Is(err, vcs.ErrNoPaths):
		payload.Code = vcsCodeNoPaths
		payload.Message = "no paths were given"

	case errors.Is(err, vcs.ErrBadBranch):
		payload.Code = vcsCodeBadBranch
		payload.Message = "that is not a valid branch name"

	case errors.Is(err, vcs.ErrPushNotConfigured):
		payload.Code = vcsCodePushUnavailable
		payload.Message = "pushing is not configured on this hub"

	case errors.Is(err, vcs.ErrPushUnreachable):
		payload.Code = vcsCodeUnreachable
		payload.Message = "the platform could not be reached to run the push"
		payload.Retryable = true

	case errors.Is(err, fs.ErrNoContainer):
		payload.Code = vcsCodeNotRunning
		payload.Message = "this workspace has no running container"
		payload.Retryable = true

	case errors.Is(err, fs.ErrNotFound):
		payload.Code = vcsCodePathInvalid
		payload.Message = err.Error()

	case errors.As(err, &tooLarge):
		payload.Code = vcsCodePathInvalid
		payload.Message = err.Error()

	case errors.As(err, &gitErr):
		// GIT'S OWN FIRST LINE, verbatim. "error: pathspec 'x' did not match any
		// file known to git" is a better sentence than any paraphrase, and a
		// user who has typed a path can act on it.
		payload.Code = vcsCodeGit
		payload.Message = gitErr.Error()
	}

	if payload.Code == vcsCodeInternal || payload.Code == vcsCodeGit {
		log.Warn("vcs operation failed", "err", err, "op", op,
			"workspace_id", workspaceID, "code", payload.Code)
	} else {
		log.Debug("vcs operation refused", "err", err, "op", op,
			"workspace_id", workspaceID, "code", payload.Code)
	}

	h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerVcsError, payload))
}

// vcsOperationOf is the event name minus its `vcs:` prefix — the contract's
// `VcsOperation` union, derived rather than re-typed so a new event cannot be
// added with an operation string that does not match its name.
func vcsOperationOf(event string) string {
	const prefix = "vcs:"
	if len(event) > len(prefix) && event[:len(prefix)] == prefix {
		return event[len(prefix):]
	}
	return event
}
