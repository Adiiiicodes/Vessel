package fs

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os/exec"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"
)

// scanDoneMarker is echoed as the LAST line of the tree script.
//
// Its ABSENCE means the scan did not run to completion — almost always because
// the `timeout` in front of it SIGTERM'd the whole `sh -c`. Without it a killed
// scan produces a silently partial tree reported as complete, which is the one
// thing `truncated` exists to prevent. Copied, marker and reasoning both, from
// apps/api/src/services/sandbox/files.service.ts.
const scanDoneMarker = "__VESSEL_TREE_SCAN_DONE__"

// execBackstopSeconds bounds the in-container half of a tree scan, so a
// filesystem that has become pathological cannot hold a `docker exec` open for
// as long as the hub's own timeout.
const execBackstopSeconds = 45

// execResult is one finished `docker exec`.
type execResult struct {
	Stdout   []byte
	Stderr   []byte
	ExitCode int
}

// dockerExec runs argv inside the workspace container and collects its output.
//
// ARGV, NEVER A SHELL STRING. Every path this package sends reaches the
// container as its own argv element, so a filename containing a space, a quote
// or a `;` is a filename and not a command. The two places a shell is
// unavoidable — the tree scan's pipeline and `cat > file` — pass the path as
// `$1` to `sh -c` rather than interpolating it into the script text, which is
// the same discipline with the same guarantee.
//
// The user is `vessel` (uid 1100), which owns /app. Writing as root would leave
// files the workspace's own dev server cannot modify, and that failure surfaces
// as a mystery permissions error in the user's project rather than as ours.
func (s *Service) dockerExec(ctx context.Context, target Target, stdin []byte, argv ...string) (execResult, error) {
	if target.ContainerID == "" {
		return execResult{}, ErrNoContainer
	}
	ctx, cancel := context.WithTimeout(ctx, s.opt.ExecTimeout)
	defer cancel()

	full := []string{"exec"}
	if stdin != nil {
		full = append(full, "-i")
	}
	full = append(full, "-u", s.opt.User, target.ContainerID)
	full = append(full, argv...)

	cmd := exec.CommandContext(ctx, s.opt.DockerBin, full...)
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errb
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}

	err := cmd.Run()
	res := execResult{Stdout: out.Bytes(), Stderr: errb.Bytes()}

	var exitErr *exec.ExitError
	switch {
	case err == nil:
		return res, nil
	case errors.As(err, &exitErr):
		res.ExitCode = exitErr.ExitCode()
		// THE DOCKER CLI AND THE COMMAND SHARE AN EXIT CODE SPACE, and telling
		// them apart matters: a command that exited 1 is an answer ("no such
		// file"), while docker failing to reach the container is a transport
		// failure that should fall back to the agent. The daemon's errors are
		// identifiable by their prose, which is unlovely and is the only signal
		// the CLI gives.
		if isDaemonError(res.Stderr) {
			return res, &transportError{err: fmt.Errorf("docker exec: %s", firstLine(res.Stderr))}
		}
		return res, nil
	default:
		// The binary is missing, or the context died. Both are "this transport
		// is unusable", not "the command failed".
		return res, &transportError{err: fmt.Errorf("docker exec: %w", err)}
	}
}

// isDaemonError recognises the CLI failing rather than the command inside.
func isDaemonError(stderr []byte) bool {
	s := string(stderr)
	for _, marker := range []string{
		"Error response from daemon",
		"No such container",
		"is not running",
		"Cannot connect to the Docker daemon",
		"permission denied while trying to connect",
		"executable file not found",
	} {
		if strings.Contains(s, marker) {
			return true
		}
	}
	return false
}

