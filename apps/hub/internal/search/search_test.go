package search

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"testing"

	"vessel/apps/hub/internal/fs"
)

// fakeBackend stands in for the container. The rules this package owns —
// mapping, caps, exclusions, which transport runs — are all decidable without
// one, and a test that needed a docker daemon would only run where one is.
type fakeBackend struct {
	agentJSON string
	agentErr  error
	execOut   fs.ExecOutput
	execErr   error

	agentCalls int
	execCalls  int
	lastArgv   []string
}

func (f *fakeBackend) Resolve(context.Context, string) (fs.Target, error) {
	return fs.Target{WorkspaceID: "w1", ContainerID: "c1", IP: "172.31.0.9"}, nil
}

func (f *fakeBackend) AgentGetJSON(_ context.Context, _ fs.Target, _ string, _ url.Values, out any) error {
	f.agentCalls++
	if f.agentErr != nil {
		return f.agentErr
	}
	return json.Unmarshal([]byte(f.agentJSON), out)
}

func (f *fakeBackend) ExecIn(_ context.Context, _ fs.Target, argv ...string) (fs.ExecOutput, error) {
	f.execCalls++
	f.lastArgv = argv
	return f.execOut, f.execErr
}

// rgLine renders one ripgrep `--json` match event.
func rgLine(path, text string, line int, starts ...int) string {
	subs := make([]map[string]any, 0, len(starts))
	for _, s := range starts {
		subs = append(subs, map[string]any{"match": map[string]string{"text": "x"}, "start": s, "end": s + 1})
	}
	b, _ := json.Marshal(map[string]any{
		"type": "match",
		"data": map[string]any{
			"path":            map[string]string{"text": path},
			"lines":           map[string]string{"text": text},
			"line_number":     line,
			"absolute_offset": 0,
			"submatches":      subs,
		},
	})
	return string(b)
}

func TestMapMatchesOneResultPerSubmatch(t *testing.T) {
	// A LINE WITH THREE HITS IS THREE RESULTS. Collapsing them to one row makes
	// the second and third unclickable and the match count wrong.
	raw, err := ParseRipgrepJSON([]byte(rgLine("/app/src/a.ts", "aa bb aa cc aa", 7, 0, 6, 12)), ResultCap)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	got, truncated := MapMatches(raw, ResultCap)
	if truncated {
		t.Fatalf("three results under the cap should not truncate")
	}
	if len(got) != 3 {
		t.Fatalf("want 3 results, got %d (%+v)", len(got), got)
	}
	for _, m := range got {
		if m.Path != "src/a.ts" {
			t.Fatalf("path should be workspace-relative, got %q", m.Path)
		}
		if m.Line != 7 {
			t.Fatalf("want line 7, got %d", m.Line)
		}
		if m.Preview != "aa bb aa cc aa" {
			t.Fatalf("preview %q", m.Preview)
		}
	}
	if cols := []int{got[0].Column, got[1].Column, got[2].Column}; cols[0] != 1 || cols[1] != 7 || cols[2] != 13 {
		t.Fatalf("want 1-based columns 1,7,13; got %v", cols)
	}
}

func TestColumnIsCharactersNotBytes(t *testing.T) {
	// THE BUG THIS PREVENTS only appears in a file with a non-ASCII character
	// in it: ripgrep counts bytes, Monaco counts characters, and a match after
	// an emoji opens three columns early.
	line := "// 🚀 launch here"
	byteOffset := strings.Index(line, "launch")
	raw, _ := ParseRipgrepJSON([]byte(rgLine("/app/x.ts", line, 1, byteOffset)), ResultCap)
	got, _ := MapMatches(raw, ResultCap)
	if len(got) != 1 {
		t.Fatalf("want 1 result, got %d", len(got))
	}
	// "// " is 3 runes, the rocket is 1, the space is 1 → "launch" starts at
	// rune index 5, column 6. The byte offset is 8.
	if got[0].Column != 6 {
		t.Fatalf("want character column 6 (byte offset was %d), got %d", byteOffset, got[0].Column)
	}
}

