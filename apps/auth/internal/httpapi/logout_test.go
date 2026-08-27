package httpapi

import (
	"context"
	"net/http"
	"strconv"
	"testing"
	"time"

	"vessel/apps/auth/internal/store/rds"
	"vessel/apps/auth/internal/token"
)

// ── Shared helpers for the authenticated endpoints ───────────────────────────

func withBearer(accessToken string) reqOpt {
	return func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+accessToken) }
}

// loginAs authenticates and returns the pair plus the refresh cookie's value,
// which is what a browser would hold. (withCookie, in refresh_test.go, is what
// presents it.)
func (h *harness) loginAs(t *testing.T, email, password string) (rds.TokenPair, string) {
	t.Helper()
	w := h.post(t, PathLogin, map[string]string{"email": email, "password": password})
	if w.Code != http.StatusOK {
		t.Fatalf("login status = %d, want 200: %s", w.Code, w.Body)
	}
	c := cookieOf(w, refreshCookieName)
	if c == nil {
		t.Fatal("login did not set the refresh cookie")
	}
	return decode[authResponse](t, w).Tokens, c.Value
}

// jtiOf reads the blocklistable id out of an access token. Nothing in the
// response body carries it — it is a claim — and logout's whole job is to
// revoke it, so a test cannot assert the revocation without reading it.
func (h *harness) jtiOf(t *testing.T, accessToken string) string {
	t.Helper()
	claims, err := h.signer.Verify(accessToken, token.TypeAccess)
	if err != nil {
		t.Fatalf("verify access token: %v", err)
	}
	return claims.ID
}

