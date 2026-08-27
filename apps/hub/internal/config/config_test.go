package config_test

import (
	"strings"
	"testing"
	"time"

	"vessel/apps/hub/internal/config"
)

func env(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) {
		v, ok := m[k]
		return v, ok
	}
}

func minimal() map[string]string {
	return map[string]string{
		"DATABASE_URL":   "postgresql://vessel:vessel@localhost:5432/vessel",
		"REDIS_URL":      "redis://localhost:6379",
		"JWT_PUBLIC_KEY": "-----BEGIN PUBLIC KEY-----\\nAAAA\\n-----END PUBLIC KEY-----",
	}
}

func TestRefusesToBootListingEveryMissingVariable(t *testing.T) {
	t.Parallel()
	_, err := config.Load(env(map[string]string{}))
	if err == nil {
		t.Fatal("loaded with nothing set")
	}
	var missing *config.MissingError
	if !asMissing(err, &missing) {
		t.Fatalf("want a MissingError, got %T: %v", err, err)
	}
	// ALL of them, not the first: one-at-a-time validation turns a misconfigured
	// deploy into a sequence of restarts, each revealing one more variable.
	want := []string{"DATABASE_URL", "JWT_PUBLIC_KEY", "REDIS_URL"}
	if len(missing.Names) != len(want) {
		t.Fatalf("got %v, want %v", missing.Names, want)
	}
	for i, n := range want {
		if missing.Names[i] != n {
			t.Fatalf("got %v, want %v", missing.Names, want)
		}
	}
}

// The hub verifies and never signs, so a private key is not a boot requirement —
// and must not become one by accident.
func TestPrivateKeyIsNotRequired(t *testing.T) {
	t.Parallel()
	if _, err := config.Load(env(minimal())); err != nil {
		t.Fatalf("boot needs a signing key it should not have: %v", err)
	}
}

func TestDefaults(t *testing.T) {
	t.Parallel()
	cfg, err := config.Load(env(minimal()))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.Port != 4100 {
		t.Errorf("port %d, want 4100", cfg.Port)
	}
	if cfg.SendBuffer != 256 {
		t.Errorf("send buffer %d, want 256", cfg.SendBuffer)
	}
	if cfg.HeartbeatInterval != 30*time.Second {
		t.Errorf("heartbeat %v, want 30s", cfg.HeartbeatInterval)
	}
	if cfg.InstanceID == "" {
		t.Error("instance id should default to the hostname, not empty: it is what the boot sweep deletes by")
	}
	// The PEM arrives with literal backslash-n because a compose env_file has no
	// multi-line value syntax. Not un-escaping it produces `no PEM block found`,
	// which reads like a bad key rather than a bad transcription of a good one.
	if strings.Contains(cfg.JWTPublicKey, `\n`) {
		t.Error("literal \\n was not un-escaped in the public key")
	}
	if !strings.Contains(cfg.JWTPublicKey, "\n") {
		t.Error("the public key has no real newlines")
	}
}

// THE REASON THIS LOADER IS NOT authd's. The repo's `.env` carries
// JWT_ACCESS_EXPIRY=7d, written for the TypeScript `ms()` parser, and Go's
// time.ParseDuration has no day unit — authd has to have both values restated in
// docker-compose.yml or it refuses to boot.
func TestDurationsAcceptTheDayUnitTheEnvFileActuallyUses(t *testing.T) {
	t.Parallel()
	m := minimal()
	m["JWT_ACCESS_EXPIRY"] = "7d"
	m["HUB_SESSION_STALE_AFTER"] = "90m"
	cfg, err := config.Load(env(m))
	if err != nil {
		t.Fatalf("7d was rejected: %v", err)
	}
	if cfg.AccessTTL != 7*24*time.Hour {
		t.Fatalf("7d parsed as %v", cfg.AccessTTL)
	}
	if cfg.SessionStaleAfter != 90*time.Minute {
		t.Fatalf("90m parsed as %v", cfg.SessionStaleAfter)
	}

	for _, in := range []string{"180d", "1d", "0.5d", "168h", "30s", "2 days"} {
		if _, err := config.ParseDuration(in); err != nil {
			t.Errorf("%q rejected: %v", in, err)
		}
	}
	for _, in := range []string{"", "d", "seven days", "7 fortnights"} {
		if _, err := config.ParseDuration(in); err == nil {
			t.Errorf("%q was accepted", in)
		}
	}
	if d, _ := config.ParseDuration("0.5d"); d != 12*time.Hour {
		t.Errorf("0.5d parsed as %v", d)
	}
}

func TestInvalidValuesAreReportedTogetherAndNamed(t *testing.T) {
	t.Parallel()
	m := minimal()
	m["HUB_PORT"] = "not-a-port"
	m["JWT_ACCESS_EXPIRY"] = "next tuesday"
	_, err := config.Load(env(m))
	if err == nil {
		t.Fatal("loaded with two invalid values")
	}
	for _, want := range []string{"HUB_PORT", "JWT_ACCESS_EXPIRY"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error does not name %s: %v", want, err)
		}
	}
}

func TestOriginPatterns(t *testing.T) {
	t.Parallel()
	m := minimal()
	m["HUB_ALLOWED_ORIGINS"] = " app.vessel.localhost , localhost:3001 ,, "
	cfg, err := config.Load(env(m))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	got := cfg.OriginPatterns()
	if len(got) != 2 || got[0] != "app.vessel.localhost" || got[1] != "localhost:3001" {
		t.Fatalf("got %q", got)
	}

	// Empty means same-origin only, which is coder/websocket's default and the
	// safe one — an empty SLICE would be a different thing to it than nil.
	cfg2, _ := config.Load(env(minimal()))
	if cfg2.OriginPatterns() != nil {
		t.Fatalf("want nil for an unset allowlist, got %q", cfg2.OriginPatterns())
	}
}

func asMissing(err error, target **config.MissingError) bool {
	m, ok := err.(*config.MissingError)
	if ok {
		*target = m
	}
	return ok
}