func TestMapMatchesCapsAndReportsTruncation(t *testing.T) {
	raw := make([]rgMatch, 0, ResultCap+50)
	for i := 0; i < ResultCap+50; i++ {
		raw = append(raw, rgMatch{
			Path:       rgText{Text: "/app/a.ts"},
			Lines:      rgText{Text: "hit"},
			LineNumber: i + 1,
			Submatches: []rgSubmatch{{Start: 0, End: 3}},
		})
	}
	got, truncated := MapMatches(raw, ResultCap)
	if len(got) != ResultCap {
		t.Fatalf("want exactly %d results, got %d", ResultCap, len(got))
	}
	if !truncated {
		t.Fatalf("more matches than the cap must set truncated")
	}

	// Exactly the cap is COMPLETE, not truncated — the off-by-one that would
	// put a "results were clipped" notice on a perfectly whole answer.
	got, truncated = MapMatches(raw[:ResultCap], ResultCap)
	if len(got) != ResultCap || truncated {
		t.Fatalf("exactly the cap: want %d results untruncated, got %d truncated=%v", ResultCap, len(got), truncated)
	}

	// A caller's smaller maxResults is honoured.
	got, truncated = MapMatches(raw, 5)
	if len(got) != 5 || !truncated {
		t.Fatalf("maxResults=5: got %d truncated=%v", len(got), truncated)
	}
}

func TestMapMatchesDropsExcludedPaths(t *testing.T) {
	// The T069 exclusion list, applied at EVERY segment. This is the only
	// enforcement on the agent path, whose request cannot carry a glob.
	in := strings.Join([]string{
		rgLine("/app/node_modules/react/index.js", "next", 1, 0),
		rgLine("/app/.git/COMMIT_EDITMSG", "next", 1, 0),
		rgLine("/app/src/deep/dist/bundle.js", "next", 1, 0),
		rgLine("/app/app/page.tsx", "next", 1, 0),
		// Names that merely CONTAIN an excluded word are not excluded — the
		// list is a basename set, and `node_modules.md` is somebody's notes.
		rgLine("/app/docs/node_modules.md", "next", 1, 0),
	}, "\n")
	raw, _ := ParseRipgrepJSON([]byte(in), ResultCap)
	got, _ := MapMatches(raw, ResultCap)

	want := []string{"app/page.tsx", "docs/node_modules.md"}
	if len(got) != len(want) {
		t.Fatalf("want %v, got %+v", want, got)
	}
	for i, w := range want {
		if got[i].Path != w {
			t.Fatalf("result %d: want %q, got %q", i, w, got[i].Path)
		}
	}
}

func TestPreviewIsTruncatedFromTheEnd(t *testing.T) {
	// A minified bundle is one line of 300 KB and must not become one frame of
	// 300 KB. Truncating from the END keeps every column inside the kept prefix
	// valid.
	long := strings.Repeat("é", 1000) // multi-byte, so a byte-slice would split one
	raw, _ := ParseRipgrepJSON([]byte(rgLine("/app/a.js", long, 1, 0)), ResultCap)
	got, _ := MapMatches(raw, ResultCap)
	if len([]rune(got[0].Preview)) != previewCap {
		t.Fatalf("want a %d-rune preview, got %d", previewCap, len([]rune(got[0].Preview)))
	}
	if !json.Valid(mustJSON(got[0].Preview)) {
		t.Fatalf("a truncated preview must still be valid UTF-8 in JSON")
	}
}

func mustJSON(s string) []byte {
	b, _ := json.Marshal(s)
	return b
}

func TestParseRipgrepJSONSkipsNonMatchEvents(t *testing.T) {
	stream := strings.Join([]string{
		`{"type":"begin","data":{"path":{"text":"/app/a.ts"}}}`,
		rgLine("/app/a.ts", "hello", 3, 0),
		`{"type":"end","data":{"path":{"text":"/app/a.ts"},"stats":{}}}`,
		`not json at all`,
		`{"type":"summary","data":{"elapsed_total":{"secs":0}}}`,
	}, "\n")
	raw, err := ParseRipgrepJSON([]byte(stream), ResultCap)
	if err != nil {
		t.Fatalf("a malformed line must not fail the search: %v", err)
	}
	if len(raw) != 1 {
		t.Fatalf("want 1 match record, got %d", len(raw))
	}
}

