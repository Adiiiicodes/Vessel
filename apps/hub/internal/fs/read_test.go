package fs

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// BYTE-EXACTNESS IS THE STANDARD THE READ PATH IS HELD TO.
//
// An editor that reads a file and saves what it read must not change it, so a
// read that loses a byte — a final newline, a leading blank line — corrupts
// every file it touches, silently. These tests pin that for BOTH transports on
// the files that tell the difference (ends in a newline, does not, CRLF, empty,
// leading whitespace, binary).
//
// HISTORY, because the default still reflects it. The previous agent (vendored
// opencode) ended its `/file/content` handler in `.trim()`, and this file used
// to stub that line to justify paying a `docker exec` per read. The current
// harness returns the bytes as they are on disk
// (packages/astra/src/server/vessel-workspace-routes.ts, and its own test
// "returns a text file byte for byte"), so that justification is gone and the
// exec default MAY NOW BE REVISITED. It has not been — these tests do not
// choose a transport, they hold whichever one runs to the same bytes. What the
// agent path still lacks is a revision: its reply carries no mtime.

// fakeDockerScript is a `docker` that runs nothing and answers like the read
// script would: the stat line, then the bytes of a fixture file named after the
// path being read. It is passed as DockerBin, so the real argv assembly, the
// real exit-code handling and the real stat/body split are all exercised.
const fakeDockerScript = `#!/bin/sh
# The read is ` + "`docker exec -u USER CID timeout N sh -c SCRIPT sh ABS LIMIT`" + `,
# so the path is the second-to-last argument.
prev2=""; prev1=""
for a in "$@"; do prev2="$prev1"; prev1="$a"; done
abs="$prev2"
f="$VESSEL_FAKE_ROOT/$(basename "$abs")"
if [ ! -e "$f" ]; then
  echo "stat: cannot statx '$abs': No such file or directory" >&2
  exit 3
fi
size=$(wc -c < "$f" | tr -d ' ')
printf '%s|regular file|2026-09-02 12:00:00.000000000 +0000\n' "$size"
cat "$f"
`

// execServiceWith writes the fixtures and returns a Service whose docker CLI is
// the stub above.
func execServiceWith(t *testing.T, files map[string][]byte) *Service {
	t.Helper()
	root := t.TempDir()
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(root, name), body, 0o644); err != nil {
			t.Fatalf("fixture %s: %v", name, err)
		}
	}
	bin := filepath.Join(t.TempDir(), "docker")
	if err := os.WriteFile(bin, []byte(fakeDockerScript), 0o755); err != nil {
		t.Fatalf("stub docker: %v", err)
	}
	t.Setenv("VESSEL_FAKE_ROOT", root)
	return New(Options{DockerBin: bin, ExecTimeout: 10 * time.Second})
}

func TestReadViaExecIsByteExact(t *testing.T) {
	// The five files that separate a byte-exact read from a convenient one.
	cases := []struct {
		name string
		body []byte
		enc  string
	}{
		{"ends-with-newline.txt", []byte("hello\n"), "utf8"},
		{"no-trailing-newline.txt", []byte("hello"), "utf8"},
		{"crlf.txt", []byte("one\r\ntwo\r\n"), "utf8"},
		{"empty.txt", []byte(""), "utf8"},
		// Leading whitespace and a blank first line: a trimming read loses
		// these too, so the loss is not "one byte at the end" that putting a
		// newline back would undo.
		{"leading-space.txt", []byte("\n\n   indented\n\n"), "utf8"},
		// A NUL in the first 8 KiB is what makes a file binary, by sniffing and
		// not by extension.
		{"blob.bin", []byte{0x00, 0x01, 0x02, 0xff, 0xfe, '\n'}, "base64"},
	}

	fixtures := map[string][]byte{}
	for _, c := range cases {
		fixtures[c.name] = c.body
	}
	s := execServiceWith(t, fixtures)
	target := Target{ContainerID: "cid", IP: "127.0.0.1"}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := s.readViaExec(context.Background(), target, c.name, Root+"/"+c.name)
			if err != nil {
				t.Fatalf("read: %v", err)
			}
			if got.Encoding != c.enc {
				t.Fatalf("encoding = %q, want %q", got.Encoding, c.enc)
			}
			var raw []byte
			if got.Encoding == "base64" {
				raw, err = base64.StdEncoding.DecodeString(got.Content)
				if err != nil {
					t.Fatalf("base64: %v", err)
				}
			} else {
				raw = []byte(got.Content)
			}
			if string(raw) != string(c.body) {
				t.Fatalf("content = %q, want %q", raw, c.body)
			}
			if got.Size != int64(len(c.body)) {
				t.Fatalf("size = %d, want %d", got.Size, len(c.body))
			}
			if got.Revision == 0 {
				t.Fatalf("revision = 0; the exec path carries the mtime")
			}
			if got.Source != SourceExec {
				t.Fatalf("source = %q, want %q", got.Source, SourceExec)
			}
		})
	}
}

