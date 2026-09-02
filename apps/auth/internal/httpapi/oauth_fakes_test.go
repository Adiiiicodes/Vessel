package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/golang-jwt/jwt/v5"

	"vessel/apps/auth/internal/oauth"
	"vessel/apps/auth/internal/token"
)

// A LOCAL PROVIDER, STOOD UP IN PROCESS, BECAUSE NO REAL CREDENTIAL EXISTS YET.
//
// The credentials for Google and GitHub have never been set in any deployment
// of this service (ADR 0004: "No OAuth sign-in has ever happened"), so every
// line of the sign-in path below has been written and never executed. The
// fake in this file is how that stops being true without waiting for a client
// id: it is a real HTTP server implementing GitHub's whole dance — authorize,
// code, token exchange, `/user`, `/user/emails` — and the handler under test is
// the REAL one, wired to it by nothing but a base URL.
//
// > [!important] WHAT THIS CANNOT PROVE.
// > That GitHub's live endpoints behave as modelled here. The shapes are taken
// > from GitHub's documentation and from `auth.service.ts`, which has run
// > against the real thing; the fake is a statement of what this service
// > EXPECTS, and the day a credential arrives it is the thing to check the
// > first live response against.
//
// > [!note] STATE AND PKCE ARE NOT THE SERVER'S IN THIS DESIGN.
// > `POST /auth/github` receives a code the BROWSER already obtained, and
// > `POST /auth/google` receives an ID token the browser already holds — the
// > redirect and the `state` round trip belong to the web client, which is why
// > there is no `GET /auth/github/start` to drive. What the SERVER can be held
// > to is that the state it plays no part in is echoed back untouched by the
// > provider (so the client can check it), that a code is spent exactly once,
// > and that a replayed one is a clean 401 rather than a 500. Those are the
// > three tests below.

// ── The fake ─────────────────────────────────────────────────────────────────

type ghEmailEntry struct {
	Email    string `json:"email"`
	Primary  bool   `json:"primary"`
	Verified bool   `json:"verified"`
}

// seenRequest is one call the provider received. The authorization header is
// recorded as a SHAPE — "Bearer <token>" with the token's prefix only — so an
// assertion can prove the header was sent without a test ever printing a
// credential, which is the same rule the service's own logs follow.
type seenRequest struct {
	Method      string
	Path        string
	Accept      string
	ContentType string
	UserAgent   string
	AuthScheme  string
	Body        map[string]string
	Query       url.Values
}

type fakeGitHubProvider struct {
	server *httptest.Server

	mu sync.Mutex
	// codes is the authorize step's output: a code is issued once and may be
	// redeemed once. GitHub enforces exactly this, and a fake that did not
	// would let a replay bug through.
	codes map[string]bool // code -> already spent

	accountID int64
	login     string
	name      string
	emails    []ghEmailEntry

	tokenStatus  int    // non-zero overrides the exchange's status
	userStatus   int    // non-zero overrides GET /user's status
	emailsStatus int    // non-zero overrides GET /user/emails's status
	tokenError   string // GitHub's 200-with-an-`error`-member rejection

	seen []seenRequest
}

