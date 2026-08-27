// Package auth verifies the access tokens presented on a WebSocket upgrade.
//
// > [!important]
// > THIS IS A COPY OF LOGIC THAT ALREADY EXISTS TWICE — in
// > `apps/auth/internal/token` + `apps/auth/internal/store/rds`, and in the
// > TypeScript API's `plugins/auth.ts`. It is copied rather than imported
// > because `apps/hub` is a separate Go module and cannot import across module
// > boundaries, and because vendoring authd's package would make the hub depend
// > on a service it never calls.
//
// Copied logic drifts, so what is copied is kept as small as possible and every
// rule that MUST match is called out below. docs/specs/auth.md §1–3 is the
// contract; the three properties that matter are:
//
//  1. The algorithm is PINNED to RS256 on verify and never read from the token's
//     own header. That is the `alg: none` / RS256→HS256 confusion class, where
//     an attacker re-signs a token using the public key as an HMAC secret.
//  2. `type` must be `access`. Both tokens are signed by the same key with the
//     same issuer, so without this check a 7-day refresh token IS a valid
//     socket credential.
//  3. BOTH revocation keys are consulted, on every connect. A WebSocket lives
//     for hours; a logout that only stops future HTTP requests while an open
//     socket keeps streaming a workspace is a logout that did not log out.
//     (Re-checking mid-connection is a later task — noted, not done here.)
package auth

import (
	"context"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/redis/go-redis/v9"
)

// Algorithm is pinned on verify. Never taken from the token header.
const Algorithm = "RS256"

// TypeAccess is the only token type that may open a socket.
const TypeAccess = "access"

// Redis key prefixes. VERBATIM from docs/specs/auth.md §2 and from
// apps/auth/internal/store/rds. A renamed key here does not fail — it silently
// stops revoking, and no test on either side notices.
const (
	prefixRevokedJTI  = "revoked:"      // revoked:{jti}
	prefixRevokedUser = "revoked:user:" // revoked:user:{userId}
)

// Failure reasons, reported to the operator's log and NEVER to the client: a
// client learns only that it was rejected. Distinguishing "expired" from
// "revoked" for an unauthenticated caller is free intelligence about someone
// else's session state.
var (
	ErrNoToken      = errors.New("no token presented")
	ErrInvalidToken = errors.New("invalid or expired token")
	ErrWrongType    = errors.New("wrong token type")
	ErrMalformed    = errors.New("malformed token payload")
	ErrRevoked      = errors.New("token revoked")
)

// Claims is the subset of the payload the hub acts on.
type Claims struct {
	UserID   string
	JTI      string
	IssuedAt int64
	Expires  int64
}

// Verifier checks a token's signature and then its revocation state.
type Verifier struct {
	public *rsa.PublicKey
	issuer string
	redis  redis.UniversalClient
}

// New parses the public key and returns a Verifier.
//
// A malformed key IS a configuration error and stops the boot: there is no
// useful degraded mode for a service whose every connection is authenticated.
func New(publicKeyPEM, issuer string, rdb redis.UniversalClient) (*Verifier, error) {
	pub, err := ParsePublicKey(publicKeyPEM)
	if err != nil {
		return nil, fmt.Errorf("public key: %w", err)
	}
	if issuer == "" {
		return nil, errors.New("issuer is required: verification pins it")
	}
	return &Verifier{public: pub, issuer: issuer, redis: rdb}, nil
}

