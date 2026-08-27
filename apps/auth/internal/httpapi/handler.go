package httpapi

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/bcrypt"

	"vessel/apps/auth/internal/store/pg"
	"vessel/apps/auth/internal/store/rds"
	"vessel/apps/auth/internal/token"
)

// BcryptCost is 12, the same as `password.util.ts`'s BCRYPT_ROUNDS.
//
// It is not a tuning knob: every existing hash in the `users` table was
// produced at this cost, and while the two services share that table a password
// hashed by one must verify in the other. (bcrypt encodes the cost in the hash,
// so an OLD hash still verifies at whatever cost produced it — but a NEW hash
// written at a different cost is a silent divergence between the two writers of
// the same column.)
const BcryptCost = 12

// bcryptMaxBytes is where bcrypt stops reading.
//
// > [!warning] THIS TRUNCATION IS DELIBERATE AND LOAD-BEARING.
// > `bcrypt` uses the password as a Blowfish key, and the algorithm takes at
// > most 72 bytes. `node.bcrypt.js` — which produced every password hash
// > already in the database — silently truncates there. Go's
// > `x/crypto/bcrypt` does NOT: `GenerateFromPassword` REFUSES a longer
// > password with ErrPasswordTooLong, and `CompareHashAndPassword` happily
// > folds the extra bytes into the key and computes a DIFFERENT hash.
// >
// > Both behaviours break the same user: the schema allows a 128-character
// > password, so someone who registered one through the TypeScript service
// > could never log in through this one, and registration with one here would
// > 500. Truncating to the same 72 bytes makes the two implementations agree.
const bcryptMaxBytes = 72

// Anti-enumeration messages. `login` returns ONE of these for three different
// causes (spec §5) — unknown address, wrong password, OAuth-only account — and
// the three must be byte-identical, so there is one constant.
const (
	msgInvalidCredentials = "Invalid email or password"
	msgEmailTaken         = "An account with this email already exists"
)

// The refresh cookie, spec §1. Path is `/auth` so the cookie is never attached
// to a data route.
const (
	refreshCookieName = "refreshToken"
	refreshCookiePath = "/auth"
)

// Handler serves the auth endpoints.
type Handler struct {
	Users  *pg.Store
	Cache  *rds.Store
	Signer *token.Signer
	Log    *slog.Logger
	// Production hardens the refresh cookie (Secure + SameSite=None). It is
	// false everywhere else because `Set-Cookie; Secure` is dropped over plain
	// http on localhost, which would make development look like a broken login.
	Production bool
}

// ── Wire shapes ──────────────────────────────────────────────────────────────
//
// These are `AuthContract` in `packages/shared`, which is what the frontend
// types against. They are reproduced field for field; this service is replacing
// the implementation behind the contract, not the contract.

// UserProfile is `UserProfileSchema` — the public projection of a user row.
// Note what is NOT here: `bio`, `emailVerifiedAt`, `updatedAt`, and above all
// `passwordHash`.
type UserProfile struct {
	ID            string `json:"id"`
	Email         string `json:"email"`
	Name          string `json:"name"`
	Handle        string `json:"handle"`
	EmailVerified bool   `json:"emailVerified"`
	CreatedAt     string `json:"createdAt"`
}

// authResponse is `AuthResponseSchema`, returned by register and login.
type authResponse struct {
	User   UserProfile   `json:"user"`
	Tokens rds.TokenPair `json:"tokens"`
}

// profileOf mirrors `User.toProfileDto()`, including `fromRecord`'s
// normalisation: the email lowercased and the name trimmed.
func profileOf(u *pg.User) UserProfile {
	return UserProfile{
		ID:            u.ID,
		Email:         strings.ToLower(u.Email),
		Name:          strings.TrimSpace(u.Name),
		Handle:        u.Handle,
		EmailVerified: u.EmailVerified,
		CreatedAt:     isoTime(u.CreatedAt),
	}
}

