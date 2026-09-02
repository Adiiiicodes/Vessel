package oauth

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// GoogleCertsURL is the JWKS Google publishes its ID-token signing keys at.
const GoogleCertsURL = "https://www.googleapis.com/oauth2/v3/certs"

const (
	// Used when the response carries no usable Cache-Control. Google always
	// sends one; a proxy in the way might not.
	jwksDefaultTTL = time.Hour

	// The advertised max-age is CLAMPED, in both directions. A tiny value (a
	// misconfigured cache, a proxy rewriting headers) would have every sign-in
	// re-fetch the key set and make Google's endpoint a hard dependency of our
	// p99; an enormous one would keep rotated-out keys long after Google
	// stopped serving them.
	jwksMinTTL = 5 * time.Minute
	jwksMaxTTL = 24 * time.Hour

	// How often an UNKNOWN kid may force a refresh of an otherwise fresh cache.
	//
	// Refresh-on-unknown-kid is what makes an early rotation invisible to users.
	// It is also, unguarded, an outbound request amplifier: a caller sending
	// garbage tokens with a new random `kid` each time would have this service
	// hammer Google on their behalf. The floor caps that at two requests a
	// minute no matter how much garbage arrives.
	jwksMinRefresh = 30 * time.Second

	// A key set is a few kilobytes. The limit is protection against a redirect
	// to something that is not one.
	jwksMaxBytes = 1 << 20

	jwksTimeout = 5 * time.Second
)

// jwks is a lazily-filled, kid-keyed cache of a provider's public signing keys.
//
// Verification needs the key named by the token's `kid` header, so the cache is
// a map rather than a list, and "the key I need is missing" — not merely "the
// cache is old" — is itself a reason to re-fetch.
type jwks struct {
	url        string
	hc         *http.Client
	clock      func() time.Time
	minRefresh time.Duration

	// One mutex, held ACROSS the fetch. Concurrent verifications during a
	// refresh serialize behind it and then all find the key already loaded,
	// which is the point: the alternative is every in-flight request issuing
	// its own request to Google for the same key set.
	mu        sync.Mutex
	keys      map[string]*rsa.PublicKey
	expiresAt time.Time
	lastFetch time.Time
}

func newJWKS(url string, hc *http.Client) *jwks {
	if hc == nil {
		hc = &http.Client{Timeout: jwksTimeout}
	}
	return &jwks{
		url:        url,
		hc:         hc,
		clock:      time.Now,
		minRefresh: jwksMinRefresh,
		keys:       map[string]*rsa.PublicKey{},
	}
}

// keyFor returns the public key named by kid, fetching or re-fetching the key
// set when it has to.
func (j *jwks) keyFor(ctx context.Context, kid string) (*rsa.PublicKey, error) {
	j.mu.Lock()
	defer j.mu.Unlock()

	now := j.clock()
	if now.Before(j.expiresAt) {
		if k, ok := j.keys[kid]; ok {
			return k, nil
		}
		// The cache is FRESH and still does not have this key. Either Google
		// rotated early — which it does, and which must not log everyone out —
		// or the token is junk. Re-fetch to find out, at most as often as the
		// floor allows.
		if now.Sub(j.lastFetch) < j.minRefresh {
			return nil, fmt.Errorf("%w: unknown signing key %q", ErrInvalidToken, kid)
		}
	}

	if err := j.refreshLocked(ctx, now); err != nil {
		// A FETCH FAILURE IS NOT A VERIFICATION FAILURE. Signing keys stay
		// valid long past the max-age Google advertises for them, so a stale
		// key that matches this token is a far better answer than refusing
		// every sign-in for as long as the network is unhappy.
		if k, ok := j.keys[kid]; ok {
			return k, nil
		}
		return nil, err
	}
	k, ok := j.keys[kid]
	if !ok {
		return nil, fmt.Errorf("%w: unknown signing key %q", ErrInvalidToken, kid)
	}
	return k, nil
}

