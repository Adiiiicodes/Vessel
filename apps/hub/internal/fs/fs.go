// Package fs reads and writes the files inside a workspace's sandbox container.
//
// TWO WAYS IN, AND THEY ARE NOT INTERCHANGEABLE. The container runs the agent
// (packages/astra) on :8000, which serves `GET /file?directory=/app&path=…`
// (one directory level) and `GET /file/content?directory=/app&path=…`. Docker
// also lets the host run a process inside the container directly. This package
// uses both, and which one serves which operation is a correctness decision, not
// a preference:
//
//   - THE TREE COMES FROM THE AGENT. It is structure — names and types — and the
//     agent answers it over a connection the hub already has, with no docker
//     socket involved.
//
//   - FILE CONTENT COMES FROM `docker exec`, for a reason that no longer holds.
//     The previous agent (vendored opencode) trimmed text in its `/file/content`
//     handler. Measured on a live workspace then: /app/package.json was 972
//     bytes on disk and 971 over the agent — the final newline gone. An editor
//     that reads through that and saves what it read deletes a byte from every
//     file it touches, and does it silently. The current agent returns the bytes
//     as they are on disk (packages/astra/src/server/vessel-workspace-routes.ts),
//     so this decision may be revisited. It has not been: the default is still
//     `exec`, where `stat` + `head -c` returns the bytes that are there, and
//     HUB_FS_READ_SOURCE=agent selects the agent for anyone who wants to
//     measure it first.
//
//   - WRITES ARE `docker exec` ONLY, because the agent has no write endpoint at
//     all: its whole file API is GET (list, content, find). Nothing was chosen
//     here — there is one path.
//
// Either path falls back to the other when its transport is unreachable, and the
// fallback is logged at WARN with the reason. A silent fallback would hide the
// agent being down behind reads that still work, right up until a write needs it.
//
// THE DOCKER DEPENDENCY IS THE CLI, NOT THE SDK. `github.com/docker/docker/client`
// pulls in ~40 modules (containerd, opencontainers, gRPC, logrus) for what this
// package needs, which is "run argv in a container and read stdout". A
// `docker exec` shell-out costs one process per call and keeps go.mod at four
// direct dependencies. Every argument is passed as an ARGV ELEMENT — no path is
// ever interpolated into a shell string — so the choice costs no safety. When the
// hub is containerised it needs /var/run/docker.sock mounted and the docker CLI
// in the image; that is written down in cmd/hubd's usage text as well as here.
package fs

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// Size caps, copied from apps/api/src/services/sandbox/files.service.ts so the
// socket and the REST file API refuse the same files. A file over the cap is a
// typed ErrTooLarge carrying the real size, never a truncated read reported as
// a whole one — which is the failure that turns "open a big file" into "save a
// big file with most of it missing".
const (
	TextContentCap  int64 = 1 << 20 // 1 MiB
	ImageContentCap int64 = 1 << 19 // 512 KiB
)

// DefaultReadConcurrency bounds how many file reads may be inside ONE
// workspace container at the same time.
//
// FOUR, AND THE NUMBER IS THE CONTAINER'S, NOT THE HUB'S. A read is a process
// spawned inside a sandbox that is capped at half a core
// (`CONTAINER_CPU_QUOTA=50000`), so concurrency there does not buy throughput —
// past the cap the twenty-fifth reader is not reading, it is queueing inside
// somebody's container while contending for the CPU that the other twenty-four
// need to finish. T116 measured what that costs: `file:read` p95 6,796 ms at 25
// simultaneous readers of one workspace, against single-digit milliseconds for
// one, with the scaling clean in readers PER WORKSPACE rather than per socket.
// Queueing in the hub instead is the same work in a fairer order, and it is the
// same reasoning — and nearly the same number — as listConcurrently's bound of
// eight on the agent walk: one workspace's file picker is not more important
// than the terminal in the tab next to it.
//
// It is a bound per workspace, never a global one: two workspaces are two
// containers with two half-cores, and making them queue behind each other would
// invent a bottleneck the machine does not have.
const DefaultReadConcurrency = 4

// TreeEntryCap bounds one tree listing. 5000, the API's number: a cloned
// monorepo has more entries than any file picker can render, and the honest
// answer is a truncated tree that says it is truncated.
const TreeEntryCap = 5000

// TreeDepthCap bounds recursion. 12, the API's number, which reaches every real
// source file and stops a symlink cycle from becoming an infinite walk.
const TreeDepthCap = 12

