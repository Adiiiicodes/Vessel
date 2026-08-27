package httpapi

import (
	"crypto/rand"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"context"

	"vessel/apps/auth/internal/store/pg"
	"vessel/apps/auth/internal/store/rds"
	"vessel/apps/auth/internal/token"
)

// withCookie presents the refresh token the way a browser does — the transport
// the endpoint is actually built for.
func withCookie(name, value string) reqOpt {
	return func(r *http.Request) { r.AddCookie(&http.Cookie{Name: name, Value: value}) }
}

// ── Refresh: rotation, and the grace window ──────────────────────────────────

// newSession registers a user and returns its first refresh token.
func (h *harness) newSession(t *testing.T) (email, refreshToken, sessionID string) {
	t.Helper()
	email = uniqueEmail(t)
	w := h.registerUser(t, email, "hunter2hunter2")
	if w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	got := decode[authResponse](t, w)
	claims, err := h.signer.Verify(got.Tokens.RefreshToken, token.TypeRefresh)
	if err != nil {
		t.Fatalf("verify refresh: %v", err)
	}
	return email, got.Tokens.RefreshToken, claims.ID
}

// Case #10: refresh returns a NEW pair, and re-sets the cookie.
//
// This refreshes IMMEDIATELY after registering, which is the case that catches
// the same-second collision: every claim of a rotated refresh token except
// `iat`/`exp` is fixed by the session it belongs to, so a mint inside the same
// whole second as the previous one produces the identical token unless
// something forces it not to. See mintRotated.
func TestRefreshRotatesTheToken(t *testing.T) {
	h := newHarness(t)
	_, old, sessionID := h.newSession(t)

	w := h.post(t, PathRefresh, nil, withCookie(refreshCookieName, old))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	got := decode[refreshResponse](t, w)
	if got.Tokens.RefreshToken == old {
		t.Fatal("refresh returned the SAME refresh token — nothing rotated")
	}
	if got.Tokens.RefreshToken == "" || got.Tokens.AccessToken == "" {
		t.Fatalf("refresh returned an empty pair — the response is {tokens:{…}}, not a bare pair: %s", w.Body)
	}
	if c := cookieOf(w, refreshCookieName); c == nil || c.Value != got.Tokens.RefreshToken {
		t.Error("refresh did not re-set the cookie to the rotated token")
	}
	// Same session, still alive: rotation replaces the credential, not the session.
	claims, err := h.signer.Verify(got.Tokens.RefreshToken, token.TypeRefresh)
	if err != nil {
		t.Fatalf("verify rotated token: %v", err)
	}
	if claims.ID != sessionID {
		t.Errorf("rotated token's jti = %q, want the same session %q", claims.ID, sessionID)
	}
	if !h.sessionExists(t, sessionID) {
		t.Error("the session was deleted by a legitimate rotation")
	}
}

// A rotation that happens in the same second as the token it replaces must
// still produce a different token — and, more to the point, must still take the
// old one out of circulation. Asserted separately from the case-#10 test
// because that one would pass on the 1-in-N runs that straddle a second
// boundary, and this is the property the CAS depends on.
func TestRotationChangesTheTokenEvenWithinOneSecond(t *testing.T) {
	h := newHarness(t)
	_, old, sessionID := h.newSession(t)

	w := h.post(t, PathRefresh, nil, withCookie(refreshCookieName, old))
	if w.Code != http.StatusOK {
		t.Fatalf("refresh: %d %s", w.Code, w.Body)
	}
	rotated := decode[refreshResponse](t, w).Tokens.RefreshToken
	if rotated == old {
		t.Fatal("the rotated token is byte-identical to the consumed one — the CAS predicate still matches, so nothing was revoked")
	}

	// The row now holds the new token's hash, which is what makes the old one
	// stale. Proved by the CAS itself: rotating with the OLD token must lose.
	won, err := h.users.RotateSession(context.Background(), sessionID,
		pg.HashToken(old), "irrelevant", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("RotateSession: %v", err)
	}
	if won {
		t.Error("the consumed token still wins the compare-and-swap — it was never actually consumed")
	}
}

