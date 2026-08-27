package token_test

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"vessel/apps/auth/internal/token"
)

const issuer = "vessel"

func keys(t *testing.T) (privPEM, pubPEM string, key *rsa.PrivateKey) {
	t.Helper()
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	privDER, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		t.Fatalf("MarshalPKCS8PrivateKey: %v", err)
	}
	pubDER, err := x509.MarshalPKIXPublicKey(&k.PublicKey)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privDER})),
		string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER})),
		k
}

func signer(t *testing.T) (*token.Signer, *rsa.PrivateKey) {
	t.Helper()
	priv, pub, key := keys(t)
	s, err := token.New(token.Config{
		PrivateKeyPEM: priv,
		PublicKeyPEM:  pub,
		Issuer:        issuer,
		AccessTTL:     time.Hour,
		RefreshTTL:    168 * time.Hour,
	})
	if err != nil {
		t.Fatalf("token.New: %v", err)
	}
	return s, key
}

// ── The claim set the TypeScript verifier reads ──────────────────────────────

func TestAccessTokenClaims(t *testing.T) {
	s, _ := signer(t)
	now := time.Now()

	str, jti, err := s.SignAccess("user-1", now)
	if err != nil {
		t.Fatalf("SignAccess: %v", err)
	}
	c, err := s.Verify(str, token.TypeAccess)
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if c.Subject != "user-1" {
		t.Errorf("sub = %q", c.Subject)
	}
	if c.ID != jti {
		t.Errorf("jti = %q, want the value SignAccess returned (%q)", c.ID, jti)
	}
	if c.Type != token.TypeAccess {
		t.Errorf("type = %q", c.Type)
	}
	if c.Issuer != issuer {
		t.Errorf("iss = %q", c.Issuer)
	}
	if c.Expires-c.IssuedAt != int64(time.Hour.Seconds()) {
		t.Errorf("lifetime = %ds, want 3600", c.Expires-c.IssuedAt)
	}
}

// A refresh token's jti IS the session id — that is what makes it revocable by
// deleting one row.
func TestRefreshTokenJTIIsTheSessionID(t *testing.T) {
	s, _ := signer(t)
	const sessionID = "11111111-1111-4111-8111-111111111111"

	str, err := s.SignRefresh("user-1", sessionID, time.Now())
	if err != nil {
		t.Fatalf("SignRefresh: %v", err)
	}
	c, err := s.Verify(str, token.TypeRefresh)
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if c.ID != sessionID {
		t.Errorf("jti = %q, want the session id %q", c.ID, sessionID)
	}
}

// Every access token must carry a DIFFERENT jti, or blocklisting one logout
// blocklists every token that user ever held.
func TestAccessTokensGetDistinctJTIs(t *testing.T) {
	s, _ := signer(t)
	seen := map[string]bool{}
	for i := 0; i < 50; i++ {
		_, jti, err := s.SignAccess("user-1", time.Now())
		if err != nil {
			t.Fatalf("SignAccess: %v", err)
		}
		if seen[jti] {
			t.Fatalf("jti %q was issued twice", jti)
		}
		seen[jti] = true
	}
}

// ── The type check, which is the whole reason `type` exists ──────────────────

func TestAccessTokenIsNotAcceptedAsRefresh(t *testing.T) {
	s, _ := signer(t)
	access, _, err := s.SignAccess("user-1", time.Now())
	if err != nil {
		t.Fatalf("SignAccess: %v", err)
	}
	// Both tokens are signed by the same key with the same issuer, so ONLY the
	// type claim stands between an access token and a 7-day refresh credential.
	if _, err := s.Verify(access, token.TypeRefresh); !errors.Is(err, token.ErrWrongType) {
		t.Fatalf("err = %v, want ErrWrongType", err)
	}
}

func TestRefreshTokenIsNotAcceptedAsAccess(t *testing.T) {
	s, _ := signer(t)
	refresh, err := s.SignRefresh("user-1", "session-1", time.Now())
	if err != nil {
		t.Fatalf("SignRefresh: %v", err)
	}
	if _, err := s.Verify(refresh, token.TypeAccess); !errors.Is(err, token.ErrWrongType) {
		t.Fatalf("err = %v, want ErrWrongType", err)
	}
}

// ── Things a verifier must refuse ────────────────────────────────────────────

