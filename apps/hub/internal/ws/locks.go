package ws

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/fs"
	"vessel/apps/hub/internal/hub"
	"vessel/apps/hub/internal/locks"
)

// LockManager is internal/locks' Manager, as an interface.
//
// An interface for the same reason Directory is one: the frame loop's rules —
// which event produces which broadcast, who is told about a refusal, what a
// caller who holds nothing gets back — are this package's, and a test of them
// should not need a Postgres. *locks.Manager is the production implementation.
type LockManager interface {
	Acquire(ctx context.Context, workspaceID, path, userID, username, connectionID string) (locks.Outcome, error)
	Release(ctx context.Context, workspaceID, path, userID string) (*locks.Lock, error)
	List(ctx context.Context, workspaceID string) ([]locks.Lock, error)
	Holder(ctx context.Context, workspaceID, path string) (*locks.Lock, error)
	Touch(ctx context.Context, workspaceID, path, userID string) error
}

// wireLock renders a lock as the contract's `FileLock`.
func wireLock(l locks.Lock) hub.FileLock {
	return hub.FileLock{
		Path:         l.Path,
		LockedBy:     hub.ActorRef{UserID: l.UserID, Username: l.Username},
		ConnectionID: l.ConnectionID,
		AcquiredAt:   l.AcquiredAt.UnixMilli(),
	}
}

// lockSnapshot fills `workspace:joined.locks`.
//
// THE LOCK TABLE ARRIVES WITH THE JOIN, exactly as the roster does. The original
// design sent it as a separate `active-locks` event that raced `joined-project`, so a
// client could render the file tree before it knew anything was locked and put
// every padlock on a beat late. The contract folded the snapshot into the join
// payload; this is where that promise is kept.
//
// A failure is DEGRADED, NOT FATAL: an empty lock list costs a client one
// refused open, and refusing the join because a bookkeeping query failed costs
// it the whole session.
func (h *Handler) lockSnapshot(ctx context.Context, workspaceID string, log *slog.Logger) []hub.FileLock {
	out := []hub.FileLock{}
	if h.Locks == nil {
		return out
	}
	held, err := h.Locks.List(ctx, workspaceID)
	if err != nil {
		log.Warn("lock snapshot unavailable; joining with an empty lock set",
			"err", err, "workspace_id", workspaceID)
		return out
	}
	for _, l := range held {
		out = append(out, wireLock(l))
	}
	return out
}

// handleLockEvent serves file:open, file:close, file:lock and file:unlock.
func (h *Handler) handleLockEvent(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined, "not in a workspace", env.Event, false))
		return
	}
	if h.Locks == nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"file locking is not configured on this hub", env.Event, false))
		return
	}

	var p struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(env.Payload, &p); err != nil || p.Path == "" {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload, "path is required", env.Event, false))
		return
	}

	operation := "lock"
	if env.Event == contract.ClientFileClose || env.Event == contract.ClientFileUnlock {
		operation = "unlock"
	}

	// THE SAME VALIDATOR THE WRITES USE. A lock is keyed by path, so two
	// spellings of one file (`./a.ts` and `a.ts`) must not become two locks —
	// and a path the write layer would refuse must not be lockable either, or a
	// client could hold a lock on something it can never save.
	rel, _, err := fs.CleanFilePath(p.Path)
	if err != nil {
		log.Warn("path refused", "op", operation, "workspace_id", workspaceID,
			"user_id", c.UserID, "reason", err.Error(), "raw", p.Path)
		h.Hub.SendTo(ctx, c, fileErrorFrame(operation, p.Path, err))
		return
	}

	// A CLOSE ALSO DROPS THIS CONNECTION'S INTEREST IN THE BUFFER, and it is
	// done here rather than inside releaseLock because releaseLock returns
	// early for a caller that held no lock — which is exactly the observer, the
	// one person who has a file open without holding it. Leaving them
	// registered would keep the buffer alive for a tab that is gone.
	if env.Event == contract.ClientFileClose && h.Docs != nil {
		h.Docs.Close(ctx, workspaceID, rel, c.ID)
	}

	switch env.Event {
	case contract.ClientFileOpen, contract.ClientFileLock:
		h.acquireLock(ctx, c, workspaceID, rel, env.Event, log)
	default:
		h.releaseLock(ctx, c, workspaceID, rel, env.Event, log)
	}
}

