package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"vessel/apps/auth/internal/mailer"
	"vessel/apps/auth/internal/oauth"
)

// realMailer stands in for a CONFIGURED mailer — the only thing the report
// asks it is Stub(), and the answer is what separates "email works" from
// "codes are being printed to a log".
type realMailer struct{}

func (realMailer) Send(context.Context, mailer.Message) error { return nil }
func (realMailer) Stub() bool                                 { return false }

// These are the strings an operator will paste into an env file. Not one of
// them may appear in the report, and this test is the thing that will notice
// when somebody adds a "helpful" field.
const (
	fakeGoogleID     = "1234567890-abcdef.apps.googleusercontent.com"
	fakeGitHubID     = "Iv1.0123456789abcdef"
	fakeGitHubSecret = "ghs_notarealsecretatall000000000000000000"
)

func configuredHandler() *Handler {
	return &Handler{
		Mailer: realMailer{},
		OAuth: oauth.Config{
			GoogleClientID:     fakeGoogleID,
			GitHubClientID:     fakeGitHubID,
			GitHubClientSecret: fakeGitHubSecret,
		},
	}
}

// The shape the web app and the operator both read. Written out as literal
// JSON rather than compared struct-to-struct, because the CONTRACT is the
// wire format: a renamed field is a frontend that silently stops drawing a
// button.
func TestCapabilitiesReportTheUnconfiguredDeployment(t *testing.T) {
	h := &Handler{Mailer: &LogMailerStub{}}

	raw, err := json.Marshal(h.Capabilities())
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	const want = `{"oauth":{"google":false,"github":false},"email":false,"degraded":["email","oauth.github","oauth.google"]}`
	if string(raw) != want {
		t.Errorf("capabilities =\n  %s\nwant\n  %s", raw, want)
	}
}

func TestCapabilitiesReportAFullyConfiguredDeployment(t *testing.T) {
	raw, err := json.Marshal(configuredHandler().Capabilities())
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	const want = `{"oauth":{"google":true,"github":true},"email":true,"degraded":[]}`
	if string(raw) != want {
		t.Errorf("capabilities =\n  %s\nwant\n  %s", raw, want)
	}
}

// > [!important] THE ENDPOINT IS UNAUTHENTICATED, SO THIS IS THE TEST THAT
// > MATTERS MOST.
// > Booleans are not secrets; the client id, the secret and the API key are.
// > A report that helpfully echoed "google: 1234…apps.googleusercontent.com"
// > would be a credential endpoint open to the internet.
func TestCapabilitiesNeverCarryACredentialValue(t *testing.T) {
	h := configuredHandler()
	h.FrontendURL = "https://app.example.com"

	raw, err := json.Marshal(h.Capabilities())
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	for _, secret := range []string{fakeGoogleID, fakeGitHubID, fakeGitHubSecret, "apps.googleusercontent.com", "Iv1.", "ghs_"} {
		if strings.Contains(string(raw), secret) {
			t.Errorf("the capability report leaks %q: %s", secret, raw)
		}
	}
}

// A half-configured GitHub — the id supplied, the secret forgotten — reports
// FALSE, because that is what the route will do. A report that said "true"
// because one variable was set would be a frontend drawing a button onto a 503.
func TestCapabilitiesFollowTheRouteNotTheVariable(t *testing.T) {
	h := &Handler{
		Mailer: &LogMailerStub{},
		OAuth:  oauth.Config{GitHubClientID: fakeGitHubID},
	}
	if h.Capabilities().OAuth.GitHub {
		t.Error("GitHub reports configured with no client secret; POST /auth/github would answer 503")
	}
}

// The endpoint answers with NO POSTGRES AND NO REDIS — unconfiguredRouter's
// limiter points at a dead address. The sign-in page asks this question before
// it can ask any other, and a capability report that needs a healthy database
// to say "the database is the only thing that works" is no use to anyone.
func TestCapabilitiesEndpointAnswersWithoutDatastores(t *testing.T) {
	router := unconfiguredRouter(t)

	r := httptest.NewRequest(http.MethodGet, PathCapabilities, nil)
	r.Header.Set("X-Forwarded-For", freshIP())
	w := httptest.NewRecorder()
	router.ServeHTTP(w, r)

	if w.Code != http.StatusOK {
		t.Fatalf("GET %s = %d, want 200: %s", PathCapabilities, w.Code, w.Body.String())
	}
	got := decode[Capabilities](t, w)
	if got.OAuth.Google || got.OAuth.GitHub || got.Email {
		t.Errorf("a deployment with no credentials reported %+v", got)
	}

	// The report and the routes must agree — that is the whole point of
	// publishing it. Asking both in one test is what stops them drifting.
	if w := postJSON(t, router, PathGoogle, `{"idToken":"x"}`); w.Code != http.StatusServiceUnavailable {
		t.Errorf("capabilities say google=false but POST %s = %d, want 503", PathGoogle, w.Code)
	}
	if w := postJSON(t, router, PathGitHub, `{"code":"x"}`); w.Code != http.StatusServiceUnavailable {
		t.Errorf("capabilities say github=false but POST %s = %d, want 503", PathGitHub, w.Code)
	}
}

// LogMailerStub is the report's view of the log-only mailer: Stub() is true,
// which is the whole of what Capabilities asks.
type LogMailerStub struct{}

func (*LogMailerStub) Send(context.Context, mailer.Message) error { return nil }
func (*LogMailerStub) Stub() bool                                 { return true }
