// Command hubd is the Vessel realtime hub.
//
// It is the Go replacement for an earlier Socket.io server: the WebSocket
// endpoint every workspace collaborates over. docs/specs/socket-contract.md is
// the wire contract and was written before this service existed, precisely so
// the rewrite could not quietly drop a property of the thing it replaces.
//
// It shares datastores with the TypeScript API and with authd, and reads only:
// `projects` and `team_members` to answer "may this user open this workspace",
// `users` for the display name a presence entry carries, `project_containers`
// for the workspace's lifecycle state, and the same Redis `revoked:*` keys the
// API's request hot path consults. The one table it owns is
// `workspace_sessions` (migrations/0004_hub_sessions.sql).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"vessel/apps/hub/internal/assist"
	"vessel/apps/hub/internal/auth"
	"vessel/apps/hub/internal/bus"
	"vessel/apps/hub/internal/collab"
	"vessel/apps/hub/internal/config"
	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/doc"
	"vessel/apps/hub/internal/engine"
	"vessel/apps/hub/internal/fs"
	"vessel/apps/hub/internal/health"
	"vessel/apps/hub/internal/heartbeat"
	"vessel/apps/hub/internal/hub"
	"vessel/apps/hub/internal/locks"
	"vessel/apps/hub/internal/pty"
	"vessel/apps/hub/internal/search"
	"vessel/apps/hub/internal/store/pg"
	"vessel/apps/hub/internal/vcs"
	"vessel/apps/hub/internal/voice"
	"vessel/apps/hub/internal/ws"
)

// Set at build time: -ldflags "-X main.version=..."
var version = "dev"

func main() {
	showHelp := flag.Bool("help", false, "print usage and exit")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()

	if *showHelp {
		usage()
		return
	}
	if *showVersion {
		fmt.Println(version)
		return
	}

	cfg := config.MustLoad()
	log := newLogger(cfg)
	log.Info("starting",
		"version", version, "addr", cfg.Addr(), "env", cfg.Env, "instance", cfg.InstanceID)

	if err := run(cfg, log); err != nil {
		log.Error("exited with error", "err", err)
		os.Exit(1)
	}
	log.Info("stopped")
}

func usage() {
	fmt.Fprintf(os.Stderr, `hubd — Vessel realtime hub

Usage:
  hubd [flags]

Flags:
  --help      print this message
  --version   print the version

Endpoints:
  GET /ws              WebSocket upgrade. The access token is presented either as
                       ?token=<jwt> or as Sec-WebSocket-Protocol: bearer, <jwt>.
                       An unauthenticated connection is CLOSED WITH 4401.
  GET /health/live     process liveness
  GET /health/ready    a real round trip to Postgres and Redis

Configuration is environment-only, and the service REFUSES TO START when a
required variable is missing — reporting all of them at once.

  Required:
    DATABASE_URL             Postgres, shared with the TypeScript API
    REDIS_URL                Redis, shared — the same revoked:* keys (auth.md 2)
    JWT_PUBLIC_KEY           RS256 public key (PEM). Verify only; the hub never signs.

  Optional:
    HUB_PORT                 default 4100
    HUB_HOST                 default 0.0.0.0
    HUB_INSTANCE_ID          default the hostname
    HUB_SEND_BUFFER          default 256 frames per connection
    HUB_ALLOWED_ORIGINS      comma-separated browser Origins; empty = same-origin
    HUB_API_BASE_URL         default http://localhost:3000 — the API. Heartbeats,
                             workspace lifecycle and the assistant all live here
    HUB_API_INTERNAL_URL     defaults to HUB_API_BASE_URL; override only when the
                             /internal/* surface is behind a different address
    INTERNAL_SHARED_SECRET   the hub's SERVICE credential, shared with the API.
                             Without it, heartbeats, workspace:stop/resume/status
                             and the assistant are all disabled and the service
                             says so, loudly, at boot
    HUB_ENGINE_TIMEOUT       default 5s — a workspace status read or heartbeat
    HUB_ENGINE_WAKE_TIMEOUT  default 30s — a workspace stop or resume
    HUB_RESUME_ON_JOIN       default true — wake a hibernated workspace when
                             somebody opens it, and stream the transitions
    HUB_RESUME_POLL_INTERVAL default 1s
    HUB_RESUME_POLL_BOUND    default 30s — how long a resume is watched for
    HUB_ASSIST_TIMEOUT       default 60s — one whole assistant stream
    HUB_HEARTBEAT_INTERVAL   default 30s
    HUB_SESSION_STALE_AFTER  default 10m
    JWT_ISSUER               default vessel
    JWT_ACCESS_EXPIRY        default 1h — accepts 7d as well as 168h
    HUB_LOCK_TTL             default 10m — how long a file lock survives idle
    HUB_LOCK_SWEEP_INTERVAL  default 1m
    HUB_AGENT_PORT           default 8000 — the agent's port inside the sandbox
    HUB_FS_TREE_SOURCE       auto | agent | exec (default auto = agent)
    HUB_FS_READ_SOURCE       auto | agent | exec (default auto = docker exec;
                             the agent trims whitespace off file content)
    HUB_FS_READ_CONCURRENCY  default 4 — simultaneous file reads per workspace
                             container; 0 or less removes the bound
    HUB_DOCKER_BIN           default docker — file writes shell out to it, so the
                             hub needs /var/run/docker.sock when containerised
    HUB_SANDBOX_USER         default vessel — the uid file writes are made as
                             and the uid a terminal's shell runs as
    HUB_CURSOR_THROTTLE      default 50ms — server-side coalescing window for
                             cursor:update and selection:update, per sender
    HUB_TYPING_TIMEOUT       default 3s — auto typing:update{isTyping:false}
    HUB_LOCK_TOUCH_INTERVAL  default 1m — floor between lock TTL refreshes
                             driven by cursor/typing activity
    HUB_NOTEPAD_DEBOUNCE     default 2s after the last notepad:update
    HUB_TERMINAL_SOURCE      auto | agent | exec (default auto = the agent's
                             /pty routes, falling back to docker exec)
    HUB_TERMINAL_MAX         default 8 terminals per workspace
    HUB_TERMINAL_FLUSH       default 10ms — terminal output coalescing window
    TURN_URL                 TURN relay for voice; unset means public STUN only,
                             which cannot connect two peers behind symmetric NAT
    TURN_USERNAME            TURN long-term credential username
    TURN_CREDENTIAL          TURN long-term credential
    NODE_ENV                 default development
    LOG_LEVEL                default info
`)
}

