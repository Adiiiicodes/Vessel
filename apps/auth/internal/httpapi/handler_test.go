package httpapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"github.com/testcontainers/testcontainers-go"
	tcpg "github.com/testcontainers/testcontainers-go/modules/postgres"
	tcredis "github.com/testcontainers/testcontainers-go/modules/redis"
	"github.com/testcontainers/testcontainers-go/wait"

	"vessel/apps/auth/internal/store/pg"
	"vessel/apps/auth/internal/store/rds"
	"vessel/apps/auth/internal/token"
)

// The columns and constraints these handlers actually touch, copied from
// migrations/0001_baseline.sql — including `users_email_key`, because the
// duplicate-registration path depends on the database being the real arbiter of
// uniqueness and a test schema without it would exercise only the pre-check.
const schema = `
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE TABLE users (
    id uuid DEFAULT uuid_generate_v4() NOT NULL PRIMARY KEY,
    email character varying(255) NOT NULL,
    password_hash character varying(255),
    name character varying(100) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    provider character varying(50) DEFAULT 'email' NOT NULL,
    provider_id character varying(255),
    handle character varying(50) NOT NULL,
    bio character varying(200),
    phone character varying(20),
    email_verified boolean DEFAULT false NOT NULL,
    email_verified_at timestamp with time zone,
    CONSTRAINT users_email_key UNIQUE (email)
);
CREATE UNIQUE INDEX idx_users_handle ON users USING btree (handle);
CREATE TABLE sessions (
    id uuid DEFAULT uuid_generate_v4() NOT NULL PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash character varying(64) NOT NULL,
    user_agent text,
    ip_address inet,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone DEFAULT now() NOT NULL
);`

var (
	testPool  *pgxpool.Pool
	testRedis *redis.Client
	haveStack bool
)

// TestMain brings up real Postgres and Redis — the CAS rotation and the replay
// grace window are properties of those two systems interacting, and a fake of
// either would test the fake.
//
// SKIP_DOCKER_TESTS still runs the pure unit tests in this package rather than
// exiting early, so `SKIP_DOCKER_TESTS=1 go test ./...` covers the validation,
// the envelope and the bcrypt truncation on a machine with no Docker.
func TestMain(m *testing.M) {
	if os.Getenv("SKIP_DOCKER_TESTS") != "" {
		fmt.Fprintln(os.Stderr, "SKIP_DOCKER_TESTS set — handler tests needing Postgres/Redis will skip")
		os.Exit(m.Run())
	}

	ctx := context.Background()
	started := time.Now()

	pgc, err := tcpg.Run(ctx, "postgres:16-alpine",
		tcpg.WithDatabase("vessel_test"),
		tcpg.WithUsername("vessel"),
		tcpg.WithPassword("vessel"),
		testcontainers.WithWaitStrategy(
			wait.ForLog("database system is ready to accept connections").
				WithOccurrence(2).WithStartupTimeout(90*time.Second)),
	)
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not start postgres: %v\n", err)
		os.Exit(1)
	}
	rdc, err := tcredis.Run(ctx, "redis:7-alpine")
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not start redis: %v\n", err)
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "[testcontainers] postgres+redis ready in %v\n", time.Since(started).Round(time.Millisecond))

	dsn, err := pgc.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		fmt.Fprintf(os.Stderr, "dsn: %v\n", err)
		os.Exit(1)
	}
	testPool, err = pgxpool.New(ctx, dsn)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pool: %v\n", err)
		os.Exit(1)
	}
	if _, err := testPool.Exec(ctx, schema); err != nil {
		fmt.Fprintf(os.Stderr, "schema: %v\n", err)
		os.Exit(1)
	}

	uri, err := rdc.ConnectionString(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "redis uri: %v\n", err)
		os.Exit(1)
	}
	opts, err := redis.ParseURL(uri)
	if err != nil {
		fmt.Fprintf(os.Stderr, "redis url: %v\n", err)
		os.Exit(1)
	}
	testRedis = redis.NewClient(opts)
	haveStack = true

	code := m.Run()

	testPool.Close()
	_ = testRedis.Close()
	_ = testcontainers.TerminateContainer(pgc)
	_ = testcontainers.TerminateContainer(rdc)
	os.Exit(code)
}

// ── Harness ──────────────────────────────────────────────────────────────────

const (
	testAccessTTL  = time.Hour
	testRefreshTTL = 168 * time.Hour
	testIssuer     = "vessel-test"
)

