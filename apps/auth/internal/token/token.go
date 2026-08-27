// Package token signs and verifies the JWTs the whole platform runs on.
//
// > [!important]
// > THE TYPESCRIPT API VERIFIES THESE TOKENS. It does not call this service to
// > do it — `plugins/auth.ts` verifies the signature itself, with the same
// > public key, on every authenticated request. So this package is not free to
// > choose its claim set, its algorithm or its issuer: all three are fixed by a
// > verifier that already exists and is not being changed.
//
// docs/specs/auth.md §1 is the contract. What is written here is what that
// verifier already accepts.
package token

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// Type discriminates the two tokens.
//
// It is load-bearing, not decorative: both tokens are signed by the SAME key
// with the SAME issuer, so without this claim an access token IS a valid
// refresh token and vice versa. A verifier that skips the check accepts a
// 1-hour access token as a 7-day refresh credential.
type Type string

const (
	TypeAccess  Type = "access"
	TypeRefresh Type = "refresh"
)

// Algorithm is pinned on BOTH sign and verify.
//
// Verification must never take the algorithm from the token's own header —
// that is the `alg: none` and RS256→HS256 confusion class, where an attacker
// re-signs a token using the PUBLIC key as an HMAC secret and the verifier
// happily accepts it.
const Algorithm = "RS256"

var (
	ErrMalformed    = errors.New("malformed token payload")
	ErrWrongType    = errors.New("wrong token type")
	ErrInvalidToken = errors.New("invalid or expired token")
)

// Claims is the payload both tokens carry.
type Claims struct {
	Subject string `json:"sub"`
	// For an ACCESS token, a fresh uuid per token — the unit the blocklist
	// revokes. For a REFRESH token, THE SESSION ID: that is what makes a refresh
	// token revocable by deleting one row.
	ID       string `json:"jti"`
	Type     Type   `json:"type"`
	IssuedAt int64  `json:"iat"`
	Expires  int64  `json:"exp"`
	Issuer   string `json:"iss"`
}

// Signer mints tokens.
type Signer struct {
	private    *rsa.PrivateKey
	public     *rsa.PublicKey
	issuer     string
	accessTTL  time.Duration
	refreshTTL time.Duration
}

// Config for a Signer.
type Config struct {
	PrivateKeyPEM string
	PublicKeyPEM  string
	Issuer        string
	AccessTTL     time.Duration
	RefreshTTL    time.Duration
}

// New parses the keys and returns a Signer.
func New(cfg Config) (*Signer, error) {
	priv, err := ParsePrivateKey(cfg.PrivateKeyPEM)
	if err != nil {
		return nil, fmt.Errorf("private key: %w", err)
	}
	pub, err := ParsePublicKey(cfg.PublicKeyPEM)
	if err != nil {
		return nil, fmt.Errorf("public key: %w", err)
	}
	if cfg.Issuer == "" {
		return nil, errors.New("issuer is required: the TS verifier pins it")
	}
	return &Signer{
		private:    priv,
		public:     pub,
		issuer:     cfg.Issuer,
		accessTTL:  cfg.AccessTTL,
		refreshTTL: cfg.RefreshTTL,
	}, nil
}

// SignAccess mints an access token with a FRESH jti, and returns it alongside
// that jti so the caller can blocklist it later.
func (s *Signer) SignAccess(userID string, now time.Time) (tokenString, jti string, err error) {
	jti, err = newJTI()
	if err != nil {
		return "", "", err
	}
	t, err := s.sign(userID, jti, TypeAccess, now, s.accessTTL)
	return t, jti, err
}

// SignRefresh mints a refresh token whose jti IS the session id.
func (s *Signer) SignRefresh(userID, sessionID string, now time.Time) (string, error) {
	return s.sign(userID, sessionID, TypeRefresh, now, s.refreshTTL)
}