// > CASE #11 — THE PROPERTY MOST LIKELY TO BE LOST IN A REWRITE.
//
// Two tabs share one cookie and refresh in the same instant. Exactly one wins
// the compare-and-swap; the loser must collect the SAME pair the winner issued,
// not its own tokens and not a 401. Without this, the user is logged out of a
// session they were actively using, and it only happens to people with two tabs
// open — which is to say, intermittently and unreproducibly.
func TestConcurrentRefreshesReturnTheIdenticalPair(t *testing.T) {
	h := newHarness(t)
	_, old, sessionID := h.newSession(t)

	var wg sync.WaitGroup
	results := make([]*httptest.ResponseRecorder, 2)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i] = h.post(t, PathRefresh, nil, withCookie(refreshCookieName, old))
		}(i)
	}
	wg.Wait()

	for i, w := range results {
		if w.Code != http.StatusOK {
			t.Fatalf("request %d: status = %d, want 200 — the loser of the CAS was treated as a replay: %s", i, w.Code, w.Body)
		}
	}
	a := decode[refreshResponse](t, results[0])
	b := decode[refreshResponse](t, results[1])
	if a.Tokens != b.Tokens {
		t.Errorf("the two requests got DIFFERENT pairs:\n  %+v\n  %+v", a.Tokens, b.Tokens)
	}
	if !h.sessionExists(t, sessionID) {
		t.Error("the session was revoked by two legitimate concurrent refreshes")
	}
	// And the pair they share is the one actually stored: the loser's tokens
	// must be usable, not just equal to each other.
	if w := h.post(t, PathRefresh, nil, withCookie(refreshCookieName, a.Tokens.RefreshToken)); w.Code != http.StatusOK {
		t.Errorf("the shared pair does not work for a subsequent refresh: %d %s", w.Code, w.Body)
	}
}

// Case #12: the same token replayed AFTER the grace window is evidence the
// token leaked — the session is deleted and the caller gets a 401.
//
// The window is elapsed here by deleting the cache key rather than sleeping 15
// seconds: the key expiring IS what ends the window, and a test that sleeps
// would add 15 s to every run to assert the same thing.
func TestReplayAfterTheGraceWindowRevokesTheSession(t *testing.T) {
	h := newHarness(t)
	_, old, sessionID := h.newSession(t)

	if w := h.post(t, PathRefresh, nil, withCookie(refreshCookieName, old)); w.Code != http.StatusOK {
		t.Fatalf("first refresh: %d %s", w.Code, w.Body)
	}
	if err := testRedis.Del(context.Background(), rds.RefreshReplayKey(old)).Err(); err != nil {
		t.Fatalf("expire the grace window: %v", err)
	}

	w := h.post(t, PathRefresh, nil, withCookie(refreshCookieName, old))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 for a replayed token: %s", w.Code, w.Body)
	}
	if got := decode[envelope](t, w); got.Error.Message != msgRefreshRevoked {
		t.Errorf("message = %q, want %q", got.Error.Message, msgRefreshRevoked)
	}
	if h.sessionExists(t, sessionID) {
		t.Error("the session survived a replay — reuse detection must revoke it")
	}
}

// Case #13: an expired session is rejected BEFORE rotation is attempted, and
// its row deleted. Rotating first would refresh `expires_at` and resurrect a
// session that had already ended.
func TestExpiredSessionIsRejectedAndDeleted(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	email := uniqueEmail(t)

	w := h.registerUser(t, email, "hunter2hunter2")
	if w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	userID := decode[authResponse](t, w).User.ID

	// A session whose row expired an hour ago, holding a token that has not.
	// The token is fine; the session is not, and the session is what counts.
	expired, err := h.signer.SignRefresh(userID, uuidLike(t), time.Now())
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	claims, err := h.signer.Verify(expired, token.TypeRefresh)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if _, err := h.users.CreateSessionWithID(ctx, claims.ID, userID, expired,
		time.Now().Add(-time.Hour), nil, nil); err != nil {
		t.Fatalf("CreateSessionWithID: %v", err)
	}

	got := h.post(t, PathRefresh, nil, withCookie(refreshCookieName, expired))
	if got.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", got.Code, got.Body)
	}
	if body := decode[envelope](t, got); body.Error.Message != msgSessionExpired {
		t.Errorf("message = %q, want %q", body.Error.Message, msgSessionExpired)
	}
	if h.sessionExists(t, claims.ID) {
		t.Error("an expired session must be deleted on sight")
	}
}

// Case #14.
func TestGarbageRefreshTokenIsRejected(t *testing.T) {
	h := newHarness(t)
	for _, tok := range []string{"garbage", "a.b.c", ""} {
		w := h.post(t, PathRefresh, map[string]string{"refreshToken": tok})
		if w.Code != http.StatusUnauthorized {
			t.Errorf("token %q: status = %d, want 401", tok, w.Code)
		}
	}
}

