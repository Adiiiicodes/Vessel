package fs

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"path"
	"strconv"
	"strings"
)

// WRITES GO THROUGH `docker exec`, ALL OF THEM, and not because exec is better.
//
// The agent's file API is read-only. Every endpoint in its `file` group is a GET
// — `/find`, `/find/file`, `/find/symbol`, `/file`, `/file/content`,
// `/file/status` — and a grep for POST/PUT/DELETE across
// sandbox/agent/…/httpapi/groups/*.ts finds writes for sessions, ptys, config
// and worktrees, and none for files. There was no decision to make here: the
// only way the hub can put a byte in the workspace is to run a process in the
// container.
//
// EVERY PATH IS VALIDATED BEFORE ANY OF THIS RUNS (see paths.go). Argv arrays
// stop shell injection and do nothing whatsoever about `../../etc/passwd`, which
// needs no shell.

// WriteResult is what a completed mutation reports back to the room.
type WriteResult struct {
	Path     string
	Type     string // "file" | "directory"
	Size     int64
	Revision int64
}

// WriteFile replaces a file's whole contents, creating it if it is not there.
//
// FULL-CONTENT SAVE, matching the contract's `file:write` — the incremental path
// is `file:change`, which carries edits and a revision and is a separate event.
// `encoding` is "utf8" (default) or "base64"; base64 is how a client saves an
// image or anything else that is not text, and decoding it HERE rather than
// writing the base64 text is the difference between saving a PNG and saving a
// description of one.
func (s *Service) WriteFile(ctx context.Context, workspaceID, inputPath, content, encoding string) (*WriteResult, error) {
	rel, abs, err := CleanFilePath(inputPath)
	if err != nil {
		return nil, err
	}
	body, err := decodeBody(content, encoding)
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > TextContentCap {
		return nil, &TooLargeError{Path: rel, Size: int64(len(body)), Limit: TextContentCap}
	}
	target, err := s.opt.Resolver.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}

	// An existing DIRECTORY at the path is refused rather than reported as a
	// write that did nothing: `cat > dir` fails inside the container anyway, and
	// the client deserves the reason.
	if info, sErr := s.statPath(ctx, target, abs); sErr == nil && strings.Contains(info.Kind, "directory") {
		return nil, ErrIsDirectory
	} else if sErr != nil && !errors.Is(sErr, ErrNotFound) {
		return nil, sErr
	}

	if err := s.mkdirParent(ctx, target, abs); err != nil {
		return nil, err
	}
	if err := s.putBytes(ctx, target, abs, body); err != nil {
		return nil, err
	}

	info, err := s.statPath(ctx, target, abs)
	if err != nil {
		return nil, err
	}
	return &WriteResult{Path: rel, Type: "file", Size: info.Size, Revision: info.ModTime.UnixMilli()}, nil
}

// OverwriteFile replaces the bytes of a file that is already there, in ONE
// `docker exec`.
//
// WHY IT EXISTS BESIDE WriteFile. WriteFile is FOUR execs: a stat to refuse a
// directory, an mkdir for the parents, the write, and a second stat for the size
// and mtime it reports to the room. Each one is a process on the host — measured
// at ~700 ms on the development laptop, so one save is three seconds. That is
// fine for Ctrl+S, which happens when a person asks for it, and it is not fine
// for the debounced persist behind `file:change` (internal/doc), which runs 750
// ms after somebody stops typing and exists precisely so the file on disk keeps
// up with the editor. Measured on this host: 3.0 s for WriteFile against ~0.7 s
// for this.
//
// The three checks it drops are the three its ONLY caller has already made.
// internal/doc overwrites a path it READ into a buffer, so the parents exist and
// it is not a directory; and nothing in the persist path uses the size or the
// mtime, because a buffer's revision is the hub's counter and not the file's.
// Anything that has not established those things must use WriteFile.
func (s *Service) OverwriteFile(ctx context.Context, workspaceID, inputPath, content string) (int64, error) {
	rel, abs, err := CleanFilePath(inputPath)
	if err != nil {
		return 0, err
	}
	body := []byte(content)
	if int64(len(body)) > TextContentCap {
		return 0, &TooLargeError{Path: rel, Size: int64(len(body)), Limit: TextContentCap}
	}
	target, err := s.opt.Resolver.Resolve(ctx, workspaceID)
	if err != nil {
		return 0, err
	}
	if err := s.putBytes(ctx, target, abs, body); err != nil {
		return 0, err
	}
	return int64(len(body)), nil
}

// Create makes a new file or directory, and REFUSES to overwrite.
//
// The difference from WriteFile is the whole point: `file:create` is "this did
// not exist", and answering it by silently replacing somebody's file is how a
// double-clicked "new file" button destroys work.
func (s *Service) Create(ctx context.Context, workspaceID, inputPath, kind, content string) (*WriteResult, error) {
	rel, abs, err := CleanFilePath(inputPath)
	if err != nil {
		return nil, err
	}
	if kind != "file" && kind != "directory" {
		return nil, fmt.Errorf("fs: type must be \"file\" or \"directory\", got %q", kind)
	}
	target, err := s.opt.Resolver.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}

	if _, sErr := s.statPath(ctx, target, abs); sErr == nil {
		return nil, ErrExists
	} else if !errors.Is(sErr, ErrNotFound) {
		return nil, sErr
	}

	if kind == "directory" {
		if err := s.mkdirAll(ctx, target, abs); err != nil {
			return nil, err
		}
		return &WriteResult{Path: rel, Type: "directory"}, nil
	}

	body, err := decodeBody(content, "")
	if err != nil {
		return nil, err
	}
	if err := s.mkdirParent(ctx, target, abs); err != nil {
		return nil, err
	}
	if err := s.putBytes(ctx, target, abs, body); err != nil {
		return nil, err
	}
	info, err := s.statPath(ctx, target, abs)
	if err != nil {
		return nil, err
	}
	return &WriteResult{Path: rel, Type: "file", Size: info.Size, Revision: info.ModTime.UnixMilli()}, nil
}

