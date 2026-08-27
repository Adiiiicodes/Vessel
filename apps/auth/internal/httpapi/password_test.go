package httpapi

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"vessel/apps/auth/internal/mailer"
	"vessel/apps/auth/internal/store/rds"
)

// resetKeyCount counts the reset tokens currently in Redis.
//
// Cases #19 and #20 assert that NOTHING is written for an unknown or
// OAuth-only address, and "nothing" is only checkable as a count — the key is
// named by a hash of a token that, in those cases, was never generated.
func resetKeyCount(t *testing.T) int {
	t.Helper()
	keys, err := testRedis.Keys(context.Background(), "pwreset:*").Result()
	if err != nil {
		t.Fatalf("KEYS pwreset:*: %v", err)
	}
	return len(keys)
}

// tokenFromResetLink pulls the raw token back out of the emailed URL, which is
// the only place it exists — Redis holds `sha256(token)` and nothing else.
func tokenFromResetLink(t *testing.T, msg mailer.Message) string {
	t.Helper()
	if msg.SecretKind != mailer.SecretResetURL {
		t.Fatalf("message carries a %q, want a reset URL", msg.SecretKind)
	}
	u, err := url.Parse(msg.Secret)
	if err != nil {
		t.Fatalf("reset link %q is not a URL: %v", msg.Secret, err)
	}
	tok := u.Query().Get("token")
	if tok == "" {
		t.Fatalf("reset link %q carries no token", msg.Secret)
	}
	return tok
}

// ── forgot-password ──────────────────────────────────────────────────────────

// Cases #19 and #20: an unknown address and an OAuth-only account both get the
// identical 200, and neither writes a key.
//
// The OAuth-only case is the one worth stating out loud. Minting a reset token
// for an account with no password would let a reset link CREATE one — turning
// "forgot password" into an account-takeover primitive against anyone whose
// mailbox is readable but whose Google account is not.
func TestForgotPasswordIsSilentForAddressesItCannotReset(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	oauthEmail := uniqueEmail(t)
	if _, err := h.users.CreateOAuthUser(ctx, oauthEmail, "OAuth User", "google", "google-"+oauthEmail); err != nil {
		t.Fatalf("CreateOAuthUser: %v", err)
	}

	realEmail := uniqueEmail(t)
	if w := h.registerUser(t, realEmail, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	h.mail.await(t, 1) // the registration OTP, so the counts below are unambiguous

	before := resetKeyCount(t)

	unknown := h.post(t, PathForgotPassword, map[string]string{"email": "nobody-" + uniqueEmail(t)})
	oauth := h.post(t, PathForgotPassword, map[string]string{"email": oauthEmail})
	for name, w := range map[string]int{"unknown": unknown.Code, "oauth-only": oauth.Code} {
		if w != http.StatusOK {
			t.Fatalf("%s address: status = %d, want 200", name, w)
		}
	}
	if got := resetKeyCount(t); got != before {
		t.Errorf("pwreset keys went from %d to %d — one was written for an address with no password", before, got)
	}
	if n := h.mail.count(); n != 1 {
		t.Errorf("%d mails dispatched, want only the registration OTP", n)
	}

	// Case #21: a real account DOES write the key, and the body is the same one
	// the two silent cases returned.
	real := h.post(t, PathForgotPassword, map[string]string{"email": realEmail})
	if real.Code != http.StatusOK {
		t.Fatalf("real address: %d %s", real.Code, real.Body)
	}
	if got := resetKeyCount(t); got != before+1 {
		t.Errorf("pwreset keys = %d, want %d — the real request wrote nothing", got, before+1)
	}
	if real.Body.String() != unknown.Body.String() || real.Body.String() != oauth.Body.String() {
		t.Errorf("the bodies are not identical:\n real:    %s unknown: %s oauth:   %s",
			real.Body, unknown.Body, oauth.Body)
	}
	if got := decode[messageResponse](t, real).Message; got != msgResetLinkSent {
		t.Errorf("message = %q, want %q", got, msgResetLinkSent)
	}

	// The link points at the frontend that can redeem it, with no double slash
	// from the configured base's trailing one.
	link := h.mail.await(t, 2)
	wantPrefix := strings.TrimSuffix(testFrontendURL, "/") + "/reset-password?token="
	if !strings.HasPrefix(link.Secret, wantPrefix) {
		t.Errorf("reset link = %q, want it to start with %q", link.Secret, wantPrefix)
	}
}

// Case #21 again, from the other side: the key is written even when delivery
// fails, so a user whose mail bounced can ask again rather than being stuck.
func TestForgotPasswordStillWritesTheKeyWhenMailFails(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	h.mail.await(t, 1)
	h.mail.fail = errAlwaysFails

	before := resetKeyCount(t)
	w := h.post(t, PathForgotPassword, map[string]string{"email": email})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 with a broken mailer: %s", w.Code, w.Body)
	}
	if got := resetKeyCount(t); got != before+1 {
		t.Errorf("pwreset keys = %d, want %d", got, before+1)
	}
}

