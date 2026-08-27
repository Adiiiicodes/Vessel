// Package rds is the auth service's Redis access layer.
//
// > [!important]
// > EVERY KEY NAME IN THIS FILE IS A CROSS-PROCESS CONTRACT, not an
// > implementation detail. The TypeScript API's `plugins/auth.ts` reads
// > `revoked:{jti}` and `revoked:user:{userId}` on EVERY authenticated request,
// > and will keep doing so after this service owns writing them.
// >
// > A renamed key does not fail. It silently stops revoking — a logout that
// > does not log out, a password reset that leaves a stolen token working — and
// > no test on either side notices, because each service is internally
// > consistent with itself.
//
// The names, value formats and TTLs come from docs/specs/auth.md §2 and are
// frozen. The constants below are deliberately literal, so a reader comparing
// this file against the spec can do it line by line.
package rds

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// Key prefixes — verbatim from the spec.
const (
	prefixRevokedJTI    = "revoked:"        // revoked:{jti}
	prefixRevokedUser   = "revoked:user:"   // revoked:user:{userId}
	prefixRefreshReplay = "refresh:replay:" // refresh:replay:{sha256(refreshToken)}
	prefixPasswordReset = "pwreset:"        // pwreset:{sha256(token)}
	prefixOTPVerify     = "otp:verify:"     // otp:verify:{email}
	prefixOTPAttempts   = "otp:attempts:"   // otp:attempts:{email}
	prefixOTPLocked     = "otp:locked:"     // otp:locked:{email}
	prefixOTPCooldown   = "otp:cooldown:"   // otp:cooldown:{email}
)

// TTLs — verbatim from the spec.
const (
	RefreshReplayGrace = 15 * time.Second
	PasswordResetTTL   = 30 * time.Minute
	OTPTTL             = 10 * time.Minute
	OTPLockoutTTL      = 30 * time.Minute
	OTPCooldownTTL     = 30 * time.Second
	OTPMaxAttempts     = 5
)

// ErrNotFound means the key was absent — which for most of these is a normal,
// expected outcome rather than an error condition.
var ErrNotFound = errors.New("not found")

// Store is the Redis half of the auth datastore.
type Store struct{ c redis.UniversalClient }

// New wraps a client.
func New(c redis.UniversalClient) *Store { return &Store{c: c} }

// ── Key builders, exported so tests can assert the exact strings ─────────────

// RevokedJTIKey is read by the TS API on every authenticated request.
func RevokedJTIKey(jti string) string { return prefixRevokedJTI + jti }

// UserEpochKey is read by the TS API on every authenticated request.
func UserEpochKey(userID string) string { return prefixRevokedUser + userID }

// RefreshReplayKey is keyed by the hash of the CONSUMED token, so the sibling
// that lost the CAS can find what the winner issued using the only thing both
// of them hold.
func RefreshReplayKey(refreshToken string) string {
	return prefixRefreshReplay + hashHex(refreshToken)
}

// PasswordResetKey stores only the token's hash — the raw token exists solely
// in the email.
func PasswordResetKey(token string) string { return prefixPasswordReset + hashHex(token) }

// OTP keys are all built from the NORMALISED address. Two casings of one email
// must not get two independent attempt counters, or the 5-attempt lockout is
// bypassed by holding shift.
func OTPVerifyKey(email string) string   { return prefixOTPVerify + NormalizeEmail(email) }
func OTPAttemptsKey(email string) string { return prefixOTPAttempts + NormalizeEmail(email) }
func OTPLockedKey(email string) string   { return prefixOTPLocked + NormalizeEmail(email) }
func OTPCooldownKey(email string) string { return prefixOTPCooldown + NormalizeEmail(email) }

// NormalizeEmail is `email.toLowerCase().trim()`, the TypeScript service's own
// normalisation. Copied rather than improved: a different rule here splits the
// OTP state for one address across two keys.
func NormalizeEmail(email string) string { return strings.ToLower(strings.TrimSpace(email)) }

func hashHex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// ── Revocation ───────────────────────────────────────────────────────────────

// RevokeJTI blocklists ONE access token — the one used to log out.
//
// The TTL is the access-token lifetime: once the token could not be valid
// anyway, the key is worthless and expires itself.
func (s *Store) RevokeJTI(ctx context.Context, jti string, accessTTL time.Duration) error {
	return s.c.Set(ctx, RevokedJTIKey(jti), "1", accessTTL).Err()
}

// IsJTIRevoked reports whether a token is blocklisted.
func (s *Store) IsJTIRevoked(ctx context.Context, jti string) (bool, error) {
	n, err := s.c.Exists(ctx, RevokedJTIKey(jti)).Result()
	return n > 0, err
}