// refreshLocked replaces the key set. The caller holds j.mu.
func (j *jwks) refreshLocked(ctx context.Context, now time.Time) error {
	// Stamped BEFORE the request, so a provider that is down or slow is not
	// retried by every arriving request — the floor applies to attempts, not to
	// successes.
	j.lastFetch = now

	ctx, cancel := context.WithTimeout(ctx, jwksTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, j.url, nil)
	if err != nil {
		return fmt.Errorf("build jwks request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	res, err := j.hc.Do(req)
	if err != nil {
		return fmt.Errorf("%w: fetch jwks: %v", ErrProviderUnavailable, err)
	}
	defer func() { _ = res.Body.Close() }()

	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: fetch jwks: unexpected status %d", ErrProviderUnavailable, res.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, jwksMaxBytes))
	if err != nil {
		return fmt.Errorf("%w: read jwks: %v", ErrProviderUnavailable, err)
	}
	keys, err := parseJWKS(raw)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrProviderUnavailable, err)
	}
	if len(keys) == 0 {
		// Replacing a working key set with an empty one would break every
		// sign-in until the next refresh; keeping the old one and reporting the
		// failure lets the stale-key fallback above do its job.
		return fmt.Errorf("%w: jwks at %s contained no usable RSA signing key",
			ErrProviderUnavailable, j.url)
	}

	j.keys = keys
	j.expiresAt = now.Add(cacheTTL(res.Header.Get("Cache-Control")))
	return nil
}

type jwkDocument struct {
	Keys []jwkKey `json:"keys"`
}

type jwkKey struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Alg string `json:"alg"`
	Use string `json:"use"`
	N   string `json:"n"`
	E   string `json:"e"`
}

// parseJWKS reads RFC 7517 keys, keeping the RSA signing ones.
//
// A key that does not parse is SKIPPED rather than failing the whole document:
// one malformed entry — or one key of a type this service has no use for —
// must not take sign-in down for every other kid in the set.
func parseJWKS(raw []byte) (map[string]*rsa.PublicKey, error) {
	var doc jwkDocument
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse jwks: %w", err)
	}
	out := make(map[string]*rsa.PublicKey, len(doc.Keys))
	for _, k := range doc.Keys {
		if k.Kty != "RSA" || k.Kid == "" {
			continue
		}
		if k.Use != "" && k.Use != "sig" {
			continue
		}
		if k.Alg != "" && k.Alg != "RS256" {
			continue
		}
		pub, err := k.rsaPublicKey()
		if err != nil {
			continue
		}
		out[k.Kid] = pub
	}
	return out, nil
}

// rsaPublicKey rebuilds the modulus and exponent from their base64url members.
func (k jwkKey) rsaPublicKey() (*rsa.PublicKey, error) {
	nb, err := decodeB64URL(k.N)
	if err != nil {
		return nil, fmt.Errorf("jwk %q modulus: %w", k.Kid, err)
	}
	eb, err := decodeB64URL(k.E)
	if err != nil {
		return nil, fmt.Errorf("jwk %q exponent: %w", k.Kid, err)
	}
	if len(eb) == 0 || len(eb) > 8 {
		return nil, fmt.Errorf("jwk %q exponent is %d bytes", k.Kid, len(eb))
	}
	n := new(big.Int).SetBytes(nb)
	// A short modulus is not a key, it is a forgery aid: RS256 over a 512-bit
	// modulus is factorable, and accepting one would let anybody who can serve
	// us a key set sign their own ID tokens.
	if n.BitLen() < 2048 {
		return nil, fmt.Errorf("jwk %q modulus is only %d bits", k.Kid, n.BitLen())
	}
	e := new(big.Int).SetBytes(eb).Int64()
	if e <= 0 || e > 1<<31 {
		return nil, fmt.Errorf("jwk %q exponent %d is out of range", k.Kid, e)
	}
	return &rsa.PublicKey{N: n, E: int(e)}, nil
}

// decodeB64URL accepts the unpadded encoding the RFC specifies and the padded
// one some producers emit anyway.
func decodeB64URL(s string) ([]byte, error) {
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.URLEncoding.DecodeString(s)
}

// cacheTTL reads `max-age` out of a Cache-Control header, clamped.
func cacheTTL(header string) time.Duration {
	for _, part := range strings.Split(header, ",") {
		v, ok := strings.CutPrefix(strings.ToLower(strings.TrimSpace(part)), "max-age=")
		if !ok {
			continue
		}
		secs, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || secs <= 0 {
			break
		}
		d := time.Duration(secs) * time.Second
		switch {
		case d < jwksMinTTL:
			return jwksMinTTL
		case d > jwksMaxTTL:
			return jwksMaxTTL
		default:
			return d
		}
	}
	return jwksDefaultTTL
}
