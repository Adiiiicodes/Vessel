package fs

import (
	"path"
	"strings"
)

// Root is the workspace root INSIDE the container. Everything the hub reads or
// writes is under it, and CleanPath is the only thing that turns a
// client-supplied string into a path below it.
const Root = "/app"

// MaxPathLength caps the whole workspace-relative path.
//
// 4096 is Linux's PATH_MAX, so a longer one cannot name a file that exists —
// the syscall would fail with ENAMETOOLONG anyway. Rejecting it here means the
// failure is a typed contract error naming the reason instead of a container
// error the client cannot act on. (The API's own validator caps at 1024, which
// is a policy choice about how deep a project may nest; the hub uses the kernel
// limit so a legitimately deep monorepo path is not refused by the transport.)
const MaxPathLength = 4096

// MaxSegmentLength caps one component. 255 is NAME_MAX on ext4/overlayfs, the
// filesystems the sandbox actually runs on.
const MaxSegmentLength = 255

// PathErrorReason is the machine-readable half of a rejected path. These reach
// the client as the `code` of a `file:error`, so they are stable strings a UI
// may branch on and not prose.
type PathErrorReason string

const (
	ReasonEmpty          PathErrorReason = "path_empty"
	ReasonAbsolute       PathErrorReason = "path_absolute"
	ReasonTraversal      PathErrorReason = "path_traversal"
	ReasonControlChar    PathErrorReason = "path_control_char"
	ReasonTooLong        PathErrorReason = "path_too_long"
	ReasonSegmentTooLong PathErrorReason = "path_segment_too_long"
	ReasonEscapesRoot    PathErrorReason = "path_escapes_root"
)

// PathError is a path the hub refused BEFORE anything touched the container.
type PathError struct {
	Reason PathErrorReason
	Input  string
	Detail string
}

func (e *PathError) Error() string {
	if e.Detail != "" {
		return string(e.Reason) + ": " + e.Detail
	}
	return string(e.Reason)
}

// CleanPath validates a client-supplied workspace-relative path and returns the
// cleaned relative form plus its absolute form inside the container.
//
// THIS RUNS BEFORE ANYTHING ELSE. Every read and every write goes through it,
// and it is deliberately separate from the exec layer: argv arrays stop shell
// INJECTION, and they do nothing at all about `../../etc/passwd`, which needs no
// shell to work. The API's `validateRelPath` (apps/api/src/utils/safe-path.util.ts)
// makes the same argument and this is its Go twin, with two additions — a
// per-segment length cap, and an explicit final containment check against Root.
//
// The rules, in the order they are applied:
//
//   - empty is not a path;
//   - over MaxPathLength is refused before any per-character work, so a
//     megabyte-long string costs one comparison;
//   - CONTROL CHARACTERS, INCLUDING NUL, are refused. A NUL truncates the path
//     at the first C API that sees it, so `a.txt\x00/../../etc/passwd` is one
//     path to a validator written in a language with counted strings and another
//     to the kernel. Everything below 0x20 and DEL goes with it: a filename
//     containing a newline breaks every line-oriented tool the exec paths use
//     (`find … -print`, in particular).
//   - an ABSOLUTE path is refused rather than re-rooted. Silently turning
//     `/etc/passwd` into `/app/etc/passwd` would make a client believe it had
//     read the file it asked for.
//   - a `..` SEGMENT IS REFUSED IN THE RAW INPUT, before cleaning. path.Clean
//     collapses `src/foo/..` to `src`, which is harmless in isolation and is
//     still a caller trying to walk upwards; a post-clean check alone cannot see
//     it. This is the API validator's argument, kept.
//   - the CLEANED path is checked again for a leading `..`, which catches
//     spellings the raw check does not (`.././`, encodings that decode late).
//   - each segment is capped;
//   - and finally the joined absolute path must live under Root with a
//     separator after it, so `/appfoo` cannot pass as `/app` + `foo`.
func CleanPath(input string) (rel string, abs string, err error) {
	if input == "" {
		// THE WORKSPACE ROOT. `file:tree` omits `path` to mean "the whole
		// workspace", and an omitted string field arrives as "". CleanFilePath
		// is the variant that refuses it, because a read or a write has to name
		// something; a listing does not.
		return "", Root, nil
	}
	if len(input) > MaxPathLength {
		return "", "", &PathError{Reason: ReasonTooLong, Input: input[:64] + "…",
			Detail: "path is longer than 4096 bytes"}
	}
	for i := 0; i < len(input); i++ {
		if c := input[i]; c < 0x20 || c == 0x7f {
			return "", "", &PathError{Reason: ReasonControlChar, Input: input,
				Detail: "path contains a control character"}
		}
	}
	if strings.HasPrefix(input, "/") {
		return "", "", &PathError{Reason: ReasonAbsolute, Input: input,
			Detail: "path must be relative to the workspace root"}
	}
	for _, seg := range strings.Split(input, "/") {
		if seg == ".." {
			return "", "", &PathError{Reason: ReasonTraversal, Input: input,
				Detail: "path contains a parent segment"}
		}
	}

	cleaned := path.Clean(input)
	switch {
	case cleaned == "..", strings.HasPrefix(cleaned, "../"), strings.Contains(cleaned, "/../"):
		return "", "", &PathError{Reason: ReasonTraversal, Input: input,
			Detail: "path escapes the workspace root"}
	case strings.HasPrefix(cleaned, "/"):
		return "", "", &PathError{Reason: ReasonAbsolute, Input: input}
	case cleaned == ".":
		// `.` and `./` clean to the root itself. Legal for a tree listing and
		// meaningless for a read or a write; the callers that cannot accept it
		// check for the empty relative path.
		cleaned = ""
	}

	for _, seg := range strings.Split(cleaned, "/") {
		if len(seg) > MaxSegmentLength {
			return "", "", &PathError{Reason: ReasonSegmentTooLong, Input: input,
				Detail: "a path segment is longer than 255 bytes"}
		}
	}

	absolute := path.Join(Root, cleaned)
	if absolute != Root && !strings.HasPrefix(absolute, Root+"/") {
		// Unreachable given the checks above; kept because it is the property
		// that actually matters, and a future edit to any rule above should fail
		// HERE rather than silently widen the reachable filesystem.
		return "", "", &PathError{Reason: ReasonEscapesRoot, Input: input,
			Detail: "resolved path is outside " + Root}
	}
	return cleaned, absolute, nil
}

// CleanFilePath is CleanPath for operations that need to name an actual file or
// directory rather than the root — every read and every write.
func CleanFilePath(input string) (rel string, abs string, err error) {
	rel, abs, err = CleanPath(input)
	if err != nil {
		return "", "", err
	}
	if rel == "" {
		return "", "", &PathError{Reason: ReasonEmpty, Input: input,
			Detail: "the workspace root is not a file"}
	}
	return rel, abs, nil
}
