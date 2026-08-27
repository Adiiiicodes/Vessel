package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"vessel/apps/auth/internal/store/pg"
	"vessel/apps/auth/internal/store/rds"
	"vessel/apps/auth/internal/token"
)

// The 401s this endpoint returns. Unlike login's single deliberately-vague
// message, these are allowed to be specific: the caller already holds a
// credential for the session in question, so telling them which way it failed
// reveals nothing they could not work out, and "expired" versus "revoked" is
// the difference between logging in again and treating a device as
// compromised.
const (
	msgMissingRefresh = "Missing refresh token"
	msgInvalidRefresh = "Invalid or expired refresh token"
	msgSessionMissing = "Session not found or revoked"
	msgSessionExpired = "Session has expired"
	msgRefreshRevoked = "Refresh token has been revoked"
)

// The loser of a rotation CAS re-reads the winner's cached pair this many
// times, this far apart — `readRotationResult` in `auth.service.ts`.
const (
	rotationReadAttempts = 6
	rotationReadInterval = 50 * time.Millisecond
)

// refreshResponse is `RefreshResponseSchema`. The pair is WRAPPED in `tokens`
// here and only here — register and login return `{user, tokens}`, refresh
// returns `{tokens}`. An unwrapped pair would deserialize to an empty object in
// the frontend, with no error anywhere.
type refreshResponse struct {
	Tokens rds.TokenPair `json:"tokens"`
}

// refreshBody is the OPTIONAL body — the token normally arrives in the cookie.
type refreshBody struct {
	RefreshToken *string `json:"refreshToken"`
}

// ── POST /auth/refresh ───────────────────────────────────────────────────────

// Refresh rotates a refresh token, with the compare-and-swap and the
// 15-second replay grace window of spec §4.
//
// The whole endpoint exists twice over: once for the tab that wins the CAS, and
// once for its sibling that lost. Both must return 200 with the SAME pair, or a
// user with two open tabs is logged out of a session they are actively using.
func (h *Handler) Refresh(w http.ResponseWriter, r *http.Request) error {
	presented, err := h.readRefreshToken(w, r)
	if err != nil {
		return err
	}
	ctx := r.Context()

	// `token.TypeRefresh` is not decoration. Both tokens are signed by the same
	// key with the same issuer, so without this check an ACCESS token is a valid
	// refresh credential — and case #15 of the table exists to catch exactly
	// that.
	claims, err := h.Signer.Verify(presented, token.TypeRefresh)
	if err != nil {
		return Unauthorized(msgInvalidRefresh)
	}

	// A refresh token's jti IS the session id. That is what makes it revocable
	// by deleting one row.
	session, err := h.Users.FindSessionByID(ctx, claims.ID)
	if errors.Is(err, pg.ErrNotFound) {
		return Unauthorized(msgSessionMissing)
	}
	if err != nil {
		return Internal(fmt.Errorf("find session: %w", err))
	}

	// ORDERING IS PINNED BY THE SPEC: an expired session is rejected BEFORE
	// rotation is attempted, and its row deleted. Rotating first would refresh
	// `expires_at` and resurrect a session that had already ended.
	now := time.Now()
	if session.IsExpired(now) {
		if err := h.Users.DeleteSession(ctx, session.ID); err != nil {
			h.Log.Error("delete_expired_session_failed", "err", err, "session_id", session.ID)
		}
		return Unauthorized(msgSessionExpired)
	}

	// STRICTLY NEWER than the token being replaced, which is not the same as
	// "different from it" — see mintAfter.
	mintAt := mintAfter(claims.IssuedAt, now)

	pair, err := h.mintRotated(session.UserID, session.ID, presented, mintAt)
	if err != nil {
		return err
	}

	// The row's expiry is derived from the same instant the token was signed
	// with, so `expires_at` and the token's own `exp` cannot drift apart by the
	// second (or two) that mintAt may have moved forward.
	won, err := h.Users.RotateSession(ctx, session.ID, pg.HashToken(presented),
		pair.RefreshToken, mintAt.Add(h.Signer.RefreshTTL()))
	if err != nil {
		return Internal(fmt.Errorf("rotate session: %w", err))
	}

	if won {
		// Best-effort BY CONTRACT (spec §4): a Redis failure must never fail the
		// WINNING refresh. The cost of a missed cache is one unlucky sibling's
		// spurious logout; the cost of failing here is logging out the tab that
		// did everything right.
		if err := h.Cache.CacheRotationResult(ctx, presented, pair); err != nil {
			h.Log.Warn("rotation_cache_write_failed", "err", err, "session_id", session.ID)
		}
		h.setRefreshCookie(w, pair.RefreshToken)
		WriteJSON(w, http.StatusOK, refreshResponse{Tokens: pair})
		return nil
	}

	// Lost the CAS. Two very different things look identical at this point, and
	// the cache is the only thing that tells them apart:
	//
	//   a benign sibling — a second tab that presented the same cookie a
	//   millisecond later — for which the winner has cached its pair;
	//
	//   a genuine replay of a token consumed more than 15 seconds ago, for which
	//   nothing is cached, and which is evidence the token leaked.
	if cached := h.awaitRotationResult(ctx, presented); cached != nil {
		h.setRefreshCookie(w, cached.RefreshToken)
		WriteJSON(w, http.StatusOK, refreshResponse{Tokens: *cached})
		return nil
	}

	h.Log.Warn("refresh_token_replay", "session_id", session.ID, "user_id", session.UserID)
	if err := h.Users.DeleteSession(ctx, session.ID); err != nil {
		h.Log.Error("delete_replayed_session_failed", "err", err, "session_id", session.ID)
	}
	return Unauthorized(msgRefreshRevoked)
}

