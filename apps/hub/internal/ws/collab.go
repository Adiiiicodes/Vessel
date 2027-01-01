package ws

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"

	"vessel/apps/hub/internal/collab"
	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// The four collaboration events — cursor:update, selection:update,
// typing:update and notepad:update — in one file, out of handler.go, which stays
// dispatch. internal/collab holds the rules; this file is the frame boundary:
// parse, take the actor from the CONNECTION, and hand over.

// CollabRelay is internal/collab's Relay, as an interface — same reason as
// Directory and LockManager: what this package owns is which frames become which
// calls, and testing that should not need a timer wheel.
type CollabRelay interface {
	Cursor(ctx context.Context, workspaceID string, a collab.Actor, path string, position json.RawMessage)
	Selection(ctx context.Context, workspaceID string, a collab.Actor, path string, selection json.RawMessage)
	Typing(ctx context.Context, workspaceID string, a collab.Actor, path string, isTyping bool)
	Disconnect(ctx context.Context, a collab.Actor)
}

// NotepadService is internal/collab's Notepad, as an interface. Nil answers
// `notepad:update` with `not_implemented` and joins with an empty notepad —
// unlike CollabRelay, which is required, because the notepad needs a database
// and the relay does not.
type NotepadService interface {
	Current(ctx context.Context, workspaceID string) (hub.NotepadState, error)
	Update(ctx context.Context, workspaceID string, a collab.Actor, content string, version int) (hub.NotepadState, error)
	Release(ctx context.Context, workspaceID string)
}

// collabIn is the client's half of the three pure-relay collaboration events.
//
// The position/selection values travel as RawMessage: they are Monaco's
// coordinates and the hub has no opinion about them, so re-validating their
// shape here would create a second definition of the contract that can drift
// from the TypeScript one. What the hub DOES enforce is the actor identity — see
// actorOf.
type collabIn struct {
	Path      string          `json:"path"`
	Position  json.RawMessage `json:"position"`
	Selection json.RawMessage `json:"selection"`
	IsTyping  bool            `json:"isTyping"`
}

// actorOf takes the identity off the authenticated connection.
//
// THE FRAME'S OWN IDENTITY FIELDS ARE IGNORED, and this is the reason these
// events are re-encoded rather than relayed verbatim: a client that could name
// the actor could forge a teammate's cursor, and the original design did exactly that —
// it trusted the `userId` in the payload because the socket's session data was
// not always to hand.
func actorOf(c *hub.Client) collab.Actor {
	return collab.Actor{UserID: c.UserID, Username: c.Username, ConnectionID: c.ID}
}

// handleCollab serves cursor:update, selection:update and typing:update.
//
// None of the three reaches the room directly. Cursors and selections are
// COALESCED (at most one per sender per window, always the latest) and typing is
// DEDUPLICATED to state changes with a server-owned auto-stop; internal/collab's
// package comment has the measurements and the reasons.
func (h *Handler) handleCollab(ctx context.Context, c *hub.Client, env contract.Envelope) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined,
			"not in a workspace", env.Event, false))
		return
	}

	var in collabIn
	if err := json.Unmarshal(env.Payload, &in); err != nil || in.Path == "" {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
			"path is required", env.Event, false))
		return
	}

	a := actorOf(c)
	switch env.Event {
	case contract.ClientCursorUpdate:
		if len(in.Position) == 0 {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
				"position is required", env.Event, false))
			return
		}
		h.Collab.Cursor(ctx, workspaceID, a, in.Path, in.Position)
	case contract.ClientSelectionUpdate:
		h.Collab.Selection(ctx, workspaceID, a, in.Path, in.Selection)
	case contract.ClientTypingUpdate:
		h.Collab.Typing(ctx, workspaceID, a, in.Path, in.IsTyping)
	}
}

// handleNotepad serves `notepad:update`.
func (h *Handler) handleNotepad(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined,
			"not in a workspace", env.Event, false))
		return
	}
	if h.Notes == nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"the shared notepad is not configured on this hub", env.Event, false))
		return
	}

	// `updatedBy` and `workspaceId` are in the payload BY CONTRACT — the frame
	// is the same shape in both directions — and BOTH ARE IGNORED here. The
	// author is the authenticated connection, and the workspace is the room this
	// connection is actually in: trusting the field would let a member of
	// workspace A rewrite workspace B's notes, which is the same bypass
	// presence:list refuses.
	var p struct {
		Content string `json:"content"`
		Version int    `json:"version"`
	}
	if err := json.Unmarshal(env.Payload, &p); err != nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
			"content and version are required", env.Event, false))
		return
	}

	state, err := h.Notes.Update(ctx, workspaceID, actorOf(c), p.Content, p.Version)
	switch {
	case errors.Is(err, collab.ErrStale):
		// REFUSED, AND THE LOSER IS HANDED THE WINNER. The contract (§5) requires
		// the refusal; the second frame is this hub's addition and it is what
		// makes the refusal actionable — without it the client knows only that it
		// lost, and has to ask for the room's state through a rejoin to find out
		// what it lost to. `notepad:update` is already the event it handles.
		log.Debug("notepad update refused: stale version",
			"workspace_id", workspaceID, "sent", p.Version, "held", state.Version)
		h.Hub.SendTo(ctx, c, fileErrorFrame("write", "", err))
		h.Hub.SendTo(ctx, c, collab.Frame(workspaceID, state))
	case err != nil:
		log.Warn("notepad update failed", "err", err, "workspace_id", workspaceID)
		h.Hub.SendTo(ctx, c, fileErrorFrame("write", "", err))
	default:
		log.Debug("notepad updated",
			"workspace_id", workspaceID, "version", state.Version,
			"bytes", len(state.Content), "by", state.UpdatedBy)
	}
}

// notepadSnapshot fills `workspace:joined.notepad`.
//
// DEGRADED, NOT FATAL, like the lock snapshot — but noisier, because the cost of
// being wrong is higher. An empty lock list costs a client one refused open; an
// empty notepad is a blank note that the first person to type in overwrites at
// version 1. So the failure is a WARN naming the workspace, not a Debug.
func (h *Handler) notepadSnapshot(ctx context.Context, workspaceID string, log *slog.Logger) hub.NotepadState {
	if h.Notes == nil {
		return hub.NotepadState{}
	}
	state, err := h.Notes.Current(ctx, workspaceID)
	if err != nil {
		log.Warn("notepad unavailable; joining with an empty one",
			"err", err, "workspace_id", workspaceID)
		return hub.NotepadState{}
	}
	return state
}
