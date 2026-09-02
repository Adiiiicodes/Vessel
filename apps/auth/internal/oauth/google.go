package oauth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// googleIssuers are both spellings Google signs ID tokens with. It has used
// each at different times and still emits either, so accepting only one rejects
// real tokens intermittently — which is exactly the bug that is impossible to
// reproduce on demand.
var googleIssuers = []string{"accounts.google.com", "https://accounts.google.com"}

// googleLeeway forgives clock skew between this host and Google's signer.
//
// Thirty seconds, applied to `exp` and `iat`. Without it a host whose clock is
// a few seconds fast rejects tokens that were minted moments ago, and the user
// sees "invalid or expired Google token" for a token that is neither.
const googleLeeway = 30 * time.Second

// GoogleIdentity is everything this service takes from a verified ID token.
// Google sends a great deal more (picture, locale, hd, …); none of it belongs
// in the `users` table, so none of it is read.
type GoogleIdentity struct {
	// Subject is Google's stable, opaque account id — the `sub` claim, and the
	// value stored in `users.provider_id`. NOT the email address: an email can
	// be changed or reassigned, `sub` cannot.
	Subject string
	Email   string
	Name    string
}

// Google verifies Google-issued OIDC ID tokens.
//
// > [!important] THIS IS THE WHOLE SECURITY BOUNDARY OF GOOGLE SIGN-IN.
// > An ID token arrives from the BROWSER, over a route with no other
// > authentication. Everything downstream — find-or-create, account linking,
// > session minting — treats the identity in it as proven. Four checks make
// > that true, and dropping any one of them makes this endpoint an
// > authentication bypass:
// >
// >  1. the RS256 signature verifies against a key Google published,
// >  2. `aud` is OUR client id — otherwise an ID token minted for ANY other
// >     Google app, which its developer can read, signs in as its bearer here,
// >  3. `iss` is Google,
// >  4. the token has not expired.
type Google struct {
	clientID string
	keys     *jwks
}

// GoogleOption customises a verifier. The endpoint and client overrides exist
// for tests, which serve a key set they hold the private half of.
type GoogleOption func(*Google)

// WithGoogleCertsURL points verification at a different JWKS endpoint.
func WithGoogleCertsURL(url string) GoogleOption {
	return func(g *Google) { g.keys.url = url }
}

// WithGoogleHTTPClient replaces the client used to fetch the key set.
func WithGoogleHTTPClient(hc *http.Client) GoogleOption {
	return func(g *Google) { g.keys.hc = hc }
}

// NewGoogle builds a verifier for one client id.
func NewGoogle(clientID string, opts ...GoogleOption) *Google {
	g := &Google{clientID: strings.TrimSpace(clientID), keys: newJWKS(GoogleCertsURL, nil)}
	for _, o := range opts {
		o(g)
	}
	return g
}

// googleClaims is the subset of an ID token this service reads.
type googleClaims struct {
	jwt.RegisteredClaims
	Email         string   `json:"email"`
	EmailVerified flexBool `json:"email_verified"`
	Name          string   `json:"name"`
}

// flexBool tolerates `true` and `"true"`.
//
// Google's ID TOKEN sends `email_verified` as a JSON boolean, but its userinfo
// endpoint has historically sent the string, and tokens minted by test doubles
// and by some client libraries follow suit. A hard failure on the string form
// would reject a genuinely verified account; silently treating an unparseable
// value as `false` would be safe but indistinguishable from a real refusal, so
// anything that is neither spelling is an error.
type flexBool bool

func (b *flexBool) UnmarshalJSON(raw []byte) error {
	switch strings.Trim(string(raw), `"`) {
	case "true":
		*b = true
	case "false", "null":
		*b = false
	default:
		return fmt.Errorf("email_verified: %s is neither true nor false", raw)
	}
	return nil
}

// Verify checks an ID token and returns who it says the user is.
//
// Every failure that is the CALLER's problem comes back wrapped in one of this
// package's sentinels, so the HTTP layer can pick the right status and message
// without reading error strings.
func (g *Google) Verify(ctx context.Context, idToken string) (*GoogleIdentity, error) {
	if g == nil || g.clientID == "" {
		return nil, ErrNotConfigured
	}

	// The key-set failure is captured HERE rather than read back out of what
	// ParseWithClaims returns, because the library wraps a keyfunc error in its
	// own and this service must not depend on that wrapping staying unwrappable
	// -- getting it wrong turns a Google outage back into "your token is
	// invalid", which is the exact bug ErrProviderUnavailable exists to fix.
	var keyErr error

	var claims googleClaims
	parser := jwt.NewParser(
		// RS256 ONLY. Without this the parser honours the token's own `alg`
		// header, and a token that says `alg: none` — or `alg: HS256`, verified
		// with the RSA public key as an HMAC secret — verifies against a key
		// anyone can download. It is the oldest JWT vulnerability there is.
		jwt.WithValidMethods([]string{jwt.SigningMethodRS256.Alg()}),
		jwt.WithAudience(g.clientID),
		jwt.WithExpirationRequired(),
		jwt.WithIssuedAt(),
		jwt.WithLeeway(googleLeeway),
	)
	if _, err := parser.ParseWithClaims(idToken, &claims, g.keyFunc(ctx, &keyErr)); err != nil {
		if keyErr != nil && errors.Is(keyErr, ErrProviderUnavailable) {
			return nil, keyErr
		}
		return nil, fmt.Errorf("%w: %v", ErrInvalidToken, err)
	}

	// The issuer is checked here rather than with jwt.WithIssuer because the
	// parser accepts a single expected value and Google uses two.
	if !slices.Contains(googleIssuers, claims.Issuer) {
		return nil, fmt.Errorf("%w: unexpected issuer %q", ErrInvalidToken, claims.Issuer)
	}

	email := strings.TrimSpace(claims.Email)
	if claims.Subject == "" || email == "" {
		return nil, ErrMissingFields
	}
	if !bool(claims.EmailVerified) {
		return nil, ErrEmailNotVerified
	}

	return &GoogleIdentity{
		Subject: claims.Subject,
		Email:   email,
		Name:    strings.TrimSpace(claims.Name),
	}, nil
}

// keyFunc resolves the token's `kid` against the cached key set, recording
// what went wrong in *out for the caller to classify.
func (g *Google) keyFunc(ctx context.Context, out *error) jwt.Keyfunc {
	return func(t *jwt.Token) (any, error) {
		kid, _ := t.Header["kid"].(string)
		if kid == "" {
			// Google always sets one, and without it there is no way to pick a
			// key that is not "try them all" — which turns key rotation into a
			// signature-oracle guessing game.
			return nil, fmt.Errorf("%w: id token has no kid header", ErrInvalidToken)
		}
		key, err := g.keys.keyFor(ctx, kid)
		if err != nil {
			*out = err
		}
		return key, err
	}
}
