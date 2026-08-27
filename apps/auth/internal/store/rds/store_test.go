package rds_test

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/testcontainers/testcontainers-go"
	tcredis "github.com/testcontainers/testcontainers-go/modules/redis"

	"vessel/apps/auth/internal/store/rds"
)

var (
	store  *rds.Store
	client *redis.Client
)

func TestMain(m *testing.M) {
	if os.Getenv("SKIP_DOCKER_TESTS") != "" {
		fmt.Fprintln(os.Stderr, "SKIP_DOCKER_TESTS set — skipping Redis store tests")
		os.Exit(0)
	}
	ctx := context.Background()
	started := time.Now()

	c, err := tcredis.Run(ctx, "redis:7-alpine")
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not start redis: %v\n", err)
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "[testcontainers] redis ready in %v\n", time.Since(started).Round(time.Millisecond))

	uri, err := c.ConnectionString(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "uri: %v\n", err)
		os.Exit(1)
	}
	opts, err := redis.ParseURL(uri)
	if err != nil {
		fmt.Fprintf(os.Stderr, "parse uri: %v\n", err)
		os.Exit(1)
	}
	client = redis.NewClient(opts)
	store = rds.New(client)

	code := m.Run()
	_ = client.Close()
	_ = testcontainers.TerminateContainer(c)
	os.Exit(code)
}

// ── The contract with the TypeScript API ─────────────────────────────────────

// These strings are read by `plugins/auth.ts` on EVERY authenticated request.
// Renaming one does not fail — it silently stops revoking. So the exact
// literals are pinned here, against the spec, rather than derived from the
// constants they are built from.
func TestStoreKeyNamesAreTheContract(t *testing.T) {
	cases := []struct{ got, want string }{
		{rds.RevokedJTIKey("abc-123"), "revoked:abc-123"},
		{rds.UserEpochKey("user-9"), "revoked:user:user-9"},
		{rds.OTPVerifyKey("Sam@X.com"), "otp:verify:sam@x.com"},
		{rds.OTPAttemptsKey(" sam@x.com "), "otp:attempts:sam@x.com"},
		{rds.OTPLockedKey("SAM@X.COM"), "otp:locked:sam@x.com"},
		{rds.OTPCooldownKey("sam@x.com"), "otp:cooldown:sam@x.com"},
	}
	for _, c := range cases {
		if c.got != c.want {
			t.Errorf("key = %q, want %q", c.got, c.want)
		}
	}
	// The hashed keys carry a 64-char hex digest of the secret, never the secret.
	if k := rds.RefreshReplayKey("a-refresh-token"); len(k) != len("refresh:replay:")+64 {
		t.Errorf("RefreshReplayKey = %q, want prefix + 64 hex chars", k)
	}
	if k := rds.PasswordResetKey("a-reset-token"); len(k) != len("pwreset:")+64 {
		t.Errorf("PasswordResetKey = %q, want prefix + 64 hex chars", k)
	}
}

// ── Revocation ───────────────────────────────────────────────────────────────

func TestStoreJTIBlocklist(t *testing.T) {
	ctx := context.Background()
	if err := store.RevokeJTI(ctx, "jti-1", time.Minute); err != nil {
		t.Fatalf("RevokeJTI: %v", err)
	}
	if ok, _ := store.IsJTIRevoked(ctx, "jti-1"); !ok {
		t.Error("a revoked jti reads as live")
	}
	if ok, _ := store.IsJTIRevoked(ctx, "jti-never-revoked"); ok {
		t.Error("an unknown jti reads as revoked")
	}
	ttl, err := client.TTL(ctx, rds.RevokedJTIKey("jti-1")).Result()
	if err != nil || ttl <= 0 || ttl > time.Minute {
		t.Errorf("TTL = %v (err %v), want a bounded positive TTL", ttl, err)
	}
}

// THE VALUE IS MILLISECONDS. The TS reader computes iat < floor(epochMs/1000);
// writing seconds here would make every token look newer than the epoch and the
// revocation would silently never fire.
func TestStoreUserEpochIsStoredInMilliseconds(t *testing.T) {
	ctx := context.Background()
	now := time.Now()

	if err := store.RevokeUserTokensIssuedBefore(ctx, "user-ms", time.Minute, now); err != nil {
		t.Fatalf("RevokeUserTokensIssuedBefore: %v", err)
	}
	raw, err := store.UserEpoch(ctx, "user-ms")
	if err != nil {
		t.Fatalf("UserEpoch: %v", err)
	}
	if want := fmt.Sprintf("%d", now.UnixMilli()); raw != want {
		t.Errorf("stored %q, want %q (milliseconds)", raw, want)
	}
	// A seconds value would be ~1000x smaller; assert the magnitude explicitly so
	// a future "simplification" to Unix() fails here rather than in production.
	if len(raw) < 13 {
		t.Errorf("stored %q — too short to be milliseconds", raw)
	}
}

