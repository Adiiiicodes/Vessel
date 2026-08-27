package httpapi

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"net/http"

	"vessel/apps/auth/internal/mailer"
	"vessel/apps/auth/internal/store/pg"
	"vessel/apps/auth/internal/store/rds"
)

// The OTP messages, verbatim from `auth.service.ts`. The em dashes are the
// TypeScript service's own; these strings are rendered to users by a frontend
// that shows `error.message`, so a hyphen here would be a visible difference
// between two services answering the same call.
const (
	msgOTPLocked   = "Too many failed attempts — please request a new code."
	msgOTPNotFound = "Verification code not found or expired."
	msgOTPCooldown = "Please wait 30 seconds before requesting another code."
	msgOTPLockout  = "Account is locked — please wait 30 minutes before requesting a new code."

	msgEmailVerified = "Email verified successfully."
	// The resend body is CONDITIONAL, and that is the whole design (spec §9):
	// it is returned to an address that got a code, to one that does not exist,
	// and to one that was verified last year. "A new code has been sent" would
	// be a lie for two of those three and an enumeration oracle for all of them.
	msgOTPResent = "If your email is pending verification, a new code has been sent."
)

// ── POST /auth/verify-email ──────────────────────────────────────────────────

// VerifyEmail consumes a six-digit code.
//
// The order of the checks is pinned by the spec's case table and is not
// interchangeable:
//
//	#30 — LOCKOUT BEATS A CORRECT CODE. The lock is read first, before the
//	      stored code is even fetched, so five wrong guesses cannot be followed
//	      by a lucky right one inside the lockout window. Checking the code
//	      first and the lock afterwards would leave the lock decorative.
//	#29 — the FIFTH failure locks the account and DELETES the code, so the
//	      lockout cannot be waited out with the same code still valid.
//	#26 — a correct code clears ALL THREE keys. Leaving `otp:locked:` behind
//	      locks a user out immediately after they successfully verified.
func (h *Handler) VerifyEmail(w http.ResponseWriter, r *http.Request) error {
	var body verifyEmailBody
	if err := decodeJSON(w, r, &body); err != nil {
		return err
	}
	if err := validateVerifyEmail(body); err != nil {
		return err
	}
	ctx := r.Context()

	// Normalised here as well as inside the store's key builders, because it is
	// also what identifies the account. Case #35: a code issued for
	// `User@X.com` must be redeemable as `user@x.com`.
	email := rds.NormalizeEmail(*body.Email)
	code := *body.Code

	locked, err := h.Cache.IsOTPLocked(ctx, email)
	if err != nil {
		return Internal(fmt.Errorf("read otp lock: %w", err))
	}
	if locked {
		return Unauthorized(msgOTPLocked)
	}

	state, err := h.Cache.ReadOTP(ctx, email)
	if errors.Is(err, rds.ErrNotFound) {
		return Unauthorized(msgOTPNotFound)
	}
	if err != nil {
		return Internal(fmt.Errorf("read otp: %w", err))
	}

	if !state.CheckOTP(code) {
		return h.recordOTPFailure(ctx, email)
	}

	// All three keys, then the row. If the UPDATE failed after the keys were
	// cleared the user would have to request a new code — annoying, and the
	// safe direction. The reverse order could leave a verified account whose
	// code is still redeemable.
	if err := h.Cache.ClearOTP(ctx, email); err != nil {
		return Internal(fmt.Errorf("clear otp: %w", err))
	}
	if err := h.Users.MarkEmailVerified(ctx, state.UserID); err != nil {
		return Internal(fmt.Errorf("mark email verified: %w", err))
	}

	h.Log.Info("email_verified", "user_id", state.UserID)
	WriteJSON(w, http.StatusOK, messageResponse{Message: msgEmailVerified})
	return nil
}

// recordOTPFailure counts a wrong guess and says how many are left.
//
// The counter's expiry is re-armed on every failure (in RecordFailedAttempt),
// so the window tracks recent activity rather than the first bad guess — five
// wrong codes spread over an hour do not lock an account whose owner is simply
// typing badly.
func (h *Handler) recordOTPFailure(ctx context.Context, email string) error {
	attempts, err := h.Cache.RecordFailedAttempt(ctx, email)
	if err != nil {
		return Internal(fmt.Errorf("record otp attempt: %w", err))
	}

	if attempts >= rds.OTPMaxAttempts {
		if err := h.Cache.LockOTP(ctx, email); err != nil {
			return Internal(fmt.Errorf("lock otp: %w", err))
		}
		h.Log.Warn("otp_locked", "email", email, "attempts", attempts)
		return Unauthorized(msgOTPLocked)
	}

	remaining := rds.OTPMaxAttempts - int(attempts)
	// Singular at one. `1 attempts remaining` is the kind of detail nobody
	// tests and everybody sees, and it is pinned by cases #27 and #28.
	suffix := "s"
	if remaining == 1 {
		suffix = ""
	}
	return Unauthorized(fmt.Sprintf("Invalid verification code — %d attempt%s remaining.", remaining, suffix))
}

