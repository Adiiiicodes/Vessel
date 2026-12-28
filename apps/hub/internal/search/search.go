// Package search runs project-wide text search inside a workspace's sandbox
// container and maps what comes back onto the contract's `file:search:results`.
//
// ONE MATCH FORMAT, TWO TRANSPORTS. Both paths are ripgrep and both speak
// ripgrep's `--json` match record, which is why this package has one mapper and
// not two: the agent's `GET /find`
// (packages/astra/src/server/vessel-workspace-routes.ts) returns ripgrep's match
// event with the field names kept — `path.text`, `lines.text`, `line_number`,
// `submatches[].{match.text,start,end}`. The exec path parses the same records
// off `rg --json` directly. Everything below the decode is shared, so a change
// to how a match becomes a result cannot apply to one transport and not the
// other.
//
// THE AGENT'S /find CANNOT EXPRESS MOST OF THIS REQUEST, and that is a fact
// about the handler rather than an opinion. It was true of the previous agent
// and the current one reproduces it:
//
//	spawn('rg', ['--no-config', '--json', '--smart-case', …, '--regexp', pattern, '.'])   // FIND_LIMIT = 10
//
// Its query is `{ directory, pattern }` — nothing else. There is no glob,
// no case flag, no literal-vs-regex switch, and the LIMIT IS THE CONSTANT 10.
// So the agent serves exactly one shape of request: a regex, smart-case (an
// all-lowercase pattern is case-insensitive, one with a capital is not), over
// the whole workspace, wanting at most ten hits. A
// request that asks for anything more goes to `docker exec rg` — not because the
// agent is down, but because sending it there would silently drop the include
// glob the user typed and return a filtered answer as if it were the whole one.
// `Results.Source` and `Results.Reason` record which path ran and why, and the
// handler logs both.
//
// The exec path is therefore the DEFAULT for a real search, and the agent path
// is what serves the cheap ten-hit case without a process spawn. The fallback
// runs the other way too: an agent-eligible request whose agent call fails at
// the transport level is retried through exec and the fallback is logged at
// WARN, the same rule internal/fs uses and for the same reason — a silent
// fallback hides the agent being down behind searches that still work.
package search

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"vessel/apps/hub/internal/fs"
)

// ResultCap bounds one reply.
//
// 500. A search view renders a few hundred rows before it is a wall of text, and
// the cap is a WIRE bound as much as a UI one: `results` is one WebSocket frame,
// and an unbounded match list on a query like `e` over a monorepo is a
// multi-megabyte frame the read limit on the other end would refuse anyway.
// Beyond it `truncated` is true, which is the same honesty `file:tree.truncated`
// exists for — a client that cannot tell a complete answer from a clipped one
// will show the clipped one as complete.
const ResultCap = 500

// AgentFindLimit is the agent endpoint's HARD-CODED result limit, quoted here
// because it is the whole reason a request is or is not agent-eligible. See the
// package comment: `FIND_LIMIT = 10`.
const AgentFindLimit = 10

// previewCap bounds one match's preview line.
//
// A minified bundle is one line of 300 KB, and a search that finds a match in it
// must not put 300 KB on the wire. Truncation is from the END only, so the
// column of a match inside the kept prefix still indexes into what the client
// received; a match beyond it keeps a correct column into a line the client can
// only see the start of, which is the right trade — the column is what
// click-to-open needs and the preview is what the eye needs.
const previewCap = 400

// maxQueryLength caps the pattern. A pathological regex is bounded by ripgrep's
// own engine (it has no backtracking), so this is about frame size, not ReDoS.
const maxQueryLength = 1024

// execBackstopSeconds bounds the in-container half of a search, so a query that
// has become pathological cannot hold a `docker exec` open for as long as the
// hub's own timeout. The same number and the same reasoning as internal/fs's
// tree scan.
const execBackstopSeconds = 45

// Source names a transport. Mirrors internal/fs's constants.
const (
	SourceAuto  = "auto"
	SourceAgent = "agent"
	SourceExec  = "exec"
)

// Request is the contract's `file:search` payload, validated.
type Request struct {
	Query         string
	IncludeGlob   string
	ExcludeGlob   string
	CaseSensitive bool
	Regex         bool
	MaxResults    int
}