// ── reset-password ───────────────────────────────────────────────────────────

// Case #22 and #24 together — the second is the one that makes the first mean
// anything.
//
// > [!warning] DELETING SESSIONS IS ONLY TWO THIRDS OF A PASSWORD RESET.
// > Session rows back REFRESH tokens. An access token is stateless and lives
// > for JWT_ACCESS_EXPIRY, so without the epoch bump the attacker who provoked
// > the reset keeps API access for up to a week — while every test of "can the
// > user log in with the new password" passes.
func TestResetPasswordKillsSessionsAndOutstandingAccessTokens(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	reg := h.registerUser(t, email, "hunter2hunter2")
	if reg.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", reg.Code, reg.Body)
	}
	userID := decode[authResponse](t, reg).User.ID
	h.mail.await(t, 1)

	// The token an attacker is holding when the reset happens.
	//
	// Two things about it are deliberate. It is never presented BEFORE the
	// reset, because /auth/logout would blocklist its jti and the 401 afterwards
	// would then prove the blocklist rather than the epoch — and the epoch is
	// the only mechanism that can reach a token nothing ever named. And its
	// `iat` is five seconds old, because `iat` has whole-second granularity
	// while the epoch is milliseconds: a token minted in the same second as the
	// bump compares EQUAL and survives, deliberately (case #25). A stolen token
	// is by definition older than the reset it provoked.
	stolen, _, err := h.signer.SignAccess(userID, time.Now().Add(-5*time.Second))
	if err != nil {
		t.Fatalf("mint the stolen token: %v", err)
	}

	// A live session, and a token used once to show the guard admits a valid
	// token at all — otherwise a guard that 401s everything would pass this.
	probe, _ := h.loginAs(t, email, "hunter2hunter2")
	if w := h.post(t, PathLogout, nil, withBearer(probe.AccessToken)); w.Code != http.StatusOK {
		t.Fatalf("a live token should be accepted BEFORE the reset: %d %s", w.Code, w.Body)
	}
	if _, _ = h.loginAs(t, email, "hunter2hunter2"); h.sessionCount(t, userID) < 1 {
		t.Fatal("expected a live session before the reset")
	}

	if w := h.post(t, PathForgotPassword, map[string]string{"email": email}); w.Code != http.StatusOK {
		t.Fatalf("forgot-password: %d %s", w.Code, w.Body)
	}
	resetToken := tokenFromResetLink(t, h.mail.await(t, 2))

	if n := h.sessionCount(t, userID); n < 1 {
		t.Fatal("expected at least one live session before the reset")
	}

	w := h.post(t, PathResetPassword, map[string]string{
		"token": resetToken, "newPassword": "brand-new-password",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	if got := decode[messageResponse](t, w).Message; got != msgPasswordReset {
		t.Errorf("message = %q, want %q", got, msgPasswordReset)
	}

	if n := h.sessionCount(t, userID); n != 0 {
		t.Errorf("%d session rows survived the reset, want 0", n)
	}
	if !h.keyExists(t, rds.UserEpochKey(userID)) {
		t.Fatal("revoked:user:{id} was not written — every outstanding ACCESS token still works")
	}

	// Case #24: the token from before the reset is dead, and nothing named it.
	after := h.post(t, PathLogout, nil, withBearer(stolen))
	if after.Code != http.StatusUnauthorized {
		t.Fatalf("the pre-reset access token still works: %d %s", after.Code, after.Body)
	}
	if got := decode[envelope](t, after).Error.Message; got != msgTokenRevoked {
		t.Errorf("message = %q, want %q", got, msgTokenRevoked)
	}

	// Case #23: the reset token is single use.
	replay := h.post(t, PathResetPassword, map[string]string{
		"token": resetToken, "newPassword": "another-new-password",
	})
	if replay.Code != http.StatusUnauthorized {
		t.Fatalf("the reset token was accepted twice: %d %s", replay.Code, replay.Body)
	}
	if got := decode[envelope](t, replay).Error.Message; got != msgInvalidReset {
		t.Errorf("message = %q, want %q", got, msgInvalidReset)
	}

	// And the password really changed, in both directions.
	if w := h.post(t, PathLogin, map[string]string{"email": email, "password": "brand-new-password"}); w.Code != http.StatusOK {
		t.Fatalf("login with the NEW password: %d %s", w.Code, w.Body)
	}
	old := h.post(t, PathLogin, map[string]string{"email": email, "password": "hunter2hunter2"})
	if old.Code != http.StatusUnauthorized {
		t.Fatalf("the OLD password still works: %d %s", old.Code, old.Body)
	}
}

// Case #25: a token minted in the same second as the epoch write must be
// ACCEPTED. The comparison is strictly less-than for exactly this reason — a
// login immediately after a reset would otherwise hand back a token its own
// revocation had already killed.
func TestALoginRightAfterAResetIsNotRevokedByIt(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	if w := h.registerUser(t, email, "hunter2hunter2"); w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	h.mail.await(t, 1)

	if w := h.post(t, PathForgotPassword, map[string]string{"email": email}); w.Code != http.StatusOK {
		t.Fatalf("forgot-password: %d %s", w.Code, w.Body)
	}
	resetToken := tokenFromResetLink(t, h.mail.await(t, 2))

	if w := h.post(t, PathResetPassword, map[string]string{
		"token": resetToken, "newPassword": "brand-new-password",
	}); w.Code != http.StatusOK {
		t.Fatalf("reset: %d %s", w.Code, w.Body)
	}

	// Same second as the epoch, in practice — this runs microseconds later.
	fresh, _ := h.loginAs(t, email, "brand-new-password")
	w := h.post(t, PathLogout, nil, withBearer(fresh.AccessToken))
	if w.Code != http.StatusOK {
		t.Fatalf("the token minted after the reset was rejected: %d %s", w.Code, w.Body)
	}
}

func TestResetPasswordRejectsAnUnknownToken(t *testing.T) {
	h := newHarness(t)
	w := h.post(t, PathResetPassword, map[string]string{
		"token": "not-a-token-anyone-ever-issued", "newPassword": "brand-new-password",
	})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", w.Code, w.Body)
	}
	got := decode[envelope](t, w).Error
	if got.Message != msgInvalidReset {
		t.Errorf("message = %q, want %q", got.Message, msgInvalidReset)
	}
	if got.Code != CodeUnauthorized {
		t.Errorf("code = %q, want %q", got.Code, CodeUnauthorized)
	}
}

// The reset endpoint WRITES a password, so it enforces registration's floor
// rather than login's — a reset that could set a weaker password than
// registration allows is a policy with a side door.
func TestResetPasswordEnforcesTheRegistrationPolicy(t *testing.T) {
	h := newHarness(t)
	w := h.post(t, PathResetPassword, map[string]string{"token": "x", "newPassword": "short"})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body)
	}
	if got := decode[envelope](t, w).Error.Code; got != CodeValidation {
		t.Errorf("code = %q, want %q", got, CodeValidation)
	}
}