func TestStoreUserEpochAbsent(t *testing.T) {
	if _, err := store.UserEpoch(context.Background(), "user-with-no-epoch"); err != rds.ErrNotFound {
		t.Errorf("err = %v, want ErrNotFound", err)
	}
}

// The two properties that look like details and are not.
func TestStoreEpochComparison(t *testing.T) {
	epochMs := int64(1_700_000_000_000)
	epochSec := epochMs / 1000

	if !rds.IsTokenIssuedBeforeEpoch(epochSec-1, fmt.Sprint(epochMs)) {
		t.Error("a token issued before the epoch must be rejected")
	}
	// STRICTLY less-than: a token minted in the SAME second as the epoch write
	// must survive, or a password reset invalidates the token it just issued.
	if rds.IsTokenIssuedBeforeEpoch(epochSec, fmt.Sprint(epochMs)) {
		t.Error("a token issued in the same second as the epoch was rejected")
	}
	if rds.IsTokenIssuedBeforeEpoch(epochSec+1, fmt.Sprint(epochMs)) {
		t.Error("a token issued after the epoch was rejected")
	}
	// An absent or corrupt epoch means NOT revoked — this is a revocation check,
	// and a bad key must not lock a user out of their own account.
	if rds.IsTokenIssuedBeforeEpoch(epochSec-1, "") {
		t.Error("an absent epoch revoked a token")
	}
	if rds.IsTokenIssuedBeforeEpoch(epochSec-1, "not-a-number") {
		t.Error("an unparseable epoch revoked a token")
	}
	if rds.IsTokenIssuedBeforeEpoch(0, fmt.Sprint(epochMs)) {
		t.Error("a missing iat revoked a token")
	}
}

// ── Refresh replay ───────────────────────────────────────────────────────────

func TestStoreRotationReplayCache(t *testing.T) {
	ctx := context.Background()
	const consumed = "the-token-that-was-rotated"
	pair := rds.TokenPair{AccessToken: "a", RefreshToken: "r", ExpiresIn: 3600}

	if err := store.CacheRotationResult(ctx, consumed, pair); err != nil {
		t.Fatalf("CacheRotationResult: %v", err)
	}
	got, err := store.ReadRotationResult(ctx, consumed)
	if err != nil {
		t.Fatalf("ReadRotationResult: %v", err)
	}
	if *got != pair {
		t.Errorf("got %+v, want %+v — the loser must collect the WINNER's pair", *got, pair)
	}

	ttl, err := client.TTL(ctx, rds.RefreshReplayKey(consumed)).Result()
	if err != nil {
		t.Fatalf("TTL: %v", err)
	}
	if ttl <= 0 || ttl > rds.RefreshReplayGrace {
		t.Errorf("TTL = %v, want <= the 15s grace window", ttl)
	}

	// Outside the window there is no cached pair — which is how a genuine replay
	// is told apart from a concurrent sibling, and it is what triggers revocation.
	if _, err := store.ReadRotationResult(ctx, "a-token-nobody-rotated"); err != rds.ErrNotFound {
		t.Errorf("err = %v, want ErrNotFound", err)
	}
}

// ── Password reset ───────────────────────────────────────────────────────────

func TestStoreResetTokenIsSingleUse(t *testing.T) {
	ctx := context.Background()
	const token = "a-secret-reset-token"

	if err := store.StoreResetToken(ctx, token, "user-77"); err != nil {
		t.Fatalf("StoreResetToken: %v", err)
	}
	// The RAW token must not appear as a key.
	if n, _ := client.Exists(ctx, "pwreset:"+token).Result(); n != 0 {
		t.Error("the raw reset token was used as a key")
	}

	uid, err := store.ConsumeResetToken(ctx, token)
	if err != nil {
		t.Fatalf("ConsumeResetToken: %v", err)
	}
	if uid != "user-77" {
		t.Errorf("uid = %q, want user-77", uid)
	}
	// Consumed atomically — a second presentation finds nothing.
	if _, err := store.ConsumeResetToken(ctx, token); err != rds.ErrNotFound {
		t.Errorf("second consume err = %v, want ErrNotFound — single use", err)
	}
}

