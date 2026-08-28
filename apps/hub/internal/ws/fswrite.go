package ws

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/fs"
	"vessel/apps/hub/internal/hub"
)

// FileWriter is the mutating half of internal/fs' Service.
type FileWriter interface {
	WriteFile(ctx context.Context, workspaceID, path, content, encoding string) (*fs.WriteResult, error)
	Create(ctx context.Context, workspaceID, path, kind, content string) (*fs.WriteResult, error)
	Rename(ctx context.Context, workspaceID, from, to string) (string, string, error)
	Delete(ctx context.Context, workspaceID, path string, recursive bool) (string, string, error)
}

// FileService is what the Handler holds: one workspace filesystem, read and
// write. *fs.Service is the production implementation.
type FileService interface {
	FileReader
	FileWriter
}

// ── Server payloads for the mutating events ──────────────────────────────────

type fileCreatedPayload struct {
	Path      string       `json:"path"`
	Type      string       `json:"type"`
	Size      int64        `json:"size"`
	CreatedBy hub.ActorRef `json:"createdBy"`
}

type fileWrittenPayload struct {
	Path      string       `json:"path"`
	Size      int64        `json:"size"`
	Revision  int64        `json:"revision"`
	WrittenBy hub.ActorRef `json:"writtenBy"`
}

type fileRenamedPayload struct {
	From      string       `json:"from"`
	To        string       `json:"to"`
	RenamedBy hub.ActorRef `json:"renamedBy"`
}

type fileDeletedPayload struct {
	Path      string       `json:"path"`
	Type      string       `json:"type"`
	DeletedBy hub.ActorRef `json:"deletedBy"`
}

// handleFileWrite serves file:write, file:create, file:rename and file:delete.
func (h *Handler) handleFileWrite(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, ok := h.fileGate(ctx, c, env)
	if !ok {
		return
	}
	// Detached and on its own context, for the reasons in handleFileEvent: a
	// write that has started must run to completion even if the client that
	// asked for it has gone, or a disconnect mid-save leaves a truncated file.
	opCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), fileOpTimeout)
	go func() {
		defer cancel()
		h.runFileWrite(opCtx, c, workspaceID, env, log)
	}()
}

func (h *Handler) runFileWrite(ctx context.Context, c *hub.Client, workspaceID string, env contract.Envelope, log *slog.Logger) {
	started := time.Now()
	actor := hub.ActorRef{UserID: c.UserID, Username: c.Username}

	switch env.Event {
	case contract.ClientFileWrite:
		var p struct {
			Path     string `json:"path"`
			Content  string `json:"content"`
			Encoding string `json:"encoding"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil || p.Path == "" {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload, "path is required", env.Event, false))
			return
		}
		if !h.mayMutate(ctx, c, workspaceID, p.Path, "write", log) {
			return
		}
		res, err := h.saveFile(ctx, workspaceID, p.Path, p.Content, p.Encoding)
		if err != nil {
			log.Warn("file:write failed", "err", err, "workspace_id", workspaceID, "path", p.Path)
			h.Hub.SendTo(ctx, c, fileErrorFrame("write", p.Path, err))
			return
		}
		h.touchLock(ctx, workspaceID, res.Path, c.UserID)
		log.Info("file:write served", "workspace_id", workspaceID, "path", res.Path,
			"bytes", res.Size, "duration_ms", time.Since(started).Milliseconds())
		h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerFileWritten, fileWrittenPayload{
			Path: res.Path, Size: res.Size, Revision: res.Revision, WrittenBy: actor,
		}), "")

	case contract.ClientFileCreate:
		var p struct {
			Path    string `json:"path"`
			Type    string `json:"type"`
			Content string `json:"content"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil || p.Path == "" {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload, "path is required", env.Event, false))
			return
		}
		if p.Type == "" {
			p.Type = "file"
		}
		if !h.mayMutate(ctx, c, workspaceID, p.Path, "create", log) {
			return
		}
		res, err := h.Files.Create(ctx, workspaceID, p.Path, p.Type, p.Content)
		if err != nil {
			log.Warn("file:create failed", "err", err, "workspace_id", workspaceID, "path", p.Path, "type", p.Type)
			h.Hub.SendTo(ctx, c, fileErrorFrame("create", p.Path, err))
			return
		}
		log.Info("file:create served", "workspace_id", workspaceID, "path", res.Path,
			"type", res.Type, "duration_ms", time.Since(started).Milliseconds())
		h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerFileCreated, fileCreatedPayload{
			Path: res.Path, Type: res.Type, Size: res.Size, CreatedBy: actor,
		}), "")

	case contract.ClientFileRename:
		var p struct {
			From string `json:"from"`
			To   string `json:"to"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil || p.From == "" || p.To == "" {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload, "from and to are required", env.Event, false))
			return
		}
		// BOTH ENDS ARE LOCK-CHECKED. Renaming a file somebody else is editing
		// takes it out from under them just as surely as writing to it does, and
		// renaming ONTO a locked path would replace theirs.
		if !h.mayMutate(ctx, c, workspaceID, p.From, "rename", log) {
			return
		}
		if !h.mayMutate(ctx, c, workspaceID, p.To, "rename", log) {
			return
		}
		from, to, err := h.Files.Rename(ctx, workspaceID, p.From, p.To)
		if err != nil {
			log.Warn("file:rename failed", "err", err, "workspace_id", workspaceID, "from", p.From, "to", p.To)
			h.Hub.SendTo(ctx, c, fileErrorFrame("rename", p.From, err))
			return
		}
		if h.Docs != nil {
			// BOTH ENDS. The buffer describes a path that no longer holds this
			// file, and a flush of it after the move would recreate the file
			// somebody just renamed away — at the old path, with the old name,
			// in the tree they were tidying.
			h.Docs.Forget(workspaceID, from)
			h.Docs.Forget(workspaceID, to)
		}
		log.Info("file:rename served", "workspace_id", workspaceID, "from", from, "to", to,
			"duration_ms", time.Since(started).Milliseconds())
		h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerFileRenamed, fileRenamedPayload{
			From: from, To: to, RenamedBy: actor,
		}), "")

	case contract.ClientFileDelete:
		var p struct {
			Path      string `json:"path"`
			Recursive bool   `json:"recursive"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil || p.Path == "" {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload, "path is required", env.Event, false))
			return
		}
		if !h.mayMutate(ctx, c, workspaceID, p.Path, "delete", log) {
			return
		}
		rel, kind, err := h.Files.Delete(ctx, workspaceID, p.Path, p.Recursive)
		if err != nil {
			log.Warn("file:delete failed", "err", err, "workspace_id", workspaceID, "path", p.Path)
			h.Hub.SendTo(ctx, c, fileErrorFrame("delete", p.Path, err))
			return
		}
		if h.Docs != nil {
			// Dropped, not flushed: persisting a buffer for a deleted file is
			// how a delete undoes itself 750 ms later.
			h.Docs.Forget(workspaceID, rel)
		}
		log.Info("file:delete served", "workspace_id", workspaceID, "path", rel, "type", kind,
			"duration_ms", time.Since(started).Milliseconds())
		h.Hub.Broadcast(ctx, workspaceID, hub.MustFrame(contract.ServerFileDeleted, fileDeletedPayload{
			Path: rel, Type: kind, DeletedBy: actor,
		}), "")
	}
}

