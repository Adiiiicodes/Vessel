package pg_test

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/testcontainers/testcontainers-go"
	tcpg "github.com/testcontainers/testcontainers-go/modules/postgres"
	"github.com/testcontainers/testcontainers-go/wait"

	"vessel/apps/auth/internal/store/pg"
)

// The subset of the real schema these queries touch. Kept here rather than
// loading migrations/0001_baseline.sql so the test does not silently start
// depending on 30 unrelated tables — but every column type and constraint is
// copied from it, because that is the point.
const schema = `
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE TABLE users (
    id uuid DEFAULT uuid_generate_v4() NOT NULL PRIMARY KEY,
    email character varying(255) NOT NULL,
    password_hash character varying(255),
    name character varying(100) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    provider character varying(50) DEFAULT 'email' NOT NULL,
    provider_id character varying(255),
    handle character varying(50) NOT NULL,
    bio character varying(200),
    phone character varying(20),
    email_verified boolean DEFAULT false NOT NULL,
    email_verified_at timestamp with time zone
);
CREATE TABLE sessions (
    id uuid DEFAULT uuid_generate_v4() NOT NULL PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash character varying(64) NOT NULL,
    user_agent text,
    ip_address inet,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone DEFAULT now() NOT NULL
);`

var store *pg.Store

func TestMain(m *testing.M) {
	if os.Getenv("SKIP_DOCKER_TESTS") != "" {
		fmt.Fprintln(os.Stderr, "SKIP_DOCKER_TESTS set — skipping Postgres store tests")
		os.Exit(0)
	}
	ctx := context.Background()
	started := time.Now()

	c, err := tcpg.Run(ctx, "postgres:16-alpine",
		tcpg.WithDatabase("vessel_test"),
		tcpg.WithUsername("vessel"),
		tcpg.WithPassword("vessel"),
		testcontainers.WithWaitStrategy(
			wait.ForLog("database system is ready to accept connections").
				WithOccurrence(2).WithStartupTimeout(90*time.Second)),
	)
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not start postgres: %v\n", err)
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "[testcontainers] postgres ready in %v\n", time.Since(started).Round(time.Millisecond))

	dsn, err := c.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		fmt.Fprintf(os.Stderr, "dsn: %v\n", err)
		os.Exit(1)
	}
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pool: %v\n", err)
		os.Exit(1)
	}
	if _, err := pool.Exec(ctx, schema); err != nil {
		fmt.Fprintf(os.Stderr, "schema: %v\n", err)
		os.Exit(1)
	}
	store = pg.New(pool)

	code := m.Run()
	pool.Close()
	_ = testcontainers.TerminateContainer(c)
	os.Exit(code)
}

func uniqueEmail(t *testing.T) string {
	t.Helper()
	return fmt.Sprintf("%s-%d@example.com", t.Name(), time.Now().UnixNano())
}

func TestStoreUserRoundTrip(t *testing.T) {
	ctx := context.Background()
	email := uniqueEmail(t)

	u, err := store.CreateUser(ctx, email, "hash-1", "Sam")
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	if u.Email != pgLower(email) {
		t.Errorf("stored email = %q, want it lowercased to %q", u.Email, pgLower(email))
	}
	if u.EmailVerified {
		t.Error("a new password account should not be pre-verified")
	}
	if u.Handle == "" {
		t.Error("handle is NOT NULL and must be derived")
	}

	got, err := store.FindUserByID(ctx, u.ID)
	if err != nil {
		t.Fatalf("FindUserByID: %v", err)
	}
	if got.ID != u.ID {
		t.Errorf("FindUserByID returned %s, want %s", got.ID, u.ID)
	}
}

// Email case is not identity. A user who registered as Sam@… and logs in as
// sam@… is the same person; a case-sensitive lookup would create a second
// account for them on their next sign-in.
func TestStoreFindUserByEmailIsCaseInsensitive(t *testing.T) {
	ctx := context.Background()
	email := uniqueEmail(t)

	created, err := store.CreateUser(ctx, email, "h", "Sam")
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	for _, probe := range []string{email, pgUpper(email), pgLower(email)} {
		got, err := store.FindUserByEmail(ctx, probe)
		if err != nil {
			t.Fatalf("FindUserByEmail(%q): %v", probe, err)
		}
		if got.ID != created.ID {
			t.Errorf("FindUserByEmail(%q) = %s, want %s", probe, got.ID, created.ID)
		}
	}
}

