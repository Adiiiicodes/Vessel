package config

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// env builds a lookup from a map, so no test touches the process environment.
func env(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := m[k]; return v, ok }
}

func complete() map[string]string {
	return map[string]string{
		"DATABASE_URL":    "postgres://u:p@db:5432/vessel",
		"REDIS_URL":       "redis://redis:6379",
		"JWT_PRIVATE_KEY": "-----BEGIN PRIVATE KEY-----",
		"JWT_PUBLIC_KEY":  "-----BEGIN PUBLIC KEY-----",
	}
}

func TestLoadAppliesDefaults(t *testing.T) {
	cfg, err := Load(env(complete()))
	if err != nil {
		t.Fatalf("expected a complete environment to load, got %v", err)
	}
	if cfg.Port != 4000 {
		t.Errorf("Port = %d, want 4000", cfg.Port)
	}
	if cfg.JWTIssuer != "vessel" {
		t.Errorf("JWTIssuer = %q, want %q", cfg.JWTIssuer, "vessel")
	}
	if cfg.AccessTTL != time.Hour {
		t.Errorf("AccessTTL = %v, want 1h", cfg.AccessTTL)
	}
	if cfg.RefreshTTL != 168*time.Hour {
		t.Errorf("RefreshTTL = %v, want 168h", cfg.RefreshTTL)
	}
	if cfg.Addr() != "0.0.0.0:4000" {
		t.Errorf("Addr() = %q", cfg.Addr())
	}
}

// The whole point of the package: a misconfigured deploy learns everything it is
// missing on the FIRST attempt, not one variable per restart.
func TestLoadReportsEveryMissingVariableAtOnce(t *testing.T) {
	_, err := Load(env(map[string]string{}))
	if err == nil {
		t.Fatal("expected an empty environment to fail")
	}
	var me *MissingError
	if !errors.As(err, &me) {
		t.Fatalf("expected a *MissingError, got %T", err)
	}
	want := []string{"DATABASE_URL", "JWT_PRIVATE_KEY", "JWT_PUBLIC_KEY", "REDIS_URL"}
	if len(me.Names) != len(want) {
		t.Fatalf("reported %v, want all of %v", me.Names, want)
	}
	for i, n := range want {
		if me.Names[i] != n {
			t.Errorf("Names[%d] = %q, want %q (sorted)", i, me.Names[i], n)
		}
	}
	for _, n := range want {
		if !strings.Contains(err.Error(), n) {
			t.Errorf("error message omits %q: %s", n, err)
		}
	}
}

// An empty string is not a value. A required variable set to "" is the single
// most common way a deploy is broken, and treating it as present makes the
// service boot and then fail on its first query instead.
func TestEmptyRequiredValueCountsAsMissing(t *testing.T) {
	m := complete()
	m["DATABASE_URL"] = "   "
	_, err := Load(env(m))
	var me *MissingError
	if !errors.As(err, &me) {
		t.Fatalf("expected a *MissingError, got %v", err)
	}
	if len(me.Names) != 1 || me.Names[0] != "DATABASE_URL" {
		t.Errorf("Names = %v, want [DATABASE_URL]", me.Names)
	}
}

func TestOverridesBeatDefaults(t *testing.T) {
	m := complete()
	m["AUTH_PORT"] = "9999"
	m["JWT_ACCESS_EXPIRY"] = "15m"
	m["NODE_ENV"] = "production"
	cfg, err := Load(env(m))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Port != 9999 {
		t.Errorf("Port = %d, want 9999", cfg.Port)
	}
	if cfg.AccessTTL != 15*time.Minute {
		t.Errorf("AccessTTL = %v, want 15m", cfg.AccessTTL)
	}
	if !cfg.IsProduction() {
		t.Error("IsProduction() = false for NODE_ENV=production")
	}
}

// The three OAuth credentials are optional, and "present but blank" is the
// spelling an operator uses to turn a provider off — `.env` in this repository
// literally contains `GOOGLE_CLIENT_ID=`. Blank and whitespace must therefore
// reach internal/oauth as "", or the service would announce a provider it
// cannot serve and answer 401 where it owes a 503.
func TestOAuthCredentialsAreOptionalAndTrimmed(t *testing.T) {
	cfg, err := Load(env(complete()))
	if err != nil {
		t.Fatalf("absent OAuth credentials must not stop the boot: %v", err)
	}
	if cfg.GoogleClientID != "" || cfg.GitHubClientID != "" || cfg.GitHubClientSecret != "" {
		t.Errorf("expected empty credentials, got %+v", cfg)
	}

	m := complete()
	m["GOOGLE_CLIENT_ID"] = "  "
	m["GITHUB_CLIENT_ID"] = "  gh-id  "
	m["GITHUB_CLIENT_SECRET"] = ""
	cfg, err = Load(env(m))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.GoogleClientID != "" {
		t.Errorf("GoogleClientID = %q, want \"\" — whitespace is not a client id", cfg.GoogleClientID)
	}
	if cfg.GitHubClientID != "gh-id" {
		t.Errorf("GitHubClientID = %q, want %q", cfg.GitHubClientID, "gh-id")
	}
	if cfg.GitHubClientSecret != "" {
		t.Errorf("GitHubClientSecret = %q, want empty", cfg.GitHubClientSecret)
	}
}

func TestUnparseableValueIsRejectedNotIgnored(t *testing.T) {
	m := complete()
	m["AUTH_PORT"] = "not-a-number"
	_, err := Load(env(m))
	if err == nil {
		t.Fatal("expected a non-numeric port to fail")
	}
	if !strings.Contains(err.Error(), "AUTH_PORT") {
		t.Errorf("error should name the offending variable: %s", err)
	}
}

func TestMissingIsReportedBeforeInvalid(t *testing.T) {
	// Both kinds of failure at once. Missing wins, because a value that is absent
	// cannot also be wrong, and a list of ten "invalid" values is noise when the
	// real problem is that the env file was never mounted.
	_, err := Load(env(map[string]string{"AUTH_PORT": "nope"}))
	var me *MissingError
	if !errors.As(err, &me) {
		t.Fatalf("expected the missing-variable error to win, got %v", err)
	}
}