// readRefreshToken prefers the cookie and falls back to the body.
//
// The cookie is the real transport (spec §1); the body is a migration
// affordance for frontends that predate it, and the cookie takes precedence
// when both are present.
func (h *Handler) readRefreshToken(w http.ResponseWriter, r *http.Request) (string, error) {
	if c, err := r.Cookie(refreshCookieName); err == nil && c.Value != "" {
		return c.Value, nil
	}
	var body refreshBody
	if err := decodeJSON(w, r, &body); err != nil {
		return "", err
	}
	if body.RefreshToken == nil || *body.RefreshToken == "" {
		return "", Unauthorized(msgMissingRefresh)
	}
	return *body.RefreshToken, nil
}

// awaitRotationResult reads what the winner cached, retrying briefly.
//
// The retry covers the window between the winner's DB commit — which is what
// made this request the loser — and its Redis write, which happens a few
// hundred microseconds later. A single GET would report "genuine replay" for a
// sibling that merely arrived during that gap, and revoke a live session.
//
// Six reads, 50 ms apart (~250 ms of waiting). A Redis error is treated as a
// miss and abandons the retry: if Redis is down, no winner cached anything and
// waiting 250 ms only delays the same answer.
func (h *Handler) awaitRotationResult(ctx context.Context, presented string) *rds.TokenPair {
	for attempt := 0; attempt < rotationReadAttempts; attempt++ {
		pair, err := h.Cache.ReadRotationResult(ctx, presented)
		if err == nil {
			return pair
		}
		if !errors.Is(err, rds.ErrNotFound) {
			h.Log.Warn("rotation_cache_read_failed", "err", err)
			return nil
		}
		if attempt == rotationReadAttempts-1 {
			break
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(rotationReadInterval):
		}
	}
	return nil
}