// mayMutate validates the path and enforces the lock, answering the client
// itself when either says no.
//
// THE PATH IS CLEANED FIRST, and that is the reason this is a function rather
// than two lines at each call site: the lock is keyed by the CLEANED path, so
// checking the raw one would let `./app/page.tsx` walk straight past a lock held
// on `app/page.tsx`. Validation happens here too, before the fs layer, so a
// refused path never reaches the resolver, let alone the container.
func (h *Handler) mayMutate(ctx context.Context, c *hub.Client, workspaceID, rawPath, operation string, log *slog.Logger) bool {
	rel, _, err := fs.CleanFilePath(rawPath)
	if err != nil {
		log.Warn("path refused", "op", operation, "workspace_id", workspaceID,
			"user_id", c.UserID, "reason", err.Error(), "raw", rawPath)
		h.Hub.SendTo(ctx, c, fileErrorFrame(operation, rawPath, err))
		return false
	}
	holder := h.lockedByAnother(ctx, workspaceID, rel, c.UserID, log)
	if holder == nil {
		return true
	}
	log.Info("write refused: locked", "op", operation, "workspace_id", workspaceID,
		"path", rel, "holder", holder.Username, "holder_user_id", holder.UserID)
	h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerFileError, fileErrorPayload{
		Operation: operation,
		Path:      &rel,
		Code:      codeLocked,
		Message:   fmt.Sprintf("%s is editing this file", holder.Username),
	}))
	return false
}

// saveFile is `file:write`'s one write, routed through the buffer when a
// buffer for that path is open.
//
// THE EXPLICIT SAVE AND THE DEBOUNCED PERSIST WRITE THE SAME FILE IN THE SAME
// CONTAINER, and they must not interleave: a Ctrl+S that lands between the
// buffer's read of its own content and its `docker exec` would be overwritten by
// bytes that predate it, and the user would watch their save disappear.
// internal/doc serialises the two and reconciles the buffer with what was
// saved — see Store.Save, which is also where the reason a save does NOT consume
// a revision is written down.
func (h *Handler) saveFile(ctx context.Context, workspaceID, path, content, encoding string) (*fs.WriteResult, error) {
	if h.Docs != nil {
		return h.Docs.Save(ctx, workspaceID, path, content, encoding)
	}
	return h.Files.WriteFile(ctx, workspaceID, path, content, encoding)
}

// touchLock pushes the holder's TTL forward after a successful write — the
// "refreshed on activity" half of the lock lifetime. Best-effort: a failed
// refresh costs the holder a lock that becomes stealable sooner, which is a
// smaller harm than failing a write that has already landed on disk.
func (h *Handler) touchLock(ctx context.Context, workspaceID, rel, userID string) {
	if h.Locks == nil {
		return
	}
	_ = h.Locks.Touch(ctx, workspaceID, rel, userID)
}