// Match is one row of the contract's `file:search:results.results`.
//
// Path is workspace-relative (no leading `/app/`), Line is 1-based as every
// editor counts lines, and Column is a 1-based CHARACTER offset — not the byte
// offset ripgrep reports, because the client that receives this indexes into a
// JavaScript string and Monaco's own columns are character columns. A match
// after a multi-byte character would otherwise open the file with the cursor in
// the wrong place, and only for the users whose code contains non-ASCII.
type Match struct {
	Path    string `json:"path"`
	Line    int    `json:"line"`
	Column  int    `json:"column"`
	Preview string `json:"preview"`
}

// Results is one answered search.
type Results struct {
	Query      string
	Matches    []Match
	Truncated  bool
	DurationMS int64

	// Source is "agent" or "exec" and Reason says why that one ran. Neither is
	// on the wire; the handler logs them, because "which transport served this"
	// is an operational question and not a client's business.
	Source string
	Reason string
}

// ErrEmptyQuery is a search for nothing. Refused rather than answered with every
// line in the workspace.
var ErrEmptyQuery = errors.New("search: query is empty")

// ErrQueryTooLong is a pattern over maxQueryLength.
var ErrQueryTooLong = errors.New("search: query is too long")

// BadPatternError is a regex ripgrep would not compile. It is the user's typo,
// not a failure, so it carries ripgrep's own message — which names the position
// in the pattern and is more useful than anything this package could invent.
type BadPatternError struct{ Detail string }

func (e *BadPatternError) Error() string { return "search: invalid pattern: " + e.Detail }

// Backend is the container transport, implemented by *fs.Service.
//
// An interface so this package's tests — which are about MAPPING and CAPS — run
// without a docker daemon, an agent, or a workspace. The rules worth pinning
// here are "a byte offset becomes a character column", "the 501st match sets
// truncated" and "an excluded directory never appears", and none of them needs
// a container to be true.
type Backend interface {
	Resolve(ctx context.Context, workspaceID string) (fs.Target, error)
	AgentGetJSON(ctx context.Context, target fs.Target, route string, q url.Values, out any) error
	ExecIn(ctx context.Context, target fs.Target, argv ...string) (fs.ExecOutput, error)
}

// Options configures a Service.
type Options struct {
	Backend Backend
	Log     *slog.Logger
	// Source forces a transport. `auto` is the shipped default and picks per
	// request (see the package comment); `agent` and `exec` exist so the two can
	// be measured against each other, exactly as HUB_FS_TREE_SOURCE does.
	Source string
}

// Service answers `file:search`.
type Service struct {
	opt Options
	log *slog.Logger
}

// New builds a Service.
func New(o Options) *Service {
	if o.Source == "" {
		o.Source = SourceAuto
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	return &Service{opt: o, log: o.Log}
}

// Search runs one project-wide search.
func (s *Service) Search(ctx context.Context, workspaceID string, req Request) (*Results, error) {
	if err := validate(&req); err != nil {
		return nil, err
	}
	started := time.Now()

	target, err := s.opt.Backend.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}

	source, reason := s.route(req)
	if source == SourceAgent {
		res, err := s.viaAgent(ctx, target, req)
		if err == nil {
			res.Reason = reason
			res.DurationMS = time.Since(started).Milliseconds()
			return res, nil
		}
		if s.opt.Source == SourceAgent {
			return nil, err
		}
		// FALLBACK, ANNOUNCED — and only for a transport failure. A 4xx is the
		// agent answering and retrying it through docker would produce the same
		// refusal more slowly.
		if !fs.Unreachable(err) {
			return nil, err
		}
		s.log.Warn("agent unreachable; falling back to docker exec",
			"op", "search", "workspace_id", workspaceID, "container_ip", target.IP, "err", err)
		reason = "agent unreachable: " + err.Error()
	}

	res, err := s.viaExec(ctx, target, req)
	if err != nil {
		return nil, err
	}
	res.Reason = reason
	res.DurationMS = time.Since(started).Milliseconds()
	return res, nil
}

// validate normalises the request and refuses the two queries that have no
// answer. Everything else — an unparseable regex, a glob that matches nothing —
// is ripgrep's to judge, and its message is better than ours.
func validate(req *Request) error {
	req.Query = strings.TrimRight(req.Query, "\r\n")
	if strings.TrimSpace(req.Query) == "" {
		return ErrEmptyQuery
	}
	if len(req.Query) > maxQueryLength {
		return ErrQueryTooLong
	}
	if req.MaxResults <= 0 || req.MaxResults > ResultCap {
		req.MaxResults = ResultCap
	}
	return nil
}

