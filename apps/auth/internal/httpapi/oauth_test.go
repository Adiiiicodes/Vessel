package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/golang-jwt/jwt/v5"
	"github.com/redis/go-redis/v9"

	"vessel/apps/auth/internal/oauth"
	"vessel/apps/auth/internal/token"
)

const oauthTestClientID = "vessel-test.apps.googleusercontent.com"

// ── A stand-in for Google ────────────────────────────────────────────────────

// One key for the file; see testSigner in handler_test.go for the same reasoning.
var oauthTestKey = sync.OnceValue(func() *rsa.PrivateKey {
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	return k
})

// fakeGoogle serves a JWKS whose private half this test holds, so a token can
// be minted that the REAL verifier — signature, audience, issuer, expiry and
// all — accepts. Nothing about verification is stubbed out.
type fakeGoogle struct {
	server *httptest.Server
	kid    string
}

func newFakeGoogle(t *testing.T) *fakeGoogle {
	t.Helper()
	key := oauthTestKey()
	f := &fakeGoogle{kid: "test-kid-1"}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "public, max-age=3600")
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "kid": f.kid, "alg": "RS256", "use": "sig",
			"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
		}}})
	}))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeGoogle) verifier() *oauth.Google {
	return oauth.NewGoogle(oauthTestClientID, oauth.WithGoogleCertsURL(f.server.URL))
}

type googleTokenOpt func(jwt.MapClaims)

func withAudience(aud string) googleTokenOpt {
	return func(c jwt.MapClaims) { c["aud"] = aud }
}

func withUnverifiedEmail() googleTokenOpt {
	return func(c jwt.MapClaims) { c["email_verified"] = false }
}

func (f *fakeGoogle) idToken(t *testing.T, sub, email, name string, opts ...googleTokenOpt) string {
	t.Helper()
	now := time.Now()
	claims := jwt.MapClaims{
		"iss": "https://accounts.google.com", "aud": oauthTestClientID,
		"sub": sub, "email": email, "email_verified": true, "name": name,
		"iat": now.Add(-time.Minute).Unix(), "exp": now.Add(time.Hour).Unix(),
	}
	for _, o := range opts {
		o(claims)
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	tok.Header["kid"] = f.kid
	raw, err := tok.SignedString(oauthTestKey())
	if err != nil {
		t.Fatalf("sign id token: %v", err)
	}
	return raw
}

// ── A stand-in for GitHub ────────────────────────────────────────────────────

func newFakeGitHubServer(t *testing.T, id int64, login, name string, emails []map[string]any) *oauth.GitHub {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("POST /login/oauth/access_token", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "gho_test", "token_type": "bearer"})
	})
	mux.HandleFunc("GET /user", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"id": id, "login": login, "name": name})
	})
	mux.HandleFunc("GET /user/emails", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(emails)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return oauth.NewGitHub("Iv1.test", "secret",
		oauth.WithGitHubEndpoints(srv.URL+"/login/oauth/access_token", srv.URL))
}

// ── Harnesses ────────────────────────────────────────────────────────────────

func discardLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// oauthHarness is the real handler with real stores, wired to fake providers.
func oauthHarness(t *testing.T, google *oauth.Google, github *oauth.GitHub) *harness {
	t.Helper()
	h := newHarness(t)
	oh := &oauthHandler{Handler: h.handler, google: google, github: github}
	r := chi.NewRouter()
	oh.mount(r, NewLimiter(testRedis, discardLog()), discardLog())
	h.router = r
	return h
}

// unconfiguredRouter is the WHOLE router — built by NewRouter, exactly as the
// service builds it — with no provider credentials.
//
// The Handler's zero OAuth config IS the unconfigured deployment: since the
// credentials moved into internal/config the router is configured by the
// struct it is handed, so this needs no process environment to arrange.
//
// It needs no Postgres and no Redis, deliberately: the 503 path is the one
// every deployment without credentials serves, and it must be provable on a
// machine with no Docker. The limiter is pointed at a dead address, which
// exercises its documented fail-open behaviour on the way through.
func unconfiguredRouter(t *testing.T) http.Handler {
	t.Helper()

	dead := redis.NewClient(&redis.Options{
		Addr: "127.0.0.1:1", DialTimeout: 100 * time.Millisecond, MaxRetries: -1,
	})
	t.Cleanup(func() { _ = dead.Close() })

	log := discardLog()
	return NewRouter(&Handler{Log: log}, NewLimiter(dead, log), log)
}

func postJSON(t *testing.T, router http.Handler, path string, body string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	r.Header.Set("content-type", "application/json")
	r.Header.Set("X-Forwarded-For", freshIP())
	w := httptest.NewRecorder()
	router.ServeHTTP(w, r)
	return w
}