func TestExpiredTokenIsRejected(t *testing.T) {
	s, _ := signer(t)
	str, _, err := s.SignAccess("user-1", time.Now().Add(-2*time.Hour))
	if err != nil {
		t.Fatalf("SignAccess: %v", err)
	}
	if _, err := s.Verify(str, token.TypeAccess); !errors.Is(err, token.ErrInvalidToken) {
		t.Errorf("err = %v, want ErrInvalidToken for an expired token", err)
	}
}

func TestTokenFromAnotherKeyIsRejected(t *testing.T) {
	s, _ := signer(t)
	other, _ := signer(t)

	str, _, err := other.SignAccess("user-1", time.Now())
	if err != nil {
		t.Fatalf("SignAccess: %v", err)
	}
	if _, err := s.Verify(str, token.TypeAccess); err == nil {
		t.Error("a token signed with a different key verified")
	}
}

func TestWrongIssuerIsRejected(t *testing.T) {
	priv, pub, _ := keys(t)
	mint, err := token.New(token.Config{PrivateKeyPEM: priv, PublicKeyPEM: pub,
		Issuer: "somebody-else", AccessTTL: time.Hour, RefreshTTL: time.Hour})
	if err != nil {
		t.Fatalf("token.New: %v", err)
	}
	check, err := token.New(token.Config{PrivateKeyPEM: priv, PublicKeyPEM: pub,
		Issuer: issuer, AccessTTL: time.Hour, RefreshTTL: time.Hour})
	if err != nil {
		t.Fatalf("token.New: %v", err)
	}
	str, _, err := mint.SignAccess("user-1", time.Now())
	if err != nil {
		t.Fatalf("SignAccess: %v", err)
	}
	if _, err := check.Verify(str, token.TypeAccess); err == nil {
		t.Error("a token from another issuer verified")
	}
}

// THE ALGORITHM CONFUSION ATTACK. An attacker takes the PUBLIC key — which is
// public — and uses it as an HMAC secret to re-sign a token of their choosing.
// A verifier that trusts the token's own `alg` header accepts it.
func TestHS256ForgeryUsingThePublicKeyIsRejected(t *testing.T) {
	priv, pub, _ := keys(t)
	s, err := token.New(token.Config{PrivateKeyPEM: priv, PublicKeyPEM: pub,
		Issuer: issuer, AccessTTL: time.Hour, RefreshTTL: time.Hour})
	if err != nil {
		t.Fatalf("token.New: %v", err)
	}
	forged := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": "victim", "jti": "forged", "type": "access",
		"iat": time.Now().Unix(), "exp": time.Now().Add(time.Hour).Unix(), "iss": issuer,
	})
	str, err := forged.SignedString([]byte(pub))
	if err != nil {
		t.Fatalf("signing the forgery: %v", err)
	}
	if _, err := s.Verify(str, token.TypeAccess); err == nil {
		t.Fatal("an HS256 token signed with the public key verified — algorithm confusion")
	}
}

func TestGarbageIsRejected(t *testing.T) {
	s, _ := signer(t)
	for _, bad := range []string{"", "not.a.token", "a.b.c", strings.Repeat("x", 500)} {
		if _, err := s.Verify(bad, token.TypeAccess); err == nil {
			t.Errorf("Verify(%q) succeeded", bad)
		}
	}
}

// ── Key handling ─────────────────────────────────────────────────────────────

// PKCS#1 and PKCS#8 both, because `openssl genrsa` emits one and
// `openssl genpkey` the other, and an operator should not need to know which.
func TestBothPrivateKeyEncodingsParse(t *testing.T) {
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	pkcs1 := pem.EncodeToMemory(&pem.Block{
		Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(k)})
	der, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		t.Fatalf("MarshalPKCS8PrivateKey: %v", err)
	}
	pkcs8 := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})

	for name, p := range map[string][]byte{"PKCS#1": pkcs1, "PKCS#8": pkcs8} {
		if _, err := token.ParsePrivateKey(string(p)); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestNewRejectsAnEmptyIssuer(t *testing.T) {
	priv, pub, _ := keys(t)
	if _, err := token.New(token.Config{PrivateKeyPEM: priv, PublicKeyPEM: pub}); err == nil {
		t.Error("an empty issuer was accepted; the TS verifier pins it")
	}
}

func TestNewRejectsGarbageKeys(t *testing.T) {
	if _, err := token.New(token.Config{PrivateKeyPEM: "nope", PublicKeyPEM: "nope", Issuer: issuer}); err == nil {
		t.Error("garbage keys were accepted")
	}
}
