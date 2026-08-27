package httpapi

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"vessel/apps/auth/internal/mailer"
	"vessel/apps/auth/internal/store/pg"
	"vessel/apps/auth/internal/store/rds"
)

const (
	// The forgot-password body is returned UNCONDITIONALLY — to an unknown
	// address, to an OAuth-only account with no password to reset, and after a
	// delivery failure (spec §5, cases #19–#21). Every word of it is
	// conditional for that reason.
	msgResetLinkSent = "If an account exists for that email, a reset link has been sent."
	msgPasswordReset = "Password has been reset successfully"
	msgInvalidReset  = "Invalid or expired reset token"
)

// resetTokenBytes is `generateSecureToken(32)`: 32 bytes of CSPRNG output,
// base64url-encoded to 43 characters.
//
// The encoding matches the TypeScript service's because the token travels in a
// URL and both services hash the RAW STRING into the same
// `pwreset:{sha256(token)}` key — a link minted by one and redeemed by the
// other has to hash identically, and it only does if the string a user pastes
// back is the string that was hashed.
const resetTokenBytes = 32

// resetPath completes `${APP_FRONTEND_URL}/reset-password?token=...`, the link
// `sendPasswordResetEmail` builds. The frontend route is what makes this a URL
// rather than a bare token, and it is the frontend's, not this service's.
const resetPath = "/reset-password?token="

// ── POST /auth/forgot-password ───────────────────────────────────────────────
//
// ALWAYS 200. There is no branch in this handler that returns anything else to
// a well-formed request, and that is the feature.
//
// > [!important] THE NO-OPS ARE THE SPECIFICATION, NOT AN OVERSIGHT.
// > An unknown address writes nothing to Redis and sends nothing. An OAuth-only
// > account — one with a NULL `password_hash`, created through Google or
// > GitHub — writes nothing either: there is no password to reset, and minting
// > a token for one would let a reset link CREATE a password on an account
// > whose owner only ever signed in with a provider, turning "forgot password"
// > into an account-takeover primitive for anyone who can read that mailbox.
// >
// > Both cases return the same sentence as a real one, because the body is the
// > only thing an attacker can observe, and "no account found" would turn this
// > endpoint into a membership oracle for every address they can think of.
func (h *Handler) ForgotPassword(w http.ResponseWriter, r *http.Request) error {
	var body forgotPasswordBody
	if err := decodeJSON(w, r, &body); err != nil {
		return err
	}
	if err := validateForgotPassword(body); err != nil {
		return err
	}
	ctx := r.Context()

	user, err := h.Users.FindUserByEmail(ctx, *body.Email)
	if err != nil && !errors.Is(err, pg.ErrNotFound) {
		// A database outage is NOT one of the conditions this endpoint hides.
		// It is not an answer about the address — every caller gets it, real or
		// not — so there is nothing to leak, and a 200 would claim a link was
		// on its way when nothing was even looked up.
		return Internal(fmt.Errorf("find user: %w", err))
	}

	if user != nil && !user.IsOAuthOnly() {
		if err := h.beginPasswordReset(r, user); err != nil {
			return err
		}
	}

	WriteJSON(w, http.StatusOK, messageResponse{Message: msgResetLinkSent})
	return nil
}

// beginPasswordReset mints a single-use token, stores its HASH, and mails the
// link.
//
// Only the hash is stored, so a Redis dump is not a set of working reset links.
// The raw token exists in exactly two places: the email, and the URL bar of
// whoever opened it.
func (h *Handler) beginPasswordReset(r *http.Request, user *pg.User) error {
	resetToken, err := newResetToken()
	if err != nil {
		return Internal(fmt.Errorf("generate reset token: %w", err))
	}
	if err := h.Cache.StoreResetToken(r.Context(), resetToken, user.ID); err != nil {
		// Case #21 says a MAIL failure still writes the key. The reverse — a
		// Redis failure — leaves nothing for the link to redeem, so answering
		// 200 would promise a link that could never work. It is also not an
		// enumeration signal: when Redis is down every caller gets the 500,
		// whether or not their address exists.
		return Internal(fmt.Errorf("store reset token: %w", err))
	}

	h.Log.Info("password_reset_requested", "user_id", user.ID)
	h.dispatchMail(r.Context(),
		mailer.PasswordResetMessage(user.Email, h.resetURL(resetToken)),
		"password_reset_email_delivery_failed")
	return nil
}

// resetURL builds the link the email carries.
func (h *Handler) resetURL(resetToken string) string {
	base := strings.TrimSuffix(h.FrontendURL, "/")
	return base + resetPath + url.QueryEscape(resetToken)
}

// newResetToken is 32 CSPRNG bytes, base64url.
func newResetToken() (string, error) {
	b := make([]byte, resetTokenBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// ── POST /auth/reset-password ────────────────────────────────────────────────

// ResetPassword completes the reset, and does ALL THREE things spec §3 requires.
//
//  1. update the hash;
//  2. delete every session row  — kills every REFRESH token;
//  3. bump `revoked:user:{id}`  — kills every ACCESS token minted so far.
//
// > [!warning] (3) IS THE ONE A REWRITE DROPS, AND ITS ABSENCE IS INVISIBLE.
// > Access tokens are stateless and live for JWT_ACCESS_EXPIRY — seven days in
// > the TypeScript deployment. Deleting session rows only stops the attacker
// > REFRESHING; the token already in their hands keeps opening every route for
// > the rest of the week. Every test of "the user can log in with the new
// > password" still passes. The person who reset their password because they
// > thought someone was in their account has been told they fixed it, and has
// > not.
//
// The token is consumed FIRST and atomically (GETDEL), before anything is
// changed. A read-then-delete would let two requests carrying one token both
// read it, and single-use would stop being single-use.
func (h *Handler) ResetPassword(w http.ResponseWriter, r *http.Request) error {
	var body resetPasswordBody
	if err := decodeJSON(w, r, &body); err != nil {
		return err
	}
	if err := validateResetPassword(body); err != nil {
		return err
	}
	ctx := r.Context()

	userID, err := h.Cache.ConsumeResetToken(ctx, *body.Token)
	if errors.Is(err, rds.ErrNotFound) {
		// One message for "never existed", "already used" and "expired" — the
		// caller is holding something that is not a valid token, and which of
		// the three it is tells them nothing they need and an attacker
		// something they do.
		return Unauthorized(msgInvalidReset)
	}
	if err != nil {
		return Internal(fmt.Errorf("consume reset token: %w", err))
	}

	hash, err := hashPassword(*body.NewPassword)
	if err != nil {
		return Internal(fmt.Errorf("hash password: %w", err))
	}
	if err := h.Users.UpdatePasswordHash(ctx, userID, hash); err != nil {
		return Internal(fmt.Errorf("update password: %w", err))
	}

	deleted, err := h.Users.DeleteAllUserSessions(ctx, userID)
	if err != nil {
		return Internal(fmt.Errorf("delete all sessions: %w", err))
	}

	if err := h.Cache.RevokeUserTokensIssuedBefore(ctx, userID, h.Signer.AccessTTL(), time.Now()); err != nil {
		return Internal(fmt.Errorf("bump revocation epoch: %w", err))
	}

	h.Log.Info("password_reset_completed", "user_id", userID, "sessions_deleted", deleted)
	WriteJSON(w, http.StatusOK, messageResponse{Message: msgPasswordReset})
	return nil
}