type errorEnvelope struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// ── The 503 path ─────────────────────────────────────────────────────────────

// A deployment with no credentials must SAY SO, machine-readably and per
// provider — and must do it for ANY body, including one that would otherwise
// fail validation. `{}` returning 400 "idToken is required" would send the
// caller off to fix a request that was never the problem.
func TestOAuthUnconfiguredProvidersReturn503(t *testing.T) {
	router := unconfiguredRouter(t)

	cases := []struct {
		path, body, want string
	}{
		{PathGoogle, `{}`, "Google sign-in is not configured"},
		{PathGoogle, `{"idToken":"anything-at-all"}`, "Google sign-in is not configured"},
		{PathGitHub, `{}`, "GitHub sign-in is not configured"},
		{PathGitHub, `{"code":"abc"}`, "GitHub sign-in is not configured"},
	}
	for _, c := range cases {
		w := postJSON(t, router, c.path, c.body)
		if w.Code != http.StatusServiceUnavailable {
			t.Errorf("POST %s %s = %d, want 503 (body %s)", c.path, c.body, w.Code, w.Body.String())
			continue
		}
		got := decode[errorEnvelope](t, w)
		if got.Error.Code != CodeOAuthNotConfigured {
			t.Errorf("POST %s code = %q, want %q", c.path, got.Error.Code, CodeOAuthNotConfigured)
		}
		if got.Error.Message != c.want {
			t.Errorf("POST %s message = %q, want %q", c.path, got.Error.Message, c.want)
		}
	}
}

// One unconfigured provider must not take the other down with it, and neither
// may take the rest of the service down: an unknown /auth path still gets the
// router's JSON 404 rather than a boot failure.
func TestOAuthUnconfiguredProvidersLeaveTheRestOfTheRouterAlone(t *testing.T) {
	router := unconfiguredRouter(t)
	if w := postJSON(t, router, "/auth/nope", `{}`); w.Code != http.StatusNotFound {
		t.Errorf("POST /auth/nope = %d, want 404", w.Code)
	}
}

// ── Google sign-in, end to end ───────────────────────────────────────────────

func TestOAuthGoogleCreatesAnAccountAndSignsIn(t *testing.T) {
	g := newFakeGoogle(t)
	h := oauthHarness(t, g.verifier(), nil)
	email := uniqueEmail(t)

	w := h.post(t, PathGoogle, map[string]string{
		"idToken": g.idToken(t, "google-sub-"+email, email, "Sam Rivers"),
	})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}

	got := decode[authResponse](t, w)
	if got.User.Email != strings.ToLower(email) {
		t.Errorf("email = %q, want %q", got.User.Email, strings.ToLower(email))
	}
	// Spec §9: an OAuth user is created already verified. The provider has
	// already proved the address; sending them an OTP for it would be theatre.
	if !got.User.EmailVerified {
		t.Error("an OAuth account must be created with emailVerified = true")
	}
	if got.User.Handle == "" {
		t.Error("handle is NOT NULL and must be derived")
	}
	if got.Tokens.AccessToken == "" || got.Tokens.RefreshToken == "" {
		t.Fatal("no token pair — the response must be identical in shape to login's")
	}
	if got.Tokens.ExpiresIn != int(h.signer.AccessTTL().Seconds()) {
		t.Errorf("expiresIn = %d, want the ACCESS token's lifetime", got.Tokens.ExpiresIn)
	}

	c := cookieOf(w, refreshCookieName)
	if c == nil || c.Value != got.Tokens.RefreshToken || !c.HttpOnly || c.Path != refreshCookiePath {
		t.Errorf("refresh cookie = %+v, want the same cookie login sets", c)
	}

	// The session row is real, and the refresh token it holds is this one.
	claims, err := h.signer.Verify(got.Tokens.RefreshToken, token.TypeRefresh)
	if err != nil {
		t.Fatalf("the minted refresh token does not verify: %v", err)
	}
	if _, err := h.users.FindSessionByID(context.Background(), claims.ID); err != nil {
		t.Fatalf("no session row for jti %s: %v", claims.ID, err)
	}
}