// Rename moves a path. BOTH ends are validated: a rename is two paths and only
// checking the source is how a "rename" writes to /etc.
func (s *Service) Rename(ctx context.Context, workspaceID, fromPath, toPath string) (from string, to string, err error) {
	fromRel, fromAbs, err := CleanFilePath(fromPath)
	if err != nil {
		return "", "", err
	}
	toRel, toAbs, err := CleanFilePath(toPath)
	if err != nil {
		return "", "", err
	}
	target, err := s.opt.Resolver.Resolve(ctx, workspaceID)
	if err != nil {
		return "", "", err
	}

	if _, sErr := s.statPath(ctx, target, fromAbs); sErr != nil {
		return "", "", sErr
	}
	// REFUSED RATHER THAN CLOBBERING. `mv a b` replaces b without a word; a
	// rename in an editor must not be able to delete the file it lands on.
	if _, sErr := s.statPath(ctx, target, toAbs); sErr == nil {
		return "", "", ErrExists
	} else if !errors.Is(sErr, ErrNotFound) {
		return "", "", sErr
	}

	if err := s.mkdirParent(ctx, target, toAbs); err != nil {
		return "", "", err
	}
	res, err := s.dockerExec(ctx, target, nil,
		"timeout", strconv.Itoa(execBackstopSeconds), "mv", "--", fromAbs, toAbs)
	if err != nil {
		return "", "", err
	}
	if res.ExitCode != 0 {
		return "", "", fmt.Errorf("fs: rename failed: %s", firstLine(res.Stderr))
	}
	return fromRel, toRel, nil
}

// Delete removes a path and reports what kind of thing it was, because the
// contract's `file:deleted` carries the type and the caller cannot ask
// afterwards.
func (s *Service) Delete(ctx context.Context, workspaceID, inputPath string, recursive bool) (rel string, kind string, err error) {
	rel, abs, err := CleanFilePath(inputPath)
	if err != nil {
		return "", "", err
	}
	target, err := s.opt.Resolver.Resolve(ctx, workspaceID)
	if err != nil {
		return "", "", err
	}

	info, err := s.statPath(ctx, target, abs)
	if err != nil {
		return "", "", err
	}

	argv := []string{"timeout", strconv.Itoa(execBackstopSeconds)}
	if strings.Contains(info.Kind, "directory") {
		kind = "directory"
		if recursive {
			argv = append(argv, "rm", "-rf", "--", abs)
		} else {
			// `rmdir`, so a non-empty directory FAILS. `rm -r` without the
			// client having asked for recursion is the delete that takes a
			// week's work with it.
			argv = append(argv, "rmdir", "--", abs)
		}
	} else {
		kind = "file"
		argv = append(argv, "rm", "-f", "--", abs)
	}

	res, execErr := s.dockerExec(ctx, target, nil, argv...)
	if execErr != nil {
		return "", "", execErr
	}
	if res.ExitCode != 0 {
		if strings.Contains(string(res.Stderr), "not empty") {
			return "", "", ErrNotEmpty
		}
		return "", "", fmt.Errorf("fs: delete failed: %s", firstLine(res.Stderr))
	}
	return rel, kind, nil
}

// putBytes writes stdin to a file inside the container.
//
// `sh -c 'cat > "$1"' sh <abs>`, and the shape is deliberate: the script text is
// a CONSTANT and the path arrives as a positional parameter, so there is no
// spelling of a filename that can become part of the command. The obvious
// alternative, `sh -c "cat > '" + abs + "'"`, is a shell injection with extra
// steps. `tee` would avoid the shell entirely but echoes the file back over the
// docker stream, which for a 1 MiB save is a megabyte of nothing.
func (s *Service) putBytes(ctx context.Context, target Target, abs string, body []byte) error {
	res, err := s.dockerExec(ctx, target, body,
		"timeout", strconv.Itoa(execBackstopSeconds), "sh", "-c", `cat > "$1"`, "sh", abs)
	if err != nil {
		return err
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("fs: write failed: %s", firstLine(res.Stderr))
	}
	return nil
}

// mkdirParent creates the directories a new file needs.
//
// Saving `components/ui/button.tsx` into a workspace that has no `components/ui`
// should create it, exactly as `git checkout` and every editor's "save as" do.
func (s *Service) mkdirParent(ctx context.Context, target Target, abs string) error {
	parent := path.Dir(abs)
	if parent == Root || parent == "." || parent == "/" {
		return nil
	}
	return s.mkdirAll(ctx, target, parent)
}

func (s *Service) mkdirAll(ctx context.Context, target Target, abs string) error {
	res, err := s.dockerExec(ctx, target, nil,
		"timeout", strconv.Itoa(execBackstopSeconds), "mkdir", "-p", "--", abs)
	if err != nil {
		return err
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("fs: mkdir failed: %s", firstLine(res.Stderr))
	}
	return nil
}

// decodeBody turns the contract's `{content, encoding}` into bytes.
func decodeBody(content, encoding string) ([]byte, error) {
	switch encoding {
	case "", "utf8":
		return []byte(content), nil
	case "base64":
		raw, err := base64.StdEncoding.DecodeString(content)
		if err != nil {
			return nil, fmt.Errorf("fs: content is not valid base64: %w", err)
		}
		return raw, nil
	default:
		return nil, fmt.Errorf("fs: unknown encoding %q", encoding)
	}
}