func (h *harness) sessionCount(t *testing.T, userID string) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM sessions WHERE user_id = $1`, userID).Scan(&n); err != nil {
		t.Fatalf("count sessions: %v", err)
	}
	return n
}

func (h *harness) keyExists(t *testing.T, key string) bool {
	t.Helper()
	n, err := testRedis.Exists(context.Background(), key).Result()
	if err != nil {
		t.Fatalf("EXISTS %s: %v", key, err)
	}
	return n > 0
}

// ── The bearer guard ─────────────────────────────────────────────────────────

// The three ways in are the three the TypeScript plugin has, and the messages
// are byte-identical to its own — a client can meet either guard for one token.
func TestBearerGuardRejectsWhatItShould(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	pair, _ := h.loginAs(t, email, "hunter2hunter2")

	cases := []struct {
		name    string
		opts    []reqOpt
		message string
	}{
		{"no header at all", nil, msgMissingAuthHeader},
		{"the token without the scheme", []reqOpt{func(r *http.Request) {
			r.Header.Set("Authorization", pair.AccessToken)
		}}, msgMissingAuthHeader},
		{"a different scheme", []reqOpt{func(r *http.Request) {
			r.Header.Set("Authorization", "Basic "+pair.AccessToken)
		}}, msgMissingAuthHeader},
		{"garbage where the token goes", []reqOpt{withBearer("a.b.c")}, msgInvalidAccess},
		// The type claim is the only thing separating the two tokens: both are
		// signed by the same key with the same issuer, and the refresh token is
		// the one the browser sends to /auth on every call.
		{"a REFRESH token as the bearer", []reqOpt{withBearer(pair.RefreshToken)}, msgInvalidAccess},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := h.post(t, PathLogout, nil, c.opts...)
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401: %s", w.Code, w.Body)
			}
			got := decode[envelope](t, w)
			if got.Error.Message != c.message {
				t.Errorf("message = %q, want %q", got.Error.Message, c.message)
			}
			if got.Error.Code != CodeUnauthorized {
				t.Errorf("code = %q, want %q", got.Error.Code, CodeUnauthorized)
			}
		})
	}
}

// ── Logout ───────────────────────────────────────────────────────────────────

// Case #16: 200, the cookie cleared, `revoked:{jti}` set, the session gone.
func TestLogoutRevokesTheTokenAndTheSession(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	pair, cookie := h.loginAs(t, email, "hunter2hunter2")
	jti := h.jtiOf(t, pair.AccessToken)
	sessionID := h.jtiOfRefresh(t, pair.RefreshToken)

	w := h.post(t, PathLogout, nil, withBearer(pair.AccessToken),
		withCookie(refreshCookieName, cookie))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	if got := decode[messageResponse](t, w).Message; got != msgLoggedOut {
		t.Errorf("message = %q, want %q", got, msgLoggedOut)
	}

	if !h.keyExists(t, rds.RevokedJTIKey(jti)) {
		t.Error("revoked:{jti} was not written — the access token still works everywhere")
	}
	if h.sessionExists(t, sessionID) {
		t.Error("the session named by the refresh token survived logout")
	}

	// The cleared cookie must repeat path/secure/samesite or the browser will
	// not overwrite the one that is already there.
	cleared := cookieOf(w, refreshCookieName)
	if cleared == nil {
		t.Fatal("logout did not send a Set-Cookie to clear the refresh cookie")
	}
	if cleared.Value != "" {
		t.Errorf("cleared cookie value = %q, want empty", cleared.Value)
	}
	if cleared.Path != refreshCookiePath {
		t.Errorf("cleared cookie path = %q, want %q", cleared.Path, refreshCookiePath)
	}
	if cleared.MaxAge > 0 {
		t.Errorf("cleared cookie MaxAge = %d, want it expired", cleared.MaxAge)
	}
}

// Case #18: the blocklisted token is refused, with the message the TS plugin
// uses. This is the in-process half of the cross-service proof — the other half
// is the TypeScript API rejecting the same token, which only a live run shows.
func TestARevokedAccessTokenIsRefused(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	pair, cookie := h.loginAs(t, email, "hunter2hunter2")

	if w := h.post(t, PathLogout, nil, withBearer(pair.AccessToken),
		withCookie(refreshCookieName, cookie)); w.Code != http.StatusOK {
		t.Fatalf("first logout: %d %s", w.Code, w.Body)
	}

	w := h.post(t, PathLogout, nil, withBearer(pair.AccessToken))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 for a revoked token: %s", w.Code, w.Body)
	}
	if got := decode[envelope](t, w).Error.Message; got != msgTokenRevoked {
		t.Errorf("message = %q, want %q", got, msgTokenRevoked)
	}
}

// Case #17: logout NEVER fails on the refresh token. A client that cannot log
// out because its cookie expired is a client whose access token stays valid.
func TestLogoutIgnoresAnUnusableRefreshToken(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}

	for _, body := range []any{
		nil,
		map[string]string{"refreshToken": "not-a-token"},
		map[string]string{"refreshToken": ""},
	} {
		pair, _ := h.loginAs(t, email, "hunter2hunter2")
		jti := h.jtiOf(t, pair.AccessToken)

		w := h.post(t, PathLogout, body, withBearer(pair.AccessToken))
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d for body %v, want 200 — logout never fails: %s", w.Code, body, w.Body)
		}
		// The half that DOES have to happen still happened.
		if !h.keyExists(t, rds.RevokedJTIKey(jti)) {
			t.Errorf("body %v: the access token was not blocklisted", body)
		}
	}
}

// The body is the migration affordance /auth/refresh keeps, and logout honours
// it too: a frontend that predates the cookie still revokes its session.
func TestLogoutAcceptsTheRefreshTokenInTheBody(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	pair, _ := h.loginAs(t, email, "hunter2hunter2")
	sessionID := h.jtiOfRefresh(t, pair.RefreshToken)

	w := h.post(t, PathLogout, map[string]string{"refreshToken": pair.RefreshToken},
		withBearer(pair.AccessToken))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	if h.sessionExists(t, sessionID) {
		t.Error("the session named in the body survived logout")
	}
}

// ── Logout everywhere ────────────────────────────────────────────────────────

// The property this endpoint exists for, and the one a rewrite drops: deleting
// session rows kills REFRESH tokens only. Without the epoch bump the OTHER
// device's access token keeps working for the whole of JWT_ACCESS_EXPIRY.
func TestLogoutAllEndsEverySessionAndEveryAccessToken(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	reg := h.registerUser(t, email, "hunter2hunter2")
	if reg.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", reg.Code, reg.Body)
	}
	userID := decode[authResponse](t, reg).User.ID

	// Two devices, so the session sweep has more than the current row to take.
	first, _ := h.loginAs(t, email, "hunter2hunter2")
	if _, _ = h.loginAs(t, email, "hunter2hunter2"); h.sessionCount(t, userID) < 2 {
		t.Fatalf("expected at least 2 sessions before logout-all, got %d", h.sessionCount(t, userID))
	}

	// > [!important] THE OTHER DEVICE'S TOKEN IS MINTED SECONDS OLDER ON PURPOSE.
	// > `iat` has whole-second granularity and the epoch is milliseconds, so a
	// > token minted in the SAME second as the bump compares equal and survives
	// > it — deliberately (case #25), or a reset would kill the token it just
	// > issued. A test that logged in and immediately logged out everywhere
	// > would therefore be asserting the wrong half of that rule, and would
	// > pass or fail depending on which side of a second boundary it ran.
	// > Five seconds of `iat` is what a real second device has.
	otherDevice, _, err := h.signer.SignAccess(userID, time.Now().Add(-5*time.Second))
	if err != nil {
		t.Fatalf("mint the other device's token: %v", err)
	}

	w := h.post(t, PathLogoutAll, nil, withBearer(first.AccessToken))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	if got := decode[messageResponse](t, w).Message; got != msgLoggedOutAll {
		t.Errorf("message = %q, want %q", got, msgLoggedOutAll)
	}

	if n := h.sessionCount(t, userID); n != 0 {
		t.Errorf("%d session rows survived logout-all, want 0", n)
	}
	if !h.keyExists(t, rds.UserEpochKey(userID)) {
		t.Fatal("revoked:user:{id} was not written — every other device's ACCESS token still works")
	}

	// The other device's token was never named by anything. Only the epoch can
	// kill it.
	other := h.post(t, PathLogout, nil, withBearer(otherDevice))
	if other.Code != http.StatusUnauthorized {
		t.Fatalf("the second device's token still works: %d %s", other.Code, other.Body)
	}
	if got := decode[envelope](t, other).Error.Message; got != msgTokenRevoked {
		t.Errorf("message = %q, want %q", got, msgTokenRevoked)
	}
}

// > [!important] THE EPOCH COMPARISON IS STRICTLY LESS-THAN, AND THIS IS WHY.
// > JWT `iat` has whole-second granularity while the epoch is milliseconds, so
// > a token minted in the same second as the write compares EQUAL. If that were
// > rejected, logging out everywhere — or resetting a password — would
// > invalidate the replacement token the same request just issued, and the user
// > would be signed out immediately after signing in.
func TestATokenMintedAtTheEpochSurvivesIt(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	reg := h.registerUser(t, email, "hunter2hunter2")
	if reg.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", reg.Code, reg.Body)
	}
	userID := decode[authResponse](t, reg).User.ID

	first, _ := h.loginAs(t, email, "hunter2hunter2")
	if w := h.post(t, PathLogoutAll, nil, withBearer(first.AccessToken)); w.Code != http.StatusOK {
		t.Fatalf("logout-all: %d %s", w.Code, w.Body)
	}

	// Read the epoch back and mint a token whose iat is the SAME SECOND. Using
	// the stored value rather than time.Now() makes this deterministic instead
	// of dependent on how fast the test ran.
	raw, err := h.cache.UserEpoch(context.Background(), userID)
	if err != nil {
		t.Fatalf("read epoch: %v", err)
	}
	if rds.IsTokenIssuedBeforeEpoch(parseEpochSeconds(t, raw), raw) {
		t.Fatal("a token minted in the epoch's own second was treated as revoked")
	}

	// And the real path: a fresh login after the bump works.
	afterwards, _ := h.loginAs(t, email, "hunter2hunter2")
	w := h.post(t, PathLogout, nil, withBearer(afterwards.AccessToken))
	if w.Code != http.StatusOK {
		t.Fatalf("a token minted AFTER logout-all was rejected: %d %s", w.Code, w.Body)
	}
}

// parseEpochSeconds turns the stored millisecond epoch into the `iat` a token
// minted in that same second would carry.
func parseEpochSeconds(t *testing.T, rawMs string) int64 {
	t.Helper()
	ms, err := strconv.ParseInt(rawMs, 10, 64)
	if err != nil {
		t.Fatalf("epoch %q is not a number of milliseconds: %v", rawMs, err)
	}
	return ms / 1000
}

// jtiOfRefresh reads the SESSION ID out of a refresh token — for a refresh
// token the jti is the session id, which is what makes one row deletion revoke
// exactly one token.
func (h *harness) jtiOfRefresh(t *testing.T, refreshToken string) string {
	t.Helper()
	claims, err := h.signer.Verify(refreshToken, token.TypeRefresh)
	if err != nil {
		t.Fatalf("verify refresh token: %v", err)
	}
	return claims.ID
}
