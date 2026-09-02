// Command authd is the Vessel authentication service.
//
// It replaces the TypeScript API's `services/auth`, and shares its datastores
// while doing so: the same `users` and `sessions` tables, and the same Redis
// keys, which the TS API's request hot path still reads on every authenticated
// request. docs/specs/auth.md is the contract; it was written before this
// service existed, precisely so the rewrite could not quietly drop a property.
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

	"vessel/apps/auth/internal/config"
	"vessel/apps/auth/internal/health"
	"vessel/apps/auth/internal/httpapi"
	"vessel/apps/auth/internal/mailer"
	"vessel/apps/auth/internal/oauth"
	"vessel/apps/auth/internal/store/pg"
	"vessel/apps/auth/internal/store/rds"
	"vessel/apps/auth/internal/token"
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
	log.Info("starting", "version", version, "addr", cfg.Addr(), "env", cfg.Env)

	if err := run(cfg, log); err != nil {
		log.Error("exited with error", "err", err)
		os.Exit(1)
	}
	log.Info("stopped")
}

func usage() {
	fmt.Fprintf(os.Stderr, `authd — Vessel authentication service

Usage:
  authd [flags]

Flags:
  --help      print this message
  --version   print the version

Configuration is environment-only, and the service REFUSES TO START when a
required variable is missing — reporting all of them at once.

  Required:
    DATABASE_URL        Postgres, shared with the TypeScript API
    REDIS_URL           Redis, shared — see docs/specs/auth.md section 2
    JWT_PRIVATE_KEY     RS256 private key (PEM)
    JWT_PUBLIC_KEY      RS256 public key (PEM), the same one the TS API verifies with

  Optional:
    AUTH_PORT           default 4000
    AUTH_HOST           default 0.0.0.0
    NODE_ENV            default development
    JWT_ISSUER          default vessel
    JWT_ACCESS_EXPIRY   default 1h   (accepts days: 7d, 180d)
    JWT_REFRESH_EXPIRY  default 168h (accepts days: 7d, 180d)
    RESEND_API_KEY      unset = NOTHING IS EMAILED; codes and reset links are logged
    RESEND_FROM_EMAIL   default noreply@vessel.local
    APP_FRONTEND_URL    default http://localhost:5173, the reset link's base
    LOG_LEVEL           default info

Which of those are actually in effect is answered, as booleans and never as
values, by GET /auth/capabilities and GET /health/capabilities:

  {"oauth":{"google":false,"github":false},"email":false,"degraded":[...]}

  Optional, third-party sign-in (unset = that route answers 503):
    GOOGLE_CLIENT_ID       the ID token's audience; Google needs nothing else
    GITHUB_CLIENT_ID       GitHub needs BOTH halves — an id alone stays off
    GITHUB_CLIENT_SECRET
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
	return slog.New(h).With("service", "authd")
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

	checker := &health.Checker{DB: pool, Redis: rdb}

	// A malformed key IS a configuration error and does stop the boot, unlike an
	// unreachable datastore above. There is no useful degraded mode: a service
	// that cannot sign cannot answer a single one of its own endpoints, and the
	// TypeScript API verifies with the matching public key on every request.
	signer, err := token.New(token.Config{
		PrivateKeyPEM: cfg.JWTPrivateKey,
		PublicKeyPEM:  cfg.JWTPublicKey,
		Issuer:        cfg.JWTIssuer,
		AccessTTL:     cfg.AccessTTL,
		RefreshTTL:    cfg.RefreshTTL,
	})
	if err != nil {
		return fmt.Errorf("token signer: %w", err)
	}
	log.Info("token signer ready",
		"issuer", cfg.JWTIssuer,
		"access_ttl", cfg.AccessTTL.String(),
		"refresh_ttl", cfg.RefreshTTL.String())

	// New() announces WHICH mailer it selected, at WARN when that is the
	// log-only one. The failure it guards against is silent — a deployment that
	// sends no mail and reports no error — and boot is the one cheap moment to
	// notice.
	mail := mailer.New(mailer.Config{
		APIKey: cfg.ResendAPIKey,
		From:   cfg.ResendFromEmail,
	}, log)

	handler := &httpapi.Handler{
		Users:       pg.New(pool),
		Cache:       rds.New(rdb),
		Signer:      signer,
		Mailer:      mail,
		Log:         log,
		FrontendURL: cfg.FrontendURL,
		Production:  cfg.IsProduction(),
		OAuth:       oauth.ConfigFrom(cfg),
	}
	authAPI := httpapi.NewRouter(handler, httpapi.NewLimiter(rdb, log), log)

	// ONE line naming everything this deployment cannot do.
	//
	// The individual subsystems already announce themselves — `oauth
	// providers`, `mailer_stub_active` — but they do it from three places in
	// whatever order construction happens to run, and an operator who has just
	// pasted credentials into an env file wants a single line that says whether
	// it worked. It is the same struct GET /auth/capabilities serves, so the
	// log and the endpoint cannot drift.
	caps := handler.Capabilities()
	log.Info("capabilities",
		"oauth_google", caps.OAuth.Google,
		"oauth_github", caps.OAuth.GitHub,
		"email", caps.Email,
		"degraded", caps.Degraded)

	// The configurations that LOAD and then misbehave silently — half a GitHub
	// credential, a from-address on a domain nobody can verify. See
	// config.Warnings for why not one of them refuses the boot.
	for _, w := range cfg.Warnings() {
		log.Warn(w.Event, "reason", w.Reason, "effect", w.Effect, "fix", w.Fix)
	}

	mux := http.NewServeMux()
	// Mounted as a subtree so the auth router owns every /auth/* path — including
	// the ones it does not serve yet, which get its JSON 404 rather than the
	// mux's text one.
	mux.Handle("/auth/", authAPI)
	mux.HandleFunc("GET /health/live", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "version": version})
	})
	// Deliberately distinct from /health/live. Liveness answers "is the process
	// up"; readiness answers "can it serve", which means a real round trip to
	// every datastore. An optimistic readiness probe is worse than none: it takes
	// traffic during a rollout and fails every request it accepts.
	// The operator's copy of GET /auth/capabilities — same struct, same
	// booleans, on the health port's path prefix where a probe or a runbook
	// expects to find it. Deliberately NOT part of readiness: a deployment with
	// no Google credentials is correctly configured for its purpose and must
	// not be taken out of the load balancer for it.
	mux.HandleFunc("GET /health/capabilities", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, handler.Capabilities())
	})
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
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", srv.Addr)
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
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		return srv.Shutdown(shutdownCtx)
	}
}

func requestLogger(log *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(rec, r)
			log.Info("request",
				"method", r.Method,
				"path", r.URL.Path,
				"status", rec.status,
				"duration_ms", time.Since(start).Milliseconds(),
			)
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
