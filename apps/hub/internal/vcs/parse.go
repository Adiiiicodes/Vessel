package vcs

import (
	"strconv"
	"strings"
)

// The wire shapes, mirroring packages/contract/src/events/socket.ts. The JSON
// tags are the contract; the Go names are free to differ.

// State is what happened to one path. Mirrors `VcsFileState`.
type State string

const (
	StateAdded      State = "added"
	StateModified   State = "modified"
	StateDeleted    State = "deleted"
	StateRenamed    State = "renamed"
	StateCopied     State = "copied"
	StateTypeChange State = "typechange"
	StateUntracked  State = "untracked"
	StateConflicted State = "conflicted"
)

// Change is one changed path. Mirrors `VcsChange`.
type Change struct {
	Path  string `json:"path"`
	State State  `json:"state"`
	// From is where a rename or a copy came from; omitted otherwise.
	From string `json:"from,omitempty"`
}

// Status is the working tree. Mirrors `VcsStatusPayload`.
type Status struct {
	WorkspaceID string   `json:"workspaceId"`
	Repository  bool     `json:"repository"`
	Branch      *string  `json:"branch"`
	Upstream    *string  `json:"upstream"`
	Ahead       int      `json:"ahead"`
	Behind      int      `json:"behind"`
	Unborn      bool     `json:"unborn"`
	Staged      []Change `json:"staged"`
	Unstaged    []Change `json:"unstaged"`
	Untracked   []Change `json:"untracked"`
	Truncated   bool     `json:"truncated"`
	DurationMS  int64    `json:"durationMs"`
}

// Diff is one path's patch. Mirrors `VcsDiffPayload`.
type Diff struct {
	WorkspaceID string `json:"workspaceId"`
	Path        string `json:"path"`
	Staged      bool   `json:"staged"`
	Text        string `json:"diff"`
	Binary      bool   `json:"binary"`
	Truncated   bool   `json:"truncated"`
}

// Branch is one local branch. Mirrors `VcsBranch`.
type Branch struct {
	Name     string  `json:"name"`
	Current  bool    `json:"current"`
	Upstream *string `json:"upstream"`
}

// Branches is the switcher's data. Mirrors `VcsBranchesPayload`.
type Branches struct {
	WorkspaceID string   `json:"workspaceId"`
	Branches    []Branch `json:"branches"`
	Current     *string  `json:"current"`
}

// Commit is one written commit. Mirrors `VcsCommittedPayload` minus the actor,
// which the socket layer adds because it is the connection's and not git's.
type Commit struct {
	WorkspaceID  string `json:"workspaceId"`
	SHA          string `json:"sha"`
	Subject      string `json:"subject"`
	Author       string `json:"author"`
	AuthorSource string `json:"authorSource"`
	FilesChanged int    `json:"filesChanged"`
}

// ParsePorcelainV2 reads `git status --porcelain=v2 --branch -z`.
//
// WHY v2 AND NOT v1. v1's two-letter code is positional and its rename records
// put the old and the new name on one line separated by ` -> `, quoted with C
// escapes when either contains anything interesting — so a parser has to
// un-escape, and a filename containing ` -> ` is ambiguous. v2 gives one record
// per line with explicit fields, and with `-z` there is no quoting at all: a
// rename's two paths are two NUL-terminated strings.
//
// THE RECORD KINDS, and this is the whole format:
//
//	# branch.oid <sha> | (initial)
//	# branch.head <name> | (detached)
//	# branch.upstream <name>          — absent when the branch tracks nothing
//	# branch.ab +<ahead> -<behind>    — absent with no upstream
//	1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
//	2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
//	u <xy> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
//	? <path>
//	! <path>                          — only with --ignored
//
// `X` is the INDEX's state and `Y` is the WORKING TREE's, and a path can have a
// non-`.` in both at once — staged, then edited again. That is why one record
// can produce an entry in `staged` AND in `unstaged`, and why a single list with
// a boolean cannot describe what git is holding.
//
// A `2` (rename/copy) record's payload is `<newPath>\0<origPath>`, so with -z it
// consumes an extra NUL-separated token. Getting that wrong walks the parser one
// field out of step and every entry after it is attributed to the wrong path —
// silently. It is the reason this function is tested against captured bytes.
func ParsePorcelainV2(stdout []byte, limit int) *Status {
	if limit <= 0 {
		limit = MaxChanges
	}
	st := &Status{
		Staged:    make([]Change, 0, 8),
		Unstaged:  make([]Change, 0, 8),
		Untracked: make([]Change, 0, 8),
	}

	fields := strings.Split(string(stdout), "\x00")
	for i := 0; i < len(fields); i++ {
		line := fields[i]
		if line == "" {
			continue
		}
		switch {
		case strings.HasPrefix(line, "# branch.oid "):
			// `(initial)` is git's word for "this branch has no commit yet",
			// which is the state a workspace is in between `git init` and the
			// staging commit — and the state that makes `git restore --staged`
			// fail. Carried on the wire so the panel can say "initial commit"
			// on its button rather than "commit".
			st.Unborn = strings.TrimSpace(strings.TrimPrefix(line, "# branch.oid ")) == "(initial)"

		case strings.HasPrefix(line, "# branch.head "):
			name := strings.TrimSpace(strings.TrimPrefix(line, "# branch.head "))
			if name != "" && name != "(detached)" {
				n := name
				st.Branch = &n
			}

		case strings.HasPrefix(line, "# branch.upstream "):
			name := strings.TrimSpace(strings.TrimPrefix(line, "# branch.upstream "))
			if name != "" {
				n := name
				st.Upstream = &n
			}

		case strings.HasPrefix(line, "# branch.ab "):
			st.Ahead, st.Behind = parseAheadBehind(strings.TrimPrefix(line, "# branch.ab "))

		case strings.HasPrefix(line, "1 "):
			xy, path := ordinaryRecord(line)
			if path != "" {
				st.add(xy, Change{Path: path}, limit)
			}

		case strings.HasPrefix(line, "2 "):
			xy, path := renameRecord(line)
			// The ORIGINAL path is the next NUL-separated token, consumed here
			// so the loop does not read it as a record of its own.
			orig := ""
			if i+1 < len(fields) {
				i++
				orig = fields[i]
			}
			if path != "" {
				st.add(xy, Change{Path: path, From: orig}, limit)
			}

		case strings.HasPrefix(line, "u "):
			// A CONFLICT IS NEITHER STAGED NOR UNSTAGED. Its `xy` is a merge
			// state (`UU`, `AA`, `DU`, …) and putting it in either list would
			// offer a stage button for a file that has to be resolved first.
			if path := unmergedPath(line); path != "" {
				st.appendCapped(&st.Unstaged, Change{Path: path, State: StateConflicted}, limit)
			}

		case strings.HasPrefix(line, "? "):
			st.appendCapped(&st.Untracked,
				Change{Path: strings.TrimPrefix(line, "? "), State: StateUntracked}, limit)
		}
	}
	return st
}