// Case #15: both tokens are signed by the same key with the same issuer, so the
// `type` claim is the ONLY thing between an access token and a refresh
// credential. A verifier that skips it accepts an access token here.
func TestAccessTokenPresentedAsRefreshIsRejected(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	w := h.registerUser(t, email, "hunter2hunter2")
	if w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	access := decode[authResponse](t, w).Tokens.AccessToken

	got := h.post(t, PathRefresh, nil, withCookie(refreshCookieName, access))
	if got.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 for an access token used as a refresh token: %s", got.Code, got.Body)
	}
}

// The cookie is the real transport; the body is a migration affordance for
// frontends that predate it, and the cookie wins when both are present.
func TestRefreshPrefersTheCookieOverTheBody(t *testing.T) {
	h := newHarness(t)
	_, good, _ := h.newSession(t)

	w := h.post(t, PathRefresh, map[string]string{"refreshToken": "garbage"},
		withCookie(refreshCookieName, good))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 — the cookie must take precedence: %s", w.Code, w.Body)
	}
}

// A frontend that still posts the token, with no cookie, must keep working.
func TestRefreshAcceptsTheTokenInTheBody(t *testing.T) {
	h := newHarness(t)
	_, good, _ := h.newSession(t)

	w := h.post(t, PathRefresh, map[string]string{"refreshToken": good})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
}

func TestRefreshWithNoTokenAtAll(t *testing.T) {
	h := newHarness(t)
	w := h.post(t, PathRefresh, nil)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
	if got := decode[envelope](t, w); got.Error.Message != msgMissingRefresh {
		t.Errorf("message = %q, want %q", got.Error.Message, msgMissingRefresh)
	}
}

// uuidLike returns a fresh uuid for a session id that is not yet in the table.
func uuidLike(t *testing.T) string {
	t.Helper()
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatalf("rand: %v", err)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// THE DEFECT THE M2 EXIT REVIEW FOUND (T061).
//
// A refresh, two concurrent refreshes, and then the FIRST token replayed 20
// seconds later — long after the 15-second grace — answered 200. It should have
// been 401 with the session revoked, and the probe that isolated it showed why:
// the third mint reproduced the first token exactly.
//
// This sets up that state directly rather than racing the clock for it. The
// session's current token was signed one second ahead (which is what
// mintRotated does to escape a same-second collision), and its consumed
// predecessor was signed at the wall clock's current second — so a rotation
// that signs at `now` re-mints the predecessor, byte for byte.
//
// Note the asymmetry: with mintAfter this passes ALWAYS, because iat is forced
// strictly forward. Without it, it fails whenever the request lands in the same
// second the ancestor was signed in — which is the common case here and was the
// case in the live run, but is a race, so a green run of this test on unfixed
// code would not be evidence of anything.
func TestRotationNeverReproducesATokenFromTwoStepsBack(t *testing.T) {
	h := newHarness(t)
	_, first, sessionID := h.newSession(t)
	claims, err := h.signer.Verify(first, token.TypeRefresh)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	userID := claims.Subject

	base := time.Now().Truncate(time.Second)
	ancestor, err := h.signer.SignRefresh(userID, sessionID, base)
	if err != nil {
		t.Fatalf("sign ancestor: %v", err)
	}
	current, err := h.signer.SignRefresh(userID, sessionID, base.Add(time.Second))
	if err != nil {
		t.Fatalf("sign current: %v", err)
	}
	if ancestor == current {
		t.Fatal("the fixture is wrong: the two tokens must differ")
	}
	if _, err := testPool.Exec(context.Background(),
		`UPDATE sessions SET refresh_token_hash = $1 WHERE id = $2`,
		pg.HashToken(current), sessionID); err != nil {
		t.Fatalf("plant the session state: %v", err)
	}

	w := h.post(t, PathRefresh, nil, withCookie(refreshCookieName, current))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	got := decode[refreshResponse](t, w).Tokens.RefreshToken

	if got == ancestor {
		t.Fatal("the rotation re-minted the CONSUMED token from two steps back — " +
			"a retired credential is the session's current one again, and its " +
			"replay will not be detected. See mintAfter.")
	}
	if got == current {
		t.Fatal("the rotation returned the token it was given — nothing rotated")
	}

	// And the chain moved forward, which is the property rather than the symptom.
	rotated, err := h.signer.Verify(got, token.TypeRefresh)
	if err != nil {
		t.Fatalf("verify rotated: %v", err)
	}
	if rotated.IssuedAt <= base.Add(time.Second).Unix() {
		t.Errorf("rotated iat = %d, want strictly after the presented token's %d",
			rotated.IssuedAt, base.Add(time.Second).Unix())
	}
}
