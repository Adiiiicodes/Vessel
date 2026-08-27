package pg

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ErrNotFound is returned by the finders. Callers turn it into whatever their
// endpoint's anti-enumeration story requires — which is usually not a 404.
var ErrNotFound = errors.New("not found")

// Store is the Postgres half of the auth datastore.
type Store struct{ db *pgxpool.Pool }

// New wraps a pool.
func New(db *pgxpool.Pool) *Store { return &Store{db: db} }

// The columns every user query returns, in one place so a finder and a creator
// can never drift into returning different shapes of the same row.
const userCols = `id, email, password_hash, name, handle, bio, email_verified, email_verified_at, created_at, updated_at`

const sessionCols = `id, user_id, refresh_token_hash, user_agent, host(ip_address), expires_at, created_at, last_used_at`

func scanUser(row pgx.Row) (*User, error) {
	var u User
	err := row.Scan(&u.ID, &u.Email, &u.PasswordHash, &u.Name, &u.Handle, &u.Bio,
		&u.EmailVerified, &u.EmailVerifiedAt, &u.CreatedAt, &u.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &u, nil
}

func scanSession(row pgx.Row) (*Session, error) {
	var s Session
	err := row.Scan(&s.ID, &s.UserID, &s.RefreshTokenHash, &s.UserAgent, &s.IPAddress,
		&s.ExpiresAt, &s.CreatedAt, &s.LastUsedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &s, nil
}

// ── Users ────────────────────────────────────────────────────────────────────

// FindUserByEmail looks a user up case-insensitively.
//
// `LOWER(email) = LOWER($1)`, exactly as the TypeScript repository does. Email
// case is not identity: a user who registered as `Sam@x.com` and logs in as
// `sam@x.com` is the same person, and a case-sensitive lookup here would create
// a second account for them on the next OAuth sign-in.
func (s *Store) FindUserByEmail(ctx context.Context, email string) (*User, error) {
	return scanUser(s.db.QueryRow(ctx,
		`SELECT `+userCols+` FROM users WHERE LOWER(email) = LOWER($1)`, email))
}

// FindUserByID looks a user up by primary key.
func (s *Store) FindUserByID(ctx context.Context, id string) (*User, error) {
	return scanUser(s.db.QueryRow(ctx, `SELECT `+userCols+` FROM users WHERE id = $1`, id))
}

// FindUserByProvider looks a user up by the identity a third party vouched for.
//
// `WHERE provider = $1 AND provider_id = $2`, exactly as
// `AuthRepository.findUserByProviderId` does. It is the FIRST of the three
// lookups an OAuth sign-in makes, and the only one whose key cannot change
// under the user: a provider id is permanent, an email address is not.
//
// BOTH columns are in the predicate, not just provider_id. Provider ids are
// unique only WITHIN a provider — they are Google's numbering and GitHub's,
// which know nothing of each other — so a `sub` that happened to collide with a
// GitHub account id would otherwise sign one person in as another.
//
// A password account matches nothing here: its provider_id is NULL, and NULL is
// not equal to anything, including the empty string.
func (s *Store) FindUserByProvider(ctx context.Context, provider, providerID string) (*User, error) {
	return scanUser(s.db.QueryRow(ctx,
		`SELECT `+userCols+` FROM users WHERE provider = $1 AND provider_id = $2`,
		provider, providerID))
}

// CreateUser inserts a password account.
//
// The email is stored LOWERCASED (`LOWER($2)`), so the case-insensitive lookup
// above can use an index and two casings can never become two rows.
func (s *Store) CreateUser(ctx context.Context, email, passwordHash, name string) (*User, error) {
	id := uuid.NewString()
	return scanUser(s.db.QueryRow(ctx,
		`INSERT INTO users (id, email, password_hash, name, handle, provider, email_verified, created_at, updated_at)
		 VALUES ($1, LOWER($2), $3, $4, $5, 'email', FALSE, NOW(), NOW())
		 RETURNING `+userCols,
		id, email, passwordHash, name, DeriveHandle(email, id)))
}

// CreateOAuthUser inserts an account with NO password hash.
//
// The NULL is load-bearing: it is what `IsOAuthOnly` reads, and what makes
// password login reject the account with the generic 401 rather than comparing
// against an empty string.
func (s *Store) CreateOAuthUser(ctx context.Context, email, name, provider, providerID string) (*User, error) {
	id := uuid.NewString()
	return scanUser(s.db.QueryRow(ctx,
		`INSERT INTO users (id, email, password_hash, name, handle, provider, provider_id, email_verified, email_verified_at, created_at, updated_at)
		 VALUES ($1, LOWER($2), NULL, $3, $4, $5, $6, TRUE, NOW(), NOW(), NOW())
		 RETURNING `+userCols,
		id, email, name, DeriveHandle(email, id), provider, providerID))
}

// MarkEmailVerified completes an OTP verification.
func (s *Store) MarkEmailVerified(ctx context.Context, userID string) error {
	_, err := s.db.Exec(ctx,
		`UPDATE users SET email_verified = TRUE, email_verified_at = NOW(), updated_at = NOW() WHERE id = $1`,
		userID)
	return err
}

// UpdatePasswordHash completes a password reset or change.
//
// This is only ONE THIRD of a password reset. The caller must also delete every
// session and bump the user's revocation epoch — see §3 of the spec. Deleting
// sessions alone kills refresh tokens only, and a stolen ACCESS token keeps
// working until it expires, which defeats the entire point of the reset.
func (s *Store) UpdatePasswordHash(ctx context.Context, userID, passwordHash string) error {
	_, err := s.db.Exec(ctx,
		`UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
		passwordHash, userID)
	return err
}

// ── Sessions ─────────────────────────────────────────────────────────────────

// CreateSession stores a refresh token's HASH against a new session row.
//
// For a session whose id must be known BEFORE the token is signed — which is
// every session this service creates, because a refresh token's jti IS the
// session id — use CreateSessionWithID.
func (s *Store) CreateSession(ctx context.Context, userID, refreshToken string, expiresAt time.Time, userAgent, ipAddress *string) (*Session, error) {
	return s.CreateSessionWithID(ctx, uuid.NewString(), userID, refreshToken, expiresAt, userAgent, ipAddress)
}

// CreateSessionWithID stores a session under an id the CALLER chose.
//
// The ordering this enables is the point, and `createSession` in
// `auth.service.ts` does the same thing for the same reason:
//
//	sessionId := uuid()                    // 1. the id exists first
//	refresh   := SignRefresh(user, sessionId)  // 2. it becomes the token's jti
//	CreateSessionWithID(sessionId, ..., refresh) // 3. the row stores its hash
//
// Letting the database mint the id instead would mean signing a token AFTER the
// row that must contain that token's hash already exists — an UPDATE to repair
// what the INSERT could not know, and a window in which the row holds the hash
// of a token nobody was ever given.
func (s *Store) CreateSessionWithID(ctx context.Context, id, userID, refreshToken string, expiresAt time.Time, userAgent, ipAddress *string) (*Session, error) {
	return scanSession(s.db.QueryRow(ctx,
		`INSERT INTO sessions (id, user_id, refresh_token_hash, user_agent, ip_address, expires_at, created_at, last_used_at)
		 VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
		 RETURNING `+sessionCols,
		id, userID, HashToken(refreshToken), userAgent, ipAddress, expiresAt))
}

// FindSessionByID looks a session up by the id carried in a refresh token's jti.
func (s *Store) FindSessionByID(ctx context.Context, id string) (*Session, error) {
	return scanSession(s.db.QueryRow(ctx, `SELECT `+sessionCols+` FROM sessions WHERE id = $1`, id))
}

// RotateSession is the COMPARE-AND-SWAP at the heart of refresh-token rotation.
//
// The UPDATE only lands if the row STILL holds the token we were handed, so
// concurrent refreshes sharing one cookie serialize at the database and exactly
// one wins. `true` means we won.
//
// This must never become a read-then-write. Two tabs refreshing in the same
// instant would both read the same hash, both consider themselves the rightful
// holder, and both rotate — after which each has invalidated the other, and the
// user is logged out of a session they were actively using. The predicate in the
// WHERE clause is what makes that impossible rather than unlikely.
func (s *Store) RotateSession(ctx context.Context, sessionID, presentedHash, newRefreshToken string, newExpiresAt time.Time) (bool, error) {
	tag, err := s.db.Exec(ctx,
		`UPDATE sessions
		    SET refresh_token_hash = $1, expires_at = $2, last_used_at = NOW()
		  WHERE id = $3 AND refresh_token_hash = $4`,
		HashToken(newRefreshToken), newExpiresAt, sessionID, presentedHash)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// DeleteSession revokes one session.
func (s *Store) DeleteSession(ctx context.Context, id string) error {
	_, err := s.db.Exec(ctx, `DELETE FROM sessions WHERE id = $1`, id)
	return err
}

// DeleteAllUserSessions revokes every session a user holds — logout-all, and
// half of a password reset.
func (s *Store) DeleteAllUserSessions(ctx context.Context, userID string) (int64, error) {
	tag, err := s.db.Exec(ctx, `DELETE FROM sessions WHERE user_id = $1`, userID)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// ── Helpers shared with the TypeScript implementation ────────────────────────

// HashToken is SHA-256 hex.
//
// It must match `AuthRepository.hashToken` exactly: the same value is the CAS
// predicate, the stored `refresh_token_hash`, and the replay-cache key. A
// different encoding here (base64, uppercase hex) would not fail loudly — it
// would make every rotation lose its own CAS and revoke the session.
func HashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

var handleUnsafe = regexp.MustCompile(`[^a-z0-9_-]`)

// DeriveHandle builds the public handle from an email and the new user's id,
// reproducing `AuthRepository.deriveHandle`: the local part lowercased with
// unsafe characters replaced by underscores, truncated to 43, then `_` and the
// first 6 hex characters of the uuid.
//
// The uuid tail is what keeps two people at different domains — `sam@a.com` and
// `sam@b.com` — from colliding on `sam`, and `handle` is NOT NULL.
func DeriveHandle(email, id string) string {
	local := "user"
	if at := strings.Index(email, "@"); at > 0 {
		local = email[:at]
	} else if email != "" && !strings.Contains(email, "@") {
		local = email
	}
	prefix := handleUnsafe.ReplaceAllString(strings.ToLower(local), "_")
	if len(prefix) > 43 {
		prefix = prefix[:43]
	}
	suffix := strings.ReplaceAll(id, "-", "")
	if len(suffix) > 6 {
		suffix = suffix[:6]
	}
	return fmt.Sprintf("%s_%s", prefix, suffix)
}
