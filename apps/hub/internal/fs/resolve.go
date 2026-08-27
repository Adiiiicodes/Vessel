package fs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

// SandboxNetwork is the docker network every workspace container sits on. The
// hub reaches the agent by the container's address ON THIS NETWORK — 172.31/16 —
// and never by a published host port, because workspace ports are deliberately
// not published (docker inspect shows `"8000/tcp": null`). This is the same
// address the preview proxy forwards to.
const SandboxNetwork = "vessel_sandbox"

// Target is one workspace's container, as this package needs it.
type Target struct {
	WorkspaceID string
	ContainerID string
	// IP is the container's address on SandboxNetwork. Empty when docker could
	// not be asked, which is survivable: the exec path needs only ContainerID.
	IP string
}

// Resolver turns a workspace id into a container.
//
// THREE SOURCES, cheapest first, and each is a fallback for the one before:
//
//  1. THE CACHE. A tree listing plus a read is two resolves within a second of
//     each other, and neither should cost a Redis round trip plus a
//     `docker inspect`.
//  2. REDIS `container:{workspaceId}` — the state the API's container service
//     writes, which is what preview-proxy.server.ts reads for the same purpose.
//     It carries the container id, and it MAY carry `containerIp`; on this
//     deployment it does not (verified live: the key holds
//     `{projectId, status, containerId, …}` with no address), so the address
//     usually still comes from step 3.
//  3. POSTGRES `project_containers`, then `docker inspect` for the address.
//     Postgres is the durable record; Redis is a cache with a TTL and a
//     workspace that has been idle long enough for the key to expire is still a
//     workspace with a running container.
//
// THE CACHE TTL IS SHORT ON PURPOSE. A container that is stopped and resumed
// gets a new address on the bridge, and a stale entry sends every read to
// whatever container took the address next. Thirty seconds is long enough to
// collapse a burst of file operations and short enough that a resume is felt as
// one slow request, not a session of wrong answers.
type Resolver struct {
	Pool      *pgxpool.Pool
	Redis     *redis.Client
	DockerBin string
	TTL       time.Duration
	Log       *slog.Logger

	mu    sync.Mutex
	cache map[string]cacheEntry
}

type cacheEntry struct {
	target Target
	at     time.Time
}

// NewResolver builds a Resolver with working defaults.
func NewResolver(pool *pgxpool.Pool, rdb *redis.Client, log *slog.Logger) *Resolver {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &Resolver{
		Pool:      pool,
		Redis:     rdb,
		DockerBin: "docker",
		TTL:       30 * time.Second,
		Log:       log,
		cache:     map[string]cacheEntry{},
	}
}

// Forget drops a workspace's cached target. Called when an operation against it
// failed in a way that suggests the container moved.
func (r *Resolver) Forget(workspaceID string) {
	r.mu.Lock()
	delete(r.cache, workspaceID)
	r.mu.Unlock()
}

// Resolve finds the workspace's container.
func (r *Resolver) Resolve(ctx context.Context, workspaceID string) (Target, error) {
	ttl := r.TTL
	if ttl <= 0 {
		ttl = 30 * time.Second
	}

	r.mu.Lock()
	if e, ok := r.cache[workspaceID]; ok && time.Since(e.at) < ttl {
		r.mu.Unlock()
		return e.target, nil
	}
	r.mu.Unlock()

	target := Target{WorkspaceID: workspaceID}

	if r.Redis != nil {
		if id, ip, ok := r.fromRedis(ctx, workspaceID); ok {
			target.ContainerID, target.IP = id, ip
		}
	}
	if target.ContainerID == "" && r.Pool != nil {
		id, err := r.fromPostgres(ctx, workspaceID)
		if err != nil {
			return Target{}, err
		}
		target.ContainerID = id
	}
	if target.ContainerID == "" {
		return Target{}, ErrNoContainer
	}
	if target.IP == "" {
		ip, err := r.inspectIP(ctx, target.ContainerID)
		if err != nil {
			// Survivable: exec needs only the container id. Logged rather than
			// returned so a docker hiccup degrades the tree to the exec path
			// instead of failing every file operation.
			r.Log.Warn("could not resolve the container's sandbox address; agent path unavailable",
				"workspace_id", workspaceID, "container_id", short(target.ContainerID), "err", err)
		} else {
			target.IP = ip
		}
	}

	r.mu.Lock()
	r.cache[workspaceID] = cacheEntry{target: target, at: time.Now()}
	r.mu.Unlock()
	return target, nil
}

// containerState is the subset of the API's Redis `container:{id}` value this
// package reads. Unknown fields are ignored: that document belongs to another
// service and gains fields without telling anyone.
type containerState struct {
	Status      string `json:"status"`
	ContainerID string `json:"containerId"`
	ContainerIP string `json:"containerIp"`
}

func (r *Resolver) fromRedis(ctx context.Context, workspaceID string) (id, ip string, ok bool) {
	raw, err := r.Redis.Get(ctx, "container:"+workspaceID).Result()
	if err != nil {
		return "", "", false
	}
	var st containerState
	if json.Unmarshal([]byte(raw), &st) != nil {
		return "", "", false
	}
	if st.Status != "running" || st.ContainerID == "" {
		return "", "", false
	}
	return st.ContainerID, st.ContainerIP, true
}

func (r *Resolver) fromPostgres(ctx context.Context, workspaceID string) (string, error) {
	var id, status string
	err := r.Pool.QueryRow(ctx,
		`SELECT container_id, status FROM project_containers WHERE project_id = $1::uuid`,
		workspaceID).Scan(&id, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNoContainer
	}
	if err != nil {
		return "", err
	}
	if status != "running" {
		// A hibernated workspace is a real workspace with no filesystem to read
		// RIGHT NOW. Reported as its own error so the socket layer can say
		// "resume it" rather than "not found".
		return "", fmt.Errorf("%w (status %q)", ErrNoContainer, status)
	}
	return id, nil
}

// inspectIP asks docker for the container's address on the sandbox network.
//
// The template pulls the named network first and falls back to whichever network
// has an address, so a deployment that renames the network degrades to "the
// container's only address" instead of to nothing.
func (r *Resolver) inspectIP(ctx context.Context, containerID string) (string, error) {
	bin := r.DockerBin
	if bin == "" {
		bin = "docker"
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	const tmpl = `{{with index .NetworkSettings.Networks "` + SandboxNetwork + `"}}{{.IPAddress}}{{else}}` +
		`{{range .NetworkSettings.Networks}}{{if .IPAddress}}{{.IPAddress}}{{end}}{{end}}{{end}}`

	out, err := exec.CommandContext(ctx, bin, "inspect", "-f", tmpl, containerID).Output()
	if err != nil {
		return "", &transportError{err: fmt.Errorf("docker inspect: %w", err)}
	}
	ip := strings.TrimSpace(string(out))
	if ip == "" {
		return "", errors.New("container has no address on any docker network")
	}
	return ip, nil
}

func short(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}
