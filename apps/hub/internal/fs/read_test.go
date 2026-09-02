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

// BYTE-EXACTNESS IS THE WHOLE REASON THE READ PATH COSTS A PROCESS.
//
// The package comment's argument for `docker exec` over the agent's HTTP
// endpoint is one sentence — the agent trims — and until now nothing held it to
// it. These tests pin both halves: what the exec path returns for the five
// files that tell the difference (ends in a newline, does not, CRLF, empty,
// binary), and what the agent path returns for the same bytes. The second is
// not a test of somebody else's server: it is a test of the STANDARD this hub
// refuses to fall below, written against a stub that reproduces the one line of
// the agent's handler that matters (`text.value.trim()`), so that "use the
// HTTP read instead, it is cheaper" stays answered.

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
		// Leading whitespace and a blank first line: the agent's trim eats
		// these too, which is why the difference is not "one byte at the end".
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

// trimmingAgent is the agent's `/file/content` handler reduced to the one line
// this package refuses to depend on.
func trimmingAgent(t *testing.T, files map[string][]byte) (ip string, port int) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, ok := files[r.URL.Query().Get("path")]
		if !ok {
			// The agent answers a missing file with an empty 200, not a 404.
			body = nil
		}
		out := agentContent{Type: "text", Content: strings.TrimSpace(string(body))}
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

func TestReadViaAgentLosesBytes(t *testing.T) {
	files := map[string][]byte{
		"ends-with-newline.txt": []byte("hello\n"),
		"crlf.txt":              []byte("one\r\ntwo\r\n"),
		"leading-space.txt":     []byte("\n\n   indented\n\n"),
	}
	ip, port := trimmingAgent(t, files)
	s := New(Options{AgentPort: port, AgentTimeout: 5 * time.Second})
	target := Target{IP: ip}

	for name, want := range files {
		got, err := s.readViaAgent(context.Background(), target, name)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got.Content == string(want) {
			t.Fatalf("%s: the agent path returned the file's bytes; this test is "+
				"asserting that it does NOT, and the read default may now be revisited", name)
		}
		if got.Revision != 0 {
			t.Fatalf("%s: revision = %d; the agent reply carries no mtime to derive one from",
				name, got.Revision)
		}
	}

	// The loss is not confined to the end of the file, so it cannot be undone by
	// putting a newline back.
	got, err := s.readViaAgent(context.Background(), target, "leading-space.txt")
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if strings.HasPrefix(got.Content, "\n") {
		t.Fatalf("content = %q; leading whitespace survived, which would make the "+
			"difference recoverable", got.Content)
	}
}
