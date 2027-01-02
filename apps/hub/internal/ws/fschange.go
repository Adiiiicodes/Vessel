package ws

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/doc"
	"vessel/apps/hub/internal/fs"
	"vessel/apps/hub/internal/hub"
)

// `file:change` — the keystroke-level relay, and the one realtime event the M3
// exit review (ADR-0005) recorded as missing.
//
// internal/doc holds the rules: what a revision is, which claimed revision is
// fresh, when the buffer reaches disk. This file is the frame boundary, and it
// owns three decisions that are the transport's rather than the document's.
//
// ONE: THE SENDER IS EXCLUDED FROM THE BROADCAST. Not an optimisation — a
// correctness requirement of the client that exists. `handleFileChanged` in
// apps/web/src/components/code-editor/index.tsx applies every `file:changed` it
// receives for the open path through `pushEditOperations` and has no "was this
// mine" guard, so an echo would apply the author's own keystroke to the author's
// own buffer a second time: type "ab", get "abab".
//
// TWO: IT IS HANDLED INLINE, on the connection's read loop, unlike every other
// file event in this package. Those are detached because a `docker exec` must
// not stall a socket; this one cannot be, because ORDER IS THE PAYLOAD. Two
// keystrokes handed to two goroutines race, and a race between "insert a at 1"
// and "insert b at 2" is a corrupted file, not a late frame. The cost is bounded
// and paid once: only the FIRST change to a path can touch the container (the
// load), every later one is a mutex and a string splice, and by the time
// somebody is typing the buffer is already loaded by the `file:read` their
// editor sent when the tab opened.
//
// THREE: THE EDITS ARE RE-ENCODED, not relayed verbatim. The hub has to parse
// them to apply them, so echoing the hub's own parse rather than the client's
// bytes is what guarantees the room applies exactly what the buffer applied —
// and it drops any field the sender invented, which a passthrough would fan out
// to every peer.

// DocStore is internal/doc's Store, as an interface — the same reason Directory
// and LockManager are interfaces: what this package owns is which frames become
// which calls, and testing that should not need a docker daemon.
type DocStore interface {
	Read(ctx context.Context, workspaceID, path, connID string) (doc.Snapshot, error)
	Refresh(ctx context.Context, workspaceID, path string) error
	Apply(ctx context.Context, workspaceID, path, connID string, base int64, edits []doc.Edit) (doc.Result, doc.Snapshot, error)
	Save(ctx context.Context, workspaceID, path, content, encoding string) (*fs.WriteResult, error)
	Close(ctx context.Context, workspaceID, path, connID string)
	CloseConnection(ctx context.Context, connID string)
	Forget(workspaceID, path string)
}

// docLoadTimeout bounds the container read that a change to a not-yet-open file
// triggers.
//
// Ten seconds, not fileOpTimeout's sixty: this one runs on the read loop, so it
// is a stall the sender pays for in dropped keystrokes rather than a request
// that is merely slow. A minute of that is indistinguishable from a hung socket.
const docLoadTimeout = 10 * time.Second

// fileChangedPayload is the contract's `FileChangedPayload`.
type fileChangedPayload struct {
	Path         string     `json:"path"`
	Revision     int64      `json:"revision"`
	Edits        []doc.Edit `json:"edits"`
	UserID       string     `json:"userId"`
	ConnectionID string     `json:"connectionId"`
}

// handleFileChange serves `file:change`.
func (h *Handler) handleFileChange(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, ok := h.fileGate(ctx, c, env)
	if !ok {
		return
	}
	if h.Docs == nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"live file editing is not configured on this hub", env.Event, false))
		return
	}

	var p struct {
		Path     string     `json:"path"`
		Revision int64      `json:"revision"`
		Edits    []doc.Edit `json:"edits"`
	}
	if err := json.Unmarshal(env.Payload, &p); err != nil || p.Path == "" {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload, "path is required", env.Event, false))
		return
	}
	if len(p.Edits) == 0 {
		// Refused rather than treated as a no-op. An empty edit list is a client
		// bug — Monaco never emits a content change with no changes in it — and
		// answering it with a broadcast that carries nothing would advance a
		// revision for an edit that never happened.
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload, "edits is required", env.Event, false))
		return
	}

	// THE SAME GATE THE SAVES USE: the path is cleaned and the lock is enforced
	// before anything reaches the buffer. A change from somebody who is not the
	// holder is refused with `file:error` code `locked` naming the holder, which
	// is the same refusal `file:write` gives — being able to type into a file
	// you may not save would be a worse lie than being stopped.
	rel, _, err := fs.CleanFilePath(p.Path)
	if err != nil {
		h.Hub.SendTo(ctx, c, fileErrorFrame("write", p.Path, err))
		return
	}
	if !h.mayMutate(ctx, c, workspaceID, rel, "write", log) {
		return
	}

	// Detached from the CONNECTION's context but not from this goroutine: a
	// change that has started must finish, or a client that closes its tab
	// mid-keystroke leaves the buffer holding half an edit.
	loadCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), docLoadTimeout)
	res, current, err := h.Docs.Apply(loadCtx, workspaceID, rel, c.ID, p.Revision, p.Edits)
	cancel()

	switch {
	case errors.Is(err, doc.ErrConflict):
		// REFUSED, AND THE LOSER IS HANDED THE WINNER — the notepad's rule from
		// T071, applied to a file. The refusal alone tells a client only that it
		// lost; the `file:content` that follows is what lets it rebase, and it
		// is the event its editor already uses to adopt an authoritative
		// revision.
		log.Debug("file:change refused: stale revision", "workspace_id", workspaceID,
			"path", rel, "sent", p.Revision, "held", current.Revision, "user_id", c.UserID)
		h.Hub.SendTo(ctx, c, fileErrorFrame("write", rel, err))
		h.Hub.SendTo(ctx, c, contentFrame(current))

	case err != nil:
		log.Warn("file:change failed", "err", err, "workspace_id", workspaceID, "path", rel)
		h.Hub.SendTo(ctx, c, fileErrorFrame("write", rel, err))

	default:
		if res.TouchLock {
			h.touchLock(ctx, workspaceID, rel, c.UserID)
		}
		h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerFileChanged, fileChangedPayload{
			Path:         rel,
			Revision:     res.Revision,
			Edits:        p.Edits,
			UserID:       c.UserID,
			ConnectionID: c.ID,
		}), c.ID)
		log.Debug("file:change applied", "workspace_id", workspaceID, "path", rel,
			"revision", res.Revision, "edits", len(p.Edits), "user_id", c.UserID)
	}
}

// contentFrame renders a buffer snapshot as the contract's `file:content`.
func contentFrame(s doc.Snapshot) []byte {
	return hub.MustFrame(contract.ServerFileContent, fileContentPayload{
		Path: s.Path, Content: s.Content, Encoding: s.Encoding,
		Size: s.Size, MimeType: s.MimeType, Revision: s.Revision,
	})
}