// CheckRevocation answers BOTH revocation questions in ONE round trip.
//
// This is the authenticated hot path — it runs on every request carrying a
// bearer token, in this service and in the TypeScript API, which does exactly
// this MGET in `plugins/auth.ts`. Two sequential GETs would double the Redis
// latency of every authenticated request to buy nothing.
//
// The epoch comes back RAW rather than interpreted, because interpreting it is
// where the two subtleties live (milliseconds, and a strict less-than) and they
// belong in one place: IsTokenIssuedBeforeEpoch. A missing key yields "", which
// that function reads as NOT revoked.
func (s *Store) CheckRevocation(ctx context.Context, jti, userID string) (revoked bool, epochMs string, err error) {
	vals, err := s.c.MGet(ctx, RevokedJTIKey(jti), UserEpochKey(userID)).Result()
	if err != nil {
		return false, "", err
	}
	if len(vals) != 2 {
		return false, "", fmt.Errorf("mget returned %d values, want 2", len(vals))
	}
	// A blocklist entry's VALUE is never read — its existence is the whole
	// signal, and `"1"` is only there because a key needs one.
	revoked = vals[0] != nil
	if raw, ok := vals[1].(string); ok {
		epochMs = raw
	}
	return revoked, epochMs, nil
}

// RevokeUserTokensIssuedBefore kills EVERY access token the user currently
// holds, which the per-jti blocklist cannot express — we never store the set of
// live jtis.
//
// > [!warning] THE VALUE IS MILLISECONDS.
// > `String(Date.now())`, and the reader compares `iat < floor(epochMs/1000)`.
// > Writing seconds here makes that comparison meaningless — it would compare a
// > seconds-since-epoch `iat` against a number ~1000× smaller, and every token
// > would look newer than the epoch. The revocation would silently never fire.
func (s *Store) RevokeUserTokensIssuedBefore(ctx context.Context, userID string, accessTTL time.Duration, now time.Time) error {
	ms := strconv.FormatInt(now.UnixMilli(), 10)
	ttl := accessTTL
	if ttl < time.Second {
		ttl = time.Second
	}
	return s.c.Set(ctx, UserEpochKey(userID), ms, ttl).Err()
}

// UserEpoch returns the raw stored value, or ErrNotFound.
func (s *Store) UserEpoch(ctx context.Context, userID string) (string, error) {
	v, err := s.c.Get(ctx, UserEpochKey(userID)).Result()
	if errors.Is(err, redis.Nil) {
		return "", ErrNotFound
	}
	return v, err
}

// IsTokenIssuedBeforeEpoch mirrors the TypeScript helper exactly.
//
// Two properties that look like details and are not:
//
//   - The comparison is STRICTLY less-than. JWT `iat` has whole-second
//     granularity, so a token minted in the same second as the epoch write
//     compares EQUAL — and must survive, or a password reset invalidates the
//     replacement token it just issued.
//   - An absent or unparseable epoch means NOT revoked. This is a revocation
//     check; a corrupt key must not lock a user out of their account.
func IsTokenIssuedBeforeEpoch(iat int64, rawEpochMs string) bool {
	if rawEpochMs == "" || iat == 0 {
		return false
	}
	ms, err := strconv.ParseInt(rawEpochMs, 10, 64)
	if err != nil {
		return false
	}
	return iat < ms/1000
}

// ── Refresh replay cache ─────────────────────────────────────────────────────

// TokenPair is what a rotation hands back, and what the loser of a CAS collects.
type TokenPair struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	ExpiresIn    int    `json:"expiresIn"`
}

// CacheRotationResult stashes the pair the CAS winner issued, keyed by the hash
// of the token it consumed, for the 15-second grace window.
//
// BEST-EFFORT BY CONTRACT: a Redis failure must never fail the winning refresh.
// The cost of a missed cache is one unlucky sibling's spurious logout; the cost
// of failing the winner is logging out the tab that did everything right.
func (s *Store) CacheRotationResult(ctx context.Context, consumedToken string, pair TokenPair) error {
	b, err := json.Marshal(pair)
	if err != nil {
		return err
	}
	return s.c.Set(ctx, RefreshReplayKey(consumedToken), b, RefreshReplayGrace).Err()
}

// ReadRotationResult collects what the winner issued. ErrNotFound means this is
// a genuine replay outside the grace window — the caller revokes the session.
func (s *Store) ReadRotationResult(ctx context.Context, consumedToken string) (*TokenPair, error) {
	raw, err := s.c.Get(ctx, RefreshReplayKey(consumedToken)).Result()
	if errors.Is(err, redis.Nil) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var p TokenPair
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		return nil, err
	}
	return &p, nil
}