// route decides which transport serves this request, and says why.
//
// The agent is eligible only for the ONE request shape it can express: a regex,
// case-insensitive, no globs, at most ten hits. Anything else would reach it as
// a request with the extra fields dropped — a filtered answer returned as an
// unfiltered one, which is the failure mode T069 called the worst shape a wrong
// answer can take.
//
// "Case-insensitive" needs a second check, because the agent's /find is
// SMART-CASE and the exec path is --ignore-case: a pattern with a capital in it
// is matched case-sensitively by the agent, so `Foo` would find `foo` over exec
// and miss it over the agent — the same request, a different answer by
// transport. Any uppercase letter therefore goes to exec. That over-sends
// (ripgrep does not count the `S` of `\S` as a capital), which costs a process
// spawn and never a wrong answer.
func (s *Service) route(req Request) (source, reason string) {
	switch s.opt.Source {
	case SourceAgent:
		return SourceAgent, "forced by HUB_SEARCH_SOURCE=agent"
	case SourceExec:
		return SourceExec, "forced by HUB_SEARCH_SOURCE=exec"
	}
	switch {
	case !req.Regex:
		return SourceExec, "literal search: the agent's /find has no fixed-strings mode"
	case req.CaseSensitive:
		return SourceExec, "case-sensitive: the agent's /find has no case flag"
	case strings.IndexFunc(req.Query, unicode.IsUpper) >= 0:
		return SourceExec, "uppercase in pattern: the agent's /find is smart-case and would match it case-sensitively"
	case req.IncludeGlob != "" || req.ExcludeGlob != "":
		return SourceExec, "globbed: the agent's /find query schema has no glob"
	case req.MaxResults > AgentFindLimit:
		return SourceExec, fmt.Sprintf("maxResults=%d above the agent's hard-coded limit of %d",
			req.MaxResults, AgentFindLimit)
	}
	return SourceAgent, "agent-eligible: plain lowercase regex, no globs, within the limit of 10"
}

// ── The agent transport ──────────────────────────────────────────────────────

// viaAgent runs the search over `GET /find?directory=/app&pattern=…`.
func (s *Service) viaAgent(ctx context.Context, target fs.Target, req Request) (*Results, error) {
	q := url.Values{}
	q.Set("pattern", req.Query)

	var raw []rgMatch
	if err := s.opt.Backend.AgentGetJSON(ctx, target, "/find", q, &raw); err != nil {
		return nil, err
	}
	matches, truncated := MapMatches(raw, req.MaxResults)
	return &Results{Query: req.Query, Matches: matches, Truncated: truncated, Source: SourceAgent}, nil
}

// ── The exec transport ───────────────────────────────────────────────────────

// RipgrepArgv builds the in-container command.
//
// GLOB ORDER IS THE RULE HERE. ripgrep applies globs in order and the LAST one
// to match wins, so the caller's include glob goes first and the workspace
// exclusions go last. The other way round, `--glob '*.ts'` would re-admit
// `node_modules/**/*.ts` and a search for a symbol would return forty thousand
// hits from a dependency — the exact failure the T069 exclusion list exists to
// prevent, and the reason that list is shared rather than re-typed here.
//
// `--json` rather than `--vimgrep`: the JSON stream carries per-match byte
// offsets and a submatch list, so a line with three hits is three results with
// three columns instead of one row a client has to re-scan.
func RipgrepArgv(req Request) []string {
	argv := []string{
		"timeout", strconv.Itoa(execBackstopSeconds),
		"rg", "--json",
		// The workspace's own ripgrep config must not change what the hub
		// answers: a stray .ripgreprc in a template would silently rewrite every
		// user's search.
		"--no-config",
		// Dotfiles are the user's files (.env.example, .github/workflows). The
		// exclusion globs below take .git and the rest back out.
		"--hidden",
		// A file the sandbox user cannot read is not an error worth failing a
		// whole search over; without this its message lands on stderr and looks
		// like one.
		"--no-messages",
	}
	if req.CaseSensitive {
		argv = append(argv, "--case-sensitive")
	} else {
		argv = append(argv, "--ignore-case")
	}
	if !req.Regex {
		// The DEFAULT for a search box. A user typing `foo.bar()` means those
		// characters, not "any character then bar then a group"; regex is the
		// opt-in, which is how every editor's find widget behaves.
		argv = append(argv, "--fixed-strings")
	}
	if req.IncludeGlob != "" {
		argv = append(argv, "--glob", req.IncludeGlob)
	}
	if req.ExcludeGlob != "" {
		argv = append(argv, "--glob", "!"+req.ExcludeGlob)
	}
	for _, name := range ExclusionGlobs() {
		argv = append(argv, "--glob", "!"+name)
	}
	// `-e` so a pattern beginning with `-` is a pattern, and `--` so a path
	// could never be read as a flag. Both are free and both remove a class of
	// bug that only appears for the one user whose search starts with a dash.
	return append(argv, "-e", req.Query, "--", fs.Root)
}

