package httpapi

import (
	"context"
	"net/http"
	"strings"

	"vessel/apps/auth/internal/store/rds"
	"vessel/apps/auth/internal/token"
)

// The 401s of the authenticated path.
//
// > [!important] THESE THREE STRINGS ARE COPIED FROM `plugins/auth.ts`.
// > Both services guard authenticated routes, and during the migration a client
// > can meet either one for the same token — the TypeScript API on `/users/me`,
// > this service on `/auth/logout`. A frontend that branches on the message (and
// > the shape of these three is exactly the sort a frontend branches on: "your
// > session ended" versus "you were signed out elsewhere") must not see two
// > different sentences for one condition.
const (
	msgMissingAuthHeader = "Missing or invalid authorization header"
	msgInvalidAccess     = "Invalid or expired token"
	msgTokenRevoked      = "Token has been revoked"
)

// bearerPrefix is matched case-sensitively, as `authHeader.startsWith('Bearer ')`
// is. RFC 7235 says the scheme is case-insensitive and the TypeScript API
// disagrees; a token this service accepted and the API rejected would be a
// logout that works and a `/users/me` that 401s, for the same header.
const bearerPrefix = "Bearer "

// requestContextKey is unexported so nothing outside this package can collide
// with these keys — the reason context keys are never plain strings.
type requestContextKey int

const (
	ctxKeyUserID requestContextKey = iota
	ctxKeyJTI
)

// UserIDFrom returns the authenticated user id, or "" when the request did not
// come through RequireBearer.
func UserIDFrom(ctx context.Context) string {
	id, _ := ctx.Value(ctxKeyUserID).(string)
	return id
}

// JTIFrom returns the presented access token's jti — the unit the blocklist
// revokes, and the thing logout has to blocklist.
func JTIFrom(ctx context.Context) string {
	jti, _ := ctx.Value(ctxKeyJTI).(string)
	return jti
}

// RequireBearer is this service's half of `plugins/auth.ts`.
//
// It does the same three things in the same order — verify the signature,
// consult the per-jti blocklist, consult the per-user epoch — because the two
// checks are a CROSS-PROCESS contract (spec §2) and a route guarded by one
// service must behave like the same route guarded by the other. A token this
// service still honours after the TypeScript API has stopped honouring it is a
// revocation that half-worked, which is not a state anything reports.
func (h *Handler) RequireBearer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims, err := h.authenticate(r)
		if err != nil {
			WriteError(w, h.Log, err)
			return
		}
		ctx := context.WithValue(r.Context(), ctxKeyUserID, claims.Subject)
		ctx = context.WithValue(ctx, ctxKeyJTI, claims.ID)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// authenticate verifies the Authorization header and both revocation checks.
func (h *Handler) authenticate(r *http.Request) (*token.Claims, *Error) {
	authz := r.Header.Get("Authorization")
	if !strings.HasPrefix(authz, bearerPrefix) {
		return nil, Unauthorized(msgMissingAuthHeader)
	}

	// `token.TypeAccess` is the check that stops a REFRESH token being used as
	// a bearer credential. Both are signed by the same key with the same
	// issuer, so without it the seven-day refresh token in a cookie — which the
	// browser sends to /auth on every call — would authorise every endpoint
	// this middleware guards.
	claims, err := h.Signer.Verify(strings.TrimPrefix(authz, bearerPrefix), token.TypeAccess)
	if err != nil {
		// Warn, not error: an expired token is what every client looks like a
		// few times a day, and logging it as a fault would bury the real ones.
		h.Log.Warn("access_token_verification_failed", "err", err)
		return nil, Unauthorized(msgInvalidAccess)
	}

	// ONE round trip for both keys, as the TypeScript plugin's MGET is. This
	// runs on every authenticated request, and two sequential GETs would double
	// the Redis latency of the hot path to buy nothing.
	revoked, epochMs, cacheErr := h.Cache.CheckRevocation(r.Context(), claims.ID, claims.Subject)
	if cacheErr != nil {
		// > [!warning] THIS FAILS CLOSED, AND THE RATE LIMITER FAILS OPEN.
		// > The difference is what each one is for. A rate limit is a
		// mitigation, so a Redis outage that blocked every login would be the
		// larger incident. Revocation is an authorization decision: serving a
		// request because we could not check whether its token was revoked is
		// exactly the case revocation exists for. `plugins/auth.ts` makes the
		// same call — its MGET throws into the catch that answers
		// `Invalid or expired token` — and the two guards must agree, or a
		// Redis outage would silently make this service the permissive door.
		h.Log.Error("revocation_check_failed", "err", cacheErr, "user_id", claims.Subject)
		return nil, Unauthorized(msgInvalidAccess)
	}
	if revoked {
		return nil, Unauthorized(msgTokenRevoked)
	}
	// The epoch kills every token minted before the user's last credential
	// change, which the per-jti blocklist cannot express — we never store the
	// set of live jtis. Strictly less-than, and an absent or corrupt value
	// means NOT revoked; both live in IsTokenIssuedBeforeEpoch.
	if rds.IsTokenIssuedBeforeEpoch(claims.IssuedAt, epochMs) {
		return nil, Unauthorized(msgTokenRevoked)
	}

	return claims, nil
}