// Verify checks signature, algorithm, issuer, expiry, type and BOTH revocation
// keys, in that order. Every failure is a rejection; none of them is a panic.
func (v *Verifier) Verify(ctx context.Context, tokenString string) (*Claims, error) {
	if tokenString == "" {
		return nil, ErrNoToken
	}

	parsed, err := jwt.Parse(tokenString,
		func(t *jwt.Token) (any, error) {
			// Belt and braces with WithValidMethods below: reject anything whose
			// header does not say RSA before the key is even handed over.
			if _, ok := t.Method.(*jwt.SigningMethodRSA); !ok {
				return nil, fmt.Errorf("unexpected signing method %v", t.Header["alg"])
			}
			return v.public, nil
		},
		jwt.WithValidMethods([]string{Algorithm}),
		jwt.WithIssuer(v.issuer),
		jwt.WithExpirationRequired(),
	)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidToken, err)
	}

	m, ok := parsed.Claims.(jwt.MapClaims)
	if !ok {
		return nil, ErrMalformed
	}
	sub, okSub := m["sub"].(string)
	jti, okJTI := m["jti"].(string)
	typ, okTyp := m["type"].(string)
	if !okSub || !okJTI || !okTyp || sub == "" || jti == "" {
		return nil, ErrMalformed
	}
	if typ != TypeAccess {
		return nil, fmt.Errorf("%w: got %q, want %q", ErrWrongType, typ, TypeAccess)
	}

	iatF, _ := m["iat"].(float64)
	expF, _ := m["exp"].(float64)
	claims := &Claims{UserID: sub, JTI: jti, IssuedAt: int64(iatF), Expires: int64(expF)}

	revoked, err := v.isRevoked(ctx, claims)
	if err != nil {
		// FAIL CLOSED. Everywhere else in this repo a Redis hiccup fails open
		// (see rds.IsTokenIssuedBeforeEpoch's "a corrupt key must not lock a user
		// out"), and that is right for a per-request check that will be repeated
		// in a second. This is not that: it is the ONE check a connection gets
		// before it is trusted for hours, so an unavailable blocklist means the
		// connection is refused, not waved through.
		return nil, fmt.Errorf("revocation check unavailable: %w", err)
	}
	if revoked {
		return nil, ErrRevoked
	}
	return claims, nil
}

// isRevoked consults both keys: the per-token blocklist and the per-user epoch.
func (v *Verifier) isRevoked(ctx context.Context, c *Claims) (bool, error) {
	if v.redis == nil {
		return false, errors.New("no redis client configured")
	}

	n, err := v.redis.Exists(ctx, prefixRevokedJTI+c.JTI).Result()
	if err != nil {
		return false, err
	}
	if n > 0 {
		return true, nil
	}

	raw, err := v.redis.Get(ctx, prefixRevokedUser+c.UserID).Result()
	if errors.Is(err, redis.Nil) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return IsTokenIssuedBeforeEpoch(c.IssuedAt, raw), nil
}

// IsTokenIssuedBeforeEpoch mirrors apps/auth and the TypeScript helper exactly.
//
// > [!warning] THE STORED VALUE IS MILLISECONDS.
// > `String(Date.now())`. Comparing it against a seconds-granularity `iat`
// > without the divide compares numbers ~1000× apart and the revocation
// > silently never fires.
//
// Two properties that look like details and are not:
//
//   - STRICTLY less-than. `iat` has whole-second granularity, so a token minted
//     in the same second as the epoch write compares EQUAL and must survive, or
//     a password reset invalidates the replacement token it just issued.
//   - An absent or unparseable epoch means NOT revoked.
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

// ExpiresAt is when the presented token dies. The hub does not currently tear a
// connection down at that moment — see the note at the top of this file — but it
// is logged, so the gap is visible rather than assumed away.
func (c *Claims) ExpiresAt() time.Time { return time.Unix(c.Expires, 0) }

// ParsePublicKey accepts PKIX or PKCS#1 PEM, the two shapes `openssl` emits.
func ParsePublicKey(pemStr string) (*rsa.PublicKey, error) {
	block, _ := pem.Decode([]byte(pemStr))
	if block == nil {
		return nil, errors.New("no PEM block found")
	}
	if anyKey, err := x509.ParsePKIXPublicKey(block.Bytes); err == nil {
		k, ok := anyKey.(*rsa.PublicKey)
		if !ok {
			return nil, fmt.Errorf("expected an RSA key, got %T", anyKey)
		}
		return k, nil
	}
	return x509.ParsePKCS1PublicKey(block.Bytes)
}