// ExclusionGlobs is the T069 exclusion list as ripgrep glob patterns, sorted so
// the argv is deterministic and two runs are comparable.
func ExclusionGlobs() []string {
	out := make([]string, 0, 40)
	for name := range fs.Excluded {
		out = append(out, name)
	}
	sort.Strings(out)
	// The one wildcard entry, `*/.dev-server.*`. fs keeps it as a prefix because
	// its own matcher is a basename test; here it is a glob because ripgrep's is.
	out = append(out, ".dev-server.*")
	return out
}

// viaExec runs `rg --json` inside the container.
func (s *Service) viaExec(ctx context.Context, target fs.Target, req Request) (*Results, error) {
	out, err := s.opt.Backend.ExecIn(ctx, target, RipgrepArgv(req)...)
	if err != nil {
		return nil, err
	}
	// ripgrep's exit codes: 0 matched, 1 matched nothing, 2 error. `timeout`
	// contributes 124. NOTHING MATCHED IS AN ANSWER, and returning an error for
	// it would put a red banner in front of a user who simply searched for a
	// string that is not there.
	switch out.ExitCode {
	case 0, 1:
	case 124:
		return nil, fmt.Errorf("search: ripgrep timed out after %ds", execBackstopSeconds)
	default:
		detail := firstLine(out.Stderr)
		if strings.Contains(detail, "regex parse error") || strings.Contains(detail, "error parsing") {
			return nil, &BadPatternError{Detail: detail}
		}
		if detail == "" {
			detail = "exit " + strconv.Itoa(out.ExitCode)
		}
		return nil, errors.New("search: ripgrep failed: " + detail)
	}

	raw, err := ParseRipgrepJSON(out.Stdout, req.MaxResults)
	if err != nil {
		return nil, err
	}
	matches, truncated := MapMatches(raw, req.MaxResults)
	return &Results{Query: req.Query, Matches: matches, Truncated: truncated, Source: SourceExec}, nil
}

// ParseRipgrepJSON reads the `--json` event stream.
//
// STOPS EARLY. ripgrep streams one JSON object per line and the caller only ever
// keeps `limit` matches, so parsing the rest of a 200 MB result set is work
// nobody asked for. `limit+1` is deliberate: one match past the cap is what tells
// MapMatches the answer was truncated rather than merely complete at the cap.
//
// A line that will not decode is SKIPPED, not fatal. The stream also carries
// `begin`, `end`, `context` and `summary` events whose shapes differ, and a
// binary file's `lines` arrives as `{"bytes": …}` — none of which is a reason to
// fail a search that found what the user asked for.
func ParseRipgrepJSON(stdout []byte, limit int) ([]rgMatch, error) {
	out := make([]rgMatch, 0, 64)
	for _, line := range strings.Split(string(stdout), "\n") {
		// A CONTAINS PRESCREEN, NOT A PREFIX ONE. `begin`, `end`, `context` and
		// `summary` events are the bulk of the stream and skipping them without
		// a decode is worth doing — but ripgrep does not promise `type` comes
		// first, and any JSON encoder that sorts its keys writes `{"data":…`.
		// A prefix test would then match nothing at all, silently, and a search
		// would answer "no results" for a stream full of them.
		if line == "" || !strings.Contains(line, `"type":"match"`) {
			continue
		}
		var ev struct {
			Type string  `json:"type"`
			Data rgMatch `json:"data"`
		}
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			continue
		}
		if ev.Type != "match" {
			continue
		}
		out = append(out, ev.Data)
		if len(out) > limit {
			break
		}
	}
	return out, nil
}

// ── The shared mapper ────────────────────────────────────────────────────────

// rgText is ripgrep's `{"text": …}` / `{"bytes": …}` union. A path or a line
// that is not valid UTF-8 arrives base64-encoded under `bytes`, and the agent's
// LegacyMatch schema declares only `text` — so on that path the field is simply
// absent and String() returns "".
type rgText struct {
	Text  string `json:"text"`
	Bytes string `json:"bytes"`
}

func (t rgText) String() string {
	if t.Text != "" {
		return t.Text
	}
	if t.Bytes != "" {
		if raw, err := base64.StdEncoding.DecodeString(t.Bytes); err == nil {
			return string(raw)
		}
	}
	return ""
}