func TestStoreFindUserByEmailNotFound(t *testing.T) {
	_, err := store.FindUserByEmail(context.Background(), "nobody-at-all@example.com")
	if err != pg.ErrNotFound {
		t.Errorf("err = %v, want ErrNotFound", err)
	}
}

// An OAuth account has NO password hash, and that NULL is what makes password
// login reject it with the generic 401 instead of comparing against "".
func TestStoreOAuthUserHasNoPasswordHash(t *testing.T) {
	ctx := context.Background()
	u, err := store.CreateOAuthUser(ctx, uniqueEmail(t), "Sam", "google", "google-123")
	if err != nil {
		t.Fatalf("CreateOAuthUser: %v", err)
	}
	if u.PasswordHash != nil {
		t.Errorf("PasswordHash = %v, want nil", *u.PasswordHash)
	}
	if !u.IsOAuthOnly() {
		t.Error("IsOAuthOnly() = false for an account with no hash")
	}
	if !u.EmailVerified {
		t.Error("an OAuth account arrives with a provider-verified email")
	}
}

func TestStoreMarkEmailVerifiedAndUpdatePassword(t *testing.T) {
	ctx := context.Background()
	u, err := store.CreateUser(ctx, uniqueEmail(t), "old-hash", "Sam")
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	if err := store.MarkEmailVerified(ctx, u.ID); err != nil {
		t.Fatalf("MarkEmailVerified: %v", err)
	}
	if err := store.UpdatePasswordHash(ctx, u.ID, "new-hash"); err != nil {
		t.Fatalf("UpdatePasswordHash: %v", err)
	}

	got, err := store.FindUserByID(ctx, u.ID)
	if err != nil {
		t.Fatalf("FindUserByID: %v", err)
	}
	if !got.EmailVerified || got.EmailVerifiedAt == nil {
		t.Errorf("EmailVerified=%v EmailVerifiedAt=%v", got.EmailVerified, got.EmailVerifiedAt)
	}
	if got.PasswordHash == nil || *got.PasswordHash != "new-hash" {
		t.Errorf("PasswordHash = %v, want new-hash", got.PasswordHash)
	}
}

// ── Sessions ─────────────────────────────────────────────────────────────────

func newUser(t *testing.T) *pg.User {
	t.Helper()
	u, err := store.CreateUser(context.Background(), uniqueEmail(t), "h", "Sam")
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	return u
}

func TestStoreSessionStoresOnlyTheHash(t *testing.T) {
	ctx := context.Background()
	u := newUser(t)
	const raw = "the-raw-refresh-token"

	s, err := store.CreateSession(ctx, u.ID, raw, time.Now().Add(time.Hour), nil, nil)
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if s.RefreshTokenHash == raw {
		t.Fatal("the raw refresh token was stored")
	}
	if s.RefreshTokenHash != pg.HashToken(raw) {
		t.Errorf("hash = %q, want the SHA-256 hex the TS repository writes", s.RefreshTokenHash)
	}
	if len(s.RefreshTokenHash) != 64 {
		t.Errorf("hash length = %d, want 64 (the column is varchar(64))", len(s.RefreshTokenHash))
	}
}

// THE COMPARE-AND-SWAP. Exactly one of two concurrent refreshes sharing a token
// may win; the loser must be able to tell that it lost.
func TestStoreRotateSessionIsCompareAndSwap(t *testing.T) {
	ctx := context.Background()
	u := newUser(t)
	const first = "refresh-v1"

	s, err := store.CreateSession(ctx, u.ID, first, time.Now().Add(time.Hour), nil, nil)
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	won, err := store.RotateSession(ctx, s.ID, pg.HashToken(first), "refresh-v2", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("RotateSession: %v", err)
	}
	if !won {
		t.Fatal("the holder of the current token must win the CAS")
	}

	// The same presented token again — a sibling that lost, or a replay.
	wonAgain, err := store.RotateSession(ctx, s.ID, pg.HashToken(first), "refresh-v3", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("RotateSession (second): %v", err)
	}
	if wonAgain {
		t.Fatal("a stale token must NOT win the CAS — one-time use is what this enforces")
	}

	got, err := store.FindSessionByID(ctx, s.ID)
	if err != nil {
		t.Fatalf("FindSessionByID: %v", err)
	}
	if got.RefreshTokenHash != pg.HashToken("refresh-v2") {
		t.Error("the row should hold the WINNER's token, untouched by the loser")
	}
}