func firstLine(b []byte) string {
	s := strings.TrimSpace(string(b))
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

// findScript builds the two-pass tree scan.
//
// `-prune`, NOT `-not -path`. `-not -path` only suppresses PRINTING an excluded
// entry: find still descends into node_modules and stats every file in it. On a
// real project that is tens of thousands of syscalls and is what makes the
// backstop timeout a live risk. `-prune` stops the descent at the directory
// itself, so an excluded subtree costs one test instead of one per file. This is
// the API's reasoning and its script, with the exclusion patterns expressed as
// `-name` (a basename test) rather than `-path`, because that is what the
// exclusion list actually is.
//
// FILES FIRST. The two passes are sequential and the caller caps the combined
// output, so whichever pass runs SECOND is the one that gets discarded. With
// directories first, a directory-heavy tree spends the budget on folders and the
// user's actual code is what falls off the end. Nothing is lost the other way
// round: a file's path implies its parent directories, and only a genuinely
// EMPTY directory can be dropped.
func findScript(depth int) string {
	names := make([]string, 0, len(Excluded)+len(excludedPrefixes))
	for n := range Excluded {
		names = append(names, n)
	}
	sort.Strings(names) // deterministic script text, so two runs are comparable
	terms := make([]string, 0, len(names)+len(excludedPrefixes))
	for _, n := range names {
		terms = append(terms, "-name '"+n+"'")
	}
	for _, p := range excludedPrefixes {
		terms = append(terms, "-name '"+p+"*'")
	}
	prune := strings.Join(terms, " -o ")

	base := fmt.Sprintf(`find "$1" -mindepth 1 -maxdepth %d \( %s \) -prune -o`, depth, prune)
	return base + ` -type f -print | awk '{print "f\t"$0}'; ` +
		base + ` -type d -print | awk '{print "d\t"$0}'; ` +
		`echo '` + scanDoneMarker + `'`
}

// treeViaExec walks the workspace with one `find` inside the container.
//
// ONE ROUND TRIP for the whole tree, against the agent walk's one per directory.
// That is why it is not merely the fallback: it is the faster path on a deep
// tree, and the numbers are in the T069 log entry.
func (s *Service) treeViaExec(ctx context.Context, target Target, rel string, depth int) (*Tree, error) {
	rootRel, rootAbs, err := CleanPath(rel)
	if err != nil {
		return nil, err
	}

	res, err := s.dockerExec(ctx, target, nil,
		"timeout", strconv.Itoa(execBackstopSeconds),
		"sh", "-c", findScript(depth), "sh", rootAbs)
	if err != nil {
		return nil, err
	}
	if res.ExitCode != 0 && len(res.Stdout) == 0 {
		if strings.Contains(string(res.Stderr), "No such file") {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("fs: tree scan failed (exit %d): %s", res.ExitCode, firstLine(res.Stderr))
	}

	var (
		files []string
		dirs  []string
		done  bool
	)
	for _, line := range strings.Split(string(res.Stdout), "\n") {
		if line == "" {
			continue
		}
		if line == scanDoneMarker {
			done = true
			continue
		}
		switch {
		case strings.HasPrefix(line, "f\t"):
			files = append(files, line[2:])
		case strings.HasPrefix(line, "d\t"):
			dirs = append(dirs, line[2:])
		}
	}

	budget := TreeEntryCap
	used := files
	if len(used) > budget {
		used = used[:budget]
	}
	kinds := make([]string, len(used))
	for i := range kinds {
		kinds[i] = "file"
	}
	if rest := budget - len(used); rest > 0 {
		take := dirs
		if len(take) > rest {
			take = take[:rest]
		}
		used = append(used, take...)
		for range take {
			kinds = append(kinds, "directory")
		}
	}

	byPath := map[string]*Node{}
	order := make([]*Node, 0, len(used))
	for i, abs := range used {
		p := strings.TrimPrefix(abs, Root+"/")
		if p == abs || p == "" { // not under /app, or /app itself
			continue
		}
		n := &Node{Path: p, Name: path.Base(p), Type: kinds[i]}
		byPath[p] = n
		order = append(order, n)
	}
	// SHALLOWEST FIRST, so assemble() meets every parent before its children —
	// find(1) emits depth-first and the two passes are separate, so the order
	// out of the container is not the order the tree needs.
	sort.SliceStable(order, func(i, j int) bool {
		di, dj := strings.Count(order[i].Path, "/"), strings.Count(order[j].Path, "/")
		if di != dj {
			return di < dj
		}
		return order[i].Path < order[j].Path
	})

	return &Tree{
		Root:      Root,
		Nodes:     assemble(rootRel, order, byPath),
		Truncated: !done || len(files)+len(dirs) > TreeEntryCap,
		Source:    SourceExec,
	}, nil
}

// statInfo is what one `stat` call answers.
type statInfo struct {
	Size    int64
	Kind    string // "regular file", "directory", …
	ModTime time.Time
}

// statPath asks the container about one path.
//
// `%s|%F|%y` in one call rather than three: size, kind and modification time are
// all needed for a read and each extra `docker exec` is a process spawn.
func (s *Service) statPath(ctx context.Context, target Target, abs string) (statInfo, error) {
	res, err := s.dockerExec(ctx, target, nil,
		"timeout", strconv.Itoa(execBackstopSeconds), "stat", "-c", "%s|%F|%y", "--", abs)
	if err != nil {
		return statInfo{}, err
	}
	if res.ExitCode != 0 {
		return statInfo{}, ErrNotFound
	}
	return parseStat(string(res.Stdout))
}

// parseStat reads the `%s|%F|%y` line both exec read paths produce.
func parseStat(line string) (statInfo, error) {
	parts := strings.SplitN(strings.TrimSpace(line), "|", 3)
	if len(parts) != 3 {
		return statInfo{}, fmt.Errorf("fs: unreadable stat output %q", strings.TrimSpace(line))
	}
	size, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return statInfo{}, fmt.Errorf("fs: stat returned a non-numeric size %q", parts[0])
	}
	info := statInfo{Size: size, Kind: parts[1]}
	// GNU stat's %y is `2026-08-28 00:12:34.123456789 +0000`. Parsed for the
	// REVISION and nothing else, so a format this cannot read degrades to
	// revision 0 rather than failing the read.
	if t, perr := time.Parse("2006-01-02 15:04:05.999999999 -0700", strings.TrimSpace(parts[2])); perr == nil {
		info.ModTime = t
	}
	return info, nil
}

// readScript stats a path and prints its bytes, in ONE process.
//
// stdout is `<size>|<kind>|<mtime>\n` followed by the file's bytes. The
// separator is unambiguous because stat's format contains no newline, so
// everything after the first one is content — including content that starts with
// a newline, which is exactly the byte the agent's endpoint throws away.
//
// WHY ONE CALL AND NOT TWO. apps/api's FilesService stats and then heads, so
// that a 400 MB file is discovered rather than read. Measured here, that costs
// 247 ms per read: two `docker exec` invocations, each a process spawn plus a
// daemon round trip plus a new process inside the container, for a file the
// editor is waiting on. `head -c` already bounds the transfer at the cap, so the
// worst a merged call reads from a huge file is one capped chunk — which is what
// the two-call version would have read anyway if the file had been just under
// the limit. The size is still reported and still refused above the cap; it is
// refused after a bounded read rather than before an unbounded one.
//
// Exit 3 is "stat failed" — no such path. A DIRECTORY stats fine and skips the
// head, so it comes back with a kind and no body and is refused with
// ErrIsDirectory rather than being reported as missing.
const readScript = `stat -c "%s|%F|%y" -- "$1" || exit 3; [ -f "$1" ] || exit 0; head -c "$2" -- "$1"`

// readViaExec reads a file byte-exactly.
func (s *Service) readViaExec(ctx context.Context, target Target, rel, abs string) (*Content, error) {
	limit := TextContentCap
	if isImagePath(rel) {
		limit = ImageContentCap
	}

	res, err := s.dockerExec(ctx, target, nil,
		"timeout", strconv.Itoa(execBackstopSeconds),
		"sh", "-c", readScript, "sh", abs, strconv.FormatInt(limit, 10))
	if err != nil {
		return nil, err
	}
	if res.ExitCode == 3 {
		return nil, ErrNotFound
	}
	if res.ExitCode != 0 {
		return nil, fmt.Errorf("fs: read failed (exit %d): %s", res.ExitCode, firstLine(res.Stderr))
	}

	nl := bytes.IndexByte(res.Stdout, '\n')
	if nl < 0 {
		return nil, fmt.Errorf("fs: unreadable stat output %q", strings.TrimSpace(string(res.Stdout)))
	}
	info, err := parseStat(string(res.Stdout[:nl]))
	if err != nil {
		return nil, err
	}
	if strings.Contains(info.Kind, "directory") {
		return nil, ErrIsDirectory
	}
	if info.Size > limit {
		return nil, &TooLargeError{Path: rel, Size: info.Size, Limit: limit}
	}
	body := res.Stdout[nl+1:]

	c := &Content{
		Path:   rel,
		Size:   info.Size,
		Source: SourceExec,
		// REVISION IS THE MODIFICATION TIME IN MILLISECONDS. The contract wants
		// a number that increases when the file changes, and mtime is the only
		// one available that survives a hub restart AND notices a write the hub
		// did not make — the agent editing a file during a turn, a `npm i`
		// rewriting package.json. An in-process counter would satisfy the type
		// and miss both.
		Revision: info.ModTime.UnixMilli(),
	}

	// BINARY BY SNIFFING, not by extension. A `.txt` holding a compiled blob and
	// a `.bin` holding JSON both exist; a NUL in the first 8 KiB is what every
	// editor uses and what apps/api uses.
	sniff := body
	if len(sniff) > 8192 {
		sniff = sniff[:8192]
	}
	if bytes.IndexByte(sniff, 0) >= 0 {
		c.Content = base64.StdEncoding.EncodeToString(body)
		c.Encoding = "base64"
		c.MimeType = mimeOf(rel, true)
		return c, nil
	}
	c.Content = string(body)
	c.Encoding = "utf8"
	c.MimeType = mimeOf(rel, false)
	return c, nil
}

var imageExtensions = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".svg":  "image/svg+xml",
	".ico":  "image/x-icon",
	".avif": "image/avif",
}

var textMimes = map[string]string{
	".ts": "text/typescript", ".tsx": "text/typescript",
	".js": "text/javascript", ".jsx": "text/javascript",
	".mjs": "text/javascript", ".cjs": "text/javascript",
	".json": "application/json", ".md": "text/markdown",
	".css": "text/css", ".scss": "text/css", ".html": "text/html",
	".yml": "text/yaml", ".yaml": "text/yaml", ".toml": "text/toml",
	".sh": "text/x-shellscript", ".go": "text/x-go", ".py": "text/x-python",
	".sql": "application/sql", ".txt": "text/plain", ".env": "text/plain",
}

func isImagePath(rel string) bool {
	_, ok := imageExtensions[strings.ToLower(path.Ext(rel))]
	return ok
}

// mimeOf labels the content. Display-only — the ENCODING field is what a client
// must branch on to decode, and it is decided by sniffing rather than by name.
func mimeOf(rel string, binary bool) string {
	ext := strings.ToLower(path.Ext(rel))
	if m, ok := imageExtensions[ext]; ok {
		return m
	}
	if m, ok := textMimes[ext]; ok {
		return m
	}
	if binary {
		return "application/octet-stream"
	}
	return "text/plain"
}