// isoTime reproduces JavaScript's `Date.prototype.toISOString()`: UTC, exactly
// three decimal places, `Z`. Go's RFC3339Nano would emit a variable number of
// digits and drop trailing zeros, so `2026-08-27T14:00:00.000Z` would come back
// as `2026-08-27T14:00:00Z` — still valid ISO-8601, but a different string from
// the one the TS service returns for the same row.
func isoTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z07:00")
}

// ── POST /auth/register ──────────────────────────────────────────────────────

func (h *Handler) Register(w http.ResponseWriter, r *http.Request) error {
	var body registerBody
	if err := decodeJSON(w, r, &body); err != nil {
		return err
	}
	if err := validateRegister(body); err != nil {
		return err
	}
	ctx := r.Context()

	// Registration is the ONE endpoint that may admit an address exists
	// (spec §5): the address either becomes yours or it does not, so the
	// enumeration is inherent to the operation rather than leaked by the
	// message.
	existing, err := h.Users.FindUserByEmail(ctx, *body.Email)
	if err != nil && !errors.Is(err, pg.ErrNotFound) {
		return Internal(fmt.Errorf("find user: %w", err))
	}
	if existing != nil {
		return Conflict(msgEmailTaken)
	}

	hash, err := hashPassword(*body.Password)
	if err != nil {
		return Internal(fmt.Errorf("hash password: %w", err))
	}

	user, err := h.Users.CreateUser(ctx, *body.Email, hash, *body.Name)
	if err != nil {
		// The uniqueness index is the real arbiter — two registrations for one
		// address in the same instant both pass the check above, and exactly one
		// insert survives. The loser gets the same 409 it would have got a
		// millisecond later, rather than a 500.
		if isUniqueViolation(err) {
			return Conflict(msgEmailTaken)
		}
		return Internal(fmt.Errorf("create user: %w", err))
	}

	pair, err := h.issueSession(ctx, r, user.ID)
	if err != nil {
		return err
	}

	// Best-effort verification code. Spec §6: "a mail outage must not fail the
	// registration that already succeeded", and case #4 of the table says the
	// same. Failures are logged and swallowed.
	h.sendVerificationOTP(ctx, user)

	h.setRefreshCookie(w, pair.RefreshToken)
	WriteJSON(w, http.StatusCreated, authResponse{User: profileOf(user), Tokens: pair})
	return nil
}