// rgSubmatch is one hit within a line. Start and End are BYTE offsets.
type rgSubmatch struct {
	Match rgText `json:"match"`
	Start int    `json:"start"`
	End   int    `json:"end"`
}

// rgMatch is ripgrep's match record and, field for field, the agent's
// LegacyMatch. Exported through MapMatches rather than directly: the shape is
// ripgrep's, and this package's callers should see Match.
type rgMatch struct {
	Path       rgText       `json:"path"`
	Lines      rgText       `json:"lines"`
	LineNumber int          `json:"line_number"`
	Submatches []rgSubmatch `json:"submatches"`
}

// MapMatches turns ripgrep match records into contract results, capped.
//
// ONE RESULT PER SUBMATCH, not per line. A line containing the query three times
// is three things a user can click, at three columns; collapsing them to one row
// would make the second and third invisible and the match count wrong.
//
// The cap counts RESULTS, and the boolean is true when there was at least one
// more. A record whose path is excluded or empty is dropped before the cap is
// consulted, so an excluded hit cannot consume a slot a real one wanted.
func MapMatches(in []rgMatch, limit int) ([]Match, bool) {
	if limit <= 0 || limit > ResultCap {
		limit = ResultCap
	}
	out := make([]Match, 0, minInt(limit, len(in)*2))
	for _, m := range in {
		rel := relativePath(m.Path.String())
		if rel == "" || isExcludedPath(rel) {
			continue
		}
		line := strings.TrimRight(m.Lines.String(), "\r\n")
		preview := truncateRunes(line, previewCap)
		lineNo := m.LineNumber
		if lineNo <= 0 {
			lineNo = 1
		}

		subs := m.Submatches
		if len(subs) == 0 {
			// A record with no submatch list still names a line, and a result
			// at column 1 is more useful than a dropped one.
			subs = []rgSubmatch{{Start: 0}}
		}
		for _, sm := range subs {
			if len(out) >= limit {
				return out, true
			}
			out = append(out, Match{
				Path:    rel,
				Line:    lineNo,
				Column:  columnOf(line, sm.Start),
				Preview: preview,
			})
		}
	}
	return out, false
}

// columnOf converts ripgrep's BYTE offset into a 1-based character column.
//
// This is the whole reason the offset is not passed through. ripgrep counts
// bytes; Monaco, and every other editor a client might hand this to, counts
// UTF-16 code units from 1. For ASCII the two agree, which is why the bug this
// prevents only ever shows up in a file with an accent or an emoji in it — and
// then it shows up as "click the match, land three characters early", reported
// as a search bug rather than an encoding one. Runes, not UTF-16 units: they
// differ only beyond the BMP, and a rune count is the closer of the two.
func columnOf(line string, byteOffset int) int {
	if byteOffset <= 0 {
		return 1
	}
	if byteOffset > len(line) {
		byteOffset = len(line)
	}
	return utf8.RuneCountInString(line[:byteOffset]) + 1
}

// truncateRunes caps a preview without splitting a character in half — a split
// one is an invalid UTF-8 sequence in a JSON string, which is a frame the client
// cannot parse rather than a preview it renders oddly.
func truncateRunes(s string, limit int) string {
	if utf8.RuneCountInString(s) <= limit {
		return s
	}
	n := 0
	for i := range s {
		if n == limit {
			return s[:i]
		}
		n++
	}
	return s
}

// relativePath normalises a match's path to workspace-relative.
//
// The two transports disagree about it: `rg` was given `/app` and prints
// absolute paths, while the agent runs ripgrep with `cwd` set and prints
// relative ones. A client that received both spellings would key its result
// grouping on a path that sometimes starts with `/app/`, and its click-to-open
// would then ask for a file called `/app/src/x.ts` — which internal/fs refuses
// as an absolute path, correctly.
func relativePath(p string) string {
	p = strings.TrimPrefix(p, fs.Root+"/")
	p = strings.TrimPrefix(p, "./")
	if p == fs.Root || p == "." {
		return ""
	}
	return strings.TrimPrefix(p, "/")
}

// isExcludedPath tests EVERY segment against the T069 exclusion list.
//
// Belt and braces on the exec path, where the globs already did it, and the only
// enforcement on the agent path, where the request could not carry them. One
// list, applied to both, so the explorer and the search results hide the same
// things — a user who cannot see `node_modules` in the tree and can search it is
// looking at a bug in whichever half they noticed second.
func isExcludedPath(rel string) bool {
	for _, seg := range strings.Split(rel, "/") {
		if seg != "" && fs.IsExcluded(seg) {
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

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