func TestRipgrepArgvPutsExclusionsLast(t *testing.T) {
	// GLOB ORDER IS THE RULE: ripgrep's last matching glob wins, so an include
	// of `*.ts` must not be able to re-admit node_modules.
	argv := RipgrepArgv(Request{Query: "next", IncludeGlob: "*.ts", ExcludeGlob: "*.test.ts", Regex: true})
	joined := strings.Join(argv, " ")
	includeAt := strings.Index(joined, "--glob *.ts")
	excludeAt := strings.Index(joined, "--glob !node_modules")
	if includeAt < 0 || excludeAt < 0 {
		t.Fatalf("argv is missing a glob: %v", argv)
	}
	if includeAt > excludeAt {
		t.Fatalf("the workspace exclusions must come AFTER the caller's include glob: %v", argv)
	}
	if !strings.Contains(joined, "--glob !*.test.ts") {
		t.Fatalf("the caller's exclude glob must be negated: %v", argv)
	}
	// `-e` before the pattern, `--` before the path: a query starting with `-`
	// is a query, and /app can never be read as a flag.
	if argv[len(argv)-4] != "-e" || argv[len(argv)-3] != "next" ||
		argv[len(argv)-2] != "--" || argv[len(argv)-1] != fs.Root {
		t.Fatalf("argv must end `-e <pattern> -- /app`: %v", argv[len(argv)-4:])
	}
}

func TestRipgrepArgvFlagsFollowTheRequest(t *testing.T) {
	literal := strings.Join(RipgrepArgv(Request{Query: "a.b(", Regex: false}), " ")
	if !strings.Contains(literal, "--fixed-strings") {
		t.Fatalf("regex:false must be a literal search: %s", literal)
	}
	if !strings.Contains(literal, "--ignore-case") {
		t.Fatalf("caseSensitive:false must ignore case: %s", literal)
	}
	sensitive := strings.Join(RipgrepArgv(Request{Query: "Foo", Regex: true, CaseSensitive: true}), " ")
	if strings.Contains(sensitive, "--fixed-strings") || !strings.Contains(sensitive, "--case-sensitive") {
		t.Fatalf("regex + caseSensitive: %s", sensitive)
	}
}

func TestRouteSendsAnythingTheAgentCannotExpressToExec(t *testing.T) {
	s := New(Options{Backend: &fakeBackend{}})
	cases := []struct {
		name string
		req  Request
		want string
	}{
		{"plain regex within the limit", Request{Regex: true, MaxResults: 10}, SourceAgent},
		{"lowercase regex", Request{Query: "foo\\d+", Regex: true, MaxResults: 10}, SourceAgent},
		// The agent is smart-case and exec is --ignore-case: `Foo` over the agent
		// would miss the `foo` the same request finds over exec.
		{"uppercase in a case-insensitive regex", Request{Query: "Foo", Regex: true, MaxResults: 10}, SourceExec},
		{"literal", Request{Regex: false, MaxResults: 10}, SourceExec},
		{"case sensitive", Request{Regex: true, CaseSensitive: true, MaxResults: 10}, SourceExec},
		{"include glob", Request{Regex: true, IncludeGlob: "*.ts", MaxResults: 10}, SourceExec},
		{"exclude glob", Request{Regex: true, ExcludeGlob: "*.spec.ts", MaxResults: 10}, SourceExec},
		{"over the agent's hard-coded limit of 10", Request{Regex: true, MaxResults: 11}, SourceExec},
	}
	for _, tc := range cases {
		got, reason := s.route(tc.req)
		if got != tc.want {
			t.Fatalf("%s: want %s, got %s (%s)", tc.name, tc.want, got, reason)
		}
		if reason == "" {
			t.Fatalf("%s: a routing decision must say why", tc.name)
		}
	}
}

func TestSearchFallsBackToExecWhenTheAgentIsUnreachable(t *testing.T) {
	// The agent-eligible shape, with the agent refusing the connection. The
	// same rule internal/fs uses: a TRANSPORT failure falls through, and the
	// answer still arrives.
	be := &fakeBackend{
		agentErr: fs.TransportError(errors.New("dial tcp 172.31.0.9:8000: connect: connection refused")),
		execOut:  fs.ExecOutput{Stdout: []byte(rgLine("/app/app/page.tsx", "export default", 4, 0))},
	}
	s := New(Options{Backend: be})
	res, err := s.Search(context.Background(), "w1", Request{Query: "export", Regex: true, MaxResults: 10})
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if be.agentCalls != 1 || be.execCalls != 1 {
		t.Fatalf("want one agent attempt then one exec, got agent=%d exec=%d", be.agentCalls, be.execCalls)
	}
	if res.Source != SourceExec {
		t.Fatalf("want source=exec after the fallback, got %s", res.Source)
	}
	if !strings.Contains(res.Reason, "agent unreachable") {
		t.Fatalf("the fallback must be recorded, got %q", res.Reason)
	}
	if len(res.Matches) != 1 || res.Matches[0].Path != "app/page.tsx" || res.Matches[0].Line != 4 {
		t.Fatalf("unexpected results: %+v", res.Matches)
	}
}