// An OAuth account has NO password hash, and password login must therefore
// refuse it with the SAME generic 401 a wrong password gets (spec §5, case #9).
func TestOAuthGoogleAccountCannotBePasswordLoggedIn(t *testing.T) {
	g := newFakeGoogle(t)
	h := oauthHarness(t, g.verifier(), nil)
	email := uniqueEmail(t)

	if w := h.post(t, PathGoogle, map[string]string{
		"idToken": g.idToken(t, "google-sub-"+email, email, "Sam"),
	}); w.Code != http.StatusOK {
		t.Fatalf("sign-in: %d %s", w.Code, w.Body.String())
	}

	// The OAuth routes are mounted on their own router here, so login goes to
	// the full one.
	full := newHarness(t)
	w := full.post(t, PathLogin, map[string]string{"email": email, "password": "anything-at-all"})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("login status = %d, want 401", w.Code)
	}
	if msg := decode[errorEnvelope](t, w).Error.Message; msg != msgInvalidCredentials {
		t.Errorf("message = %q, want the generic %q — naming the provider tells an attacker the address is registered", msg, msgInvalidCredentials)
	}
}

// Signing in twice is the SAME account, matched on the provider id. This is the
// property that makes `provider_id` worth storing at all.
func TestOAuthGoogleSecondSignInFindsTheSameUser(t *testing.T) {
	g := newFakeGoogle(t)
	h := oauthHarness(t, g.verifier(), nil)
	email := uniqueEmail(t)
	sub := "google-sub-" + email

	first := decode[authResponse](t, h.post(t, PathGoogle, map[string]string{
		"idToken": g.idToken(t, sub, email, "Sam"),
	}))
	second := decode[authResponse](t, h.post(t, PathGoogle, map[string]string{
		"idToken": g.idToken(t, sub, email, "Sam"),
	}))

	if first.User.ID == "" || first.User.ID != second.User.ID {
		t.Fatalf("second sign-in returned user %q, want the first's %q — a new row per sign-in is a duplicated account",
			second.User.ID, first.User.ID)
	}
	if first.Tokens.RefreshToken == second.Tokens.RefreshToken {
		t.Error("the two sign-ins share a refresh token — each must get its own session")
	}
}

// > [!important] ACCOUNT LINKING.
// Someone who registered with a password and later clicks "sign in with Google"
// is ONE person and must land in ONE account. The join is the email address,
// which is why the provider has to have verified it.
func TestOAuthGoogleLinksAnExistingPasswordAccountByEmail(t *testing.T) {
	g := newFakeGoogle(t)
	h := oauthHarness(t, g.verifier(), nil)
	full := newHarness(t)
	email := uniqueEmail(t)

	registered := decode[authResponse](t, full.registerUser(t, email, "correct horse battery"))
	if registered.User.ID == "" {
		t.Fatal("registration did not return a user")
	}

	signedIn := decode[authResponse](t, h.post(t, PathGoogle, map[string]string{
		"idToken": g.idToken(t, "google-sub-"+email, strings.ToUpper(email), "Sam"),
	}))
	if signedIn.User.ID != registered.User.ID {
		t.Fatalf("Google sign-in created user %q beside the existing %q — a second account for the same person",
			signedIn.User.ID, registered.User.ID)
	}

	// Linking must not cost them their password: the row keeps its hash.
	w := full.post(t, PathLogin, map[string]string{"email": email, "password": "correct horse battery"})
	if w.Code != http.StatusOK {
		t.Errorf("password login after linking = %d, want 200: %s", w.Code, w.Body.String())
	}
}

func TestOAuthGoogleRejectsAnUnverifiedEmail(t *testing.T) {
	g := newFakeGoogle(t)
	h := oauthHarness(t, g.verifier(), nil)
	email := uniqueEmail(t)

	w := h.post(t, PathGoogle, map[string]string{
		"idToken": g.idToken(t, "sub-1", email, "Sam", withUnverifiedEmail()),
	})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", w.Code, w.Body.String())
	}
	if msg := decode[errorEnvelope](t, w).Error.Message; msg != msgGoogleEmailUnverif {
		t.Errorf("message = %q, want %q", msg, msgGoogleEmailUnverif)
	}
	// And nothing was created for it.
	if _, err := h.users.FindUserByEmail(context.Background(), email); err == nil {
		t.Error("an unverified Google account created a user row")
	}
}

func TestOAuthGoogleRejectsATokenForAnotherAudience(t *testing.T) {
	g := newFakeGoogle(t)
	h := oauthHarness(t, g.verifier(), nil)

	w := h.post(t, PathGoogle, map[string]string{
		"idToken": g.idToken(t, "sub-1", uniqueEmail(t), "Sam", withAudience("someone-elses-app")),
	})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", w.Code, w.Body.String())
	}
	if msg := decode[errorEnvelope](t, w).Error.Message; msg != msgGoogleTokenInvalid {
		t.Errorf("message = %q, want %q", msg, msgGoogleTokenInvalid)
	}
}

