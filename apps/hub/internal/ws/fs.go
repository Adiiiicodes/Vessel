package ws

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/fs"
	"vessel/apps/hub/internal/hub"
)

// FileReader is the read half of internal/fs' Service, as an interface — same
// reason as Directory and LockManager: these handlers' rules are about frames,
// and testing them should not need a docker daemon.
type FileReader interface {
	ListTree(ctx context.Context, workspaceID, rel string, depth int) (*fs.Tree, error)
	ReadFile(ctx context.Context, workspaceID, path string) (*fs.Content, error)
}

// fileOpTimeout bounds one filesystem operation.
//
// Generous, because the work is a `docker exec` into a container that may be
// mid-build — and bounded, because a client is waiting and an operation with no
// deadline is a request that never learns it failed.
const fileOpTimeout = 60 * time.Second

// ── Server payloads for the read events ──────────────────────────────────────

type fileTreePayload struct {
	Root  string     `json:"root"`
	Nodes []*fs.Node `json:"nodes"`
	// Truncated is NOT in the contract's FileTreePayload; it is an added
	// OPTIONAL field, which socket-contract.md §6 makes a minor change needing
	// no version bump. It is here because the alternative — a tree that stops at
	// 5000 entries and says nothing — is a file explorer quietly missing files,
	// and no client can detect that from the payload alone.
	Truncated bool `json:"truncated,omitempty"`
}

type fileContentPayload struct {
	Path     string `json:"path"`
	Content  string `json:"content"`
	Encoding string `json:"encoding"`
	Size     int64  `json:"size"`
	MimeType string `json:"mimeType"`
	Revision int64  `json:"revision"`
}

// handleFileEvent serves file:tree and file:read.
func (h *Handler) handleFileEvent(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, ok := h.fileGate(ctx, c, env)
	if !ok {
		return
	}

	// DETACHED FROM THE READ LOOP. A `docker exec` into a busy container takes
	// hundreds of milliseconds, and running it inline would stop this connection
	// reading its own cursor updates for the duration — one slow file operation
	// stalling the whole socket.
	//
	// The context is deliberately NOT the connection's: an operation that has
	// started must finish, so a client that disconnects halfway does not leave a
	// half-written file behind. Its reply simply reaches nobody.
	opCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), fileOpTimeout)
	go func() {
		defer cancel()
		h.runFileRead(opCtx, c, workspaceID, env, log)
	}()
}

// fileGate is the two checks every file event shares.
func (h *Handler) fileGate(ctx context.Context, c *hub.Client, env contract.Envelope) (string, bool) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined, "not in a workspace", env.Event, false))
		return "", false
	}
	if h.Files == nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"workspace filesystem access is not configured on this hub", env.Event, false))
		return "", false
	}
	return workspaceID, true
}

func (h *Handler) runFileRead(ctx context.Context, c *hub.Client, workspaceID string, env contract.Envelope, log *slog.Logger) {
	started := time.Now()

	switch env.Event {
	case contract.ClientFileTree:
		var p struct {
			Path  string `json:"path"`
			Depth int    `json:"depth"`
		}
		_ = json.Unmarshal(env.Payload, &p) // both fields are optional by contract

		tree, err := h.Files.ListTree(ctx, workspaceID, p.Path, p.Depth)
		if err != nil {
			log.Warn("file:tree failed", "err", err, "workspace_id", workspaceID, "path", p.Path)
			// `path` is null for a whole-workspace listing, per the contract's
			// `string | null`.
			h.Hub.SendTo(ctx, c, fileErrorFrame("tree", p.Path, err))
			return
		}
		log.Info("file:tree served", "workspace_id", workspaceID, "root", p.Path,
			"entries", countNodes(tree.Nodes), "truncated", tree.Truncated,
			"source", tree.Source, "duration_ms", time.Since(started).Milliseconds())
		// TO THE REQUESTER ONLY. A tree is the answer to a question one client
		// asked; broadcasting it would hand every peer a payload it did not ask
		// for and cannot tell apart from its own.
		h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerFileTree, fileTreePayload{
			Root: tree.Root, Nodes: tree.Nodes, Truncated: tree.Truncated,
		}))

	case contract.ClientFileRead:
		var p struct {
			Path string `json:"path"`
			// Fresh asks the buffer to look at the disk first: the browser sets
			// it when the agent reports having changed a file that is open.
			Fresh bool `json:"fresh"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil || p.Path == "" {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload, "path is required", env.Event, false))
			return
		}
		// THROUGH THE BUFFER WHEN THERE IS ONE (T081b). A file somebody is
		// typing into stops matching the file on disk the moment they type, and
		// the second person to open it must see what the first person has
		// TYPED — with the buffer's revision attached, so that their own first
		// keystroke is stamped with a number the revision authority accepts.
		// Answering this from the container instead is how B opens a file and
		// watches A's unsaved work not be there.
		if h.Docs != nil {
			if p.Fresh {
				// Best effort: a failed look leaves the buffer as the answer,
				// which is what the read returned before `fresh` existed.
				if err := h.Docs.Refresh(ctx, workspaceID, p.Path); err != nil {
					log.Warn("file:read fresh check failed", "err", err, "workspace_id", workspaceID, "path", p.Path)
				}
			}
			snap, err := h.Docs.Read(ctx, workspaceID, p.Path, c.ID)
			if err != nil {
				log.Warn("file:read failed", "err", err, "workspace_id", workspaceID, "path", p.Path)
				h.Hub.SendTo(ctx, c, fileErrorFrame("read", p.Path, err))
				return
			}
			log.Info("file:read served", "workspace_id", workspaceID, "path", snap.Path,
				"bytes", snap.Size, "encoding", snap.Encoding, "revision", snap.Revision,
				"duration_ms", time.Since(started).Milliseconds())
			h.Hub.SendTo(ctx, c, contentFrame(snap))
			return
		}
		content, err := h.Files.ReadFile(ctx, workspaceID, p.Path)
		if err != nil {
			log.Warn("file:read failed", "err", err, "workspace_id", workspaceID, "path", p.Path)
			h.Hub.SendTo(ctx, c, fileErrorFrame("read", p.Path, err))
			return
		}
		log.Info("file:read served", "workspace_id", workspaceID, "path", content.Path,
			"bytes", content.Size, "encoding", content.Encoding, "source", content.Source,
			"duration_ms", time.Since(started).Milliseconds())
		h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerFileContent, fileContentPayload{
			Path: content.Path, Content: content.Content, Encoding: content.Encoding,
			Size: content.Size, MimeType: content.MimeType, Revision: content.Revision,
		}))
	}
}

func countNodes(ns []*fs.Node) int {
	n := len(ns)
	for _, c := range ns {
		n += countNodes(c.Children)
	}
	return n
}
