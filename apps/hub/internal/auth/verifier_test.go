package auth_test

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/redis/go-redis/v9"

	"vessel/apps/hub/internal/auth"
)

const issuer = "microdolphin"

func keypair(t *testing.T) (*rsa.PrivateKey, string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	der, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatalf("marshal public key: %v", err)
	}
	return key, string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func sign(t *testing.T, key *rsa.PrivateKey, claims jwt.MapClaims) string {
	t.Helper()
	s, err := jwt.NewWithClaims(jwt.SigningMethodRS256, claims).SignedString(key)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	return s
}

func accessClaims(now time.Time) jwt.MapClaims {
	return jwt.MapClaims{
		"sub":  "11111111-1111-4111-8111-111111111111",
		"jti":  "22222222-2222-4222-8222-222222222222",
		"type": "access",
		"iat":  now.Unix(),
		"exp":  now.Add(time.Hour).Unix(),
		"iss":  issuer,
	}
}

// redisForTest returns a live client when REDIS_URL is set, and skips otherwise.
// The revocation store is a CROSS-PROCESS CONTRACT with the TypeScript API and
// authd, so the tests that assert on it want the real thing rather than a fake
// that agrees with this file's own assumptions.
func redisForTest(t *testing.T) redis.UniversalClient {
	t.Helper()
	url := os.Getenv("REDIS_URL")
	if url == "" {
		t.Skip("REDIS_URL not set; skipping the live revocation-store checks")
	}
	opts, err := redis.ParseURL(url)
	if err != nil {
		t.Fatalf("REDIS_URL: %v", err)
	}
	c := redis.NewClient(opts)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := c.Ping(ctx).Err(); err != nil {
		t.Skipf("redis at %s unreachable: %v", url, err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

// The verification rules that must hold with no datastore involved at all. A
// valid token gets as far as the revocation check and fails THERE (nil client),
// which is how each case below distinguishes "rejected by verification" from
// "accepted by verification".
func TestVerificationRules(t *testing.T) {
	t.Parallel()
	key, pubPEM := keypair(t)
	now := time.Now()

	v, err := auth.New(pubPEM, issuer, nil)
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}

	hs := func() string {
		// THE ALGORITHM-CONFUSION ATTACK: re-sign the token with HS256 using the
		// PUBLIC KEY as the HMAC secret. A verifier that takes `alg` from the
		// token's own header accepts this.
		tok := jwt.NewWithClaims(jwt.SigningMethodHS256, accessClaims(now))
		s, err := tok.SignedString([]byte(pubPEM))
		if err != nil {
			t.Fatalf("sign hs256: %v", err)
		}
		return s
	}()

	refresh := accessClaims(now)
	refresh["type"] = "refresh"

	expired := accessClaims(now.Add(-2 * time.Hour))
	expired["exp"] = now.Add(-time.Hour).Unix()

	wrongIssuer := accessClaims(now)
	wrongIssuer["iss"] = "somebody-else"

	noJTI := accessClaims(now)
	delete(noJTI, "jti")

	cases := []struct {
		name  string
		token string
		want  error
	}{
		{"empty", "", auth.ErrNoToken},
		{"garbage", "garbage", auth.ErrInvalidToken},
		{"hs256 signed with the public key", hs, auth.ErrInvalidToken},
		{"expired", sign(t, key, expired), auth.ErrInvalidToken},
		{"wrong issuer", sign(t, key, wrongIssuer), auth.ErrInvalidToken},
		{"refresh token", sign(t, key, refresh), auth.ErrWrongType},
		{"no jti", sign(t, key, noJTI), auth.ErrMalformed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := v.Verify(context.Background(), tc.token)
			if !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
		})
	}

	// A signature-valid access token must reach the revocation stage, and with
	// no Redis it must FAIL CLOSED there rather than be waved through.
	_, err = v.Verify(context.Background(), sign(t, key, accessClaims(now)))
	if err == nil {
		t.Fatal("a valid token was accepted with no revocation store: the check fails OPEN")
	}
	if !strings.Contains(err.Error(), "revocation check unavailable") {
		t.Fatalf("valid token failed before the revocation check: %v", err)
	}
}

// The epoch comparison, which is the one piece of this file that is easy to get
// wrong in a way nothing notices: the stored value is MILLISECONDS and the
// comparison is STRICTLY less-than.
func TestIsTokenIssuedBeforeEpoch(t *testing.T) {
	t.Parallel()
	const iat = 1_756_300_000 // seconds

	cases := []struct {
		name  string
		epoch string
		want  bool
	}{
		{"absent epoch is not a revocation", "", false},
		{"unparseable epoch is not a revocation", "not-a-number", false},
		{"epoch written a second later revokes", strconv.FormatInt((iat+1)*1000, 10), true},
		{"epoch in the same second does NOT revoke", strconv.FormatInt(iat*1000, 10), false},
		{"epoch a second earlier does not revoke", strconv.FormatInt((iat-1)*1000, 10), false},
		{"seconds mistaken for milliseconds never revokes", strconv.FormatInt(iat, 10), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := auth.IsTokenIssuedBeforeEpoch(iat, tc.epoch); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
	if auth.IsTokenIssuedBeforeEpoch(0, "9999999999999") {
		t.Fatal("a token with no iat must not be revoked by an epoch")
	}
}

// Against the REAL shared store: both keys, exactly as the TypeScript API writes
// them. This is the check that proves the hub and the auth service are looking
// at the same thing.
func TestRevocationAgainstTheSharedStore(t *testing.T) {
	rdb := redisForTest(t)
	ctx := context.Background()
	key, pubPEM := keypair(t)

	v, err := auth.New(pubPEM, issuer, rdb)
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}

	now := time.Now()
	claims := accessClaims(now)
	claims["jti"] = "hubtest-" + strconv.FormatInt(now.UnixNano(), 10)
	claims["sub"] = "33333333-3333-4333-8333-333333333333"
	token := sign(t, key, claims)

	if _, err := v.Verify(ctx, token); err != nil {
		t.Fatalf("a fresh token was rejected: %v", err)
	}

	jtiKey := "revoked:" + claims["jti"].(string)
	if err := rdb.Set(ctx, jtiKey, "1", time.Minute).Err(); err != nil {
		t.Fatalf("set %s: %v", jtiKey, err)
	}
	t.Cleanup(func() { _ = rdb.Del(context.Background(), jtiKey).Err() })

	if _, err := v.Verify(ctx, token); !errors.Is(err, auth.ErrRevoked) {
		t.Fatalf("revoked:{jti} was not honoured: %v", err)
	}

	// Now the per-user epoch, on a token whose jti is NOT blocklisted.
	claims2 := accessClaims(now)
	claims2["jti"] = "hubtest2-" + strconv.FormatInt(now.UnixNano(), 10)
	claims2["sub"] = "44444444-4444-4444-8444-444444444444"
	token2 := sign(t, key, claims2)

	userKey := "revoked:user:" + claims2["sub"].(string)
	// Milliseconds, one second in the future, matching `String(Date.now())`.
	if err := rdb.Set(ctx, userKey, strconv.FormatInt(now.Add(time.Second).UnixMilli(), 10), time.Minute).Err(); err != nil {
		t.Fatalf("set %s: %v", userKey, err)
	}
	t.Cleanup(func() { _ = rdb.Del(context.Background(), userKey).Err() })

	if _, err := v.Verify(ctx, token2); !errors.Is(err, auth.ErrRevoked) {
		t.Fatalf("revoked:user:{id} was not honoured: %v", err)
	}
}

func TestParsePublicKeyRejectsRubbish(t *testing.T) {
	t.Parallel()
	if _, err := auth.ParsePublicKey("not a pem"); err == nil {
		t.Fatal("a non-PEM string parsed as a key")
	}
	if _, err := auth.New("not a pem", issuer, nil); err == nil {
		t.Fatal("a verifier was built with an unparseable key")
	}
	_, pubPEM := keypair(t)
	if _, err := auth.New(pubPEM, "", nil); err == nil {
		t.Fatal("a verifier was built with no issuer to pin")
	}
}
