// Package config loads and validates the auth service's environment.
//
// It refuses to start on a missing required value, and reports EVERY missing
// value at once rather than the first — mirroring the TypeScript API's
// `check:env`. One-at-a-time validation turns a misconfigured deploy into a
// sequence of restarts, each revealing one more variable; the operator wants the
// whole list on the first attempt.
package config

import (
	"errors"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Config is the auth service's complete environment surface.
//
// Struct tags are the specification:
//
//	env      the variable name
//	default  used when the variable is absent or empty
//	required refuses to boot when absent, with no default
//
// A field with neither `default` nor `required` is genuinely optional.
type Config struct {
	// --- Server ---
	Port int    `env:"AUTH_PORT" default:"4000"`
	Host string `env:"AUTH_HOST" default:"0.0.0.0"`
	Env  string `env:"NODE_ENV" default:"development"`

	// --- Datastores ---
	// Shared with the TypeScript API: the Go service reads and writes the same
	// rows and the same Redis keys (docs/specs/auth.md §2).
	DatabaseURL string `env:"DATABASE_URL" required:"true"`
	RedisURL    string `env:"REDIS_URL" required:"true"`

	// --- Tokens ---
	// RS256. The TS API verifies with the SAME public key, so a mismatch here is
	// not a startup failure — it is every request 401ing at runtime.
	JWTPrivateKey string `env:"JWT_PRIVATE_KEY" required:"true"`
	JWTPublicKey  string `env:"JWT_PUBLIC_KEY" required:"true"`
	JWTIssuer     string `env:"JWT_ISSUER" default:"vessel"`

	// Access-token lifetime. One hour, not the TypeScript service's seven days —
	// see the decision recorded with T052.
	AccessTTL  time.Duration `env:"JWT_ACCESS_EXPIRY" default:"1h"`
	RefreshTTL time.Duration `env:"JWT_REFRESH_EXPIRY" default:"168h"`

	// --- Transactional email ---
	// All optional. With no RESEND_API_KEY the service selects the log-only
	// mailer, which writes the verification code and the reset link to this
	// log instead of sending them — the same fallback `email.util.ts` makes, so
	// a developer can exercise the whole flow without a third-party account.
	ResendAPIKey    string `env:"RESEND_API_KEY"`
	ResendFromEmail string `env:"RESEND_FROM_EMAIL" default:"noreply@vessel.local"`

	// FrontendURL is the base of the password-reset link. The default is the
	// TypeScript API's own default for APP_FRONTEND_URL, because the two
	// services mail links into ONE application and a divergence here would send
	// half the users to a page that does not exist.
	FrontendURL string `env:"APP_FRONTEND_URL" default:"http://localhost:5173"`

	// --- Third-party sign-in ---
	// All three are genuinely optional. A deployment without them boots, logs
	// `oauth providers google=false github=false`, serves everything else, and
	// answers the two OAuth routes with 503 — see internal/oauth.
	//
	// They live here rather than in os.Getenv calls inside internal/oauth so
	// that this struct is the service's WHOLE environment surface: an operator
	// asking "what does authd read" has one place to look, `--help` can list
	// them, and Load trims and reports them like everything else. T057 left
	// them in oauth.ConfigFromEnv because this file was being edited
	// concurrently; this is that debt paid.
	//
	// Google needs only the client id — verifying an ID token uses Google's
	// PUBLIC keys and the client id is the audience they are checked against.
	// GitHub needs both halves, because its code exchange is authenticated
	// with the secret.
	GoogleClientID     string `env:"GOOGLE_CLIENT_ID"`
	GitHubClientID     string `env:"GITHUB_CLIENT_ID"`
	GitHubClientSecret string `env:"GITHUB_CLIENT_SECRET"`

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

	// The PEM keys arrive with LITERAL backslash-n, not newlines.
	//
	// `infra/compose/env/api.env` holds each key on ONE line, because a
	// docker-compose `env_file` has no multi-line value syntax. The TypeScript
	// API un-escapes them on load — `env.JWT_PRIVATE_KEY.replace(/\\n/g, '\n')`
	// in `config/app.config.ts` — and this service reads THE SAME FILE, so it
	// has to do the same thing or it cannot parse the key at all.
	//
	// Getting this wrong does not produce a subtle bug; it produces
	// `private key: no PEM block found` at boot, which reads like a bad key
	// rather than a bad transcription of a good one. A key that already has real
	// newlines passes through untouched, so both spellings work.
	cfg.JWTPrivateKey = unescapeNewlines(cfg.JWTPrivateKey)
	cfg.JWTPublicKey = unescapeNewlines(cfg.JWTPublicKey)

	return cfg, nil
}

// unescapeNewlines turns the two-character sequence `\n` into a newline.
func unescapeNewlines(s string) string { return strings.ReplaceAll(s, `\n`, "\n") }

// MustLoad is Load, but exits the process on failure — the only correct
// behaviour for a service that cannot serve a single request without its
// configuration. Printed to stderr rather than logged, because the logger's own
// level comes from the configuration that just failed to load.
func MustLoad() *Config {
	cfg, err := Load(os.LookupEnv)
	if err != nil {
		fmt.Fprintf(os.Stderr, "auth: refusing to start: %v\n", err)
		os.Exit(1)
	}
	return cfg
}

func assign(f reflect.Value, raw string) error {
	switch f.Interface().(type) {
	case time.Duration:
		// ParseDuration, not time.ParseDuration: the shared .env writes these
		// as `7d` and `180d` for the TypeScript `ms()` parser, and Go has no
		// day unit. See duration.go.
		d, err := ParseDuration(raw)
		if err != nil {
			return errors.New("expected a duration like 15m, 168h or 7d")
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

// Addr is the listen address.
func (c *Config) Addr() string { return fmt.Sprintf("%s:%d", c.Host, c.Port) }

// IsProduction reports whether hardened defaults apply (Secure cookies, etc).
func (c *Config) IsProduction() bool { return c.Env == "production" }