func newFakeGitHubProvider(t *testing.T, id int64, login, name string, emails []ghEmailEntry) *fakeGitHubProvider {
	t.Helper()
	f := &fakeGitHubProvider{
		codes: map[string]bool{}, accountID: id, login: login, name: name, emails: emails,
	}

	mux := http.NewServeMux()

	// The step the BROWSER performs. Nothing in this service calls it; it is
	// here so the test can obtain a code the way a user's browser does,
	// rather than inventing a string the fake would have accepted anyway.
	mux.HandleFunc("GET /login/oauth/authorize", func(w http.ResponseWriter, r *http.Request) {
		f.record(r, nil)
		q := r.URL.Query()
		code := "gho_code_" + q.Get("state")
		f.mu.Lock()
		f.codes[code] = false
		f.mu.Unlock()
		// state is echoed VERBATIM. It is the client's CSRF token and a
		// provider that mangled it would break the check silently.
		redirect := q.Get("redirect_uri") + "?code=" + url.QueryEscape(code) +
			"&state=" + url.QueryEscape(q.Get("state"))
		http.Redirect(w, r, redirect, http.StatusFound)
	})

	mux.HandleFunc("POST /login/oauth/access_token", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.record(r, body)

		f.mu.Lock()
		status, errMember := f.tokenStatus, f.tokenError
		spent, known := f.codes[body["code"]]
		if known && !spent {
			f.codes[body["code"]] = true
		}
		f.mu.Unlock()

		if status != 0 {
			w.WriteHeader(status)
			_, _ = w.Write([]byte("<html>upstream is having a bad day</html>"))
			return
		}
		w.Header().Set("content-type", "application/json")
		// A rejected code is 200 WITH AN ERROR MEMBER — GitHub's actual
		// behaviour, and the reason redeemCode cannot look at the status alone.
		if errMember != "" || !known || spent {
			reason := errMember
			if reason == "" {
				reason = "bad_verification_code"
			}
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error":             reason,
				"error_description": "The code passed is incorrect or expired.",
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"access_token": "gho_access_" + body["code"], "token_type": "bearer", "scope": "user:email",
		})
	})

	mux.HandleFunc("GET /user", func(w http.ResponseWriter, r *http.Request) {
		f.record(r, nil)
		f.mu.Lock()
		status, id, login, name := f.userStatus, f.accountID, f.login, f.name
		f.mu.Unlock()
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"id": id, "login": login, "name": name})
	})

	mux.HandleFunc("GET /user/emails", func(w http.ResponseWriter, r *http.Request) {
		f.record(r, nil)
		f.mu.Lock()
		status, emails := f.emailsStatus, f.emails
		f.mu.Unlock()
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(emails)
	})

	f.server = httptest.NewServer(mux)
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeGitHubProvider) record(r *http.Request, body map[string]string) {
	scheme := ""
	if h := r.Header.Get("Authorization"); h != "" {
		scheme = strings.SplitN(h, " ", 2)[0]
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seen = append(f.seen, seenRequest{
		Method: r.Method, Path: r.URL.Path,
		Accept: r.Header.Get("Accept"), ContentType: r.Header.Get("Content-Type"),
		UserAgent: r.Header.Get("User-Agent"), AuthScheme: scheme,
		Body: body, Query: r.URL.Query(),
	})
}

func (f *fakeGitHubProvider) client() *oauth.GitHub {
	return oauth.NewGitHub("Iv1.fake-client-id", "fake-client-secret",
		oauth.WithGitHubEndpoints(f.server.URL+"/login/oauth/access_token", f.server.URL))
}

func (f *fakeGitHubProvider) requests() []seenRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]seenRequest(nil), f.seen...)
}

func (f *fakeGitHubProvider) requestTo(t *testing.T, method, path string) seenRequest {
	t.Helper()
	for _, r := range f.requests() {
		if r.Method == method && r.Path == path {
			return r
		}
	}
	t.Fatalf("the provider never saw %s %s; it saw %+v", method, path, f.requests())
	return seenRequest{}
}

func (f *fakeGitHubProvider) set(mutate func(*fakeGitHubProvider)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mutate(f)
}

// authorize plays the BROWSER's half: it opens the authorize URL, follows the
// redirect, and returns the code and the state as the callback page would read
// them out of the query string.
func (f *fakeGitHubProvider) authorize(t *testing.T, state, redirectURI string) (code, gotState string) {
	t.Helper()
	// No redirect following: the callback URL is the web app's, not a server
	// this test runs, and the query string is the whole point.
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	u := f.server.URL + "/login/oauth/authorize?" + url.Values{
		"client_id":    {"Iv1.fake-client-id"},
		"redirect_uri": {redirectURI},
		"scope":        {"read:user user:email"},
		"state":        {state},
	}.Encode()
	res, err := client.Get(u)
	if err != nil {
		t.Fatalf("authorize: %v", err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusFound {
		t.Fatalf("authorize status = %d, want a 302 to the callback", res.StatusCode)
	}
	loc, err := url.Parse(res.Header.Get("Location"))
	if err != nil {
		t.Fatalf("callback location: %v", err)
	}
	return loc.Query().Get("code"), loc.Query().Get("state")
}

// ── A harness with the WHOLE router and fake providers ───────────────────────

// fullOAuthHarness is oauthHarness's bigger sibling: every route the service
// serves, with the two OAuth paths pointed at fakes.
//
// It exists because the deliverable here is a COMPLETE sign-in — not "the
// handler returned 200", but a session that /auth/me will answer for and
// /auth/refresh will rotate — and those two routes live on the full router.
func fullOAuthHarness(t *testing.T, google *oauth.Google, github *oauth.GitHub) *harness {
	t.Helper()
	h := newHarness(t)

	oh := &oauthHandler{Handler: h.handler, google: google, github: github}
	providers := chi.NewRouter()
	oh.mount(providers, NewLimiter(testRedis, discardLog()), discardLog())

	rest := h.router
	h.router = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == PathGoogle || r.URL.Path == PathGitHub {
			providers.ServeHTTP(w, r)
			return
		}
		rest.ServeHTTP(w, r)
	})
	return h
}