// ── POST /auth/resend-otp ────────────────────────────────────────────────────

// ResendOTP issues a replacement code.
//
// COOLDOWN IS CHECKED BEFORE THE LOCKOUT. Both answer 429 and the order only
// decides which message a locked-and-cooling caller reads — which is exactly
// why it is pinned (spec §6): two implementations that disagree would return
// different sentences for one state, intermittently, depending on 30 seconds of
// timing.
//
// Everything after those two checks is silent. An unknown address, an address
// that verified months ago and an address that just got a code all receive the
// same 200 and the same sentence.
func (h *Handler) ResendOTP(w http.ResponseWriter, r *http.Request) error {
	var body resendOTPBody
	if err := decodeJSON(w, r, &body); err != nil {
		return err
	}
	if err := validateResendOTP(body); err != nil {
		return err
	}
	ctx := r.Context()
	email := rds.NormalizeEmail(*body.Email)

	onCooldown, err := h.Cache.IsOTPOnCooldown(ctx, email)
	if err != nil {
		return Internal(fmt.Errorf("read otp cooldown: %w", err))
	}
	if onCooldown {
		return TooManyRequests(msgOTPCooldown)
	}

	locked, err := h.Cache.IsOTPLocked(ctx, email)
	if err != nil {
		return Internal(fmt.Errorf("read otp lock: %w", err))
	}
	if locked {
		return TooManyRequests(msgOTPLockout)
	}

	if err := h.issueVerificationOTP(ctx, email); err != nil {
		return err
	}

	WriteJSON(w, http.StatusOK, messageResponse{Message: msgOTPResent})
	return nil
}

// ── Issuing a code ───────────────────────────────────────────────────────────

// issueVerificationOTP is the shared path: register calls it through
// issueVerificationOTPFor, resend calls it by address.
//
// It is a SILENT NO-OP for an address that does not exist or is already
// verified — the caller returns the same 200 either way, so the enumeration
// story lives here rather than in each handler.
func (h *Handler) issueVerificationOTP(ctx context.Context, email string) error {
	user, err := h.Users.FindUserByEmail(ctx, email)
	if errors.Is(err, pg.ErrNotFound) {
		return nil
	}
	if err != nil {
		return Internal(fmt.Errorf("find user: %w", err))
	}
	h.issueVerificationOTPFor(ctx, user)
	return nil
}

// issueVerificationOTPFor stores a fresh code for a user we already have.
//
// It returns nothing, because every one of its failures is best-effort by
// contract: registration must still return 201 when the code could not be
// stored or sent (spec §6, case #4), and resend must still return its neutral
// 200.
//
// The REDIS WRITE STAYS ON THE REQUEST PATH and only the delivery is dispatched
// (see dispatchMail). Case #5 of the table asserts that `otp:verify:` and
// `otp:cooldown:` exist once registration has returned 201 — a fact when the
// write is synchronous, and a race when it is not.
func (h *Handler) issueVerificationOTPFor(ctx context.Context, user *pg.User) {
	if user.EmailVerified {
		return
	}
	code, err := newOTPCode()
	if err != nil {
		h.Log.Error("otp_code_generation_failed", "err", err, "user_id", user.ID)
		return
	}
	// StoreOTP replaces the code, RESETS the attempt counter and starts a new
	// cooldown — and deliberately does NOT clear a lockout (case #34), or five
	// wrong guesses could be undone by asking for another code.
	if err := h.Cache.StoreOTP(ctx, user.Email, code, user.ID); err != nil {
		h.Log.Error("otp_store_failed", "err", err, "user_id", user.ID)
		return
	}
	h.dispatchMail(ctx, mailer.OTPMessage(user.Email, code), "otp_email_delivery_failed")
}

// newOTPCode is `String(randomInt(100000, 1000000))` — six digits, never five.
// The lower bound is what keeps a leading zero from making a 5-digit code that
// fails the frontend's `^[0-9]{6}$` pattern.
func newOTPCode() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(900000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%06d", n.Int64()+100000), nil
}
