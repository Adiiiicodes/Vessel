// Package pg is the auth service's Postgres access layer.
//
// It reads and writes the SAME tables as the TypeScript API, which still owns
// the OAuth routes and still serves every authenticated request. So the queries
// here are not "equivalent" to the TypeScript ones — they are the same queries,
// column for column, because a difference is not a bug that shows up in a test.
// It shows up as a user whose row the other service cannot find.
//
// docs/specs/auth.md is the contract these implement.
package pg

import (
	"time"
)

// User mirrors the columns `auth.repository.ts` selects. Deliberately not the
// whole `users` table: the columns it omits (phone, provider_id, …) belong to
// other services, and selecting them here would invite this package to start
// writing them.
type User struct {
	ID              string
	Email           string
	PasswordHash    *string // NULL for OAuth-only accounts — see §5 of the spec
	Name            string
	Handle          string
	Bio             *string
	EmailVerified   bool
	EmailVerifiedAt *time.Time
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// IsOAuthOnly reports an account with no password.
//
// Login MUST return the same generic 401 for this as for a wrong password
// (spec §5). A helpful "this account uses Google" tells an attacker the address
// is registered, which is precisely the enumeration the generic error prevents.
func (u *User) IsOAuthOnly() bool { return u.PasswordHash == nil || *u.PasswordHash == "" }

// Session mirrors the `sessions` row. `RefreshTokenHash` is SHA-256 hex — the
// raw token is never stored, and the same hashing feeds the CAS predicate and
// the replay-cache key so all three agree.
type Session struct {
	ID               string
	UserID           string
	RefreshTokenHash string
	UserAgent        *string
	IPAddress        *string
	ExpiresAt        time.Time
	CreatedAt        time.Time
	LastUsedAt       time.Time
}

// IsExpired reports a session past its expiry. Checked before rotation is
// attempted, and the row deleted — the ordering is pinned by the spec.
func (s *Session) IsExpired(now time.Time) bool { return !s.ExpiresAt.After(now) }