// add files one ordinary/rename record into the right list or lists.
func (st *Status) add(xy string, c Change, limit int) {
	if len(xy) != 2 {
		return
	}
	if s := stateOf(xy[0]); s != "" {
		staged := c
		staged.State = s
		st.appendCapped(&st.Staged, staged, limit)
	}
	if s := stateOf(xy[1]); s != "" {
		work := c
		work.State = s
		// A rename is recorded in the INDEX; the worktree half of the same
		// record is an ordinary modification of the new path, and reporting it
		// as a rename would offer "unstage the rename" for an edit.
		if s == StateRenamed || s == StateCopied {
			work.State = StateModified
		}
		work.From = ""
		st.appendCapped(&st.Unstaged, work, limit)
	}
}

func (st *Status) appendCapped(list *[]Change, c Change, limit int) {
	if len(*list) >= limit {
		st.Truncated = true
		return
	}
	*list = append(*list, c)
}

// stateOf maps one porcelain status letter. `.` means "unchanged on this side",
// which is the common case and produces no entry at all.
func stateOf(b byte) State {
	switch b {
	case 'M':
		return StateModified
	case 'A':
		return StateAdded
	case 'D':
		return StateDeleted
	case 'R':
		return StateRenamed
	case 'C':
		return StateCopied
	case 'T':
		return StateTypeChange
	case 'U':
		return StateConflicted
	default: // '.' and anything git invents next
		return ""
	}
}

// ordinaryRecord pulls `XY` and the path off a `1 ` record.
// `1 XY sub mH mI mW hH hI path` — eight fields before the path, and the path
// itself may contain spaces, so it is everything after the eighth.
func ordinaryRecord(line string) (xy, path string) {
	parts := strings.SplitN(line, " ", 9)
	if len(parts) < 9 {
		return "", ""
	}
	return parts[1], parts[8]
}

// renameRecord pulls `XY` and the NEW path off a `2 ` record.
// `2 XY sub mH mI mW hH hI Xscore path` — nine fields before the path.
func renameRecord(line string) (xy, path string) {
	parts := strings.SplitN(line, " ", 10)
	if len(parts) < 10 {
		return "", ""
	}
	return parts[1], parts[9]
}

// unmergedPath pulls the path off a `u ` record.
// `u xy sub m1 m2 m3 mW h1 h2 h3 path` — ten fields before the path.
func unmergedPath(line string) string {
	parts := strings.SplitN(line, " ", 11)
	if len(parts) < 11 {
		return ""
	}
	return parts[10]
}

// parseAheadBehind reads `+3 -1`.
//
// A branch whose upstream is GONE reports `+0 -0`, which is indistinguishable
// from "in sync" — and is correct, because there is nothing left to be ahead of.
func parseAheadBehind(s string) (ahead, behind int) {
	for _, tok := range strings.Fields(s) {
		if len(tok) < 2 {
			continue
		}
		n, err := strconv.Atoi(tok[1:])
		if err != nil {
			continue
		}
		switch tok[0] {
		case '+':
			ahead = n
		case '-':
			behind = n
		}
	}
	return ahead, behind
}

// ParseBranches reads `git for-each-ref --format=%(refname:short)%00%(upstream:short)%00%(HEAD) refs/heads`.
//
// `for-each-ref` RATHER THAN `git branch`. `git branch`'s output is a UI: it
// column-aligns, it decorates the current branch with `* `, it abbreviates, and
// on a detached HEAD it invents a row (`* (HEAD detached at abc1234)`) that is
// not a branch and that a naive parser adds to the switcher. `for-each-ref` is
// the plumbing command with the same data and a format this side chooses.
func ParseBranches(stdout []byte) *Branches {
	out := &Branches{Branches: make([]Branch, 0, 8)}
	for _, line := range strings.Split(string(stdout), "\n") {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\x00")
		if len(parts) < 3 || parts[0] == "" {
			continue
		}
		b := Branch{Name: parts[0], Current: strings.TrimSpace(parts[2]) == "*"}
		if parts[1] != "" {
			up := parts[1]
			b.Upstream = &up
		}
		if b.Current {
			name := b.Name
			out.Current = &name
		}
		out.Branches = append(out.Branches, b)
	}
	return out
}
