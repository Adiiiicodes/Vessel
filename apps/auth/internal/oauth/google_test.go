package oauth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const testClientID = "1234567890-abcdef.apps.googleusercontent.com"

// Two keys for the whole file. RSA generation at 2048 bits is by far the
// slowest thing here and none of these tests need a fresh key — they need TWO
// distinct ones, so that "the signer rotated" is a real event rather than a
// relabelled copy of the same modulus.
var testKeys = sync.OnceValue(func() [2]*rsa.PrivateKey {
	var out [2]*rsa.PrivateKey
	for i := range out {
		k, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			panic(err)
		}
		out[i] = k
	}
	return out
})

func keyA(t *testing.T) *rsa.PrivateKey { t.Helper(); return testKeys()[0] }
func keyB(t *testing.T) *rsa.PrivateKey { t.Helper(); return testKeys()[1] }

// ── A stand-in for Google's certs endpoint ───────────────────────────────────

type certsServer struct {
	*httptest.Server

	mu     sync.Mutex
	keys   map[string]*rsa.PrivateKey
	maxAge int
	status int
	hits   int
}

func newCertsServer(t *testing.T, kid string, key *rsa.PrivateKey) *certsServer {
	t.Helper()
	cs := &certsServer{
		keys:   map[string]*rsa.PrivateKey{kid: key},
		maxAge: 3600,
		status: http.StatusOK,
	}
	cs.Server = httptest.NewServer(http.HandlerFunc(cs.serve))
	t.Cleanup(cs.Close)
	return cs
}

func (c *certsServer) serve(w http.ResponseWriter, _ *http.Request) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.hits++
	if c.status != http.StatusOK {
		w.WriteHeader(c.status)
		return
	}
	doc := jwkDocument{}
	for kid, key := range c.keys {
		doc.Keys = append(doc.Keys, jwkKey{
			Kty: "RSA", Kid: kid, Alg: "RS256", Use: "sig",
			N: base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			E: base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
		})
	}
	w.Header().Set("Cache-Control", "public, max-age="+strconv.Itoa(c.maxAge)+", must-revalidate")
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(doc)
}

func (c *certsServer) addKey(kid string, key *rsa.PrivateKey) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.keys[kid] = key
}

func (c *certsServer) setStatus(code int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.status = code
}

func (c *certsServer) fetches() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.hits
}

// ── Token minting ────────────────────────────────────────────────────────────

func signToken(t *testing.T, key *rsa.PrivateKey, kid string, claims jwt.MapClaims) string {
	t.Helper()
	tok := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	tok.Header["kid"] = kid
	s, err := tok.SignedString(key)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	return s
}

// googleClaimSet is a token Google would have issued a minute ago.
func googleClaimSet() jwt.MapClaims {
	now := time.Now()
	return jwt.MapClaims{
		"iss":            "https://accounts.google.com",
		"aud":            testClientID,
		"sub":            "110000000000000000001",
		"email":          "sam@example.com",
		"email_verified": true,
		"name":           "Sam Rivers",
		"iat":            now.Add(-time.Minute).Unix(),
		"exp":            now.Add(time.Hour).Unix(),
	}
}

// verifierFor builds a Google verifier pointed at a test certs endpoint, with a
// clock the test controls.
func verifierFor(t *testing.T, cs *certsServer) (*Google, *time.Time) {
	t.Helper()
	g := NewGoogle(testClientID, WithGoogleCertsURL(cs.URL))
	clock := time.Now()
	g.keys.clock = func() time.Time { return clock }
	return g, &clock
}

// ── Verification ─────────────────────────────────────────────────────────────

func TestGoogleVerifyAcceptsATokenSignedByThePublishedKey(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	id, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", googleClaimSet()))
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if id.Subject != "110000000000000000001" {
		t.Errorf("Subject = %q, want the sub claim", id.Subject)
	}
	if id.Email != "sam@example.com" {
		t.Errorf("Email = %q", id.Email)
	}
	if id.Name != "Sam Rivers" {
		t.Errorf("Name = %q", id.Name)
	}
}

