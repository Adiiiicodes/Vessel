package httpapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"vessel/apps/auth/internal/oauth"
	"vessel/apps/auth/internal/store/pg"
)

// The OAuth routes, and their rate limit.
//
// 10/min per IP, from `AuthContract.google.rateLimit` / `.github.rateLimit` —
// the same budget as login, and for the same reason: these endpoints mint a
// session, so they are the endpoints worth grinding against. The paths are
// written out because they are also the rate-limit keys the TypeScript API
// writes (`rl:{ip}:/auth/google`), and while both services are deployed a
// different key here hands every client a second budget for the same route.
const (
	PathGoogle = "/auth/google"
	PathGitHub = "/auth/github"

	oauthPerMinute = 10
)

// CodeOAuthNotConfigured is returned when a provider's credentials were absent
// at boot.
//
// It is a NEW code, not one of the shared set in `http-errors.ts`, because
// nothing in that set means this. The frontend needs to tell "Google said no"
// (401 — show an error, offer another method) apart from "this deployment has
// no Google credentials" (503 — hide the button), and it cannot do that from an
// HTTP status it also gets when Postgres is down.
const CodeOAuthNotConfigured = "OAUTH_PROVIDER_NOT_CONFIGURED"

// CodeOAuthProviderUnavailable is the OTHER 503: the credentials are present
// and the provider itself would not answer.
//
// Two codes on one status because the two demand opposite reactions. On
// NOT_CONFIGURED the frontend should HIDE the button — this deployment is never
// going to serve it — and the operator should edit an env file. On UNAVAILABLE
// the button is right, the credentials are right, and the correct action for
// both of them is to try again in a minute.
const CodeOAuthProviderUnavailable = "OAUTH_PROVIDER_UNAVAILABLE"

// notConfigured is 503, per provider.
//
// 503 rather than 501 or 500: the route EXISTS and will work the moment an
// operator supplies the credentials, which is precisely "service unavailable,
// try again later" and precisely not "not implemented".
func notConfigured(provider string) *Error {
	return &Error{
		Status:  http.StatusServiceUnavailable,
		Code:    CodeOAuthNotConfigured,
		Message: provider + " sign-in is not configured",
	}
}

// providerUnavailable is 503 with a Retry-After's worth of honesty in the
// message. It deliberately does not name the provider's error: a caller cannot
// act on GitHub's status code, and the cause is logged for the operator who
// can.
func providerUnavailable(provider string) *Error {
	return &Error{
		Status:  http.StatusServiceUnavailable,
		Code:    CodeOAuthProviderUnavailable,
		Message: provider + " could not be reached. Please try again in a moment.",
	}
}

// The provider-facing 401 messages, verbatim from `auth.service.ts` so a
// frontend that matches on them keeps working.
const (
	msgGoogleTokenInvalid  = "Invalid or expired Google token"
	msgGoogleTokenFields   = "Google token missing required fields"
	msgGoogleEmailUnverif  = "Google account email is not verified"
	msgGitHubCodeInvalid   = "Invalid or expired GitHub authorization code"
	msgGitHubProfileUnread = "Could not read GitHub account profile"
	msgGitHubNoEmail       = "GitHub account has no verified email"
)

// oauthHandler is the login handler wearing a different hat.
//
// It EMBEDS *Handler rather than reimplementing anything, because everything
// after "who is this" must be byte-identical to `Login`: the same session row,
// the same claims, the same cookie, the same response body. A provider is a
// different way of proving identity, not a different kind of session.
//
// A nil provider means "not configured" — see notConfigured.
type oauthHandler struct {
	*Handler
	google *oauth.Google
	github *oauth.GitHub
}

// mountOAuth registers the OAuth routes on an existing router.
//
// Called once, from NewRouter, so the providers are constructed and the log
// line below written exactly once per process — at boot, where an operator
// looks when the sign-in button does nothing.
//
// The credentials come off the Handler (`internal/config` filled them at
// boot), not out of the environment: a router built by a test is configured by
// the struct it is handed, and the environment is read in exactly one place.
func mountOAuth(r chi.Router, h *Handler, lim *Limiter, log *slog.Logger) {
	cfg := h.OAuth
	oh := &oauthHandler{Handler: h}
	if cfg.GoogleConfigured() {
		oh.google = oauth.NewGoogle(cfg.GoogleClientID)
	}
	if cfg.GitHubConfigured() {
		oh.github = oauth.NewGitHub(cfg.GitHubClientID, cfg.GitHubClientSecret)
	}
	// An UNCONFIGURED provider is not an error and must never stop the boot: a
	// deployment with no Google credentials still serves register, login and
	// refresh, and says so on the one route it cannot serve.
	log.Info("oauth providers",
		"google", cfg.GoogleConfigured(),
		"github", cfg.GitHubConfigured(),
	)
	oh.mount(r, lim, log)
}