func TestStoreRotateUnknownSessionDoesNotWin(t *testing.T) {
	won, err := store.RotateSession(context.Background(),
		"00000000-0000-4000-8000-000000000000", "somehash", "new", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("RotateSession: %v", err)
	}
	if won {
		t.Error("rotating a session that does not exist reported a win")
	}
}

func TestStoreDeleteSessionAndDeleteAll(t *testing.T) {
	ctx := context.Background()
	u := newUser(t)

	var ids []string
	for i := 0; i < 3; i++ {
		s, err := store.CreateSession(ctx, u.ID, fmt.Sprintf("tok-%d", i), time.Now().Add(time.Hour), nil, nil)
		if err != nil {
			t.Fatalf("CreateSession: %v", err)
		}
		ids = append(ids, s.ID)
	}

	if err := store.DeleteSession(ctx, ids[0]); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}
	if _, err := store.FindSessionByID(ctx, ids[0]); err != pg.ErrNotFound {
		t.Errorf("deleted session still found (err=%v)", err)
	}

	n, err := store.DeleteAllUserSessions(ctx, u.ID)
	if err != nil {
		t.Fatalf("DeleteAllUserSessions: %v", err)
	}
	if n != 2 {
		t.Errorf("deleted %d sessions, want the 2 that remained", n)
	}
	for _, id := range ids[1:] {
		if _, err := store.FindSessionByID(ctx, id); err != pg.ErrNotFound {
			t.Errorf("session %s survived delete-all", id)
		}
	}
}

func TestStoreSessionExpiry(t *testing.T) {
	ctx := context.Background()
	u := newUser(t)
	past := time.Now().Add(-time.Minute)

	s, err := store.CreateSession(ctx, u.ID, "expired-token", past, nil, nil)
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	got, err := store.FindSessionByID(ctx, s.ID)
	if err != nil {
		t.Fatalf("FindSessionByID: %v", err)
	}
	if !got.IsExpired(time.Now()) {
		t.Error("a session with expires_at in the past is not reported expired")
	}
}

func pgLower(s string) string { return lower(s) }
func pgUpper(s string) string { return upper(s) }

// The provider lookup is step one of every OAuth sign-in. It must find the row
// by the pair, and must NOT find it by provider_id alone.
func TestStoreFindUserByProvider(t *testing.T) {
	ctx := context.Background()
	email := uniqueEmail(t)
	sub := fmt.Sprintf("provider-sub-%d", time.Now().UnixNano())

	created, err := store.CreateOAuthUser(ctx, email, "Sam", "google", sub)
	if err != nil {
		t.Fatalf("CreateOAuthUser: %v", err)
	}
	if !created.EmailVerified {
		t.Error("an OAuth account is created already verified — the provider proved the address")
	}
	if !created.IsOAuthOnly() {
		t.Error("an OAuth account must have a NULL password hash")
	}

	got, err := store.FindUserByProvider(ctx, "google", sub)
	if err != nil {
		t.Fatalf("FindUserByProvider: %v", err)
	}
	if got.ID != created.ID {
		t.Errorf("FindUserByProvider = %s, want %s", got.ID, created.ID)
	}

	// Provider ids are unique only within a provider. Matching on the id alone
	// would sign a Google user in as whoever holds the same number on GitHub.
	if _, err := store.FindUserByProvider(ctx, "github", sub); err != pg.ErrNotFound {
		t.Errorf("the same id under another provider returned %v, want ErrNotFound", err)
	}
}

// A password account has provider = 'email' and provider_id = NULL. NULL is not
// equal to anything — including the empty string a caller might pass — so it
// can never be reached through the provider lookup.
func TestStoreFindUserByProviderIgnoresPasswordAccounts(t *testing.T) {
	ctx := context.Background()
	if _, err := store.CreateUser(ctx, uniqueEmail(t), "hash", "Sam"); err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	for _, id := range []string{"", "null", "NULL"} {
		if _, err := store.FindUserByProvider(ctx, "email", id); err != pg.ErrNotFound {
			t.Errorf("FindUserByProvider(email, %q) = %v, want ErrNotFound", id, err)
		}
	}
}
