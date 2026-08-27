package config

import (
	"strings"
	"testing"
	"time"
)

func TestParseDurationAcceptsDays(t *testing.T) {
	cases := []struct {
		raw  string
		want time.Duration
	}{
		// The two values the repository's own .env actually carries.
		{"7d", 168 * time.Hour},
		{"180d", 4320 * time.Hour},
		{"1d", 24 * time.Hour},
		{"0d", 0},
		{"0.5d", 12 * time.Hour},
		// Everything time.ParseDuration already understood must still mean the
		// same thing — this parser only adds a unit, it does not replace one.
		{"1h", time.Hour},
		{"168h", 168 * time.Hour},
		{"15m", 15 * time.Minute},
		{"90s", 90 * time.Second},
		{"1h30m", 90 * time.Minute},
	}
	for _, c := range cases {
		got, err := ParseDuration(c.raw)
		if err != nil {
			t.Errorf("ParseDuration(%q) errored: %v", c.raw, err)
			continue
		}
		if got != c.want {
			t.Errorf("ParseDuration(%q) = %v, want %v", c.raw, got, c.want)
		}
	}
}

func TestParseDurationRejectsNonsense(t *testing.T) {
	for _, raw := range []string{"", "d", "seven days", "7 d", "7dd", "7x"} {
		if got, err := ParseDuration(raw); err == nil {
			t.Errorf("ParseDuration(%q) = %v, want an error", raw, got)
		}
	}
}

// The regression this was written for: `go run ./cmd/authd` with the
// repository's own .env used to refuse to start, because 7d is a duration the
// TypeScript `ms()` parser accepts and Go's does not.
func TestLoadAcceptsTheDayUnitsTheSharedEnvFileCarries(t *testing.T) {
	m := complete()
	m["JWT_ACCESS_EXPIRY"] = "7d"
	m["JWT_REFRESH_EXPIRY"] = "180d"

	cfg, err := Load(env(m))
	if err != nil {
		t.Fatalf("expected 7d/180d to load, got %v", err)
	}
	if cfg.AccessTTL != 168*time.Hour {
		t.Errorf("AccessTTL = %v, want 168h (7d)", cfg.AccessTTL)
	}
	if cfg.RefreshTTL != 4320*time.Hour {
		t.Errorf("RefreshTTL = %v, want 4320h (180d)", cfg.RefreshTTL)
	}
}

// A bad duration must still be rejected loudly, and the message must name the
// unit that was added — an operator who wrote `7days` should be told what the
// accepted spellings are.
func TestUnparseableDurationNamesTheVariableAndTheDayUnit(t *testing.T) {
	m := complete()
	m["JWT_ACCESS_EXPIRY"] = "7days"
	_, err := Load(env(m))
	if err == nil {
		t.Fatal("expected 7days to be rejected")
	}
	if !strings.Contains(err.Error(), "JWT_ACCESS_EXPIRY") {
		t.Errorf("error should name the variable: %s", err)
	}
	if !strings.Contains(err.Error(), "7d") {
		t.Errorf("error should show the day spelling it now accepts: %s", err)
	}
}
