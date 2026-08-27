package httpapi

import (
	"errors"
	"fmt"
	"net/http"

	"vessel/apps/auth/internal/store/pg"
)

// PathMe is the "who am I" route.
//
// It is `/auth/me` and not `/users/me` because those are two different things
// that happen to overlap today. `/users/me` is the TypeScript API's PROFILE
// resource — it returns `bio` and `phone`, it is where a profile is edited, and
// it belongs to the service that owns user data. This is the SESSION's answer
// to "who is this token for", served by the service that issued the token, in
// the same shape register and login already return so a client can store one
// value from three endpoints.
//
// It carries no rate limit for the same reason logout does not: it is not in
// AuthContract's table, the TypeScript API meters unlisted routes with its
// global `rl:{ip}` budget, and a per-path counter here would be a limit that
// exists on one service and not the other — against a caller that has already
// presented a valid access token to get this far.
const PathMe = "/auth/me"

// meResponse is `{ "user": {...} }`, deliberately wrapped.
//
// The wrapper is not ceremony: `authResponse` (register, login, both OAuth
// routes) already nests the profile under `user`, and the frontend reads
// `.get<{ user: User }>('/auth/me')`. A bare profile object here would mean one
// client-side type for the same value depending on which endpoint produced it,
// which is the sort of difference that is discovered in a component rather than
// in a compiler.
type meResponse struct {
	User UserProfile `json:"user"`
}

// ── GET /auth/me ─────────────────────────────────────────────────────────────

// Me returns the authenticated user's profile.
//
// Mounted behind RequireBearer, which has already verified the signature, the
// issuer, the per-jti blocklist and the per-user epoch — so by the time this
// runs, "who" is a context value and not a question.
//
// > [!note] A VALID TOKEN FOR A USER WHO NO LONGER EXISTS IS A 401, NOT A 404.
// > The row can be gone while the token is still inside its hour: the account
// > was deleted through the TypeScript API, which blocklists the deleting
// > request's own jti but cannot name the tokens on that user's other devices.
// > 404 would be the wrong shape for a client to act on — there is nothing to
// > retry and nothing to create — while 401 is the one condition every client
// > already handles by clearing its session and sending the user to sign in.
func (h *Handler) Me(w http.ResponseWriter, r *http.Request) error {
	userID := UserIDFrom(r.Context())
	if userID == "" {
		// Unreachable through the router: RequireBearer either populates this or
		// answers 401 itself. It is here so that mounting this handler without
		// the guard fails closed rather than serving a profile for "".
		return Unauthorized(msgMissingAuthHeader)
	}

	user, err := h.Users.FindUserByID(r.Context(), userID)
	if errors.Is(err, pg.ErrNotFound) {
		return Unauthorized(msgInvalidAccess)
	}
	if err != nil {
		return Internal(fmt.Errorf("find user: %w", err))
	}

	WriteJSON(w, http.StatusOK, meResponse{User: profileOf(user)})
	return nil
}