func (h *Handler) acquireLock(ctx context.Context, c *hub.Client, workspaceID, rel, event string, log *slog.Logger) {
	out, err := h.Locks.Acquire(ctx, workspaceID, rel, c.UserID, c.Username, c.ID)
	if err != nil {
		log.Error("lock acquire failed", "err", err, "workspace_id", workspaceID, "path", rel)
		h.Hub.SendTo(ctx, c, fileErrorFrame("lock", rel, err))
		return
	}

	// EVERY RELEASED LOCK IS ANNOUNCED, naming the person who LOST it. That
	// covers all three ways one acquire can end another: this user's own lock
	// moving off the file they had open, a dead holder's lock being stolen, and
	// an expired one. The original design announced only the first of the three, so a
	// stolen lock left a padlock on every other client until they reloaded.
	for _, released := range out.Released {
		h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerFileUnlocked, hub.FileUnlocked{
			Path:         released.Path,
			UserID:       released.UserID,
			ConnectionID: released.ConnectionID,
		}), "")
	}

	if !out.Granted {
		holder := out.Holder
		log.Info("lock denied", "workspace_id", workspaceID, "path", rel,
			"holder_user_id", holder.UserID, "holder", holder.Username)
		// TO THE LOSER ONLY, per the contract's note on `file:locked`. The room
		// does not need to hear that somebody tried to open a file and could
		// not; the person who tried does.
		h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerFileLocked, hub.FileLocked{
			Path:       rel,
			LockedBy:   hub.ActorRef{UserID: holder.UserID, Username: holder.Username},
			AcquiredAt: holder.AcquiredAt.UnixMilli(),
			Message:    fmt.Sprintf("%s is editing this file", holder.Username),
		}))
		return
	}

	if out.Stolen {
		log.Info("lock stolen: the previous holder had no live session, or the lock had expired",
			"workspace_id", workspaceID, "path", rel, "user_id", c.UserID, "username", c.Username)
	}
	h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerFileOpened, hub.FileOpened{
		Path: rel,
		Lock: wireLock(out.Lock),
	}), "")
	log.Debug("lock acquired", "workspace_id", workspaceID, "path", rel,
		"event", event, "stolen", out.Stolen, "refreshed", out.Refreshed)
}

func (h *Handler) releaseLock(ctx context.Context, c *hub.Client, workspaceID, rel, event string, log *slog.Logger) {
	released, err := h.Locks.Release(ctx, workspaceID, rel, c.UserID)
	if err != nil {
		log.Error("lock release failed", "err", err, "workspace_id", workspaceID, "path", rel)
		h.Hub.SendTo(ctx, c, fileErrorFrame("unlock", rel, err))
		return
	}
	if released == nil {
		// NOTHING WAS HELD, SO NOTHING IS ANNOUNCED. The original design broadcast
		// `file-closed` unconditionally — its comment says "always broadcast so
		// other users can update their state" — which means any client could
		// clear the padlock on a file somebody ELSE held simply by sending
		// `close-file` for it. The lock survived, every UI said it had not, and
		// the next save collided.
		log.Debug("release ignored: caller held no lock", "workspace_id", workspaceID, "path", rel)
		return
	}

	if event == contract.ClientFileClose {
		h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerFileClosed, hub.FileClosed{
			Path: rel, UserID: c.UserID, ConnectionID: c.ID,
		}), "")
	} else {
		h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerFileUnlocked, hub.FileUnlocked{
			Path: rel, UserID: c.UserID, ConnectionID: c.ID,
		}), "")
	}
	log.Debug("lock released", "workspace_id", workspaceID, "path", rel, "event", event)
}

// lockedByAnother reports the live holder of a path when it is somebody other
// than userID, and nil when the caller may write.
//
// A LOOKUP FAILURE OPENS THE GATE, deliberately, and this is the one place in
// the hub where that is the right call. Refusing every write in every workspace
// because a bookkeeping query failed turns a Postgres blip into "the editor
// stopped saving". The lock is an advisory coordination aid between people who
// are already allowed to write; it is not the authorisation, which was settled
// at the handshake and is not in question here.
func (h *Handler) lockedByAnother(ctx context.Context, workspaceID, rel, userID string, log *slog.Logger) *locks.Lock {
	if h.Locks == nil {
		return nil
	}
	holder, err := h.Locks.Holder(ctx, workspaceID, rel)
	if err != nil {
		log.Warn("lock check failed; allowing the write", "err", err,
			"workspace_id", workspaceID, "path", rel)
		return nil
	}
	if holder == nil || holder.UserID == userID {
		return nil
	}
	return holder
}
