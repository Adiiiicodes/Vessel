package ws

import (
	"errors"

	"vessel/apps/hub/internal/collab"
	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/doc"
	"vessel/apps/hub/internal/fs"
	"vessel/apps/hub/internal/hub"
)

// The `file:error` event, in one file because three handlers send it: the lock
// events, the read events and the write events. It is the event the earlier
// `file-error` became, and the difference is `code` — a stable string a client
// can branch on, where the earlier event had prose.

// fileErrorPayload is the contract's `file:error`.
//
// `path` is a POINTER so it can be JSON `null` — the contract types it as
// `string | null`, and `tree` is the operation that names no single path. An
// omitted field and an explicit null are different things to a client that
// checks for the key.
type fileErrorPayload struct {
	Operation string  `json:"operation"`
	Path      *string `json:"path"`
	Code      string  `json:"code"`
	Message   string  `json:"message"`
}

// `file:error` codes. Stable strings a client branches on — the field
// the earlier `file-error` did not have, so every failure arrived as prose and
// a UI could not tell "too big to open" from "you do not hold the lock".
const (
	codeNotFound    = "not_found"
	codeExists      = "exists"
	codeIsDirectory = "is_directory"
	codeNotEmpty    = "not_empty"
	codeTooLarge    = "too_large"
	codeLocked      = "locked"
	codeNotRunning  = "workspace_not_running"
	codeInternal    = "internal"

	// codeVersionConflict is the notepad's refusal (T071). It is a `file:error`
	// rather than a generic `error` because socket-contract.md §5 says so in
	// as many words — "a server holding a version greater than or equal to the
	// incoming one rejects the write with `file:error`" — and because the
	// operation genuinely is a write, of a document with a version, that lost.
	codeVersionConflict = "version_conflict"

	// codeNotText is an incremental edit against something that is not a UTF-8
	// text file. Distinct from `too_large` and from `internal` because it is
	// the one refusal a client can act on without retrying: a line and a column
	// mean nothing in a PNG, and no amount of rebasing will make them.
	codeNotText = "not_text"
)

// fileErrorFrame maps an internal error onto the contract's `file:error`.
//
// A PATH VALIDATION FAILURE KEEPS ITS OWN CODE (`path_traversal`,
// `path_control_char`, …). Collapsing them into one "invalid_path" would throw
// away the part a client can act on — and, more to the point, the part that
// tells an operator reading the logs WHICH rule a caller kept hitting.
func fileErrorFrame(operation, path string, err error) []byte {
	code, message := classify(err)
	var p *string
	if path != "" {
		p = &path
	}
	return hub.MustFrame(contract.ServerFileError, fileErrorPayload{
		Operation: operation,
		Path:      p,
		Code:      code,
		Message:   message,
	})
}

func classify(err error) (code, message string) {
	var pathErr *fs.PathError
	var tooLarge *fs.TooLargeError
	switch {
	case errors.As(err, &pathErr):
		return string(pathErr.Reason), pathErr.Error()
	case errors.As(err, &tooLarge):
		return codeTooLarge, tooLarge.Error()
	case errors.Is(err, fs.ErrNotFound):
		return codeNotFound, "no such file or directory"
	case errors.Is(err, fs.ErrExists):
		return codeExists, "a file or directory already exists at that path"
	case errors.Is(err, fs.ErrIsDirectory):
		return codeIsDirectory, "that path is a directory"
	case errors.Is(err, fs.ErrNotEmpty):
		return codeNotEmpty, "directory is not empty; pass recursive to delete it"
	case errors.Is(err, doc.ErrConflict):
		// SAME CODE AS THE NOTEPAD'S, deliberately: it is the same rule — a
		// writer whose base version the server has already passed is refused
		// rather than silently applied — and a client that branches on
		// `version_conflict` should not need two branches for one meaning. The
		// `file:content` that follows carries what to rebase onto.
		return codeVersionConflict, "the file has already moved past that revision"
	case errors.Is(err, doc.ErrNotText):
		return codeNotText, "incremental edits apply only to text files"
	case errors.Is(err, doc.ErrTooLarge):
		return codeTooLarge, "the file is too large to edit in memory"
	case errors.Is(err, collab.ErrStale):
		return codeVersionConflict, "the notepad has already moved past this version"
	case errors.Is(err, collab.ErrTooLarge):
		return codeTooLarge, err.Error()
	case errors.Is(err, fs.ErrNoContainer):
		return codeNotRunning, "the workspace has no running container"
	default:
		// The underlying text is NOT sent. It carries container paths, docker
		// daemon prose and sometimes the contents of stderr; a client can do
		// nothing with any of it, and it is logged where it is useful instead.
		return codeInternal, "the operation failed"
	}
}