func (s *Signer) sign(sub, jti string, typ Type, now time.Time, ttl time.Duration) (string, error) {
	// MapClaims rather than a struct: the wire shape must match what the TS
	// verifier reads exactly, and a struct's json tags put one more layer of
	// indirection between this code and that requirement.
	claims := jwt.MapClaims{
		"sub":  sub,
		"jti":  jti,
		"type": string(typ),
		"iat":  now.Unix(),
		"exp":  now.Add(ttl).Unix(),
		"iss":  s.issuer,
	}
	return jwt.NewWithClaims(jwt.SigningMethodRS256, claims).SignedString(s.private)
}

// Verify checks signature, algorithm, issuer, expiry and TYPE.
//
// The type argument is required rather than optional: a caller that does not
// say which kind of token it expects gets the confusion this package exists to
// prevent.
func (s *Signer) Verify(tokenString string, want Type) (*Claims, error) {
	parsed, err := jwt.Parse(tokenString,
		func(t *jwt.Token) (any, error) {
			// Belt and braces with WithValidMethods below: reject anything whose
			// header does not say RS256 before the key is even handed over.
			if _, ok := t.Method.(*jwt.SigningMethodRSA); !ok {
				return nil, fmt.Errorf("unexpected signing method %v", t.Header["alg"])
			}
			return s.public, nil
		},
		jwt.WithValidMethods([]string{Algorithm}),
		jwt.WithIssuer(s.issuer),
		jwt.WithExpirationRequired(),
	)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidToken, err)
	}

	m, ok := parsed.Claims.(jwt.MapClaims)
	if !ok {
		return nil, ErrMalformed
	}

	// The TS verifier rejects a payload missing any of type/sub/jti before it
	// looks at the type, and so does this.
	sub, okSub := m["sub"].(string)
	jti, okJTI := m["jti"].(string)
	typ, okTyp := m["type"].(string)
	if !okSub || !okJTI || !okTyp || sub == "" || jti == "" {
		return nil, ErrMalformed
	}
	if Type(typ) != want {
		return nil, fmt.Errorf("%w: got %q, want %q", ErrWrongType, typ, want)
	}

	iat, _ := m["iat"].(float64)
	exp, _ := m["exp"].(float64)
	iss, _ := m["iss"].(string)

	return &Claims{
		Subject:  sub,
		ID:       jti,
		Type:     Type(typ),
		IssuedAt: int64(iat),
		Expires:  int64(exp),
		Issuer:   iss,
	}, nil
}

// AccessTTL is exposed because it is also the TTL of the revocation keys: a
// blocklist entry that outlives the token it revokes is wasted storage, and one
// that expires early un-revokes it.
func (s *Signer) AccessTTL() time.Duration { return s.accessTTL }

// RefreshTTL is the session's expiry.
func (s *Signer) RefreshTTL() time.Duration { return s.refreshTTL }

// newJTI returns a random uuid v4 string without pulling in a uuid dependency
// for six bytes of formatting.
func newJTI() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40 // version 4
	b[8] = (b[8] & 0x3f) | 0x80 // variant 10
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}

// ParsePrivateKey accepts PKCS#1 or PKCS#8 PEM — `openssl genrsa` emits the
// first, `openssl genpkey` the second, and an operator should not have to know
// which one their key generator chose.
func ParsePrivateKey(pemStr string) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(pemStr))
	if block == nil {
		return nil, errors.New("no PEM block found")
	}
	if k, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return k, nil
	}
	any, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	k, ok := any.(*rsa.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("expected an RSA key, got %T", any)
	}
	return k, nil
}

// ParsePublicKey accepts PKIX or PKCS#1 PEM.
func ParsePublicKey(pemStr string) (*rsa.PublicKey, error) {
	block, _ := pem.Decode([]byte(pemStr))
	if block == nil {
		return nil, errors.New("no PEM block found")
	}
	if any, err := x509.ParsePKIXPublicKey(block.Bytes); err == nil {
		k, ok := any.(*rsa.PublicKey)
		if !ok {
			return nil, fmt.Errorf("expected an RSA key, got %T", any)
		}
		return k, nil
	}
	return x509.ParsePKCS1PublicKey(block.Bytes)
}