// The audience check is the difference between "signed by Google" and "issued
// for US". Google signs every ID token for every app with the same keys, so a
// token minted for someone else's client id verifies perfectly — and its
// developer can read it out of their own users' browsers. Without this check,
// any Google app in the world can sign in as any of its users here.
func TestGoogleVerifyRejectsATokenMintedForAnotherApp(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	claims := googleClaimSet()
	claims["aud"] = "999-someone-elses-app.apps.googleusercontent.com"

	_, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", claims))
	if !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("err = %v, want ErrInvalidToken — a token for another audience must not sign anyone in", err)
	}
}

func TestGoogleVerifyRejectsAnUnverifiedEmail(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	claims := googleClaimSet()
	claims["email_verified"] = false

	_, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", claims))
	if !errors.Is(err, ErrEmailNotVerified) {
		t.Fatalf("err = %v, want ErrEmailNotVerified — an unverified address is an account-takeover vector, see findOrCreate", err)
	}
}

// Some Google surfaces render the flag as a string. A verified account must not
// be refused over a JSON type.
func TestGoogleVerifyAcceptsEmailVerifiedAsAString(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	claims := googleClaimSet()
	claims["email_verified"] = "true"

	if _, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", claims)); err != nil {
		t.Fatalf("Verify: %v", err)
	}
}

func TestGoogleVerifyRejectsAnExpiredToken(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	claims := googleClaimSet()
	claims["iat"] = time.Now().Add(-2 * time.Hour).Unix()
	claims["exp"] = time.Now().Add(-time.Hour).Unix()

	_, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", claims))
	if !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("err = %v, want ErrInvalidToken", err)
	}
}

func TestGoogleVerifyRejectsATokenWithNoExpiry(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	claims := googleClaimSet()
	delete(claims, "exp")

	_, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", claims))
	if !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("err = %v, want ErrInvalidToken — a token with no exp never stops working", err)
	}
}

func TestGoogleVerifyAcceptsBothIssuerSpellings(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	for _, iss := range googleIssuers {
		claims := googleClaimSet()
		claims["iss"] = iss
		if _, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", claims)); err != nil {
			t.Errorf("iss %q: %v — Google emits both spellings", iss, err)
		}
	}
}

func TestGoogleVerifyRejectsAnUnexpectedIssuer(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	claims := googleClaimSet()
	claims["iss"] = "https://accounts.example.com"

	_, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", claims))
	if !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("err = %v, want ErrInvalidToken", err)
	}
}

// The algorithm-confusion attack: sign with HMAC, using the PUBLIC key — which
// anybody can download — as the shared secret. A verifier that trusts the
// token's own `alg` header validates it happily.
func TestGoogleVerifyRejectsAnHMACSignedToken(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, googleClaimSet())
	tok.Header["kid"] = "kid-a"
	forged, err := tok.SignedString(keyA(t).N.Bytes())
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	if _, err := g.Verify(context.Background(), forged); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("err = %v, want ErrInvalidToken — RS256 must be the only accepted algorithm", err)
	}
}

func TestGoogleVerifyRejectsATokenSignedByAKeyGoogleDoesNotPublish(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	// Right kid, wrong key: the header claims a key the endpoint really serves,
	// but the signature was made with another one.
	_, err := g.Verify(context.Background(), signToken(t, keyB(t), "kid-a", googleClaimSet()))
	if !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("err = %v, want ErrInvalidToken", err)
	}
}

func TestGoogleVerifyRejectsATokenWithNoKid(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	tok := jwt.NewWithClaims(jwt.SigningMethodRS256, googleClaimSet())
	raw, err := tok.SignedString(keyA(t))
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	if _, err := g.Verify(context.Background(), raw); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("err = %v, want ErrInvalidToken", err)
	}
}

