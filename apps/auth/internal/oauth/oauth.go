// Package oauth verifies third-party sign-in assertions for the auth service.
//
// Two providers, two completely different shapes:
//
//   - Google is OIDC. The browser has already done the dance and hands us an
//     ID token — a JWT signed by Google. Nothing is exchanged server-side; the
//     whole job is verifying a signature against Google's published keys and
//     reading the claims out.
//   - GitHub is plain OAuth2 and issues NO identity token. The browser hands us
//     an authorization `code`, which we exchange for an access token and then
//     spend on two API calls to learn who the user is.
//
// > [!important]
// > NOTHING IN THIS PACKAGE TOUCHES THE DATABASE OR MINTS A TOKEN.
// > It answers exactly one question — "who is this, and did the provider vouch
// > for their email address" — and hands the answer back. Find-or-create and
// > session creation live in httpapi, next to the login handler they must
// > behave identically to.
//
// The reference implementation is `googleAuth` / `githubAuth` in
// `apps/api/src/services/auth/auth.service.ts`, which still serves these routes
// for the TypeScript API. Divergences from it are deliberate and are called out
// where they occur.
package oauth

import (
	"errors"

	"vessel/apps/auth/internal/config"
)

// The failure modes a caller has to distinguish. Everything else is an
// operational error and becomes a 500.
//
// They are sentinels rather than strings because the HTTP layer maps each to a
// DIFFERENT response — a 503 for "not configured", three distinct 401 messages
// for the rest — and matching on message text is how those mappings rot.
var (
	// ErrNotConfigured means the provider's credentials were absent at boot.
	// This is not the user's fault and is not an authentication failure: the
	// route answers 503, because 401 would tell a user their Google account was
	// rejected when in fact nobody ever asked Google.
	ErrNotConfigured = errors.New("oauth provider is not configured")

	// ErrInvalidToken covers everything wrong with the assertion itself: a bad
	// signature, the wrong audience, the wrong issuer, an expired token, an
	// unknown key id, a code GitHub will not exchange.
	ErrInvalidToken = errors.New("invalid or expired provider credential")

	// ErrMissingFields is a well-formed, correctly signed assertion that does
	// not identify anybody — no `sub`, or no `email`.
	ErrMissingFields = errors.New("provider token is missing required fields")

	// ErrEmailNotVerified is a Google account whose `email_verified` is false.
	//
	// > [!warning] THIS IS NOT A FORMALITY.
	// > Sign-in falls back to matching on EMAIL ADDRESS when the provider id is
	// > unknown, and that match LINKS the sign-in to an existing password
	// > account. An unverified address therefore lets anyone who can type
	// > `victim@example.com` into a provider's profile form take over the
	// > victim's account. The check is the thing standing between those two
	// > facts.
	ErrEmailNotVerified = errors.New("provider account email is not verified")

	// ErrNoVerifiedEmail is the GitHub form of the same problem: no address on
	// the account is verified, so there is nothing safe to match on.
	ErrNoVerifiedEmail = errors.New("provider account has no verified email")

	// ErrProfileUnreadable means the exchange succeeded but the provider's API
	// would not tell us who the token belongs to.
	ErrProfileUnreadable = errors.New("could not read the provider account profile")

	// ErrProviderUnavailable is the PROVIDER failing, not the credential: a
	// refused connection, a timeout, a 5xx, a key set that would not download.
	//
	// > [!important] IT IS A DIFFERENT SENTINEL BECAUSE IT IS A DIFFERENT
	// > SENTENCE TO THE USER.
	// > Without it every one of those outcomes arrives at the HTTP layer
	// > indistinguishable from a forged token, and the route answers 401
	// > "Invalid or expired Google token" — telling a user their account was
	// > rejected by Google when Google was never reached, and telling the
	// > operator to go and check credentials that are perfectly good. The
	// > route answers 503 instead: nobody's fault, try again.
	ErrProviderUnavailable = errors.New("the sign-in provider could not be reached")
)

// Config is the credential surface these providers need.
//
// It reads no environment of its own. The values come from
// `internal/config.Config`, which owns this service's entire environment
// surface; ConfigFrom projects that onto the three strings this package cares
// about. Nothing here depends on where the strings came from, which is what
// lets the whole package be tested with literals.
type Config struct {
	GoogleClientID     string
	GitHubClientID     string
	GitHubClientSecret string
}

// ConfigFrom builds the provider credentials from the service configuration.
//
// Absent and empty are the same thing: an operator who writes
// `GOOGLE_CLIENT_ID=` in an env file means "off", and a provider configured
// with the empty string would fail every request with a confusing 401 instead
// of an honest 503. config.Load already trims whitespace and leaves an unset
// optional field as "", so `GOOGLE_CLIENT_ID=`, `GOOGLE_CLIENT_ID="  "` and an
// absent variable all arrive here identically.
//
// A nil config is the zero Config — nothing configured — rather than a panic,
// because the only caller that could pass nil is a test.
func ConfigFrom(c *config.Config) Config {
	if c == nil {
		return Config{}
	}
	return Config{
		GoogleClientID:     c.GoogleClientID,
		GitHubClientID:     c.GitHubClientID,
		GitHubClientSecret: c.GitHubClientSecret,
	}
}

// GoogleConfigured reports whether Google sign-in can be served.
//
// Only the client id is needed: verifying an ID token uses Google's PUBLIC
// keys, and the client id is the audience we check them against. There is no
// client secret in this flow because there is no server-side exchange.
func (c Config) GoogleConfigured() bool { return c.GoogleClientID != "" }

// GitHubConfigured needs BOTH halves — the exchange is authenticated with the
// secret, and a client id on its own would fail at the first request.
func (c Config) GitHubConfigured() bool {
	return c.GitHubClientID != "" && c.GitHubClientSecret != ""
}