// ── OTP ──────────────────────────────────────────────────────────────────────

func TestStoreOTPLifecycle(t *testing.T) {
	ctx := context.Background()
	const email = "otp-user@example.com"
	const code = "123456"

	if err := store.StoreOTP(ctx, email, code, "user-otp"); err != nil {
		t.Fatalf("StoreOTP: %v", err)
	}
	st, err := store.ReadOTP(ctx, email)
	if err != nil {
		t.Fatalf("ReadOTP: %v", err)
	}
	if st.UserID != "user-otp" {
		t.Errorf("UserID = %q", st.UserID)
	}
	if !st.CheckOTP(code) {
		t.Error("the correct code did not verify")
	}
	if st.CheckOTP("654321") {
		t.Error("a wrong code verified")
	}
	// The raw code is never stored.
	raw, _ := client.Get(ctx, rds.OTPVerifyKey(email)).Result()
	if len(raw) > 0 && raw[:6] == code {
		t.Error("the raw OTP code was stored")
	}
	// Issuing a code starts a cooldown.
	if on, _ := store.IsOTPOnCooldown(ctx, email); !on {
		t.Error("no cooldown after issuing a code")
	}

	if err := store.ClearOTP(ctx, email); err != nil {
		t.Fatalf("ClearOTP: %v", err)
	}
	if _, err := store.ReadOTP(ctx, email); err != rds.ErrNotFound {
		t.Errorf("code survived ClearOTP (err=%v)", err)
	}
}

func TestStoreOTPAttemptsAndLockout(t *testing.T) {
	ctx := context.Background()
	const email = "lockme@example.com"

	if err := store.StoreOTP(ctx, email, "111111", "u"); err != nil {
		t.Fatalf("StoreOTP: %v", err)
	}
	for i := 1; i <= rds.OTPMaxAttempts; i++ {
		n, err := store.RecordFailedAttempt(ctx, email)
		if err != nil {
			t.Fatalf("RecordFailedAttempt: %v", err)
		}
		if n != int64(i) {
			t.Fatalf("attempt %d reported count %d", i, n)
		}
	}
	if err := store.LockOTP(ctx, email); err != nil {
		t.Fatalf("LockOTP: %v", err)
	}
	if locked, _ := store.IsOTPLocked(ctx, email); !locked {
		t.Error("account is not locked after the limit")
	}
	// The lock discards the code and the counter.
	if _, err := store.ReadOTP(ctx, email); err != rds.ErrNotFound {
		t.Error("the code survived the lockout")
	}
}

// A new code resets the attempt counter and the cooldown — but must NOT clear a
// lockout, or the 5-attempt limit is bypassed by resending.
func TestStoreResendDoesNotClearLockout(t *testing.T) {
	ctx := context.Background()
	const email = "still-locked@example.com"

	if err := store.StoreOTP(ctx, email, "111111", "u"); err != nil {
		t.Fatalf("StoreOTP: %v", err)
	}
	if _, err := store.RecordFailedAttempt(ctx, email); err != nil {
		t.Fatalf("RecordFailedAttempt: %v", err)
	}
	if err := store.LockOTP(ctx, email); err != nil {
		t.Fatalf("LockOTP: %v", err)
	}

	if err := store.StoreOTP(ctx, email, "222222", "u"); err != nil {
		t.Fatalf("StoreOTP (resend): %v", err)
	}
	if locked, _ := store.IsOTPLocked(ctx, email); !locked {
		t.Error("resending a code cleared the lockout — the attempt limit is bypassable")
	}
	if n, _ := client.Get(ctx, rds.OTPAttemptsKey(email)).Result(); n != "" {
		t.Errorf("attempt counter = %q after a resend, want reset", n)
	}
}

// Two casings of one address must not get two independent attempt counters.
func TestStoreOTPEmailNormalisationSharesState(t *testing.T) {
	ctx := context.Background()
	if err := store.StoreOTP(ctx, "  Mixed@Case.COM ", "999999", "u"); err != nil {
		t.Fatalf("StoreOTP: %v", err)
	}
	st, err := store.ReadOTP(ctx, "mixed@case.com")
	if err != nil {
		t.Fatalf("ReadOTP with different casing: %v", err)
	}
	if !st.CheckOTP("999999") {
		t.Error("the code did not verify through a differently-cased address")
	}
}