func TestReadViaExecMissingFileIsNotFound(t *testing.T) {
	s := execServiceWith(t, nil)
	_, err := s.readViaExec(context.Background(), Target{ContainerID: "cid"}, "gone.txt", Root+"/gone.txt")
	if err != ErrNotFound {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
}

// exactAgent answers `/file/content` the way the current harness does: text as
// it is on disk, binary as base64.
func exactAgent(t *testing.T, files map[string][]byte, binary map[string]bool) (ip string, port int) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Query().Get("path")
		body, ok := files[name]
		if !ok {
			http.NotFound(w, r)
			return
		}
		out := agentContent{Type: "text", Content: string(body)}
		if binary[name] {
			out = agentContent{Type: "binary", Encoding: "base64", Content: base64.StdEncoding.EncodeToString(body)}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(srv.Close)
	host, p, err := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	if err != nil {
		t.Fatalf("split %s: %v", srv.URL, err)
	}
	n, _ := strconv.Atoi(p)
	return host, n
}

// The hub's half of the agent path: whatever the agent sends is what the client
// gets. A "helpful" TrimSpace or newline normalisation in readViaAgent would
// reintroduce, on the hub's side, the exact defect the old agent had.
func TestReadViaAgentPassesTheAgentsBytesThroughUnchanged(t *testing.T) {
	files := map[string][]byte{
		"ends-with-newline.txt":   []byte("hello\n"),
		"no-trailing-newline.txt": []byte("hello"),
		"crlf.txt":                []byte("one\r\ntwo\r\n"),
		"empty.txt":               []byte(""),
		"leading-space.txt":       []byte("\n\n   indented\n\n"),
		"blob.bin":                {0x00, 0x01, 0x02, 0xff, 0xfe, '\n'},
	}
	ip, port := exactAgent(t, files, map[string]bool{"blob.bin": true})
	s := New(Options{AgentPort: port, AgentTimeout: 5 * time.Second})
	target := Target{IP: ip}

	for name, want := range files {
		got, err := s.readViaAgent(context.Background(), target, name)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		raw := []byte(got.Content)
		if got.Encoding == "base64" {
			if raw, err = base64.StdEncoding.DecodeString(got.Content); err != nil {
				t.Fatalf("%s: base64: %v", name, err)
			}
		}
		if string(raw) != string(want) {
			t.Fatalf("%s: content = %q, want %q", name, raw, want)
		}
		if got.Size != int64(len(want)) {
			t.Fatalf("%s: size = %d, want %d", name, got.Size, len(want))
		}
		if got.Source != SourceAgent {
			t.Fatalf("%s: source = %q, want %q", name, got.Source, SourceAgent)
		}
		// The one thing the exec path still does better: the agent reply
		// carries no mtime, so there is nothing to derive a revision from.
		if got.Revision != 0 {
			t.Fatalf("%s: revision = %d; the agent reply carries no mtime to derive one from",
				name, got.Revision)
		}
	}
}