func TestSearchDoesNotFallBackWhenTheAgentAnswers(t *testing.T) {
	// A STATUS IS NOT A FALLBACK. A 4xx is the agent answering, and retrying it
	// through docker would report the same refusal more slowly.
	be := &fakeBackend{agentErr: errors.New("agent /find: 400 Bad Request")}
	s := New(Options{Backend: be})
	if _, err := s.Search(context.Background(), "w1", Request{Query: "x", Regex: true, MaxResults: 5}); err == nil {
		t.Fatalf("want the agent's refusal surfaced, got nil")
	}
	if be.execCalls != 0 {
		t.Fatalf("an answered request must not be retried through exec")
	}
}

func TestSearchViaAgentMapsLegacyMatch(t *testing.T) {
	// The agent's LegacyMatch IS ripgrep's match record, which is why there is
	// one mapper. Its paths are relative rather than absolute.
	be := &fakeBackend{agentJSON: `[{"path":{"text":"app/page.tsx"},"lines":{"text":"  export default function Page() {"},
	  "line_number":11,"absolute_offset":0,
	  "submatches":[{"match":{"text":"export"},"start":2,"end":8}]}]`}
	s := New(Options{Backend: be})
	res, err := s.Search(context.Background(), "w1", Request{Query: "export", Regex: true, MaxResults: 10})
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if res.Source != SourceAgent || be.execCalls != 0 {
		t.Fatalf("want the agent to serve this, got source=%s exec=%d", res.Source, be.execCalls)
	}
	want := Match{Path: "app/page.tsx", Line: 11, Column: 3, Preview: "  export default function Page() {"}
	if len(res.Matches) != 1 || res.Matches[0] != want {
		t.Fatalf("want %+v, got %+v", want, res.Matches)
	}
}

func TestSearchNoMatchesIsAnAnswerNotAnError(t *testing.T) {
	// ripgrep exits 1 when nothing matched. A red banner in front of a user who
	// searched for a string that is not there would be a lie.
	be := &fakeBackend{execOut: fs.ExecOutput{ExitCode: 1}}
	s := New(Options{Backend: be})
	res, err := s.Search(context.Background(), "w1", Request{Query: "zzz", Regex: false})
	if err != nil {
		t.Fatalf("exit 1 must not be an error: %v", err)
	}
	if len(res.Matches) != 0 || res.Truncated {
		t.Fatalf("want an empty untruncated result, got %+v", res)
	}
}

func TestSearchSurfacesABadPattern(t *testing.T) {
	be := &fakeBackend{execOut: fs.ExecOutput{ExitCode: 2,
		Stderr: []byte("regex parse error:\n    a(b\n     ^\nerror: unclosed group")}}
	s := New(Options{Backend: be})
	_, err := s.Search(context.Background(), "w1", Request{Query: "a(b", Regex: true, MaxResults: ResultCap})
	var bad *BadPatternError
	if !errors.As(err, &bad) {
		t.Fatalf("want a BadPatternError carrying ripgrep's own message, got %v", err)
	}
	if !strings.Contains(bad.Detail, "regex parse error") {
		t.Fatalf("the user's typo deserves ripgrep's message: %q", bad.Detail)
	}
}

func TestSearchRefusesAnEmptyQuery(t *testing.T) {
	be := &fakeBackend{}
	s := New(Options{Backend: be})
	for _, q := range []string{"", "   ", "\n"} {
		if _, err := s.Search(context.Background(), "w1", Request{Query: q}); !errors.Is(err, ErrEmptyQuery) {
			t.Fatalf("query %q: want ErrEmptyQuery, got %v", q, err)
		}
	}
	if be.execCalls != 0 || be.agentCalls != 0 {
		t.Fatalf("an empty query must never reach the container")
	}
}

func TestSearchClampsMaxResultsToTheCap(t *testing.T) {
	be := &fakeBackend{execOut: fs.ExecOutput{ExitCode: 1}}
	s := New(Options{Backend: be, Source: SourceExec})
	if _, err := s.Search(context.Background(), "w1", Request{Query: "x", MaxResults: 100000}); err != nil {
		t.Fatalf("search: %v", err)
	}
	// The clamp is observable through routing: a request asking for more than
	// the cap must not be able to ask the container for more than the cap.
	req := Request{Query: "x", MaxResults: 100000}
	if err := validate(&req); err != nil {
		t.Fatalf("validate: %v", err)
	}
	if req.MaxResults != ResultCap {
		t.Fatalf("want maxResults clamped to %d, got %d", ResultCap, req.MaxResults)
	}
}