// mintRotated mints a pair whose refresh token is GUARANTEED to differ from the
// one being consumed.
//
// > [!warning] WITHOUT THIS, A ROTATION IN THE SAME SECOND ROTATES NOTHING.
// > A refresh token's claims are `{sub, jti, type, iat, exp, iss}` — and on a
// > rotation, `sub` and `jti` (the session id) are by definition unchanged. So
// > when the new token is signed in the SAME WHOLE SECOND as the one it
// > replaces, `iat` and `exp` match too, every claim is identical, and RS256 is
// > deterministic (RSASSA-PKCS1-v1_5, no random salt). The "new" token is the
// > old token, byte for byte.
// >
// > That is not a cosmetic collision. The CAS predicate is
// > `refresh_token_hash = $presented`, so an UPDATE that writes back the SAME
// > hash still matches — and keeps matching. Two concurrent refreshes then BOTH
// > win, both mint their own access token, and the caller gets two DIFFERENT
// > pairs where the spec (§4, case #11) requires one shared pair. The consumed
// > token also stays valid, so the one-time-use property silently lapses for
// > the rest of that second.
// >
// > It is narrow — a refresh has to land in the same second as the previous
// > mint, which in production means a client that bootstraps and immediately
// > refreshes — and the TypeScript implementation has it too, for the same
// > reason: `jsonwebtoken` sets `iat` in whole seconds and signs the same
// > claims the same way. It was found by asserting case #11 rather than by
// > reading either implementation.
//
// The repair is one second of `iat`, which is inside any verifier's clock skew
// and changes no claim's meaning: nothing checks `iat` against the present
// (the epoch check compares it against a revocation timestamp, where a token
// one second NEWER is the safe direction), and `exp` moves with it. The loop is
// a no-op after the first retry, and bounded so a future change to the claim
// set cannot turn it into a spin.
func (h *Handler) mintRotated(userID, sessionID, presented string, now time.Time) (rds.TokenPair, error) {
	for attempt := 0; attempt < 3; attempt++ {
		pair, err := h.mintPair(userID, sessionID, now.Add(time.Duration(attempt)*time.Second))
		if err != nil {
			return rds.TokenPair{}, err
		}
		if pair.RefreshToken != presented {
			return pair, nil
		}
		h.Log.Warn("rotation_minted_the_same_token", "session_id", sessionID, "attempt", attempt)
	}
	return rds.TokenPair{}, Internal(errors.New("could not mint a refresh token distinct from the one presented"))
}

// mintAfter is the instant a rotation signs at: strictly later than the token
// it replaces.
//
// > [!warning] mintRotated's ONE-SECOND BUMP IS NOT ENOUGH ON ITS OWN.
// > It compares the new token only against the one PRESENTED. Every other claim
// > of a session's refresh tokens is fixed — `sub`, `jti`, `type`, `iss` — so
// > two tokens of one session are equal exactly when their `iat` is equal, and
// > a rotation is therefore free to reproduce a token from TWO steps back:
// >
// >     R1 signed in second T
// >     R1 -> R2   mint at T is identical to R1, so mintRotated bumps: iat T+1
// >     R2 -> R3   mint at T (the wall clock is still in second T). Differs
// >                from the presented R2, so it is accepted — and it IS R1,
// >                byte for byte.
// >
// > R1 was consumed. Reinstating it as the session's current token hands back a
// > credential the session had already retired: the CAS accepts it, no replay is
// > detected, the session is not revoked, and the one-time-use property this
// > endpoint exists for is silently undone for a token that may well have leaked
// > (a consumed token is the one most likely to be sitting in a log or a proxy
// > cache). It needs two rotations inside one second — which is exactly the
// > concurrent-tab case the grace window is built for.
// >
// > FOUND BY RUNNING THE M2 LIFECYCLE (T061), not by reading this file: a
// > refresh, two concurrent refreshes, and a replay 20 seconds later that should
// > have been 401 and was 200.
//
// Pushing `iat` strictly forward makes the chain monotonic, so a rotated token
// cannot equal ANY ancestor rather than merely its parent. The cost is up to a
// second of clock skew on a claim nothing compares against the present: the
// epoch check compares `iat` against a revocation timestamp, where a token one
// second NEWER is the safe direction, and `exp` moves with it.
func mintAfter(presentedIssuedAt int64, now time.Time) time.Time {
	earliest := time.Unix(presentedIssuedAt, 0).Add(time.Second)
	if earliest.After(now) {
		return earliest
	}
	return now
}