// Excluded is the directory/file exclusion list, copied verbatim in spirit from
// FIND_EXCLUSIONS in apps/api/src/services/sandbox/files.service.ts.
//
// It is a BASENAME set here rather than the API's glob list, because both the
// agent walk and the `find` script match on the name of the entry: the API's
// patterns are all of the form `*/name` and `*/name/*`, which is a basename test
// written for find(1). Keeping one list means the code tab and the socket hide
// the same things — the alternative is a user seeing `node_modules` in one and
// not the other and reporting it as a bug in whichever they saw last.
var Excluded = map[string]bool{
	// Dependency and build trees: regenerable, enormous in entry COUNT, never
	// interesting in an editor.
	"node_modules": true,
	".git":         true,
	".next":        true,
	".next-verify": true,
	"dist":         true,
	"build":        true,
	".cache":       true,
	".turbo":       true,
	".pnpm-store":  true,
	".venv":        true,
	"vendor":       true,
	"coverage":     true,
	".yarn":        true,
	".expo":        true,

	// Platform internals: present in /app for the harness to run, never the
	// user's code and never shown.
	".opencode":                true,
	".astra-engine":            true,
	".astra":                   true,
	"__astra_dehydrate_snap__": true,
	".figma":                   true,
	"AGENTS.md":                true,
	".vessel-template":         true,
	".vessel-layout.json":      true,
	".dev.log":                 true,
	"tsconfig.tsbuildinfo":     true,
}

// excludedPrefixes covers the API's one wildcard entry, `*/.dev-server.*` — the
// dev-server supervisor's scratch files, which have a generated suffix.
var excludedPrefixes = []string{".dev-server."}

