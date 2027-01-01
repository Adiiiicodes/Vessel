// Package config loads and validates the hub's environment.
//
// Same shape and the same refusal-to-boot rule as apps/auth/internal/config —
// struct tags are the specification, and a missing required value reports EVERY
// missing name at once rather than the first. One-at-a-time validation turns a
// misconfigured deploy into a sequence of restarts, each revealing one more
// variable.
//
// ONE DELIBERATE DIFFERENCE FROM authd: durations here accept a `d` (day) unit.
// The repo's `.env` carries `JWT_ACCESS_EXPIRY=7d` and `JWT_REFRESH_EXPIRY=180d`,
// written for the TypeScript `ms()` parser, and Go's time.ParseDuration has no
// day unit. authd worked around it by restating both values in the compose file
// (see the comment on the `auth` service). That workaround is fine for one
// service and a trap for the next one, which is why this loader parses the
// spelling the file actually contains instead.
package config

import (
	"errors"
	"fmt"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Config is the hub's complete environment surface.
//
// Struct tags are the specification:
//
//	env      the variable name
//	default  used when the variable is absent or empty
//	required refuses to boot when absent, with no default
type Config struct {
	// --- Server ---
	Port int    `env:"HUB_PORT" default:"4100"`
	Host string `env:"HUB_HOST" default:"0.0.0.0"`
	Env  string `env:"NODE_ENV" default:"development"`

	// --- Datastores ---
	// Shared with the TypeScript API and with authd: the hub reads the same
	// `projects`/`users` rows and the same Redis revocation keys.
	DatabaseURL string `env:"DATABASE_URL" required:"true"`
	RedisURL    string `env:"REDIS_URL" required:"true"`

	// --- Tokens ---
	// VERIFY ONLY. The hub never signs anything, so it deliberately does not
	// require JWT_PRIVATE_KEY: a service that cannot mint a token cannot leak
	// the ability to mint one.
	JWTPublicKey string `env:"JWT_PUBLIC_KEY" required:"true"`
	JWTIssuer    string `env:"JWT_ISSUER" default:"vessel"`

	// AccessTTL is not used to mint anything. It bounds how far in the past a
	// revocation epoch can still matter, and is logged at boot so an operator
	// can see which lifetime this process believes in.
	AccessTTL time.Duration `env:"JWT_ACCESS_EXPIRY" default:"1h"`

	// --- Realtime ---
	// Per-connection outbound queue depth, in FRAMES. See internal/hub: a client
	// that lets this fill is disconnected rather than allowed to block its room.
	SendBuffer int `env:"HUB_SEND_BUFFER" default:"256"`

	// Comma-separated Origin patterns a browser may connect from. Empty means
	// same-origin only, which is coder/websocket's default.
	AllowedOrigins string `env:"HUB_ALLOWED_ORIGINS"`

	// --- The API, and the credential the hub calls it with (T073/T075) ---
	// APIBaseURL is the API's origin, and everything the hub asks the API for
	// lives under it: the workspace heartbeat, the lifecycle commands and the
	// assistant. ONE variable rather than three, because they are one service,
	// and a second URL to keep in step drifts on the day somebody moves the API
	// and updates two of them.
	APIBaseURL        string        `env:"HUB_API_BASE_URL" default:"http://localhost:3000"`
	HeartbeatInterval time.Duration `env:"HUB_HEARTBEAT_INTERVAL" default:"30s"`

	// APIInternalURL overrides APIBaseURL for the `/internal/*` surface alone and
	// DEFAULTS TO IT (see the tail of Load). It exists for a deployment that puts
	// the internal routes behind a different address — an Envoy sidecar
	// terminating mTLS, say — and is empty everywhere else.
	APIInternalURL string `env:"HUB_API_INTERNAL_URL"`

	// InternalSecret is the hub's SERVICE credential: the same
	// INTERNAL_SHARED_SECRET the API loads, out of the same
	// infra/compose/env/api.env. It is what replaced T067's borrowed user token.
	//
	// NOT REQUIRED, deliberately. A hub without it still serves collaboration,
	// files, terminals and voice — everything except heartbeats, lifecycle
	// commands and the assistant — and refusing to boot would take those down too
	// over a variable three features need. cmd/hubd names what is disabled, once,
	// at WARN, and those three answer `not_implemented` rather than producing a
	// 401 per keystroke.
	InternalSecret string `env:"INTERNAL_SHARED_SECRET"`

	// EngineTimeout bounds a status read and a heartbeat; EngineWakeTimeout
	// bounds a stop and a resume. Two values because the operations differ by an
	// order of magnitude: a status read is a SELECT and a Redis GET (0.012 s
	// measured through the edge), a resume boots a container (3.07 s).
	EngineTimeout     time.Duration `env:"HUB_ENGINE_TIMEOUT" default:"5s"`
	EngineWakeTimeout time.Duration `env:"HUB_ENGINE_WAKE_TIMEOUT" default:"30s"`

	// ResumeOnJoin wakes a HIBERNATED workspace when somebody opens it. On by
	// default: the alternative is an editor over a container that is not running,
	// where every file read and every terminal fails until the user finds a
	// button. Off is for a deployment that wants waking to be an explicit act.
	ResumeOnJoin bool `env:"HUB_RESUME_ON_JOIN" default:"true"`
	// How often, and for how long, the hub polls a workspace that has not settled
	// after a resume. The API's resume returns with the container already up, so
	// this is a BACKSTOP and normally never ticks.
	ResumePollInterval time.Duration `env:"HUB_RESUME_POLL_INTERVAL" default:"1s"`
	ResumePollBound    time.Duration `env:"HUB_RESUME_POLL_BOUND" default:"30s"`

	// --- Assistant (T075) ---
	// AssistTimeout bounds ONE whole assistant stream. Generous against the ~2 s
	// the three flows measure, because it bounds a WEDGED provider rather than a
	// slow one: frames arrive incrementally, so a client sees progress long
	// before this matters, and cutting a stream that is still producing text is
	// worse than waiting.
	AssistTimeout time.Duration `env:"HUB_ASSIST_TIMEOUT" default:"60s"`

	// --- Sessions ---
	// Rows in workspace_sessions older than this, from ANY instance, are swept
	// at boot: they belong to a hub that died without closing its connections.
	SessionStaleAfter time.Duration `env:"HUB_SESSION_STALE_AFTER" default:"10m"`

	// InstanceID identifies this replica in workspace_sessions.hub_instance and
	// in the Redis fan-out envelope. Defaults to the hostname; override when two
	// replicas share one.
	InstanceID string `env:"HUB_INSTANCE_ID"`

	// --- Voice / WebRTC ---
	// The ICE relay handed to clients on `voice:join`. ALL THREE ARE OPTIONAL and
	// absent by default, which leaves the hub serving public STUN only — exactly
	// what the original design did, and exactly what fails between two peers behind
	// symmetric NAT. A deployment that wants calls to work from a corporate
	// network or a mobile carrier sets all three. See internal/voice/ice.go.
	TURNURL        string `env:"TURN_URL"`
	TURNUsername   string `env:"TURN_USERNAME"`
	TURNCredential string `env:"TURN_CREDENTIAL"`

	// --- File locks (T068) ---
	// How long a lock survives without its holder doing anything. See
	// internal/locks: ten minutes against the earlier sixty, and it is the
	// BACKSTOP — a lock whose holder's connection is gone is stealable at once.
	LockTTL time.Duration `env:"HUB_LOCK_TTL" default:"10m"`
	// How often expired locks are deleted AND ANNOUNCED. The deletion is not the
	// point (expiry is honoured lazily); the `file:unlocked` is, because
	// the original design's Mongo TTL index removed the row with no event and left a
	// padlock on every client's screen.
	LockSweepInterval time.Duration `env:"HUB_LOCK_SWEEP_INTERVAL" default:"1m"`

	// --- Workspace filesystem (T069/T070) ---
	// The agent's HTTP port inside the sandbox container.
	AgentPort    int           `env:"HUB_AGENT_PORT" default:"8000"`
	AgentTimeout time.Duration `env:"HUB_AGENT_TIMEOUT" default:"5s"`
	// Bounds one `docker exec`. Generous, because the container may be mid-build.
	FSExecTimeout time.Duration `env:"HUB_FS_EXEC_TIMEOUT" default:"30s"`
	// The docker CLI the hub shells out to, and the uid it runs as inside the
	// container. `vessel` (1100) owns /app; writing as root leaves files the
	// workspace's own processes cannot modify.
	DockerBin   string `env:"HUB_DOCKER_BIN" default:"docker"`
	SandboxUser string `env:"HUB_SANDBOX_USER" default:"vessel"`
	// `auto`, `agent` or `exec`. `auto` is per-operation: the TREE comes from the
	// agent and file CONTENT comes from `docker exec`, because the agent's
	// /file/content handler trims leading and trailing whitespace off every file
	// it returns (see internal/fs's package comment). Overridable so the two can
	// be measured against each other.
	FSTreeSource string `env:"HUB_FS_TREE_SOURCE" default:"auto"`
	FSReadSource string `env:"HUB_FS_READ_SOURCE" default:"auto"`
	// How many file reads may be inside ONE workspace container at once. A read
	// spawns a process in a sandbox capped at half a core, so concurrency past
	// this point buys no throughput and costs latency to everybody — T116
	// measured `file:read` p95 at 6,796 ms with twenty-five simultaneous
	// readers of one workspace. internal/fs' DefaultReadConcurrency carries the
	// reasoning. Zero or less turns the bound off, which is only ever what you
	// want while measuring it.
	FSReadConcurrency int `env:"HUB_FS_READ_CONCURRENCY" default:"4"`
	// Project-wide search (T091). `auto` routes per request: the agent's
	// `GET /find` serves the one shape it can express — a plain regex,
	// case-insensitive, no globs, at most ten hits, because its handler passes
	// `limit: 10` as a constant — and everything else goes to `docker exec rg`.
	// Forcing `agent` makes the endpoint drop the flags it cannot carry, which
	// is only ever what you want while measuring it.
	SearchSource string `env:"HUB_SEARCH_SOURCE" default:"auto"`
	// How long a resolved container address is reused. Short on purpose: a
	// stopped-and-resumed container takes a new address on the sandbox bridge,
	// and a stale entry sends every read to whatever took the old one.
	ContainerCacheTTL time.Duration `env:"HUB_CONTAINER_CACHE_TTL" default:"30s"`

	// --- Collaboration (T071) ---
	// CursorThrottle is the server-side coalescing window for `cursor:update`
	// and `selection:update`: at most one relayed frame per sender per window,
	// carrying the LATEST position. The frontend emits on every cursor move with
	// no throttle of its own — see internal/collab, which has the measurement.
	CursorThrottle time.Duration `env:"HUB_CURSOR_THROTTLE" default:"50ms"`
	// TypingTimeout is how long "X is typing" survives with nothing to refresh
	// it. The hub owns this clock, not each browser.
	TypingTimeout time.Duration `env:"HUB_TYPING_TIMEOUT" default:"3s"`
	// LockTouchInterval is the minimum gap between two lock-TTL refreshes driven
	// by cursor or typing activity. It only has to beat HUB_LOCK_TTL; the point
	// of the floor is that a 500-frame cursor burst must not be 500 UPDATEs.
	LockTouchInterval time.Duration `env:"HUB_LOCK_TOUCH_INTERVAL" default:"1m"`
	// NotepadDebounce is how long after the LAST notepad update the row is
	// written. The value is authoritative in memory the instant it is accepted;
	// this only delays durability.
	NotepadDebounce time.Duration `env:"HUB_NOTEPAD_DEBOUNCE" default:"2s"`

	// --- Open documents (T081b) ---
	// DocDebounce is how long after the LAST keystroke an open file's buffer is
	// written into the container. The buffer is authoritative the instant a
	// change is applied, so this delays durability and nothing else — but it is
	// shorter than the notepad's 2 s because a dev server, a type-checker and a
	// test runner are all watching the file, and the person typing expects the
	// thing they are building to reload without them pressing Ctrl+S.
	DocDebounce time.Duration `env:"HUB_DOC_DEBOUNCE" default:"750ms"`

	// --- Terminals (T072) ---
	// `auto`, `agent` or `exec`. `auto` opens the pty through the sandbox
	// agent's /pty routes and falls back to `docker exec -it` under a host pty
	// only when the agent cannot be REACHED. `exec` forces the fallback, which
	// is how it is measured.
	TerminalSource string `env:"HUB_TERMINAL_SOURCE" default:"auto"`
	// How many terminals one workspace may hold open. Each is a shell process in
	// the container plus a WebSocket out of the hub.
	TerminalMax int `env:"HUB_TERMINAL_MAX" default:"8"`
	// The output coalescing window per terminal. The FIRST chunk after a quiet
	// period is never delayed, so this costs a keystroke echo nothing; it bounds
	// `yes` and `top`, which would otherwise evict every observer in the room.
	TerminalFlush time.Duration `env:"HUB_TERMINAL_FLUSH" default:"10ms"`

	// --- Logging ---
	LogLevel string `env:"LOG_LEVEL" default:"info"`
}

// MissingError lists every required variable that was absent.
type MissingError struct{ Names []string }

func (e *MissingError) Error() string {
	return fmt.Sprintf(
		"missing required environment variable(s): %s",
		strings.Join(e.Names, ", "),
	)
}

// Load reads the environment into a Config, applying defaults and collecting
// every validation failure before returning.
//
// `lookup` is injected so tests need no process environment; pass os.LookupEnv.
func Load(lookup func(string) (string, bool)) (*Config, error) {
	if lookup == nil {
		lookup = os.LookupEnv
	}
	cfg := &Config{}
	v := reflect.ValueOf(cfg).Elem()
	t := v.Type()

	var missing []string
	var invalid []string

	for i := 0; i < t.NumField(); i++ {
		field := t.Field(i)
		name := field.Tag.Get("env")
		if name == "" {
			continue
		}

		raw, ok := lookup(name)
		raw = strings.TrimSpace(raw)
		if !ok || raw == "" {
			if field.Tag.Get("required") == "true" {
				missing = append(missing, name)
				continue
			}
			raw = field.Tag.Get("default")
			if raw == "" {
				continue
			}
		}

		if err := assign(v.Field(i), raw); err != nil {
			invalid = append(invalid, fmt.Sprintf("%s (%v)", name, err))
		}
	}

	if len(missing) > 0 {
		sort.Strings(missing)
		return nil, &MissingError{Names: missing}
	}
	if len(invalid) > 0 {
		sort.Strings(invalid)
		return nil, fmt.Errorf("invalid environment value(s): %s", strings.Join(invalid, ", "))
	}

	// The PEM key arrives with LITERAL backslash-n, not newlines:
	// `infra/compose/env/api.env` holds it on ONE line because a compose
	// `env_file` has no multi-line value syntax, and the TypeScript API
	// un-escapes it on load. Same file, same treatment, or the key does not
	// parse at all — and `no PEM block found` reads like a bad key rather than a
	// bad transcription of a good one. A key with real newlines passes through.
	cfg.JWTPublicKey = strings.ReplaceAll(cfg.JWTPublicKey, `\n`, "\n")

	// ONE ORIGIN BY DEFAULT. The internal lifecycle and assistant routes are
	// mounted on the SAME API this hub already heartbeats against, so the
	// compose file deliberately sets no second variable — see the comment on the
	// `hub` service. Overriding it is possible and is nobody's default.
	if cfg.APIInternalURL == "" {
		cfg.APIInternalURL = cfg.APIBaseURL
	}

	if cfg.InstanceID == "" {
		host, err := os.Hostname()
		if err != nil || host == "" {
			host = fmt.Sprintf("hubd-%d", os.Getpid())
		}
		cfg.InstanceID = host
	}
	if cfg.SendBuffer < 1 {
		return nil, errors.New("invalid environment value(s): HUB_SEND_BUFFER (must be at least 1)")
	}

	return cfg, nil
}

// MustLoad is Load, but exits the process on failure — the only correct
// behaviour for a service that cannot serve a single connection without its
// configuration. Printed to stderr rather than logged, because the logger's own
// level comes from the configuration that just failed to load.
func MustLoad() *Config {
	cfg, err := Load(os.LookupEnv)
	if err != nil {
		fmt.Fprintf(os.Stderr, "hub: refusing to start: %v\n", err)
		os.Exit(1)
	}
	return cfg
}

func assign(f reflect.Value, raw string) error {
	switch f.Interface().(type) {
	case time.Duration:
		d, err := ParseDuration(raw)
		if err != nil {
			return err
		}
		f.Set(reflect.ValueOf(d))
		return nil
	}

	switch f.Kind() {
	case reflect.String:
		f.SetString(raw)
	case reflect.Int, reflect.Int64:
		n, err := strconv.Atoi(raw)
		if err != nil {
			return errors.New("expected an integer")
		}
		f.SetInt(int64(n))
	case reflect.Bool:
		b, err := strconv.ParseBool(raw)
		if err != nil {
			return errors.New("expected true or false")
		}
		f.SetBool(b)
	default:
		return fmt.Errorf("unsupported field kind %s", f.Kind())
	}
	return nil
}

// dayValue matches the ONE spelling the TypeScript `ms()` parser produces and
// Go's does not: a bare count of days, optionally fractional, optionally spelled
// out. `7d`, `180 days`, `0.5d`.
//
// Nothing more is attempted. `ms()` accepts exactly one value+unit pair, so
// `1d12h` is not a string that appears in any of this repo's env files, and
// silently inventing a meaning for it is how two parsers start disagreeing.
var dayValue = regexp.MustCompile(`^([0-9]*\.?[0-9]+)\s*(d|day|days)$`)

// ParseDuration is time.ParseDuration plus a day unit.
//
// Exported because the day unit is the interoperability rule, not a private
// convenience: anything else in this module that reads a duration out of the
// shared `.env` has to accept the same spellings or the two disagree.
func ParseDuration(raw string) (time.Duration, error) {
	s := strings.TrimSpace(raw)
	if m := dayValue.FindStringSubmatch(strings.ToLower(s)); m != nil {
		days, err := strconv.ParseFloat(m[1], 64)
		if err != nil {
			return 0, errors.New("expected a duration like 30s, 15m, 168h or 7d")
		}
		return time.Duration(days * 24 * float64(time.Hour)), nil
	}
	d, err := time.ParseDuration(s)
	if err != nil {
		return 0, errors.New("expected a duration like 30s, 15m, 168h or 7d")
	}
	return d, nil
}

// Addr is the listen address.
func (c *Config) Addr() string { return fmt.Sprintf("%s:%d", c.Host, c.Port) }

// IsProduction reports whether hardened defaults apply.
func (c *Config) IsProduction() bool { return c.Env == "production" }

// OriginPatterns splits HUB_ALLOWED_ORIGINS for coder/websocket's Accept.
func (c *Config) OriginPatterns() []string {
	if strings.TrimSpace(c.AllowedOrigins) == "" {
		return nil
	}
	parts := strings.Split(c.AllowedOrigins, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}