func verifiedPrimary(addr string) []ghEmailEntry {
	return []ghEmailEntry{
		{Email: "noreply@github.local", Primary: false, Verified: false},
		{Email: addr, Primary: true, Verified: true},
	}
}

// ── The complete GitHub sign-in ──────────────────────────────────────────────

// THE DELIVERABLE: authorize → code → exchange → profile → emails → account →
// session → /auth/me → /auth/refresh, with nothing stubbed but the provider.
func TestOAuthGitHubCompleteSignInAgainstTheFakeProvider(t *testing.T) {
	email := uniqueEmail(t)
	f := newFakeGitHubProvider(t, 77010, "sam", "Sam Rivers", verifiedPrimary(email))
	h := fullOAuthHarness(t, nil, f.client())

	const callback = "https://app.vessel.localhost/auth/callback/github"

	// 1. The browser's half.
	code, state := f.authorize(t, "csrf-state-abc123", callback)
	if code == "" {
		t.Fatal("the authorize step issued no code")
	}
	if state != "csrf-state-abc123" {
		t.Fatalf("state came back as %q — a provider that rewrites it breaks the client's CSRF check", state)
	}

	// 2. The service's half: everything from here is the real handler.
	w := h.post(t, PathGitHub, map[string]string{"code": code, "redirectUri": callback})
	if w.Code != http.StatusOK {
		t.Fatalf("POST %s = %d, want 200: %s", PathGitHub, w.Code, w.Body.String())
	}
	got := decode[authResponse](t, w)

	// 3. What the provider was actually asked, in order.
	exchange := f.requestTo(t, http.MethodPost, "/login/oauth/access_token")
	if exchange.Accept != "application/json" {
		t.Errorf("exchange Accept = %q — without it GitHub answers in form encoding and the access token decodes as empty", exchange.Accept)
	}
	if !strings.HasPrefix(exchange.ContentType, "application/json") {
		t.Errorf("exchange content-type = %q", exchange.ContentType)
	}
	if exchange.Body["client_id"] != "Iv1.fake-client-id" || exchange.Body["code"] != code {
		t.Errorf("exchange body = %v, want the client id and the code", exchange.Body)
	}
	if exchange.Body["client_secret"] == "" {
		t.Error("the exchange must be authenticated with the client secret")
	}
	if exchange.Body["redirect_uri"] != callback {
		t.Errorf("redirect_uri = %q, want the callback the authorize step used — GitHub requires the two to MATCH",
			exchange.Body["redirect_uri"])
	}
	for _, path := range []string{"/user", "/user/emails"} {
		req := f.requestTo(t, http.MethodGet, path)
		if req.AuthScheme != "Bearer" {
			t.Errorf("GET %s authorization scheme = %q, want Bearer", path, req.AuthScheme)
		}
		if req.UserAgent != "vessel-auth" {
			t.Errorf("GET %s User-Agent = %q — GitHub rejects requests without one", path, req.UserAgent)
		}
	}

	// 4. The account, and the property that makes it an OAuth account.
	if got.User.Email != strings.ToLower(email) {
		t.Errorf("email = %q, want the PRIMARY VERIFIED address %q", got.User.Email, email)
	}
	if got.User.Name != "Sam Rivers" {
		t.Errorf("name = %q", got.User.Name)
	}
	if !got.User.EmailVerified {
		t.Error("GitHub vouched for the address; the account must be created verified")
	}

	// 5. The session is real, not merely well-shaped.
	claims, err := h.signer.Verify(got.Tokens.RefreshToken, token.TypeRefresh)
	if err != nil {
		t.Fatalf("the refresh token does not verify: %v", err)
	}
	if !h.sessionExists(t, claims.ID) {
		t.Fatalf("no session row for jti %s", claims.ID)
	}
	if c := cookieOf(w, refreshCookieName); c == nil || c.Value != got.Tokens.RefreshToken || !c.HttpOnly {
		t.Errorf("refresh cookie = %+v, want the same cookie login sets", c)
	}

	// 6. The access token works on the rest of the service.
	me := h.get(t, PathMe, withBearer(got.Tokens.AccessToken))
	if me.Code != http.StatusOK {
		t.Fatalf("GET %s = %d, want 200: %s", PathMe, me.Code, me.Body.String())
	}
	if decode[meResponse](t, me).User != got.User {
		t.Error("/auth/me does not agree with the sign-in about who this is")
	}

	// 7. And the session rotates, which is what makes it a session rather than
	//    a token that happens to be valid.
	ref := h.post(t, PathRefresh, nil, withCookie(refreshCookieName, got.Tokens.RefreshToken))
	if ref.Code != http.StatusOK {
		t.Fatalf("POST %s = %d, want 200: %s", PathRefresh, ref.Code, ref.Body.String())
	}
	if decode[authResponse](t, ref).Tokens.RefreshToken == got.Tokens.RefreshToken {
		t.Error("refresh returned the same token — the session did not rotate")
	}
}

