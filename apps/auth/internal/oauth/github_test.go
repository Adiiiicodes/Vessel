package oauth

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"vessel/apps/auth/internal/config"
)

// ghAccount is what the fake GitHub reports for the token it issues.
type ghAccount struct {
	id      int64
	login   string
	name    string
	profile string // the PUBLIC profile email — deliberately not trusted
	emails  []ghEmail
	// emailsStatus overrides the /user/emails response code (403 is what a
	// token without the user:email scope gets).
	emailsStatus int
}

type ghEmail struct {
	Email    string `json:"email"`
	Primary  bool   `json:"primary"`
	Verified bool   `json:"verified"`
}

// fakeGitHub answers the three calls Exchange makes, and records the token
// request body so a test can assert what was actually sent.
type fakeGitHub struct {
	*httptest.Server

	mu          sync.Mutex
	tokenBody   map[string]string
	tokenError  string
	accessToken string
	authHeader  string
	account     ghAccount
}

func newFakeGitHub(t *testing.T, acct ghAccount) *fakeGitHub {
	t.Helper()
	f := &fakeGitHub{accessToken: "gho_testtoken", account: acct}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /login/oauth/access_token", func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]string
		_ = json.Unmarshal(raw, &body)

		f.mu.Lock()
		f.tokenBody = body
		tokenErr := f.tokenError
		f.mu.Unlock()

		w.Header().Set("content-type", "application/json")
		// GitHub answers a REJECTED code with 200 and an error member — the
		// status code alone says nothing.
		if tokenErr != "" {
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error":             tokenErr,
				"error_description": "The code passed is incorrect or expired.",
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"access_token": f.accessToken, "token_type": "bearer", "scope": "user:email",
		})
	})
	mux.HandleFunc("GET /user", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.authHeader = r.Header.Get("Authorization")
		acct := f.account
		f.mu.Unlock()

		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id": acct.id, "login": acct.login, "name": acct.name, "email": acct.profile,
		})
	})
	mux.HandleFunc("GET /user/emails", func(w http.ResponseWriter, _ *http.Request) {
		f.mu.Lock()
		acct := f.account
		f.mu.Unlock()

		if acct.emailsStatus != 0 && acct.emailsStatus != http.StatusOK {
			w.WriteHeader(acct.emailsStatus)
			return
		}
		w.Header().Set("content-type", "application/json")
		if acct.emails == nil {
			acct.emails = []ghEmail{}
		}
		_ = json.NewEncoder(w).Encode(acct.emails)
	})

	f.Server = httptest.NewServer(mux)
	t.Cleanup(f.Close)
	return f
}

func (f *fakeGitHub) client() *GitHub {
	return NewGitHub("Iv1.testclient", "testsecret",
		WithGitHubEndpoints(f.URL+"/login/oauth/access_token", f.URL))
}

func (f *fakeGitHub) sentTokenBody() map[string]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.tokenBody
}

// ── Exchange ─────────────────────────────────────────────────────────────────

func TestGitHubExchangePicksThePrimaryVerifiedEmail(t *testing.T) {
	f := newFakeGitHub(t, ghAccount{
		id: 4210, login: "sam", name: "Sam Rivers",
		emails: []ghEmail{
			{Email: "old@example.com", Primary: false, Verified: true},
			{Email: "sam@example.com", Primary: true, Verified: true},
			{Email: "spam@example.com", Primary: false, Verified: false},
		},
	})

	id, err := f.client().Exchange(context.Background(), "code-123", "")
	if err != nil {
		t.Fatalf("Exchange: %v", err)
	}
	if id.Email != "sam@example.com" {
		t.Errorf("Email = %q, want the PRIMARY verified address", id.Email)
	}
	// The numeric id, not the login: a login can be renamed and then claimed by
	// somebody else, and storing it as provider_id would let the next holder of
	// the name sign in as the previous one.
	if id.ID != "4210" {
		t.Errorf("ID = %q, want the numeric account id 4210", id.ID)
	}
	if id.Name != "Sam Rivers" {
		t.Errorf("Name = %q", id.Name)
	}
}

func TestGitHubExchangeFallsBackToAnyVerifiedEmail(t *testing.T) {
	f := newFakeGitHub(t, ghAccount{
		id: 7, login: "sam",
		emails: []ghEmail{
			{Email: "primary-but-unverified@example.com", Primary: true, Verified: false},
			{Email: "verified@example.com", Primary: false, Verified: true},
		},
	})

	id, err := f.client().Exchange(context.Background(), "code-123", "")
	if err != nil {
		t.Fatalf("Exchange: %v", err)
	}
	if id.Email != "verified@example.com" {
		t.Errorf("Email = %q, want the verified non-primary address", id.Email)
	}
}

func TestGitHubExchangeRejectsAnAccountWithNoVerifiedEmail(t *testing.T) {
	f := newFakeGitHub(t, ghAccount{
		id: 7, login: "sam",
		emails: []ghEmail{{Email: "nope@example.com", Primary: true, Verified: false}},
	})

	_, err := f.client().Exchange(context.Background(), "code-123", "")
	if !errors.Is(err, ErrNoVerifiedEmail) {
		t.Fatalf("err = %v, want ErrNoVerifiedEmail", err)
	}
}