// IsExcluded reports whether an entry's BASENAME is hidden from the tree.
func IsExcluded(name string) bool {
	if Excluded[name] {
		return true
	}
	for _, p := range excludedPrefixes {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

// Node is the contract's `FileNode`.
type Node struct {
	Path     string  `json:"path"`
	Name     string  `json:"name"`
	Type     string  `json:"type"` // "file" | "directory"
	Size     *int64  `json:"size,omitempty"`
	Children []*Node `json:"children,omitempty"`
}

// Tree is the contract's `file:tree` payload plus the honesty flag.
type Tree struct {
	Root      string  `json:"root"`
	Nodes     []*Node `json:"nodes"`
	Truncated bool    `json:"truncated"`
	// Source is "agent" or "exec": which path produced this listing. Not part of
	// the contract payload; the handler logs it.
	Source string `json:"-"`
}

// Content is the contract's `file:content` payload.
type Content struct {
	Path     string `json:"path"`
	Content  string `json:"content"`
	Encoding string `json:"encoding"` // "utf8" | "base64"
	Size     int64  `json:"size"`
	MimeType string `json:"mimeType"`
	Revision int64  `json:"revision"`
	Source   string `json:"-"`
}

// Source selects a transport. `auto` applies this package's per-operation
// default (agent for the tree, exec for content); the other two force one.
const (
	SourceAuto  = "auto"
	SourceAgent = "agent"
	SourceExec  = "exec"
)

// Options configures a Service.
type Options struct {
	Resolver *Resolver
	Log      *slog.Logger

	// AgentPort is the agent's HTTP port inside the container. 8000.
	AgentPort int
	// AgentTimeout bounds one agent request.
	AgentTimeout time.Duration
	// ExecTimeout bounds one `docker exec`.
	ExecTimeout time.Duration
	// DockerBin is the docker CLI to shell out to. "docker".
	DockerBin string
	// User is the uid/name to exec as. `vessel` (uid 1100) owns /app, and a
	// write performed as root leaves a file the workspace's own processes cannot
	// modify — which looks like a permissions bug in the user's project.
	User string

	// TreeSource / ReadSource select the transport per operation.
	TreeSource string
	ReadSource string

	// ReadConcurrency bounds simultaneous reads INTO ONE CONTAINER. Zero takes
	// DefaultReadConcurrency; a negative value turns the bound off, which exists
	// so the before/after of T116's measurement can be taken from one binary.
	ReadConcurrency int
}

// Service is the filesystem surface the socket handlers call.
type Service struct {
	opt  Options
	http *http.Client
	log  *slog.Logger

	// readGate bounds concurrent reads per workspace. See DefaultReadConcurrency.
	readGate *gate
}

// New builds a Service, filling in the defaults.
func New(o Options) *Service {
	if o.AgentPort == 0 {
		o.AgentPort = 8000
	}
	if o.AgentTimeout <= 0 {
		o.AgentTimeout = 5 * time.Second
	}
	if o.ExecTimeout <= 0 {
		o.ExecTimeout = 30 * time.Second
	}
	if o.DockerBin == "" {
		o.DockerBin = "docker"
	}
	if o.User == "" {
		o.User = "vessel"
	}
	if o.TreeSource == "" {
		o.TreeSource = SourceAuto
	}
	if o.ReadSource == "" {
		o.ReadSource = SourceAuto
	}
	if o.ReadConcurrency == 0 {
		o.ReadConcurrency = DefaultReadConcurrency
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	return &Service{
		opt:      o,
		log:      o.Log,
		readGate: newGate(o.ReadConcurrency),
		http: &http.Client{
			Timeout: o.AgentTimeout,
			// No keep-alive pooling across workspaces: a container's IP is
			// reused by the next container on the bridge, and a pooled
			// connection to a dead one is a request that hangs until timeout
			// instead of failing fast into the exec fallback.
			Transport: &http.Transport{
				MaxIdleConnsPerHost:   2,
				IdleConnTimeout:       20 * time.Second,
				ResponseHeaderTimeout: o.AgentTimeout,
			},
		},
	}
}

// ListTree walks the workspace and returns the contract's `file:tree` payload.
//
// `rel` is "" for the whole workspace. `depth` is 0 for the cap.
func (s *Service) ListTree(ctx context.Context, workspaceID, rel string, depth int) (*Tree, error) {
	target, err := s.opt.Resolver.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	if depth <= 0 || depth > TreeDepthCap {
		depth = TreeDepthCap
	}

	if s.opt.TreeSource != SourceExec {
		tree, err := s.treeViaAgent(ctx, target, rel, depth)
		if err == nil {
			return tree, nil
		}
		if s.opt.TreeSource == SourceAgent {
			return nil, err
		}
		// FALLBACK, ANNOUNCED. Only for transport failures: a 404 from the agent
		// is an answer, and retrying it through docker would hide a real
		// not-found behind a second lookup.
		if !isUnreachable(err) {
			return nil, err
		}
		s.log.Warn("agent unreachable; falling back to docker exec",
			"op", "tree", "workspace_id", workspaceID, "container_ip", target.IP,
			"agent_port", s.opt.AgentPort, "err", err)
	}
	return s.treeViaExec(ctx, target, rel, depth)
}

// ReadFile returns one file's bytes as the contract's `file:content`.
func (s *Service) ReadFile(ctx context.Context, workspaceID, inputPath string) (*Content, error) {
	rel, abs, err := CleanFilePath(inputPath)
	if err != nil {
		return nil, err
	}
	target, err := s.opt.Resolver.Resolve(ctx, workspaceID)
	if err != nil {
		return nil, err
	}

	// QUEUE HERE RATHER THAN IN THE CONTAINER. Everything below spawns a
	// process inside a sandbox with half a core; DefaultReadConcurrency has the
	// measurement. The gate is taken AFTER the resolve, which is cached and
	// costs nothing, and released the moment the bytes are in hand — it is not
	// held across the reply, the buffer install, or anything else the caller
	// goes on to do.
	release, err := s.readGate.acquire(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	defer release()

	// DEFAULT IS EXEC — see the package comment: the previous agent trimmed, the
	// current one does not, and the default has not been revisited. `auto` here
	// means "exec, and fall back to the agent if docker is unusable", which is
	// the reverse of the tree's default and deliberately so.
	if s.opt.ReadSource == SourceAgent {
		return s.readViaAgent(ctx, target, rel)
	}
	content, err := s.readViaExec(ctx, target, rel, abs)
	if err != nil && s.opt.ReadSource == SourceAuto && isUnreachable(err) {
		s.log.Warn("docker exec unusable; falling back to the agent",
			"op", "read", "workspace_id", workspaceID, "path", rel, "err", err)
		return s.readViaAgent(ctx, target, rel)
	}
	return content, err
}

// isUnreachable reports a TRANSPORT failure — the peer could not be reached at
// all — as opposed to a peer that answered with a refusal.
//
// The distinction is the whole fallback rule: a connection refused means try the
// other path, and a 404 means the file is not there and trying the other path
// would only produce the same answer more slowly.
func isUnreachable(err error) bool {
	if err == nil {
		return false
	}
	var t *transportError
	return errors.As(err, &t)
}

// transportError marks a failure to reach a transport at all.
type transportError struct{ err error }

func (e *transportError) Error() string { return e.err.Error() }
func (e *transportError) Unwrap() error { return e.err }