// One keypair for the whole package: RSA generation is the slowest thing in
// this file and none of these tests depend on a fresh key.
var testSigner = sync.OnceValue(func() *token.Signer {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	privPEM := pem.EncodeToMemory(&pem.Block{
		Type: "PRIVATE KEY", Bytes: mustMarshalPKCS8(key),
	})
	pubDER, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		panic(err)
	}
	pubPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER})

	s, err := token.New(token.Config{
		PrivateKeyPEM: string(privPEM),
		PublicKeyPEM:  string(pubPEM),
		Issuer:        testIssuer,
		AccessTTL:     testAccessTTL,
		RefreshTTL:    testRefreshTTL,
	})
	if err != nil {
		panic(err)
	}
	return s
})

func mustMarshalPKCS8(k *rsa.PrivateKey) []byte {
	b, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		panic(err)
	}
	return b
}

type harness struct {
	router  http.Handler
	handler *Handler
	users   *pg.Store
	cache   *rds.Store
	signer  *token.Signer
	// mail records what would have been sent. The OTP code and the reset token
	// exist NOWHERE ELSE in plaintext — Redis holds only their hashes — so a
	// test that needs to submit the right code has to read it here, exactly as
	// a developer reads it out of the stub mailer's log line.
	mail *recordingMailer
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	if !haveStack {
		t.Skip("needs Postgres and Redis (unset SKIP_DOCKER_TESTS to run)")
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	signer := testSigner()
	users := pg.New(testPool)
	cache := rds.New(testRedis)
	mail := &recordingMailer{}
	h := &Handler{
		Users:       users,
		Cache:       cache,
		Signer:      signer,
		Mailer:      mail,
		Log:         log,
		FrontendURL: testFrontendURL,
		Production:  false,
	}
	return &harness{
		router:  NewRouter(h, NewLimiter(testRedis, log), log),
		handler: h,
		users:   users,
		cache:   cache,
		signer:  signer,
		mail:    mail,
	}
}

var ipCounter atomic.Int64

// Every request gets its own client address unless a test says otherwise.
// The rate limiter counts per IP against a shared Redis, so tests that reused
// one address would throttle each other — and would do it intermittently,
// depending on order.
func freshIP() string {
	n := ipCounter.Add(1)
	return fmt.Sprintf("10.%d.%d.%d", (n>>16)&0xff, (n>>8)&0xff, n&0xff)
}

type reqOpt func(*http.Request)

func fromIP(ip string) reqOpt {
	return func(r *http.Request) { r.Header.Set("X-Forwarded-For", ip) }
}

func (h *harness) post(t *testing.T, path string, body any, opts ...reqOpt) *httptest.ResponseRecorder {
	t.Helper()
	var payload []byte
	if body != nil {
		var err error
		payload, err = json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
	}
	r := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(payload))
	r.Header.Set("content-type", "application/json")
	r.Header.Set("User-Agent", "vessel-auth-test")
	r.Header.Set("X-Forwarded-For", freshIP())
	for _, o := range opts {
		o(r)
	}
	w := httptest.NewRecorder()
	h.router.ServeHTTP(w, r)
	return w
}

func uniqueEmail(t *testing.T) string {
	t.Helper()
	clean := strings.NewReplacer("/", "-", "_", "-").Replace(t.Name())
	return fmt.Sprintf("%s-%d@example.com", clean, time.Now().UnixNano())
}

func decode[T any](t *testing.T, w *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
		t.Fatalf("decode %s: %v", w.Body.String(), err)
	}
	return v
}