// A code is spendable ONCE. The second attempt must be the ordinary 401 a bad
// credential gets, not a 500 and not a session.
func TestOAuthGitHubCodeIsSingleUseAndAReplayIs401(t *testing.T) {
	email := uniqueEmail(t)
	f := newFakeGitHubProvider(t, 77011, "sam", "Sam", verifiedPrimary(email))
	h := fullOAuthHarness(t, nil, f.client())

	code, _ := f.authorize(t, "state-1", "https://app.vessel.localhost/cb")
	if w := h.post(t, PathGitHub, map[string]string{"code": code}); w.Code != http.StatusOK {
		t.Fatalf("first sign-in: %d %s", w.Code, w.Body.String())
	}

	w := h.post(t, PathGitHub, map[string]string{"code": code})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("replay = %d, want 401: %s", w.Code, w.Body.String())
	}
	if msg := decode[errorEnvelope](t, w).Error.Message; msg != msgGitHubCodeInvalid {
		t.Errorf("replay message = %q, want %q", msg, msgGitHubCodeInvalid)
	}
}

// ── The failure paths, one status at a time ──────────────────────────────────

// > [!important] THE BUG THIS TEST WAS WRITTEN FOR.
// > Before ErrProviderUnavailable, every one of these — a 502 from the token
// > endpoint, a 500 from /user, a refused connection — came back as 401
// > "Invalid or expired GitHub authorization code". The user was told their
// > sign-in was rejected by a GitHub that had not answered, and the operator
// > was sent to check credentials that were fine.
func TestOAuthGitHubProviderOutagesAre503NotA401(t *testing.T) {
	cases := []struct {
		name string
		fail func(*fakeGitHubProvider)
	}{
		{"token endpoint 502", func(f *fakeGitHubProvider) { f.tokenStatus = http.StatusBadGateway }},
		{"token endpoint 500", func(f *fakeGitHubProvider) { f.tokenStatus = http.StatusInternalServerError }},
		{"profile 500", func(f *fakeGitHubProvider) { f.userStatus = http.StatusInternalServerError }},
		{"email list 503", func(f *fakeGitHubProvider) { f.emailsStatus = http.StatusServiceUnavailable }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			email := uniqueEmail(t)
			f := newFakeGitHubProvider(t, 77012, "sam", "Sam", verifiedPrimary(email))
			h := fullOAuthHarness(t, nil, f.client())
			code, _ := f.authorize(t, "state-x", "https://app.vessel.localhost/cb")
			f.set(c.fail)

			w := h.post(t, PathGitHub, map[string]string{"code": code})
			if w.Code != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503: %s", w.Code, w.Body.String())
			}
			env := decode[errorEnvelope](t, w)
			if env.Error.Code != CodeOAuthProviderUnavailable {
				t.Errorf("code = %q, want %q — a client must be able to tell an outage from a rejection",
					env.Error.Code, CodeOAuthProviderUnavailable)
			}
			// And it must NOT read as "this deployment has no GitHub
			// credentials", which would have the frontend hide the button for
			// a transient failure.
			if env.Error.Code == CodeOAuthNotConfigured {
				t.Error("an outage must not report as a missing credential")
			}
		})
	}
}

// A provider that answers, successfully, with an account nobody can be signed
// in as. Distinct from an outage: nothing will fix it by being retried, so it
// is a 401 with a message that names the actual problem.
func TestOAuthGitHubAnEmaillessAccountIs401(t *testing.T) {
	cases := []struct {
		name   string
		emails []ghEmailEntry
	}{
		{"no addresses at all", []ghEmailEntry{}},
		{"only unverified addresses", []ghEmailEntry{{Email: "sam@example.com", Primary: true}}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFakeGitHubProvider(t, 77013, "sam", "Sam", c.emails)
			h := fullOAuthHarness(t, nil, f.client())
			code, _ := f.authorize(t, "state-y", "https://app.vessel.localhost/cb")

			w := h.post(t, PathGitHub, map[string]string{"code": code})
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401: %s", w.Code, w.Body.String())
			}
			if msg := decode[errorEnvelope](t, w).Error.Message; msg != msgGitHubNoEmail {
				t.Errorf("message = %q, want %q", msg, msgGitHubNoEmail)
			}
		})
	}
}