// > [!warning] THE DELIBERATE DIVERGENCE FROM auth.service.ts.
// The TypeScript implementation seeds the address from the PUBLIC PROFILE and
// only overwrites it when a verified one turns up, so this account would sign in
// as victim@example.com — an address its owner merely typed into a form.
// Downstream that address is matched against existing users and LINKS the
// sign-in to whoever already holds it. This must refuse.
func TestGitHubExchangeIgnoresTheUnverifiedProfileEmail(t *testing.T) {
	f := newFakeGitHub(t, ghAccount{
		id: 7, login: "attacker", profile: "victim@example.com",
		emails: []ghEmail{{Email: "attacker@example.com", Primary: true, Verified: false}},
	})

	_, err := f.client().Exchange(context.Background(), "code-123", "")
	if !errors.Is(err, ErrNoVerifiedEmail) {
		t.Fatalf("err = %v, want ErrNoVerifiedEmail — the profile email is not evidence of anything", err)
	}
}

// A token without the user:email scope cannot read the verified list. From the
// caller's point of view that is the same outcome: nothing to trust.
func TestGitHubExchangeRejectsWhenTheEmailListIsForbidden(t *testing.T) {
	f := newFakeGitHub(t, ghAccount{
		id: 7, login: "sam", profile: "sam@example.com",
		emailsStatus: http.StatusForbidden,
	})

	_, err := f.client().Exchange(context.Background(), "code-123", "")
	if !errors.Is(err, ErrNoVerifiedEmail) {
		t.Fatalf("err = %v, want ErrNoVerifiedEmail", err)
	}
}

func TestGitHubExchangeRejectsACodeGitHubWillNotRedeem(t *testing.T) {
	f := newFakeGitHub(t, ghAccount{id: 7, login: "sam"})
	f.mu.Lock()
	f.tokenError = "bad_verification_code"
	f.mu.Unlock()

	_, err := f.client().Exchange(context.Background(), "used-already", "")
	if !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("err = %v, want ErrInvalidToken — GitHub reports a rejected code as 200 with an error member", err)
	}
}

func TestGitHubExchangeFallsBackToTheLoginWhenTheNameIsBlank(t *testing.T) {
	f := newFakeGitHub(t, ghAccount{
		id: 7, login: "sam", name: "",
		emails: []ghEmail{{Email: "sam@example.com", Primary: true, Verified: true}},
	})

	id, err := f.client().Exchange(context.Background(), "code-123", "")
	if err != nil {
		t.Fatalf("Exchange: %v", err)
	}
	if id.Name != "sam" {
		t.Errorf("Name = %q, want the login as a fallback", id.Name)
	}
}

// GitHub requires redirect_uri to MATCH the authorize step when it was used
// there — and sending an empty one is not the same as sending none.
func TestGitHubExchangeSendsRedirectURIOnlyWhenGiven(t *testing.T) {
	f := newFakeGitHub(t, ghAccount{
		id: 7, login: "sam",
		emails: []ghEmail{{Email: "sam@example.com", Primary: true, Verified: true}},
	})

	if _, err := f.client().Exchange(context.Background(), "code-123", ""); err != nil {
		t.Fatalf("Exchange: %v", err)
	}
	if _, present := f.sentTokenBody()["redirect_uri"]; present {
		t.Error("redirect_uri was sent for an empty value")
	}

	if _, err := f.client().Exchange(context.Background(), "code-123", "https://app.example.com/cb"); err != nil {
		t.Fatalf("Exchange: %v", err)
	}
	if got := f.sentTokenBody()["redirect_uri"]; got != "https://app.example.com/cb" {
		t.Errorf("redirect_uri = %q, want it forwarded verbatim", got)
	}
	if got := f.sentTokenBody()["client_secret"]; got != "testsecret" {
		t.Errorf("client_secret = %q, want the configured secret", got)
	}
}

func TestGitHubExchangeSpendsTheAccessTokenOnTheProfileCall(t *testing.T) {
	f := newFakeGitHub(t, ghAccount{
		id: 7, login: "sam",
		emails: []ghEmail{{Email: "sam@example.com", Primary: true, Verified: true}},
	})

	if _, err := f.client().Exchange(context.Background(), "code-123", ""); err != nil {
		t.Fatalf("Exchange: %v", err)
	}
	f.mu.Lock()
	auth := f.authHeader
	f.mu.Unlock()
	if !strings.HasPrefix(auth, "Bearer gho_") {
		t.Errorf("Authorization = %q, want the exchanged access token", auth)
	}
}

func TestGitHubExchangeRefusesWhenNotConfigured(t *testing.T) {
	for _, c := range []*GitHub{
		nil,
		NewGitHub("", "secret"),
		NewGitHub("id", ""),
	} {
		if _, err := c.Exchange(context.Background(), "code", ""); !errors.Is(err, ErrNotConfigured) {
			t.Errorf("err = %v, want ErrNotConfigured", err)
		}
	}
}

// ── Config ───────────────────────────────────────────────────────────────────

func TestOAuthConfigTreatsEmptyAsUnconfigured(t *testing.T) {
	// The whitespace case is config.Load's job now (it trims before it decides
	// a variable is absent) and is asserted there; what this file owns is the
	// rule that an EMPTY string is "off" rather than a credential.
	cfg := ConfigFrom(&config.Config{GitHubClientID: "some-id"})
	if cfg.GoogleConfigured() {
		t.Error("the empty string is not a client id")
	}
	if cfg.GitHubConfigured() {
		t.Error("GitHub needs BOTH halves — an id with no secret fails at the first exchange")
	}

	cfg = ConfigFrom(&config.Config{
		GoogleClientID:     "real-id",
		GitHubClientID:     "some-id",
		GitHubClientSecret: "real-secret",
	})
	if !cfg.GoogleConfigured() || !cfg.GitHubConfigured() {
		t.Errorf("both providers should be configured: %+v", cfg)
	}

	// A nil config is the zero value, not a panic.
	if ConfigFrom(nil).GoogleConfigured() || ConfigFrom(nil).GitHubConfigured() {
		t.Error("a nil config must configure nothing")
	}
}
