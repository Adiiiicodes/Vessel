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
	"vessel/apps/hub/internal/pty"
)

// TerminalService is internal/pty's Manager, as an interface — same reason as
// Directory, LockManager and FileService.
type TerminalService interface {
	Create(ctx context.Context, req pty.CreateRequest) (pty.Info, error)
	Input(ctx context.Context, workspaceID, terminalID, connectionID, data string) error
	Resize(ctx context.Context, workspaceID, terminalID, connectionID string, cols, rows int) error
	Kill(ctx context.Context, workspaceID, terminalID, connectionID, signal string) error
	CloseConnection(connectionID string)
}

// terminalOpTimeout bounds one detached terminal operation. Generous for the
// same reason fileOpTimeout is: opening a pty is an HTTP round trip plus a
// WebSocket upgrade into a container that may be mid-build.
const terminalOpTimeout = 30 * time.Second

// terminalIn is the union of the four client terminal payloads. One struct
// because they share `terminalId` and json.Unmarshal ignores what is absent;
// each case below reads only the fields its event defines.
type terminalIn struct {
	TerminalID string `json:"terminalId"`
	Cols       int    `json:"cols"`
	Rows       int    `json:"rows"`
	Cwd        string `json:"cwd"`
	Shell      string `json:"shell"`
	// Name and Shared are the OPTIONAL contract additions. See
	// internal/pty/frames.go for why they exist.
	Name   string `json:"name"`
	Shared bool   `json:"shared"`
	Data   string `json:"data"`
	Signal string `json:"signal"`
}

// handleTerminal serves terminal:create, terminal:input, terminal:resize and
// terminal:kill.
//
// WHICH OPERATIONS RUN ON THE READ LOOP, and why it is not uniform:
//
//   - `terminal:input` and `terminal:kill` run INLINE. They are ordered with
//     respect to each other — a Ctrl-C that overtook the command it was meant to
//     interrupt would be a genuinely confusing bug — and a connection's read
//     loop is the only place that order exists for free. Both are a write to an
//     already-open socket, measured in microseconds.
//   - `terminal:create` and `terminal:resize` run DETACHED. Both are HTTP round
//     trips to the agent, and a client that stopped reading its own frames for
//     the length of one would look to everybody else like a socket that had
//     stalled.
func (h *Handler) handleTerminal(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined, "not in a workspace", env.Event, false))
		return
	}
	if h.Terminals == nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"terminals are not configured on this hub", env.Event, false))
		return
	}

	var in terminalIn
	if err := json.Unmarshal(env.Payload, &in); err != nil || in.TerminalID == "" {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
			"terminalId is required", env.Event, false))
		return
	}

	switch env.Event {
	case contract.ClientTerminalInput:
		if err := h.Terminals.Input(ctx, workspaceID, in.TerminalID, c.ID, in.Data); err != nil {
			h.terminalError(ctx, c, env.Event, workspaceID, in.TerminalID, err, log)
		}

	case contract.ClientTerminalKill:
		if err := h.Terminals.Kill(ctx, workspaceID, in.TerminalID, c.ID, in.Signal); err != nil {
			h.terminalError(ctx, c, env.Event, workspaceID, in.TerminalID, err, log)
		}

	case contract.ClientTerminalResize:
		go h.detachedTerminal(ctx, c, env.Event, workspaceID, in.TerminalID, log,
			func(opCtx context.Context) error {
				return h.Terminals.Resize(opCtx, workspaceID, in.TerminalID, c.ID, in.Cols, in.Rows)
			})

	case contract.ClientTerminalCreate:
		go h.detachedTerminal(ctx, c, env.Event, workspaceID, in.TerminalID, log,
			func(opCtx context.Context) error {
				info, err := h.Terminals.Create(opCtx, pty.CreateRequest{
					WorkspaceID:  workspaceID,
					TerminalID:   in.TerminalID,
					ConnectionID: c.ID,
					UserID:       c.UserID,
					Name:         in.Name,
					Shared:       in.Shared,
					Cwd:          in.Cwd,
					Shell:        in.Shell,
					Cols:         in.Cols,
					Rows:         in.Rows,
				})
				if err != nil {
					return err
				}
				// TO THE CREATOR ONLY. The room learns a terminal exists from its
				// first `terminal:output`, and `terminal:created` carries the
				// creator's own chosen id and size — an ack, in a contract that
				// has no acks (§1 rule 5), not an announcement. Broadcasting it
				// would also tell every observer they may resize a terminal that
				// will refuse them.
				h.Hub.SendTo(opCtx, c, pty.CreatedFrame(info))
				return nil
			})
	}
}

// detachedTerminal runs one terminal operation off the read loop.
//
// The context is DETACHED from the connection's, like the file operations': a
// client that disconnects halfway through `terminal:create` must not leave a
// half-open pty in the container, so the operation finishes and the manager's
// disconnect hook then closes what it made.
func (h *Handler) detachedTerminal(ctx context.Context, c *hub.Client, event, workspaceID, terminalID string,
	log *slog.Logger, op func(context.Context) error) {

	opCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), terminalOpTimeout)
	defer cancel()
	if err := op(opCtx); err != nil {
		h.terminalError(opCtx, c, event, workspaceID, terminalID, err, log)
	}
}

// terminalError maps a manager refusal onto the contract's `error` event.
//
// NOT `file:error`: a terminal is not a file, its payload has no `path`, and a
// client routing errors by event would have to special-case a file error that
// names no file. The generic `error` carries the causing event, which is what a
// client needs to know which of its terminals failed.
func (h *Handler) terminalError(ctx context.Context, c *hub.Client, event, workspaceID, terminalID string,
	err error, log *slog.Logger) {

	code, message, retryable := classifyTerminal(err)
	if code == hub.CodeInternal {
		log.Error("terminal operation failed",
			"err", err, "event", event, "workspace_id", workspaceID, "terminal_id", terminalID)
	} else {
		log.Info("terminal operation refused",
			"code", code, "event", event, "workspace_id", workspaceID,
			"terminal_id", terminalID, "user_id", c.UserID)
	}
	h.Hub.SendTo(ctx, c, hub.ErrorFrame(code, message, event, retryable))
}

func classifyTerminal(err error) (code, message string, retryable bool) {
	var pathErr *fs.PathError
	switch {
	case errors.Is(err, pty.ErrNotFound):
		return hub.CodeNotFound, "no such terminal", false
	case errors.Is(err, pty.ErrExists):
		return hub.CodeConflict, "a terminal with that id is already open", false
	case errors.Is(err, pty.ErrForbidden):
		// The message names the RULE, not the owner. Who owns a terminal is not
		// something a bystander needs, and `shared` is the field they can act on.
		return hub.CodeForbidden, "this terminal is not shared; only its owner may write to it", false
	case errors.Is(err, pty.ErrTooMany):
		return hub.CodeTooMany, "too many terminals are open in this workspace", false
	case errors.Is(err, pty.ErrInvalid):
		return hub.CodeInvalidPayload, err.Error(), false
	case errors.As(err, &pathErr):
		return hub.CodeInvalidPayload, pathErr.Error(), false
	case errors.Is(err, fs.ErrNoContainer):
		// RETRYABLE: resuming the workspace makes the same request work.
		return hub.CodeNotRunning, "the workspace has no running container", true
	default:
		// The underlying text is not sent: it carries container ids, docker
		// daemon prose and agent URLs. It is logged, where it is useful.
		return hub.CodeInternal, "the terminal operation failed", true
	}
}