func TestOAuthGoogleValidatesTheBody(t *testing.T) {
	g := newFakeGoogle(t)
	h := oauthHarness(t, g.verifier(), nil)

	for _, body := range []map[string]string{{}, {"idToken": ""}} {
		w := h.post(t, PathGoogle, body)
		if w.Code != http.StatusBadRequest {
			t.Errorf("%v = %d, want 400: %s", body, w.Code, w.Body.String())
			continue
		}
		if code := decode[errorEnvelope](t, w).Error.Code; code != CodeValidation {
			t.Errorf("%v code = %q, want %q", body, code, CodeValidation)
		}
	}
}

// ── GitHub sign-in, end to end ───────────────────────────────────────────────

func TestOAuthGitHubCreatesAnAccountFromThePrimaryVerifiedEmail(t *testing.T) {
	email := uniqueEmail(t)
	gh := newFakeGitHubServer(t, 90210, "sam", "Sam Rivers", []map[string]any{
		{"email": "unverified@example.com", "primary": false, "verified": false},
		{"email": email, "primary": true, "verified": true},
	})
	h := oauthHarness(t, nil, gh)

	w := h.post(t, PathGitHub, map[string]string{"code": "gh-code-1"})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	got := decode[authResponse](t, w)
	if got.User.Email != strings.ToLower(email) {
		t.Errorf("email = %q, want the primary VERIFIED address %q", got.User.Email, strings.ToLower(email))
	}
	if !got.User.EmailVerified {
		t.Error("an OAuth account must be created with emailVerified = true")
	}
	if got.Tokens.RefreshToken == "" || cookieOf(w, refreshCookieName) == nil {
		t.Error("the response must carry a token pair and set the refresh cookie, like login")
	}
}

func TestOAuthGitHubRejectsAnAccountWithNoVerifiedEmail(t *testing.T) {
	gh := newFakeGitHubServer(t, 90211, "sam", "Sam", []map[string]any{
		{"email": "unverified@example.com", "primary": true, "verified": false},
	})
	h := oauthHarness(t, nil, gh)

	w := h.post(t, PathGitHub, map[string]string{"code": "gh-code-2"})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", w.Code, w.Body.String())
	}
	if msg := decode[errorEnvelope](t, w).Error.Message; msg != msgGitHubNoEmail {
		t.Errorf("message = %q, want %q", msg, msgGitHubNoEmail)
	}
}

func TestOAuthGitHubSecondSignInFindsTheSameUser(t *testing.T) {
	email := uniqueEmail(t)
	gh := newFakeGitHubServer(t, 90212, "sam", "Sam", []map[string]any{
		{"email": email, "primary": true, "verified": true},
	})
	h := oauthHarness(t, nil, gh)

	first := decode[authResponse](t, h.post(t, PathGitHub, map[string]string{"code": "c1"}))
	second := decode[authResponse](t, h.post(t, PathGitHub, map[string]string{"code": "c2"}))
	if first.User.ID == "" || first.User.ID != second.User.ID {
		t.Fatalf("second sign-in returned %q, want %q", second.User.ID, first.User.ID)
	}
}

// ── Rate limiting ────────────────────────────────────────────────────────────

// 10/min per IP, the same budget login gets and the same one
// `AuthContract.google.rateLimit` documents. These endpoints mint sessions, so
// they are worth grinding against.
func TestOAuthRoutesAreRateLimited(t *testing.T) {
	g := newFakeGoogle(t)
	h := oauthHarness(t, g.verifier(), nil)
	ip := freshIP()

	var lastCode int
	for i := 0; i < oauthPerMinute+1; i++ {
		w := h.post(t, PathGoogle, map[string]string{
			"idToken": g.idToken(t, "sub-rl", uniqueEmail(t), "Sam", withAudience("wrong")),
		}, fromIP(ip))
		lastCode = w.Code
	}
	if lastCode != http.StatusTooManyRequests {
		t.Fatalf("request %d returned %d, want 429", oauthPerMinute+1, lastCode)
	}
}

// ── displayName ──────────────────────────────────────────────────────────────

func TestOAuthDisplayNameFallsBackAndFitsTheColumn(t *testing.T) {
	cases := []struct{ name, email, want string }{
		{"Sam Rivers", "sam@example.com", "Sam Rivers"},
		{"  ", "sam@example.com", "sam"},
		{"", "", "User"},
		{"", "@example.com", "User"},
	}
	for _, c := range cases {
		if got := displayName(c.name, c.email); got != c.want {
			t.Errorf("displayName(%q, %q) = %q, want %q", c.name, c.email, got, c.want)
		}
	}
	// users.name is varchar(100). A provider display name longer than that is a
	// 500 in the TypeScript service; here it is truncated.
	long := strings.Repeat("é", 250)
	if got := []rune(displayName(long, "x@example.com")); len(got) > 100 {
		t.Errorf("displayName kept %d runes, want at most 100", len(got))
	}
}