// ── The linking policy, stated and tested ────────────────────────────────────

// THE POLICY IS **LINK, NOT REFUSE**, and it is only safe because the address
// was verified by the provider — see the warnings in internal/oauth. A GitHub
// sign-in whose verified primary address already belongs to a password account
// signs into THAT account, and the password keeps working.
//
// The alternative — refuse, and make the user reset their password — was
// rejected for the reason `auth.service.ts` rejects it: one person with one
// address is one account, and a product that says "an account with this email
// already exists" to the person who owns both is a dead end with no button on
// it.
func TestOAuthGitHubLinksAnExistingPasswordAccountAndLeavesThePasswordWorking(t *testing.T) {
	email := uniqueEmail(t)
	f := newFakeGitHubProvider(t, 77014, "sam", "Sam", verifiedPrimary(email))
	h := fullOAuthHarness(t, nil, f.client())

	reg := h.registerUser(t, email, "hunter2hunter2")
	if reg.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", reg.Code, reg.Body.String())
	}
	password := decode[authResponse](t, reg)

	code, _ := f.authorize(t, "state-z", "https://app.vessel.localhost/cb")
	w := h.post(t, PathGitHub, map[string]string{"code": code})
	if w.Code != http.StatusOK {
		t.Fatalf("github sign-in: %d %s", w.Code, w.Body.String())
	}
	linked := decode[authResponse](t, w)

	if linked.User.ID != password.User.ID {
		t.Fatalf("github sign-in created user %s; the password account is %s — the policy is to LINK",
			linked.User.ID, password.User.ID)
	}
	// Linking must not cost the user their password. It is the same person and
	// they may well use both.
	login := h.post(t, PathLogin, map[string]string{"email": email, "password": "hunter2hunter2"})
	if login.Code != http.StatusOK {
		t.Errorf("password login after linking = %d, want 200: %s", login.Code, login.Body.String())
	}
}

// ── Google: the same two distinctions ────────────────────────────────────────

// withExpiry mints a token that is already dead — Google's analogue of a spent
// authorization code.
func withExpiry(at time.Time) googleTokenOpt {
	return func(c jwt.MapClaims) {
		c["exp"] = at.Unix()
		c["iat"] = at.Add(-time.Hour).Unix()
	}
}

func TestOAuthGoogleAnExpiredIDTokenIs401(t *testing.T) {
	g := newFakeGoogle(t)
	h := oauthHarness(t, g.verifier(), nil)
	email := uniqueEmail(t)

	w := h.post(t, PathGoogle, map[string]string{
		"idToken": g.idToken(t, "sub-"+email, email, "Sam", withExpiry(time.Now().Add(-time.Hour))),
	})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", w.Code, w.Body.String())
	}
	if msg := decode[errorEnvelope](t, w).Error.Message; msg != msgGoogleTokenInvalid {
		t.Errorf("message = %q, want %q", msg, msgGoogleTokenInvalid)
	}
}

// Google's outage is its KEY SET being unreachable, and it used to arrive as
// "invalid or expired Google token" — a perfectly valid token, rejected,
// blamed on the user.
func TestOAuthGoogleAnUnreachableKeySetIs503NotA401(t *testing.T) {
	// A JWKS URL nothing is listening on: the honest shape of the failure,
	// since a connection refused is what a DNS or firewall problem looks like
	// from here.
	verifier := oauth.NewGoogle(oauthTestClientID,
		oauth.WithGoogleCertsURL("http://127.0.0.1:1/certs"),
		oauth.WithGoogleHTTPClient(&http.Client{Timeout: 2 * time.Second}))

	g := newFakeGoogle(t)
	h := oauthHarness(t, verifier, nil)
	email := uniqueEmail(t)

	w := h.post(t, PathGoogle, map[string]string{
		"idToken": g.idToken(t, "sub-"+email, email, "Sam"),
	})
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503: %s", w.Code, w.Body.String())
	}
	if code := decode[errorEnvelope](t, w).Error.Code; code != CodeOAuthProviderUnavailable {
		t.Errorf("code = %q, want %q", code, CodeOAuthProviderUnavailable)
	}

	// Nothing was created for a sign-in that never happened.
	if _, err := h.users.FindUserByEmail(context.Background(), email); err == nil {
		t.Error("a failed sign-in created an account")
	}
}