// sendVerificationOTP stores a fresh code and — for now — logs it.
//
// T056 replaces the log line with a real mailer. Until then the code is written
// to the service log at WARN under a fixed message, so it is greppable in
// development and unmistakable in a production log tail.
//
// It runs INLINE rather than in a goroutine, which the TypeScript service does
// not (`void this.sendVerificationOtp(...)`). Two Redis SETs and a DEL are
// sub-millisecond, and case #5 of the table — `otp:verify:` and `otp:cooldown:`
// exist once registration has returned 201 — is a race in the asynchronous
// version and a fact in this one. When a real mailer lands, the MAIL call is
// what moves off the request path; the Redis writes should stay on it.
func (h *Handler) sendVerificationOTP(ctx context.Context, user *pg.User) {
	if user.EmailVerified {
		return
	}
	code, err := newOTPCode()
	if err != nil {
		h.Log.Error("otp_code_generation_failed", "err", err, "user_id", user.ID)
		return
	}
	if err := h.Cache.StoreOTP(ctx, user.Email, code, user.ID); err != nil {
		h.Log.Error("register_otp_store_failed", "err", err, "user_id", user.ID)
		return
	}
	h.Log.Warn("otp_mailer_stub",
		"reason", "no mailer is wired yet (T056) — the code is logged instead of sent",
		"email", rds.NormalizeEmail(user.Email),
		"code", code,
		"ttl", rds.OTPTTL.String(),
	)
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

// ── POST /auth/login ─────────────────────────────────────────────────────────

func (h *Handler) Login(w http.ResponseWriter, r *http.Request) error {
	var body loginBody
	if err := decodeJSON(w, r, &body); err != nil {
		return err
	}
	if err := validateLogin(body); err != nil {
		return err
	}
	ctx := r.Context()

	user, err := h.Users.FindUserByEmail(ctx, *body.Email)
	if err != nil && !errors.Is(err, pg.ErrNotFound) {
		return Internal(fmt.Errorf("find user: %w", err))
	}

	// > [!important] THE MESSAGE IS THE SAME FOR ALL THREE FAILURES, AND SO IS
	// > THE TIME TAKEN.
	//
	// Spec §5 pins the message: no such user, wrong password, and an OAuth-only
	// account with no password hash all return the identical
	// `401 "Invalid email or password"`. But an identical message with a
	// tell-tale response time is the same leak wearing a hat — a bcrypt compare
	// at cost 12 is ~250 ms of deliberate work, so an endpoint that skips it for
	// unknown addresses answers those in single-digit milliseconds and hands an
	// attacker a boolean oracle for "is this address registered".
	//
	// So both paths that have no hash to check against run the compare anyway,
	// against a throwaway hash of the same cost.
	if user == nil || user.IsOAuthOnly() {
		compareDummy(*body.Password)
		return Unauthorized(msgInvalidCredentials)
	}

	if err := comparePassword(*user.PasswordHash, *body.Password); err != nil {
		if !errors.Is(err, bcrypt.ErrMismatchedHashAndPassword) {
			// A malformed or unreadable hash is an operational problem, not a
			// wrong password — logged, but still reported as a wrong password,
			// because the client has no business knowing the difference.
			h.Log.Error("password_compare_failed", "err", err, "user_id", user.ID)
		}
		return Unauthorized(msgInvalidCredentials)
	}

	pair, err := h.issueSession(ctx, r, user.ID)
	if err != nil {
		return err
	}

	h.setRefreshCookie(w, pair.RefreshToken)
	WriteJSON(w, http.StatusOK, authResponse{User: profileOf(user), Tokens: pair})
	return nil
}

// ── Sessions and tokens ──────────────────────────────────────────────────────

// issueSession creates a session row and returns the pair that belongs to it.
//
// THE SESSION ID IS GENERATED FIRST, before either token is signed, because a
// refresh token's `jti` IS the session id — that identity is what lets one row
// deletion revoke one refresh token. `CreateSession` mints its own id, which
// would have to be signed into a token that was already written to the row's
// hash column; `CreateSessionWithID` exists so the caller can order these the
// way `createSession` in `auth.service.ts` does.
func (h *Handler) issueSession(ctx context.Context, r *http.Request, userID string) (rds.TokenPair, error) {
	sessionID := uuid.NewString()
	now := time.Now()

	pair, err := h.mintPair(userID, sessionID, now)
	if err != nil {
		return rds.TokenPair{}, err
	}

	ua, ip := requestMeta(r)
	if _, err := h.Users.CreateSessionWithID(ctx, sessionID, userID, pair.RefreshToken,
		now.Add(h.Signer.RefreshTTL()), ua, ip); err != nil {
		return rds.TokenPair{}, Internal(fmt.Errorf("create session: %w", err))
	}
	return pair, nil
}

// mintPair signs both tokens. `expiresIn` describes the ACCESS token — it is
// what the frontend schedules its silent refresh against, and reporting the
// refresh lifetime there would have every client wait a week before refreshing
// a token that died in an hour.
func (h *Handler) mintPair(userID, sessionID string, now time.Time) (rds.TokenPair, error) {
	access, _, err := h.Signer.SignAccess(userID, now)
	if err != nil {
		return rds.TokenPair{}, Internal(fmt.Errorf("sign access token: %w", err))
	}
	refresh, err := h.Signer.SignRefresh(userID, sessionID, now)
	if err != nil {
		return rds.TokenPair{}, Internal(fmt.Errorf("sign refresh token: %w", err))
	}
	return rds.TokenPair{
		AccessToken:  access,
		RefreshToken: refresh,
		ExpiresIn:    int(h.Signer.AccessTTL().Seconds()),
	}, nil
}

// requestMeta is what gets written to the session row for the "your devices"
// screen. `ip_address` is an `inet` column, so a value that is not an IP is
// stored as NULL rather than failing the insert — a session that records no
// address is a cosmetic loss, a registration that 500s is not.
func requestMeta(r *http.Request) (userAgent, ipAddress *string) {
	if ua := r.Header.Get("User-Agent"); ua != "" {
		userAgent = &ua
	}
	if ip := ClientIP(r); net.ParseIP(ip) != nil {
		ipAddress = &ip
	}
	return userAgent, ipAddress
}

// setRefreshCookie writes the cookie described by spec §1.
func (h *Handler) setRefreshCookie(w http.ResponseWriter, refreshToken string) {
	sameSite := http.SameSiteLaxMode
	if h.Production {
		// The production frontend is cross-site to the API, and a Lax cookie is
		// NEVER sent on a cross-site POST /auth/refresh — which does not fail
		// loudly, it silently logs every user out on every reload. `None`
		// requires `Secure`; the CSRF surface it opens is covered by the edge's
		// origin allow-list.
		sameSite = http.SameSiteNoneMode
	}
	http.SetCookie(w, &http.Cookie{
		Name:     refreshCookieName,
		Value:    refreshToken,
		Path:     refreshCookiePath,
		HttpOnly: true,
		// Secure only in production: `Set-Cookie; Secure` is dropped over plain
		// http on localhost, so setting it unconditionally would make every
		// developer's login look broken.
		Secure:   h.Production,
		SameSite: sameSite,
		MaxAge:   int(h.Signer.RefreshTTL().Seconds()),
	})
}

// ── Passwords ────────────────────────────────────────────────────────────────

// hashPassword is bcrypt at cost 12, over the same 72 bytes node reads.
func hashPassword(password string) (string, error) {
	h, err := bcrypt.GenerateFromPassword(truncateForBcrypt(password), BcryptCost)
	if err != nil {
		return "", err
	}
	return string(h), nil
}

// comparePassword returns nil when the password matches.
func comparePassword(hash, password string) error {
	return bcrypt.CompareHashAndPassword([]byte(hash), truncateForBcrypt(password))
}

// truncateForBcrypt cuts to bcrypt's 72-byte key limit — see bcryptMaxBytes.
// Bytes, not runes: node truncates the UTF-8 encoding, and a multi-byte
// character straddling the boundary must be cut in the same place by both.
func truncateForBcrypt(password string) []byte {
	b := []byte(password)
	if len(b) > bcryptMaxBytes {
		return b[:bcryptMaxBytes]
	}
	return b
}

// dummyHash is a bcrypt hash of a random secret nobody holds, computed once.
//
// Its only purpose is to be compared against, at the same cost as a real hash,
// on the login paths that have no real hash to compare — so that "no such user"
// and "wrong password" take the same time as well as returning the same words.
// It is generated rather than hardcoded so it cannot be mistaken for, or become,
// a credential.
var dummyHash = sync.OnceValue(func() []byte {
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		// Cannot happen short of a broken kernel CSPRNG. A fixed string still
		// costs the right amount of time, which is all this value is for.
		secret = []byte("dummy-password-for-constant-time-compare")
	}
	h, err := bcrypt.GenerateFromPassword(secret, BcryptCost)
	if err != nil {
		return nil
	}
	return h
})

// compareDummy burns the same ~250 ms a real comparison costs, and discards the
// result — which is always a mismatch, since nothing holds that secret.
func compareDummy(password string) {
	if h := dummyHash(); h != nil {
		_ = bcrypt.CompareHashAndPassword(h, truncateForBcrypt(password))
	}
}

// isUniqueViolation reports Postgres SQLSTATE 23505.
func isUniqueViolation(err error) bool {
	var pgErr interface{ SQLState() string }
	return errors.As(err, &pgErr) && pgErr.SQLState() == "23505"
}
