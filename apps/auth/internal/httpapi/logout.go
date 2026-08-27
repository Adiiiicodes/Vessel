package httpapi

import (
	"fmt"
	"net/http"
	"time"

	"vessel/apps/auth/internal/token"
)

// The success bodies. `logout` is `MessageResponseSchema` and its wording is
// the TypeScript route's, verbatim.
//
// `logout-all` has no TypeScript route to copy — `AuthService.logoutAll` was
// written and never wired to a path, so this service is where it becomes
// reachable. The wording is chosen to be distinguishable in a UI that shows
// the message: "everywhere" is the whole point of calling it.
const (
	msgLoggedOut    = "Logged out successfully"
	msgLoggedOutAll = "Logged out from all devices"
)

// messageResponse is `MessageResponseSchema` — the shape of every 200 in this
// file and in otp.go and password.go.
type messageResponse struct {
	Message string `json:"message"`
}

// ── POST /auth/logout ────────────────────────────────────────────────────────

// Logout revokes the access token that asked, and the one session it names.
//
// > [!important] LOGOUT NEVER FAILS ON THE REFRESH TOKEN (spec §7, case #17).
// > A client that logs out has already decided it is done; a garbage, expired
// > or absent refresh token means there is no session row to delete, not that
// > the request was wrong. Returning 401 there would leave a client that
// > cannot log out and an access token that stays valid because the blocklist
// > write never happened.
//
// The blocklist write is a different matter and IS allowed to fail the request:
// if `revoked:{jti}` was not written, the token the caller just "logged out"
// still opens every door for the rest of its lifetime, and answering 200 would
// tell them otherwise.
func (h *Handler) Logout(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	jti := JTIFrom(ctx)

	if jti != "" {
		// The TTL is the access token's own lifetime: once the token could not
		// be valid anyway the key is worthless, and a shorter one would
		// un-revoke it early.
		if err := h.Cache.RevokeJTI(ctx, jti, h.Signer.AccessTTL()); err != nil {
			return Internal(fmt.Errorf("revoke jti: %w", err))
		}
	}

	// The cookie is the real transport; the body is the same migration
	// affordance /auth/refresh keeps for frontends that predate it.
	if refresh := h.readRefreshTokenForLogout(w, r); refresh != "" {
		h.deleteSessionOf(r, refresh)
	}

	h.clearRefreshCookie(w)
	WriteJSON(w, http.StatusOK, messageResponse{Message: msgLoggedOut})
	return nil
}

// ── POST /auth/logout-all ────────────────────────────────────────────────────

// LogoutAll ends every session the user holds, on every device.
//
// It does THREE things, and the third is the one a rewrite drops:
//
//  1. blocklist the presented access token's jti;
//  2. delete every `sessions` row, which kills every REFRESH token;
//  3. bump `revoked:user:{id}`, which kills every ACCESS token minted so far.
//
// Without (3) this endpoint would be a lie. Access tokens are stateless and
// live for JWT_ACCESS_EXPIRY — seven days in the TypeScript deployment — so
// deleting session rows logs out every device that needs to refresh and leaves
// every stolen access token working for a week. "Sign out everywhere" is
// precisely the button someone presses when they think a token was stolen.
//
// The epoch is written LAST, after the sessions are gone, so that a failure
// part-way through leaves the more conservative state: sessions deleted but
// tokens still live is a user who has to log in again, while an epoch written
// against sessions that survived would be neither.
func (h *Handler) LogoutAll(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	userID, jti := UserIDFrom(ctx), JTIFrom(ctx)

	if jti != "" {
		if err := h.Cache.RevokeJTI(ctx, jti, h.Signer.AccessTTL()); err != nil {
			return Internal(fmt.Errorf("revoke jti: %w", err))
		}
	}

	deleted, err := h.Users.DeleteAllUserSessions(ctx, userID)
	if err != nil {
		return Internal(fmt.Errorf("delete all sessions: %w", err))
	}

	if err := h.Cache.RevokeUserTokensIssuedBefore(ctx, userID, h.Signer.AccessTTL(), time.Now()); err != nil {
		return Internal(fmt.Errorf("bump revocation epoch: %w", err))
	}

	h.Log.Info("logout_all", "user_id", userID, "sessions_deleted", deleted)
	h.clearRefreshCookie(w)
	WriteJSON(w, http.StatusOK, messageResponse{Message: msgLoggedOutAll})
	return nil
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// readRefreshTokenForLogout returns the presented refresh token, or "".
//
// Unlike /auth/refresh's reader this returns no error: on this endpoint a
// missing or unreadable body is not a failure, it is a client that only sent
// its access token — which is enough to log out.
func (h *Handler) readRefreshTokenForLogout(w http.ResponseWriter, r *http.Request) string {
	if c, err := r.Cookie(refreshCookieName); err == nil && c.Value != "" {
		return c.Value
	}
	var body logoutBody
	if err := decodeJSON(w, r, &body); err != nil {
		return ""
	}
	if body.RefreshToken == nil {
		return ""
	}
	return *body.RefreshToken
}

// deleteSessionOf removes the session a refresh token names, ignoring every
// way that can fail.
//
// A refresh token's jti IS the session id, so this is one DELETE by primary
// key. Both the verification failure and the delete failure are swallowed —
// the TypeScript implementation's try/catch wraps both, and the user-visible
// consequence is a session row that expires on its own schedule instead of
// now, against a token that has already been blocklisted.
func (h *Handler) deleteSessionOf(r *http.Request, refreshToken string) {
	claims, err := h.Signer.Verify(refreshToken, token.TypeRefresh)
	if err != nil {
		h.Log.Warn("logout_refresh_token_ignored", "err", err)
		return
	}
	if err := h.Users.DeleteSession(r.Context(), claims.ID); err != nil {
		h.Log.Error("logout_delete_session_failed", "err", err, "session_id", claims.ID)
	}
}

// clearRefreshCookie is the inverse of setRefreshCookie, and REPEATS ITS
// ATTRIBUTES.
//
// > [!warning] PATH, SECURE AND SAMESITE ARE NOT OPTIONAL HERE.
// > A cookie is identified by name + domain + path, and a browser will not
// > overwrite a `SameSite=None; Secure` cookie with a bare one. Clearing with
// > mismatched attributes leaves the original cookie in place and sets a
// > second, empty one — after which the browser keeps sending the live refresh
// > token to /auth/refresh and the user is never actually logged out of the
// > session they just ended.
func (h *Handler) clearRefreshCookie(w http.ResponseWriter) {
	sameSite := http.SameSiteLaxMode
	if h.Production {
		sameSite = http.SameSiteNoneMode
	}
	http.SetCookie(w, &http.Cookie{
		Name:     refreshCookieName,
		Value:    "",
		Path:     refreshCookiePath,
		HttpOnly: true,
		Secure:   h.Production,
		SameSite: sameSite,
		// Both, deliberately: MaxAge is what modern browsers act on, Expires is
		// what `clearCookie` sends and what anything older understands.
		MaxAge:  -1,
		Expires: time.Unix(0, 0).UTC(),
	})
}