func TestGoogleVerifyRejectsATokenWithNoSubjectOrEmail(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	for _, missing := range []string{"sub", "email"} {
		claims := googleClaimSet()
		delete(claims, missing)
		_, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", claims))
		if !errors.Is(err, ErrMissingFields) {
			t.Errorf("without %q: err = %v, want ErrMissingFields", missing, err)
		}
	}
}

func TestGoogleVerifyRefusesWhenNotConfigured(t *testing.T) {
	g := NewGoogle("")
	if _, err := g.Verify(context.Background(), "anything"); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("err = %v, want ErrNotConfigured", err)
	}
	var nilVerifier *Google
	if _, err := nilVerifier.Verify(context.Background(), "anything"); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("nil verifier: err = %v, want ErrNotConfigured", err)
	}
}

// ── The key cache ────────────────────────────────────────────────────────────

func TestGoogleJWKSFetchesOnceAndThenServesFromCache(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, _ := verifierFor(t, cs)

	for i := 0; i < 5; i++ {
		if _, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", googleClaimSet())); err != nil {
			t.Fatalf("verify %d: %v", i, err)
		}
	}
	if got := cs.fetches(); got != 1 {
		t.Errorf("fetched the key set %d times, want 1 — every sign-in must not depend on a round trip to Google", got)
	}
}

// An early rotation must be invisible: Google starts signing with a kid we have
// never seen, and the FIRST user to present one must still get in — but not by
// letting any unknown kid trigger an outbound request.
func TestGoogleJWKSRefreshesOnAnUnknownKidOncePerFloor(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	g, clock := verifierFor(t, cs)

	// Prime the cache with kid-a.
	if _, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", googleClaimSet())); err != nil {
		t.Fatalf("prime: %v", err)
	}
	cs.addKey("kid-b", keyB(t))
	tokenB := signToken(t, keyB(t), "kid-b", googleClaimSet())

	// Inside the floor: refused WITHOUT a fetch, so a flood of invented kids
	// cannot make this service hammer Google.
	if _, err := g.Verify(context.Background(), tokenB); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("err = %v, want ErrInvalidToken while the refresh floor holds", err)
	}
	if got := cs.fetches(); got != 1 {
		t.Fatalf("fetched %d times inside the refresh floor, want 1", got)
	}

	// Past the floor: refreshed, and the new key works.
	*clock = clock.Add(jwksMinRefresh + time.Second)
	if _, err := g.Verify(context.Background(), tokenB); err != nil {
		t.Fatalf("after the floor: %v — an early rotation must not lock users out", err)
	}
	if got := cs.fetches(); got != 2 {
		t.Errorf("fetched %d times, want 2", got)
	}
}

func TestGoogleJWKSRefetchesWhenMaxAgeHasPassed(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	cs.maxAge = 600
	g, clock := verifierFor(t, cs)

	token := signToken(t, keyA(t), "kid-a", googleClaimSet())
	if _, err := g.Verify(context.Background(), token); err != nil {
		t.Fatalf("prime: %v", err)
	}
	if got, want := g.keys.expiresAt, clock.Add(10*time.Minute); !got.Equal(want) {
		t.Errorf("expiresAt = %v, want %v — the endpoint's max-age is what decides", got, want)
	}

	// Still inside the window: no second fetch.
	*clock = clock.Add(9 * time.Minute)
	if _, err := g.Verify(context.Background(), token); err != nil {
		t.Fatalf("inside max-age: %v", err)
	}
	if got := cs.fetches(); got != 1 {
		t.Fatalf("fetched %d times inside max-age, want 1", got)
	}

	// Past it: refetched, even though the kid was already cached.
	*clock = clock.Add(2 * time.Minute)
	if _, err := g.Verify(context.Background(), token); err != nil {
		t.Fatalf("past max-age: %v", err)
	}
	if got := cs.fetches(); got != 2 {
		t.Errorf("fetched %d times past max-age, want 2", got)
	}
}