func cookieOf(w *httptest.ResponseRecorder, name string) *http.Cookie {
	for _, c := range (&http.Response{Header: w.Header()}).Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// registerUser creates an account and returns the response.
func (h *harness) registerUser(t *testing.T, email, password string) *httptest.ResponseRecorder {
	t.Helper()
	return h.post(t, PathRegister, map[string]string{
		"email": email, "password": password, "name": "Test User",
	})
}

func (h *harness) sessionExists(t *testing.T, id string) bool {
	t.Helper()
	_, err := h.users.FindSessionByID(context.Background(), id)
	if err == nil {
		return true
	}
	if errors.Is(err, pg.ErrNotFound) {
		return false
	}
	t.Fatalf("FindSessionByID: %v", err)
	return false
}

// ── Registration ─────────────────────────────────────────────────────────────

// Case #1 of the table: 201, user + tokens, and the refresh cookie.
func TestRegisterReturnsPairAndSetsTheRefreshCookie(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)

	w := h.registerUser(t, email, "hunter2hunter2")
	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201: %s", w.Code, w.Body)
	}

	got := decode[authResponse](t, w)
	if got.User.Email != strings.ToLower(email) {
		t.Errorf("email = %q, want it lowercased to %q", got.User.Email, strings.ToLower(email))
	}
	if got.User.ID == "" || got.User.Handle == "" || got.User.Name != "Test User" {
		t.Errorf("profile is incomplete: %+v", got.User)
	}
	if got.User.EmailVerified {
		t.Error("a fresh registration must not be email-verified")
	}
	if !strings.HasSuffix(got.User.CreatedAt, "Z") {
		t.Errorf("createdAt = %q, want a JS toISOString()-shaped value", got.User.CreatedAt)
	}
	if got.Tokens.ExpiresIn != int(testAccessTTL.Seconds()) {
		t.Errorf("expiresIn = %d, want the ACCESS ttl %d", got.Tokens.ExpiresIn, int(testAccessTTL.Seconds()))
	}

	// The refresh token's jti IS the session id, and there is a row under it.
	claims, err := h.signer.Verify(got.Tokens.RefreshToken, token.TypeRefresh)
	if err != nil {
		t.Fatalf("the refresh token it just issued does not verify: %v", err)
	}
	if claims.Subject != got.User.ID {
		t.Errorf("refresh sub = %q, want the new user id %q", claims.Subject, got.User.ID)
	}
	if !h.sessionExists(t, claims.ID) {
		t.Errorf("no session row under the refresh token's jti %q — the token is unrevocable", claims.ID)
	}
	if _, err := h.signer.Verify(got.Tokens.AccessToken, token.TypeAccess); err != nil {
		t.Errorf("the access token does not verify: %v", err)
	}

	// Spec §1: the cookie's attributes, all of them.
	c := cookieOf(w, refreshCookieName)
	if c == nil {
		t.Fatal("no refreshToken cookie was set")
	}
	if c.Value != got.Tokens.RefreshToken {
		t.Error("the cookie holds a different token from the body")
	}
	if c.Path != "/auth" {
		t.Errorf("cookie Path = %q, want /auth — it must never be sent to a data route", c.Path)
	}
	if !c.HttpOnly {
		t.Error("cookie is not HttpOnly — the whole point is that JavaScript cannot read it")
	}
	if c.Secure {
		t.Error("cookie is Secure outside production — it would be dropped over plain http on localhost")
	}
	if c.SameSite != http.SameSiteLaxMode {
		t.Errorf("cookie SameSite = %v, want Lax outside production", c.SameSite)
	}
	if c.MaxAge != int(testRefreshTTL.Seconds()) {
		t.Errorf("cookie Max-Age = %d, want the refresh ttl %d", c.MaxAge, int(testRefreshTTL.Seconds()))
	}
}

// Case #5: registration fires the verification OTP, and the keys the verify and
// resend endpoints read exist once it has returned.
func TestRegisterWritesTheOTPKeys(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)

	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201: %s", w.Code, w.Body)
	}

	ctx := context.Background()
	for _, key := range []string{rds.OTPVerifyKey(email), rds.OTPCooldownKey(email)} {
		n, err := testRedis.Exists(ctx, key).Result()
		if err != nil {
			t.Fatalf("EXISTS %s: %v", key, err)
		}
		if n == 0 {
			t.Errorf("%s does not exist after registration", key)
		}
	}
	// The stored value is `{sha256(code)}:{userId}` — never the code itself.
	state, err := h.cache.ReadOTP(ctx, email)
	if err != nil {
		t.Fatalf("ReadOTP: %v", err)
	}
	if state.UserID == "" || len(state.CodeHash) != 64 {
		t.Errorf("otp state = %+v, want a 64-char hash and a user id", state)
	}
}

// Case #2: a duplicate email is the ONE place registration may admit an address
// exists — the enumeration is inherent to the operation.
func TestRegisterDuplicateEmailIsConflict(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)

	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("first registration: %d %s", w.Code, w.Body)
	}
	w := h.registerUser(t, email, "hunter2hunter2")
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", w.Code, w.Body)
	}
	body := decode[envelope](t, w)
	if body.Error.Code != CodeConflict || body.Error.Message != msgEmailTaken {
		t.Errorf("got %s/%q, want CONFLICT/%q", body.Error.Code, body.Error.Message, msgEmailTaken)
	}
}

// Email case is not identity. `Sam@x.com` and `sam@x.com` are one account, or
// the next OAuth sign-in creates a second row for the same person.
func TestRegisterIsCaseInsensitiveAboutTheAddress(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)

	if w := h.registerUser(t, strings.ToUpper(email), "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("first registration: %d %s", w.Code, w.Body)
	}
	if w := h.registerUser(t, strings.ToLower(email), "hunter2hunter2"); w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 for the same address in another casing: %s", w.Code, w.Body)
	}
}

