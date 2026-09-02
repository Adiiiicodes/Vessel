package config

import (
	"strings"
	"testing"
)

// The credentials in this file are shaped like the real ones and are not real.
// They are here to prove the OPPOSITE of what they look like: that no Warning
// ever puts a value in a log line.
const (
	sampleGoogleID     = "1234567890-abcdef.apps.googleusercontent.com"
	sampleGitHubID     = "Iv1.0123456789abcdef"
	sampleGitHubSecret = "ghs_notarealsecretatall000000000000000000"
	sampleResendKey    = "re_notarealkey_000000000000000000"
)

func warningEvents(c *Config) []string {
	var out []string
	for _, w := range c.Warnings() {
		out = append(out, w.Event)
	}
	return out
}

func hasEvent(events []string, want string) bool {
	for _, e := range events {
		if e == want {
			return true
		}
	}
	return false
}

// The configuration that produces NOTHING. A deployment that has deliberately
// turned OAuth and email off is correct, and warning about it would train an
// operator to ignore the log.
func TestNoWarningsForADeploymentThatWantsNothingConfigured(t *testing.T) {
	c := &Config{ResendFromEmail: placeholderFromEmail, FrontendURL: "http://localhost:5173"}
	if got := c.Warnings(); len(got) != 0 {
		t.Errorf("an unconfigured development deployment warned about %+v", got)
	}
}

func TestNoWarningsForAFullyAndCorrectlyConfiguredDeployment(t *testing.T) {
	c := &Config{
		Env:                "production",
		GoogleClientID:     sampleGoogleID,
		GitHubClientID:     sampleGitHubID,
		GitHubClientSecret: sampleGitHubSecret,
		ResendAPIKey:       sampleResendKey,
		ResendFromEmail:    "noreply@vessel.app",
		FrontendURL:        "https://app.vessel.app",
	}
	if got := c.Warnings(); len(got) != 0 {
		t.Errorf("a correct configuration warned about %+v", got)
	}
}

// THE FAILURE THIS EXISTS FOR: the operator supplied a credential and the
// route still answers "not configured". Without the warning the only evidence
// is a 503 that says the exact opposite of what they just did.
func TestHalfAGitHubCredentialIsAWarningAndNamesTheMissingHalf(t *testing.T) {
	cases := []struct {
		name       string
		cfg        Config
		wantNamed  string
		wantAbsent string
	}{
		{"secret missing", Config{GitHubClientID: sampleGitHubID}, "GITHUB_CLIENT_SECRET", "GITHUB_CLIENT_ID"},
		{"id missing", Config{GitHubClientSecret: sampleGitHubSecret}, "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ws := c.cfg.Warnings()
			if len(ws) != 1 || ws[0].Event != "oauth_github_half_configured" {
				t.Fatalf("warnings = %+v, want exactly the half-configured one", ws)
			}
			if !strings.Contains(ws[0].Fix, c.wantNamed) {
				t.Errorf("fix = %q, must name %s", ws[0].Fix, c.wantNamed)
			}
			if strings.Contains(ws[0].Fix, c.wantAbsent) {
				t.Errorf("fix = %q, must not send the operator to %s, which is already set", ws[0].Fix, c.wantAbsent)
			}
		})
	}
}

// A client SECRET pasted into GOOGLE_CLIENT_ID boots, reports Google as
// working, and 401s every genuine sign-in. It is the most expensive of these
// mistakes because the error message blames the user's Google account.
func TestAGoogleClientIDThatIsNotOneIsAWarning(t *testing.T) {
	c := &Config{GoogleClientID: "GOCSPX-thisisaclientsecretnotanid"}
	if !hasEvent(warningEvents(c), "oauth_google_client_id_suspicious") {
		t.Errorf("a client id with no %s suffix did not warn: %+v", googleClientIDSuffix, c.Warnings())
	}
	// And the real shape must be silent, or the warning is noise.
	ok := &Config{GoogleClientID: sampleGoogleID}
	if len(ok.Warnings()) != 0 {
		t.Errorf("a genuine client id warned: %+v", ok.Warnings())
	}
}

// An API key with the default from-address sends nothing, reports nothing, and
// fails inside a goroutine nobody is reading. Boot is the only cheap place to
// catch it.
func TestAnAPIKeyWithThePlaceholderFromAddressIsAWarning(t *testing.T) {
	c := &Config{ResendAPIKey: sampleResendKey, ResendFromEmail: placeholderFromEmail}
	if !hasEvent(warningEvents(c), "mailer_from_is_the_placeholder") {
		t.Errorf("warnings = %+v", c.Warnings())
	}
	// No key, no send, no problem: the stub mailer is the intended
	// development setup and must not nag.
	quiet := &Config{ResendFromEmail: placeholderFromEmail}
	if len(quiet.Warnings()) != 0 {
		t.Errorf("the development default warned: %+v", quiet.Warnings())
	}
}

func TestALocalFrontendURLWarnsOnlyInProduction(t *testing.T) {
	dev := &Config{Env: "development", FrontendURL: "http://localhost:5173"}
	if len(dev.Warnings()) != 0 {
		t.Errorf("localhost warned in development: %+v", dev.Warnings())
	}
	prod := &Config{Env: "production", FrontendURL: "http://localhost:5173"}
	if !hasEvent(warningEvents(prod), "frontend_url_is_local") {
		t.Errorf("warnings = %+v", prod.Warnings())
	}
}

// > [!important] EVERY ONE OF THESE STRINGS IS WRITTEN TO A LOG.
// > A warning that quoted the value it was complaining about would put a
// > client secret or an API key into the log line meant to help an operator
// > fix it — the precise mistake `mailer_stub_active` is careful not to make
// > on the send path.
func TestNoWarningEverQuotesAValue(t *testing.T) {
	c := &Config{
		Env:             "production",
		GoogleClientID:  "GOCSPX-thisisaclientsecretnotanid",
		GitHubClientID:  sampleGitHubID,
		ResendAPIKey:    sampleResendKey,
		ResendFromEmail: placeholderFromEmail,
		FrontendURL:     "http://localhost:5173",
		JWTPrivateKey:   "-----BEGIN PRIVATE KEY-----\nMIIsecret\n-----END PRIVATE KEY-----",
		DatabaseURL:     "postgres://vessel:hunter2@db:5432/vessel",
	}
	ws := c.Warnings()
	if len(ws) != 4 {
		t.Fatalf("want all four warnings at once — an operator fixing a broken deploy should not get them one restart at a time; got %+v", ws)
	}
	values := []string{
		"GOCSPX-thisisaclientsecretnotanid", sampleGitHubID, sampleGitHubSecret,
		sampleResendKey, "MIIsecret", "hunter2",
	}
	for _, w := range ws {
		line := w.Event + " " + w.Reason + " " + w.Effect + " " + w.Fix
		for _, v := range values {
			if strings.Contains(line, v) {
				t.Errorf("warning %q quotes the value %q: %s", w.Event, v, line)
			}
		}
		if w.Fix == "" || w.Effect == "" {
			t.Errorf("warning %q must say what breaks and what to do: %+v", w.Event, w)
		}
	}
}