func (o *oauthHandler) mount(r chi.Router, lim *Limiter, log *slog.Logger) {
	r.With(lim.Middleware(PathGoogle, oauthPerMinute, rateWindow)).
		Post(PathGoogle, handle(log, o.Google))
	r.With(lim.Middleware(PathGitHub, oauthPerMinute, rateWindow)).
		Post(PathGitHub, handle(log, o.GitHub))
}

// ── Request bodies ───────────────────────────────────────────────────────────

// oauthFieldMaxRunes bounds the credential fields.
//
// The TypeScript schemas set only `minLength: 1`. This ceiling is a defensive
// addition, not a divergence in practice: a Google ID token is ~1 KB and a
// GitHub code ~20 bytes, so nothing real approaches 8192 — but without a bound
// the only limit is the 1 MiB body reader, and a megabyte of "token" would be
// handed to the JWT parser before anything rejected it.
const oauthFieldMaxRunes = 8192

type googleAuthBody struct {
	IDToken *string `json:"idToken"`
}

type githubAuthBody struct {
	Code        *string `json:"code"`
	RedirectURI *string `json:"redirectUri"`
}

// validateGoogleAuth mirrors `GoogleAuthBodySchema`.
func validateGoogleAuth(b googleAuthBody) *Error {
	v := &validation{}
	if v.required("idToken", b.IDToken != nil) {
		v.str("idToken", *b.IDToken, 1, oauthFieldMaxRunes)
	}
	return v.Err()
}

// validateGitHubAuth mirrors `GitHubAuthBodySchema` — `redirectUri` optional.
func validateGitHubAuth(b githubAuthBody) *Error {
	v := &validation{}
	if v.required("code", b.Code != nil) {
		v.str("code", *b.Code, 1, oauthFieldMaxRunes)
	}
	if b.RedirectURI != nil {
		v.str("redirectUri", *b.RedirectURI, 0, oauthFieldMaxRunes)
	}
	return v.Err()
}

// ── POST /auth/google ────────────────────────────────────────────────────────

func (o *oauthHandler) Google(w http.ResponseWriter, r *http.Request) error {
	// > [!important] THE CONFIGURATION CHECK COMES FIRST, BEFORE THE BODY IS
	// > EVEN READ.
	// > A deployment with no Google credentials cannot act on ANY body, valid
	// > or not, so answering `{}` with a 400 about a missing `idToken` sends the
	// > caller off to fix their request when the problem is on this side of the
	// > wire. The 503 is the whole truth and is the same for every body.
	if o.google == nil {
		return notConfigured("Google")
	}

	var body googleAuthBody
	if err := decodeJSON(w, r, &body); err != nil {
		return err
	}
	if err := validateGoogleAuth(body); err != nil {
		return err
	}

	identity, err := o.google.Verify(r.Context(), *body.IDToken)
	if err != nil {
		return o.providerError("google", err)
	}

	return o.signIn(w, r, "google", identity.Subject, identity.Email, identity.Name)
}

// ── POST /auth/github ────────────────────────────────────────────────────────

func (o *oauthHandler) GitHub(w http.ResponseWriter, r *http.Request) error {
	if o.github == nil {
		return notConfigured("GitHub")
	}

	var body githubAuthBody
	if err := decodeJSON(w, r, &body); err != nil {
		return err
	}
	if err := validateGitHubAuth(body); err != nil {
		return err
	}
	redirectURI := ""
	if body.RedirectURI != nil {
		redirectURI = *body.RedirectURI
	}

	identity, err := o.github.Exchange(r.Context(), *body.Code, redirectURI)
	if err != nil {
		return o.providerError("github", err)
	}

	return o.signIn(w, r, "github", identity.ID, identity.Email, identity.Name)
}

// ── Shared sign-in ───────────────────────────────────────────────────────────

// signIn is find-or-create, then exactly what Login does.
func (o *oauthHandler) signIn(w http.ResponseWriter, r *http.Request, provider, providerID, email, name string) error {
	ctx := r.Context()

	user, err := o.findOrCreate(ctx, provider, providerID, email, name)
	if err != nil {
		return err
	}

	pair, err := o.issueSession(ctx, r, user.ID)
	if err != nil {
		return err
	}

	o.setRefreshCookie(w, pair.RefreshToken)
	// 200, not 201, even when this call created the account: the endpoint is a
	// sign-in and the caller cannot tell — nor should it have to — whether it
	// was their first. `auth.service.ts` returns the same 200 for both.
	WriteJSON(w, http.StatusOK, authResponse{User: profileOf(user), Tokens: pair})
	return nil
}