func newLogger(cfg *config.Config) *slog.Logger {
	level := slog.LevelInfo
	switch cfg.LogLevel {
	case "debug":
		level = slog.LevelDebug
	case "warn":
		level = slog.LevelWarn
	case "error":
		level = slog.LevelError
	}
	// JSON in every environment: these logs are read by the same tooling that
	// reads the TypeScript service's pino output, and a human-friendly format in
	// development is a format the tooling cannot parse in development.
	h := slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level})
	return slog.New(h).With("service", "hubd")
}

func run(cfg *config.Config, log *slog.Logger) error {
	// CONNECTING IS NOT A BOOT REQUIREMENT. A datastore that is briefly
	// unreachable — a rolling Postgres restart, a Redis failover — must not stop
	// the service starting, because a process that refuses to boot cannot report
	// WHY it is unhealthy. It starts, serves /health/live, and tells the truth on
	// /health/ready until the dependency comes back.
	//
	// pgxpool dials lazily, so this only fails on a malformed DSN — which IS a
	// configuration error and does stop the boot.
	pool, err := pgxpool.New(context.Background(), cfg.DatabaseURL)
	if err != nil {
		return fmt.Errorf("postgres pool: %w", err)
	}
	defer pool.Close()

	redisOpts, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return fmt.Errorf("redis url: %w", err)
	}
	rdb := redis.NewClient(redisOpts)
	defer func() { _ = rdb.Close() }()

	// A malformed key IS a configuration error and does stop the boot, unlike an
	// unreachable datastore above. There is no useful degraded mode: every
	// connection this service accepts is authenticated with it.
	verifier, err := auth.New(cfg.JWTPublicKey, cfg.JWTIssuer, rdb)
	if err != nil {
		return fmt.Errorf("token verifier: %w", err)
	}
	log.Info("token verifier ready",
		"issuer", cfg.JWTIssuer, "alg", auth.Algorithm, "access_ttl", cfg.AccessTTL.String())

	store := pg.New(pool)

	bootCtx, bootCancel := context.WithTimeout(context.Background(), 10*time.Second)
	teamsLanded, err := store.ResolveSchema(bootCtx)
	if err != nil {
		// Owner-only is the conservative fallback: it can only ever grant LESS
		// access than the full rule, never more.
		log.Warn("could not resolve optional schema; membership is owner-only until restart",
			"err", err)
	}
	log.Info("workspace access rule resolved",
		"team_members_table", teamsLanded,
		"rule", map[bool]string{true: "owner OR team member", false: "owner only"}[teamsLanded])

	// Boot reconciliation. Rows for THIS instance id belong to a previous
	// process that died without running its disconnect path; rows from any
	// instance older than the staleness window belong to one that is never
	// coming back. Both are deleted before a single connection is accepted, so
	// the table describes reality from the first second.
	mine, stale, err := store.SweepSessions(bootCtx, cfg.InstanceID, cfg.SessionStaleAfter)
	if err != nil {
		log.Warn("session sweep failed; workspace_sessions may hold stale rows", "err", err)
	} else {
		log.Info("session sweep complete",
			"own_rows_deleted", mine, "stale_rows_deleted", stale,
			"stale_after", cfg.SessionStaleAfter.String())
	}
	bootCancel()

	// The lock table, and the seam that releases a connection's locks whenever
	// its session closes. SessionHook wraps the session recorder rather than
	// adding a call to the transport's disconnect path, because Hub.Leave
	// already funnels all three ways of losing a socket — explicit leave,
	// dropped connection, slow-consumer eviction — through CloseSession.
	lockManager := locks.New(pool, cfg.LockTTL)
	sessions := &locks.SessionHook{
		Inner:   &pg.SessionRecorder{Store: store, Instance: cfg.InstanceID},
		Manager: lockManager,
		Log:     log,
	}

	h := hub.New(hub.Options{
		InstanceID: cfg.InstanceID,
		SendBuffer: cfg.SendBuffer,
		Bus:        bus.New(rdb, log),
		Sessions:   sessions,
		Log:        log,
	})
	// The hook broadcasts into the rooms it releases locks from, and the hub
	// needs the hook to exist before it can be built. Assigned here, before the
	// listener starts and therefore before anything can observe the nil.
	sessions.Rooms = h

	// The workspace filesystem. The resolver turns a workspace id into a
	// container (Redis → Postgres → docker inspect) and the service reads and
	// writes it, agent-first for the tree and exec-only for content and writes.
	fs.AgentSecret = cfg.InternalSecret
	resolver := fs.NewResolver(pool, rdb, log)
	resolver.DockerBin = cfg.DockerBin
	resolver.TTL = cfg.ContainerCacheTTL
	files := fs.New(fs.Options{
		Resolver:     resolver,
		Log:          log,
		AgentPort:    cfg.AgentPort,
		AgentTimeout: cfg.AgentTimeout,
		ExecTimeout:  cfg.FSExecTimeout,
		DockerBin:    cfg.DockerBin,
		User:         cfg.SandboxUser,
		TreeSource:   cfg.FSTreeSource,
		ReadSource:   cfg.FSReadSource,
		// The per-workspace read bound. See internal/fs' DefaultReadConcurrency
		// and the T116 numbers it quotes.
		ReadConcurrency: cfg.FSReadConcurrency,
	})
	// Project-wide search (T091). It shares the filesystem service's container
	// resolver, agent client and exec path rather than building its own, so
	// there is one cache, one fallback rule and one place the docker CLI is
	// named.
	searcher := search.New(search.Options{
		Backend: files,
		Log:     log,
		Source:  cfg.SearchSource,
	})
	log.Info("workspace search ready",
		"source", cfg.SearchSource, "result_cap", search.ResultCap,
		"agent_find_limit", search.AgentFindLimit)

	// Source control (T109). It shares the filesystem service's container
	// resolver and exec path for the same reason search does — one cache, one
	// place the docker CLI is named — and it does NOT share the agent client,
	// because it never uses one: the agent's `/vcs` group cannot express the
	// staged/unstaged split, so every git command here goes through
	// `docker exec -u vessel`. internal/vcs's package comment carries the whole
	// argument. The PUSH is forwarded to the API (below), which is where the
	// GitHub credential and the pre-push secret scan live.
	identity := vcs.NewIdentity(pool, log)

	log.Info("workspace filesystem ready",
		"tree_source", cfg.FSTreeSource, "read_source", cfg.FSReadSource,
		"read_concurrency", cfg.FSReadConcurrency,
		"agent_port", cfg.AgentPort, "docker", cfg.DockerBin, "exec_user", cfg.SandboxUser,
		"lock_ttl", lockManager.TTL().String(), "lock_sweep", cfg.LockSweepInterval.String())

	// Collaboration: the cursor/selection coalescer and the typing indicator,
	// wired to the LOCK MANAGER so that activity refreshes the sender's lock —
	// the hook T068 deliberately left unconnected because it needed an edit to
	// the shared dispatch file another agent was in at the time.
	relay := collab.New(collab.Options{
		Rooms:         h,
		Locks:         lockManager,
		Interval:      cfg.CursorThrottle,
		TypingTimeout: cfg.TypingTimeout,
		TouchInterval: cfg.LockTouchInterval,
		Log:           log,
	})
	notes := collab.NewNotepad(collab.NotepadOptions{
		Store:    store,
		Rooms:    h,
		Debounce: cfg.NotepadDebounce,
		Log:      log,
	})
	// The revision authority for open files (T081b). It reads and writes
	// through the SAME filesystem service, so a buffer and a save are one
	// container and one `docker exec` path, not two.
	docs := doc.New(doc.Options{
		Files:         files,
		Debounce:      cfg.DocDebounce,
		TouchInterval: cfg.LockTouchInterval,
		Log:           log,
		// A file rewritten outside the editor (the agent, a terminal) and adopted
		// by its buffer: tell the room the way a save does. The author is nobody
		// in the room, so every client with the file open re-reads it.
		// Revision 0 on purpose: an editor that took the adopted revision before
		// its re-read arrived would stamp old-text keystrokes with it, and the hub
		// would accept them. 0 matches nothing, so they conflict and rebase.
		OnOutsideChange: func(workspaceID, path string, size, _ int64) {
			h.Broadcast(context.Background(), workspaceID, hub.MustFrame(contract.ServerFileWritten, struct {
				Path      string       `json:"path"`
				Size      int64        `json:"size"`
				Revision  int64        `json:"revision"`
				WrittenBy hub.ActorRef `json:"writtenBy"`
			}{Path: path, Size: size, Revision: 0, WrittenBy: hub.ActorRef{Username: "outside the editor"}}), "")
		},
	})
	log.Info("collaboration relay ready",
		"cursor_throttle", cfg.CursorThrottle.String(),
		"typing_timeout", cfg.TypingTimeout.String(),
		"lock_touch_interval", cfg.LockTouchInterval.String(),
		"notepad_debounce", cfg.NotepadDebounce.String(),
		"doc_debounce", cfg.DocDebounce.String())

	// Terminals, over the SAME resolver the filesystem uses: one answer to
	// "which container is this workspace", one cache, one place to fix it.
	terminals := pty.New(pty.Options{
		Resolver:        resolver,
		Rooms:           h,
		Log:             log,
		AgentPort:       cfg.AgentPort,
		AgentTimeout:    cfg.AgentTimeout,
		DockerBin:       cfg.DockerBin,
		User:            cfg.SandboxUser,
		Source:          cfg.TerminalSource,
		MaxPerWorkspace: cfg.TerminalMax,
		FlushInterval:   cfg.TerminalFlush,
		OnFallback: func(reason string) {
			// ONCE, AT WARN, AND SAYING WHAT IT COSTS. A terminal served by
			// `docker exec` works, but it is a process per terminal on the HOST
			// and it needs the docker socket — which is an operational fact
			// about this deployment, not a debug detail.
			log.Warn("TERMINAL FALLBACK ACTIVE: the agent's pty routes are unreachable; "+
				"terminals are being served by `docker exec -it` under a host pty",
				"reason", reason, "docker", cfg.DockerBin, "requires", "/var/run/docker.sock")
		},
	})
	log.Info("workspace terminals ready",
		"source", terminals.Source(), "max_per_workspace", cfg.TerminalMax,
		"flush_interval", cfg.TerminalFlush.String(), "shell_user", cfg.SandboxUser)

	// Voice signalling is built FROM the hub it runs over, not beside it: the
	// voice room is subordinate to the workspace room, so internal/voice reads
	// membership from the same Hub the transport joins rather than keeping a
	// second idea of who is where.
	calls := voice.New(voice.Options{
		Workspaces: h,
		Sender:     h,
		ICE:        voice.Servers(cfg.TURNURL, cfg.TURNUsername, cfg.TURNCredential, log),
		Log:        log,
	})

	// THE INTERNAL API SEAM (T073/T075). Both clients authenticate as a SERVICE
	// with INTERNAL_SHARED_SECRET and name the connected user they are acting
	// for; neither of them touches a container or a model provider directly.
	// One base URL, because the lifecycle routes and the assistant routes are two
	// prefixes on one API.
	lifecycle := engine.New(engine.Options{
		BaseURL:     cfg.APIInternalURL,
		Secret:      cfg.InternalSecret,
		Timeout:     cfg.EngineTimeout,
		WakeTimeout: cfg.EngineWakeTimeout,
		Log:         log,
	})
	assistant := assist.New(assist.Options{
		BaseURL: cfg.APIInternalURL,
		Secret:  cfg.InternalSecret,
		Timeout: cfg.AssistTimeout,
		Log:     log,
	})
	if lifecycle.Configured() {
		log.Info("internal API seam ready",
			"url", cfg.APIInternalURL,
			"auth_header", engine.HeaderInternalToken, "actor_header", engine.HeaderActingUser,
			"status_timeout", cfg.EngineTimeout.String(),
			"wake_timeout", cfg.EngineWakeTimeout.String(),
			"resume_on_join", cfg.ResumeOnJoin,
			"assist_timeout", cfg.AssistTimeout.String())
	} else {
		// ONCE, AT WARN, AND SAYING WHAT IT COSTS — the same shape as the terminal
		// fallback warning. Three features are off and the API's reaper will stop
		// containers that people are typing in, which is not a thing to discover
		// from an ABSENCE of log lines.
		log.Warn("NO INTERNAL_SHARED_SECRET: workspace heartbeats, lifecycle commands "+
			"(workspace:stop/resume/status) and the assistant are ALL DISABLED. "+
			"The API's reaper will stop containers that are being worked in.",
			"expected_from", "infra/compose/env/api.env", "url", cfg.APIInternalURL)
	}

	// The push forwarder. Same secret, same actor header, its own deadline: a
	// push is a scan plus a network round trip to GitHub, where a resume is a
	// container start, and one timeout cannot honestly serve both.
	pusher := vcs.NewPushClient(vcs.PushClientOptions{
		BaseURL: cfg.APIInternalURL,
		Secret:  cfg.InternalSecret,
		Log:     log,
	})
	sourceControl := vcs.New(vcs.Options{Backend: files, Log: log})
	if pusher.Configured() {
		sourceControl = vcs.New(vcs.Options{Backend: files, Pusher: pusher, Log: log})
	} else {
		// SAID ONCE, AT WARN, AND SAYING WHAT IT COSTS. Seven of the eight
		// `vcs:*` events still work — status, diff, staging, commit, branches —
		// because none of them needs a credential. Only the push is off, and it
		// answers `push_unavailable` rather than failing silently.
		log.Warn("NO INTERNAL_SHARED_SECRET: `vcs:push` is DISABLED. "+
			"Status, diff, staging, commits and branches are unaffected — none of "+
			"them leaves the container.",
			"expected_from", "infra/compose/env/api.env", "url", cfg.APIInternalURL)
	}
	log.Info("source control ready",
		"transport", "docker exec (the agent's /vcs cannot split index from worktree)",
		"exec_user", cfg.SandboxUser, "change_cap", vcs.MaxChanges,
		"diff_cap_bytes", vcs.MaxDiffBytes, "push", pusher.Configured())

	beats := heartbeat.New(heartbeat.Driver{
		Engine:   lifecycle,
		Hub:      h,
		Sessions: store,
		Instance: cfg.InstanceID,
		Interval: cfg.HeartbeatInterval,
		Log:      log,
	})

	socket := &ws.Handler{
		Hub:            h,
		Verifier:       verifier,
		Dir:            store,
		Locks:          lockManager,
		Files:          files,
		Search:         searcher,
		Docs:           docs,
		Collab:         relay,
		Notes:          notes,
		Terminals:      terminals,
		VCS:            sourceControl,
		Identity:       identity,
		Log:            log,
		OriginPatterns: cfg.OriginPatterns(),
		Heartbeat:      beats.Beat,
		Voice:          calls,

		ResumeOnJoin:       cfg.ResumeOnJoin,
		ResumePollInterval: cfg.ResumePollInterval,
		ResumePollBound:    cfg.ResumePollBound,
	}
	// NIL RATHER THAN AN UNUSABLE CLIENT when there is no secret. The dispatch
	// answers `not_implemented` for a nil collaborator, which is the honest
	// reply; a configured-but-credential-less client would answer every stop
	// with an internal error and put a 401 in the API's log for each one.
	if lifecycle.Configured() {
		socket.Engine = lifecycle
	}
	if assistant.Configured() {
		socket.Assist = assistant
	}
	if err := socket.Validate(); err != nil {
		return err
	}

	mux := http.NewServeMux()
	mux.Handle("GET /ws", socket)
	mux.HandleFunc("GET /health/live", func(w http.ResponseWriter, r *http.Request) {
		stats := h.Stats()
		writeJSON(w, http.StatusOK, map[string]any{
			"status": "ok", "version": version, "instance": cfg.InstanceID,
			"rooms": stats.Rooms, "connections": stats.Connections,
			// Terminals are the only thing this process holds OUTSIDE itself —
			// a shell in somebody's container — so the count belongs in the
			// liveness answer rather than only in the logs.
			"terminals": terminals.Count(),
			// Assistant streams are the other thing this process holds outside
			// itself: an open HTTP response against the API, against a provider,
			// costing money for as long as it runs.
			"assists": assistant.Count(),
		})
	})
	// Deliberately distinct from /health/live. Liveness answers "is the process
	// up"; readiness answers "can it serve", which for this service means a real
	// round trip to Postgres (membership) and Redis (revocation) — it can accept
	// nothing without both.
	checker := &health.Checker{DB: pool, Redis: rdb}
	mux.HandleFunc("GET /health/ready", func(w http.ResponseWriter, r *http.Request) {
		rep := checker.Check(r.Context())
		status := http.StatusOK
		if !rep.Ready {
			status = http.StatusServiceUnavailable
		}
		writeJSON(w, status, rep)
	})

	srv := &http.Server{
		Addr:              cfg.Addr(),
		Handler:           requestLogger(log)(mux),
		ReadHeaderTimeout: 10 * time.Second,
		// NO ReadTimeout OR WriteTimeout. authd sets both, correctly, for
		// request/response traffic. Setting them here would kill every WebSocket
		// at the deadline regardless of how alive it is: the timeouts apply to
		// the hijacked connection, and a collaboration socket is supposed to last
		// hours. Liveness is the ping in internal/ws instead, which detects a dead
		// peer without punishing a healthy idle one.
		IdleTimeout: 120 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go beats.Run(ctx)
	go (&locks.Sweeper{
		Manager:  lockManager,
		Rooms:    h,
		Interval: cfg.LockSweepInterval,
		Log:      log,
	}).Run(ctx)

	errCh := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", srv.Addr, "send_buffer", cfg.SendBuffer)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		log.Info("shutting down")
		// TERMINALS FIRST, and before the sockets: a pty is a process in somebody
		// else's container, and a hub that exits without killing them leaves a
		// shell per open terminal running in every workspace it was serving.
		terminals.Shutdown()
		// Then the assistant streams, for the same reason and one more: each one
		// is a metered generation, and a hub that exits without aborting them
		// bills for output that has nowhere to be delivered.
		assistant.Shutdown()
		// Then the notepads, while Postgres is still reachable. Anything typed
		// inside the debounce window is in memory and nowhere else; dropping it
		// on a rolling restart is exactly the failure the debounce must not
		// introduce.
		flushCtx, flushCancel := context.WithTimeout(context.Background(), 10*time.Second)
		notes.Flush(flushCtx)
		// And the open documents, which go to a CONTAINER rather than to
		// Postgres and are therefore the one flush that can outlive the
		// database. Same reason: everything typed inside the debounce window is
		// in this process and nowhere else.
		docs.Flush(flushCtx)
		flushCancel()
		log.Info("notepads flushed", "writes_total", notes.Writes())
		log.Info("buffers flushed", "writes_total", docs.Writes(), "still_open", docs.Open())
		// Close the sockets FIRST, with 1001 "going away", then shut the server
		// down. srv.Shutdown does not touch hijacked connections, so without this
		// every browser would see an abrupt TCP reset and reconnect on a backoff
		// it did not need to pay.
		h.Shutdown("hub shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		return srv.Shutdown(shutdownCtx)
	}
}

func requestLogger(log *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// The /ws request lasts as long as the connection, so logging it on
			// completion with a duration would produce one line per hour-long
			// session and nothing at connect time. internal/ws logs the
			// connection lifecycle itself; this wrapper stays out of its way.
			if r.URL.Path == "/ws" {
				next.ServeHTTP(w, r)
				return
			}
			start := time.Now()
			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(rec, r)
			log.Debug("request",
				"method", r.Method, "path", r.URL.Path,
				"status", rec.status, "duration_ms", time.Since(start).Milliseconds())
		})
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