// ── Password reset ───────────────────────────────────────────────────────────

// StoreResetToken maps the token's HASH to a user id for 30 minutes.
func (s *Store) StoreResetToken(ctx context.Context, token, userID string) error {
	return s.c.Set(ctx, PasswordResetKey(token), userID, PasswordResetTTL).Err()
}

// ConsumeResetToken reads and DELETES in one round trip.
//
// Atomic on purpose: read-then-delete lets two requests carrying the same token
// both read it before either deletes, and single-use stops being single-use.
// The delete happens even if the password update later fails — a token that has
// been presented is spent.
func (s *Store) ConsumeResetToken(ctx context.Context, token string) (string, error) {
	v, err := s.c.GetDel(ctx, PasswordResetKey(token)).Result()
	if errors.Is(err, redis.Nil) {
		return "", ErrNotFound
	}
	return v, err
}

// ── OTP ──────────────────────────────────────────────────────────────────────

// OTPState is what `otp:verify:{email}` holds: `{sha256(code)}:{userId}`.
type OTPState struct {
	CodeHash string
	UserID   string
}

// StoreOTP writes a new code, RESETS the attempt counter and starts a cooldown.
//
// It deliberately does NOT clear a lockout: a locked account requesting a new
// code must stay locked, or the 5-attempt limit is bypassed by resending.
func (s *Store) StoreOTP(ctx context.Context, email, code, userID string) error {
	e := NormalizeEmail(email)
	if err := s.c.Set(ctx, OTPVerifyKey(e), fmt.Sprintf("%s:%s", hashHex(code), userID), OTPTTL).Err(); err != nil {
		return err
	}
	if err := s.c.Del(ctx, OTPAttemptsKey(e)).Err(); err != nil {
		return err
	}
	return s.c.Set(ctx, OTPCooldownKey(e), "1", OTPCooldownTTL).Err()
}

// ReadOTP returns the stored code hash and user id.
func (s *Store) ReadOTP(ctx context.Context, email string) (*OTPState, error) {
	raw, err := s.c.Get(ctx, OTPVerifyKey(email)).Result()
	if errors.Is(err, redis.Nil) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	// The value is `hash:userId`; the hash is hex and contains no colon, so a
	// single split is unambiguous.
	parts := strings.SplitN(raw, ":", 2)
	if len(parts) != 2 {
		return nil, fmt.Errorf("malformed otp state for %q", NormalizeEmail(email))
	}
	return &OTPState{CodeHash: parts[0], UserID: parts[1]}, nil
}

// CheckOTP compares a submitted code against the stored hash.
func (st *OTPState) CheckOTP(code string) bool { return hashHex(code) == st.CodeHash }

// RecordFailedAttempt increments the counter and re-arms its expiry, returning
// the new count. The EXPIRE is re-applied on every failure so the window tracks
// recent activity rather than the first bad guess.
func (s *Store) RecordFailedAttempt(ctx context.Context, email string) (int64, error) {
	key := OTPAttemptsKey(email)
	n, err := s.c.Incr(ctx, key).Result()
	if err != nil {
		return 0, err
	}
	if err := s.c.Expire(ctx, key, OTPLockoutTTL).Err(); err != nil {
		return n, err
	}
	return n, nil
}

// LockOTP applies the 30-minute lockout and discards the code and counter.
func (s *Store) LockOTP(ctx context.Context, email string) error {
	e := NormalizeEmail(email)
	if err := s.c.Set(ctx, OTPLockedKey(e), "1", OTPLockoutTTL).Err(); err != nil {
		return err
	}
	return s.c.Del(ctx, OTPVerifyKey(e), OTPAttemptsKey(e)).Err()
}

// IsOTPLocked reports an account in its lockout window.
func (s *Store) IsOTPLocked(ctx context.Context, email string) (bool, error) {
	n, err := s.c.Exists(ctx, OTPLockedKey(email)).Result()
	return n > 0, err
}

// IsOTPOnCooldown reports the 30-second anti-resend-bomb window.
func (s *Store) IsOTPOnCooldown(ctx context.Context, email string) (bool, error) {
	n, err := s.c.Exists(ctx, OTPCooldownKey(email)).Result()
	return n > 0, err
}

// ClearOTP discards ALL THREE OTP keys after a successful verification.
//
// All three, including the lock. Leaving `otp:locked:` behind locks a user out
// immediately after they successfully verified — the exact opposite of what just
// happened.
func (s *Store) ClearOTP(ctx context.Context, email string) error {
	e := NormalizeEmail(email)
	return s.c.Del(ctx, OTPVerifyKey(e), OTPAttemptsKey(e), OTPLockedKey(e)).Err()
}