// findOrCreate resolves a provider identity to a user row, in the three steps
// `googleAuth` uses and in that order.
//
// > [!important] STEP 2 IS ACCOUNT LINKING, AND IT IS WHY THE EMAIL MUST BE
// > VERIFIED.
// > Matching on email attaches this sign-in to an account somebody else created
// > with a password. That is the intended behaviour — one person, one account,
// > however they choose to sign in — and it is only safe because the provider
// > has vouched for the address. The verification checks live in
// > internal/oauth; this is what they protect.
//
// Note what linking does NOT do: it does not write `provider`/`provider_id`
// onto the existing row. `auth.service.ts` does not either, and matching its
// behaviour is the point — while both services serve these routes, a row this
// one stamped and the other did not is a difference the two would disagree
// about on the NEXT sign-in, when step 1 finds a row here and step 2 finds it
// there. The address remains the join, for both.
func (o *oauthHandler) findOrCreate(ctx context.Context, provider, providerID, email, name string) (*pg.User, error) {
	user, err := o.Users.FindUserByProvider(ctx, provider, providerID)
	if err != nil && !errors.Is(err, pg.ErrNotFound) {
		return nil, Internal(fmt.Errorf("find user by provider: %w", err))
	}
	if user != nil {
		return user, nil
	}

	user, err = o.Users.FindUserByEmail(ctx, email)
	if err != nil && !errors.Is(err, pg.ErrNotFound) {
		return nil, Internal(fmt.Errorf("find user by email: %w", err))
	}
	if user != nil {
		o.Log.Info("oauth_linked_existing_account",
			"provider", provider, "user_id", user.ID)
		return user, nil
	}

	user, err = o.Users.CreateOAuthUser(ctx, email, displayName(name, email), provider, providerID)
	if err != nil {
		// Two sign-ins for a brand-new address in the same instant both reach
		// this insert and the unique index picks one. The loser re-reads the
		// row the winner just wrote and signs in normally, which is what would
		// have happened a millisecond later anyway — the alternative is a 500
		// for a user who did nothing wrong.
		if isUniqueViolation(err) {
			user, err = o.Users.FindUserByEmail(ctx, email)
			if err == nil {
				return user, nil
			}
		}
		return nil, Internal(fmt.Errorf("create oauth user: %w", err))
	}
	o.Log.Info("oauth_created_account", "provider", provider, "user_id", user.ID)
	return user, nil
}

// displayName is `name ?? email.split('@')[0] ?? 'User'`, plus a truncation the
// TypeScript version does not have: `users.name` is varchar(100), and a provider
// display name longer than that is a 500 there and a stored name here.
func displayName(name, email string) string {
	n := strings.TrimSpace(name)
	if n == "" {
		if at := strings.Index(email, "@"); at > 0 {
			n = email[:at]
		}
	}
	if n == "" {
		n = "User"
	}
	if r := []rune(n); len(r) > 100 {
		n = strings.TrimSpace(string(r[:100]))
	}
	return n
}

// providerError maps this package's sentinels onto the wire.
//
// Anything unrecognised is a 500 with the cause logged — an unreachable Google,
// a GitHub outage and a bug in this service are all "not the caller's fault",
// and reporting them as 401 would tell a user their account was rejected when
// it was never examined.
func (o *oauthHandler) providerError(provider string, err error) error {
	switch {
	case errors.Is(err, oauth.ErrNotConfigured):
		// Only reachable if the credentials were emptied after boot; the nil
		// checks above catch the ordinary case.
		if provider == "google" {
			return notConfigured("Google")
		}
		return notConfigured("GitHub")

	case errors.Is(err, oauth.ErrProviderUnavailable):
		// Logged at ERROR, unlike the rejections below: this one is an
		// operator's problem — an outage, a firewall, a proxy eating the JWKS
		// fetch — and nothing the user does will change it.
		o.Log.Error("oauth_provider_unavailable", "provider", provider, "err", err)
		if provider == "google" {
			return providerUnavailable("Google")
		}
		return providerUnavailable("GitHub")

	case errors.Is(err, oauth.ErrEmailNotVerified):
		return Unauthorized(msgGoogleEmailUnverif)
	case errors.Is(err, oauth.ErrNoVerifiedEmail):
		return Unauthorized(msgGitHubNoEmail)
	case errors.Is(err, oauth.ErrMissingFields):
		return Unauthorized(msgGoogleTokenFields)
	case errors.Is(err, oauth.ErrProfileUnreadable):
		return Unauthorized(msgGitHubProfileUnread)

	case errors.Is(err, oauth.ErrInvalidToken):
		// Logged at INFO with the cause: a bad audience and an expired token are
		// the same 401 to the caller by design, and an operator debugging a
		// misconfigured client id has no other way to tell them apart.
		o.Log.Info("oauth_credential_rejected", "provider", provider, "err", err)
		if provider == "google" {
			return Unauthorized(msgGoogleTokenInvalid)
		}
		return Unauthorized(msgGitHubCodeInvalid)

	default:
		return Internal(fmt.Errorf("%s sign-in: %w", provider, err))
	}
}