// Case #3.
func TestRegisterRejectsAShortPassword(t *testing.T) {
	h := newHarness(t)
	w := h.post(t, PathRegister, map[string]string{
		"email": uniqueEmail(t), "password": "short", "name": "Test User",
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body)
	}
	if got := decode[envelope](t, w); got.Error.Code != CodeValidation {
		t.Errorf("code = %s, want VALIDATION_ERROR", got.Error.Code)
	}
}

// ── Login ────────────────────────────────────────────────────────────────────

// Case #6.
func TestLoginSucceedsAndSetsTheCookie(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}

	w := h.post(t, PathLogin, map[string]string{"email": email, "password": "hunter2hunter2"})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	got := decode[authResponse](t, w)
	if got.Tokens.AccessToken == "" || got.Tokens.RefreshToken == "" {
		t.Fatal("login returned an empty token pair")
	}
	if c := cookieOf(w, refreshCookieName); c == nil || c.Value != got.Tokens.RefreshToken {
		t.Error("login did not set the refresh cookie to the token it issued")
	}
}

// Cases #7, #8, #9 — the anti-enumeration contract. The three failures must be
// indistinguishable, so this compares the RAW BYTES rather than the decoded
// fields: a difference in whitespace or key order is still a distinguisher.
func TestLoginFailuresAreByteIdentical(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	known := uniqueEmail(t)
	if w := h.registerUser(t, known, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	// An OAuth-only account: real, findable, and with a NULL password hash.
	oauthEmail := uniqueEmail(t)
	if _, err := h.users.CreateOAuthUser(ctx, oauthEmail, "OAuth User", "google", fmt.Sprintf("g-%d", time.Now().UnixNano())); err != nil {
		t.Fatalf("CreateOAuthUser: %v", err)
	}

	responses := map[string]*httptest.ResponseRecorder{
		"unknown address": h.post(t, PathLogin, map[string]string{"email": uniqueEmail(t), "password": "hunter2hunter2"}),
		"wrong password":  h.post(t, PathLogin, map[string]string{"email": known, "password": "the-wrong-one"}),
		"oauth-only":      h.post(t, PathLogin, map[string]string{"email": oauthEmail, "password": "hunter2hunter2"}),
	}

	const want = `{"error":{"code":"UNAUTHORIZED","message":"Invalid email or password"}}`
	for name, w := range responses {
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s: status = %d, want 401", name, w.Code)
		}
		if got := strings.TrimSpace(w.Body.String()); got != want {
			t.Errorf("%s: body = %s\nwant %s", name, got, want)
		}
		if cookieOf(w, refreshCookieName) != nil {
			t.Errorf("%s: a failed login set a refresh cookie", name)
		}
	}
}

// The message being identical is only half of it: a login that skips bcrypt for
// an unknown address answers in single-digit milliseconds and leaks the same
// fact through the clock. Both no-hash paths run a dummy compare of the same
// cost, so this asserts the unknown-address path spends real time.
func TestUnknownAddressStillPaysForABcryptCompare(t *testing.T) {
	h := newHarness(t)

	start := time.Now()
	w := h.post(t, PathLogin, map[string]string{"email": uniqueEmail(t), "password": "hunter2hunter2"})
	elapsed := time.Since(start)

	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
	// A bcrypt at cost 12 is ~200-400 ms on this class of machine. 50 ms is far
	// below any real compare and far above "we skipped it", so the assertion
	// holds on a slow CI box without becoming a timing flake.
	if elapsed < 50*time.Millisecond {
		t.Errorf("an unknown address answered in %v — too fast to have run a bcrypt compare, which makes the response time an existence oracle", elapsed)
	}
}

// Login is 10/min per IP (AuthContract). The 11th is a 429.
func TestLoginIsRateLimitedPerIP(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	ip := freshIP()
	body := map[string]string{"email": email, "password": "the-wrong-one"}

	for i := 1; i <= loginPerMinute; i++ {
		if w := h.post(t, PathLogin, body, fromIP(ip)); w.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: status = %d, want 401 (still inside the limit)", i, w.Code)
		}
	}
	w := h.post(t, PathLogin, body, fromIP(ip))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("attempt %d: status = %d, want 429", loginPerMinute+1, w.Code)
	}
	if got := decode[envelope](t, w); got.Error.Code != CodeTooManyRequests {
		t.Errorf("code = %s, want TOO_MANY_REQUESTS", got.Error.Code)
	}
	if w.Header().Get("Retry-After") == "" {
		t.Error("a 429 with no Retry-After tells a well-behaved client nothing")
	}

	// Another address is unaffected: the counter is per IP, not global.
	if w := h.post(t, PathLogin, body); w.Code == http.StatusTooManyRequests {
		t.Error("a different client IP was throttled by this one's budget")
	}
}