// Google's signing keys outlive the max-age it advertises for them by a long
// way. A momentary failure to REFRESH must not become a failure to SIGN IN.
func TestGoogleJWKSServesAStaleKeyWhenTheEndpointIsDown(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	cs.maxAge = 600
	g, clock := verifierFor(t, cs)

	token := signToken(t, keyA(t), "kid-a", googleClaimSet())
	if _, err := g.Verify(context.Background(), token); err != nil {
		t.Fatalf("prime: %v", err)
	}

	cs.setStatus(http.StatusInternalServerError)
	*clock = clock.Add(time.Hour)

	if _, err := g.Verify(context.Background(), token); err != nil {
		t.Fatalf("Verify: %v — a stale key that matches beats refusing every sign-in", err)
	}
	if got := cs.fetches(); got != 2 {
		t.Errorf("fetched %d times, want 2 — the refresh must still have been attempted", got)
	}
}

// With no cached key at all there is nothing to fall back to, and the failure
// must be reported rather than silently turned into "invalid token".
func TestGoogleJWKSFailsWhenTheEndpointIsDownAndNothingIsCached(t *testing.T) {
	cs := newCertsServer(t, "kid-a", keyA(t))
	cs.setStatus(http.StatusInternalServerError)
	g, _ := verifierFor(t, cs)

	_, err := g.Verify(context.Background(), signToken(t, keyA(t), "kid-a", googleClaimSet()))
	if err == nil {
		t.Fatal("Verify succeeded with no key material")
	}
	if errors.Is(err, ErrNotConfigured) || errors.Is(err, ErrEmailNotVerified) {
		t.Fatalf("err = %v, want a transport failure", err)
	}
}

func TestGoogleJWKSClampsTheAdvertisedMaxAge(t *testing.T) {
	cases := []struct {
		header string
		want   time.Duration
	}{
		{"public, max-age=20000, must-revalidate", 20000 * time.Second},
		{"max-age=10", jwksMinTTL},        // a proxy rewriting headers must not
		{"max-age=999999999", jwksMaxTTL}, // ...and neither must one hoarding keys
		{"no-store", jwksDefaultTTL},      // no max-age at all
		{"", jwksDefaultTTL},              // no header at all
		{"max-age=abc", jwksDefaultTTL},   // unparseable
		{"MAX-AGE=600", 10 * time.Minute}, // header values are case-insensitive
	}
	for _, c := range cases {
		if got := cacheTTL(c.header); got != c.want {
			t.Errorf("cacheTTL(%q) = %v, want %v", c.header, got, c.want)
		}
	}
}

// A key set that arrives with one unusable entry must still yield the others: a
// single malformed key must not take Google sign-in down for everybody.
func TestGoogleJWKSSkipsUnusableKeysAndKeepsTheRest(t *testing.T) {
	doc := jwkDocument{Keys: []jwkKey{
		{Kty: "RSA", Kid: "broken", Alg: "RS256", Use: "sig", N: "!!!not-base64!!!", E: "AQAB"},
		{Kty: "EC", Kid: "wrong-type", Use: "sig", N: "x", E: "y"},
		{Kty: "RSA", Kid: "tiny", Alg: "RS256", Use: "sig",
			N: base64.RawURLEncoding.EncodeToString(big.NewInt(65537).Bytes()), E: "AQAB"},
		{Kty: "RSA", Kid: "good", Alg: "RS256", Use: "sig",
			N: base64.RawURLEncoding.EncodeToString(keyA(t).N.Bytes()),
			E: base64.RawURLEncoding.EncodeToString(big.NewInt(int64(keyA(t).E)).Bytes())},
	}}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	keys, err := parseJWKS(raw)
	if err != nil {
		t.Fatalf("parseJWKS: %v", err)
	}
	if len(keys) != 1 || keys["good"] == nil {
		t.Fatalf("parsed %d keys (%v), want just \"good\" — and \"tiny\" must be rejected as too short to be safe", len(keys), keys)
	}
}
