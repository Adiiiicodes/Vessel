package config

import "strings"

// A Warning is a configuration that LOADS but will not do what the operator
// meant — the half-set credential, the placeholder left in place, the
// development default shipped to production.
//
// > [!important] THESE ARE NOT ERRORS, AND MUST NEVER BECOME ONE.
// > Every case below has a legitimate reading — a deployment that genuinely
// > wants no GitHub sign-in, a developer on localhost — so refusing to boot on
// > any of them would be refusing to boot on a correct configuration. What they
// > have in common is that the FAILURE THEY CAUSE IS SILENT: a 503 on a route
// > whose credentials the operator believes they supplied, mail that Resend
// > rejects for a domain nobody verified, a reset link to a host that is not
// > reachable from the user's browser. None of those tell you at the moment
// > they happen; all of them are visible here, at boot, for free.
//
// Fix is written as an instruction rather than a description because the reader
// is someone about to edit an env file.
type Warning struct {
	// Event is the log message — a stable, greppable identifier.
	Event string
	// Reason is what is wrong, and Effect what the user will see.
	Reason string
	Effect string
	// Fix names the VARIABLES to set. Never a value: this string is logged.
	Fix string
}

// googleClientIDSuffix is what every Google OAuth client id ends with.
//
// A client id that does not is almost always a client SECRET or a project
// number pasted into the wrong variable, and the failure it produces is the
// worst kind: the service boots, reports Google as configured, and 401s every
// single sign-in with "Invalid or expired Google token" — because the audience
// check compares a real token's `aud` against a value that is not an audience.
// The user is told their Google account was rejected. It never was.
const googleClientIDSuffix = ".apps.googleusercontent.com"

// placeholderFromEmail is the RESEND_FROM_EMAIL default.
//
// `.local` is a reserved TLD; no one can verify it in Resend, so an API key
// paired with this address produces a 403 on every send — swallowed by the
// caller, per spec §6, which means an operator who set RESEND_API_KEY sees
// registration succeed and mail never arrive.
const placeholderFromEmail = "noreply@vessel.local"

// Warnings reports every configuration that will misbehave silently.
//
// It reads only the Config — no environment, no network — so the boot path and
// the tests see the same list, and the order is fixed so a log diff between two
// deploys is meaningful.
func (c *Config) Warnings() []Warning {
	var out []Warning

	// One half of a two-part credential. GitHubConfigured() requires both, so
	// the route answers "GitHub sign-in is not configured" — which reads as
	// "you supplied nothing" to an operator who supplied half.
	idSet, secretSet := c.GitHubClientID != "", c.GitHubClientSecret != ""
	if idSet != secretSet {
		missing := "GITHUB_CLIENT_SECRET"
		if !idSet {
			missing = "GITHUB_CLIENT_ID"
		}
		out = append(out, Warning{
			Event:  "oauth_github_half_configured",
			Reason: "GitHub needs BOTH halves and " + missing + " is not set",
			Effect: "GitHub sign-in stays OFF and POST /auth/github answers 503, as if nothing had been configured",
			Fix:    "set " + missing,
		})
	}

	if c.GoogleClientID != "" && !strings.HasSuffix(c.GoogleClientID, googleClientIDSuffix) {
		out = append(out, Warning{
			Event:  "oauth_google_client_id_suspicious",
			Reason: "GOOGLE_CLIENT_ID does not end in " + googleClientIDSuffix,
			Effect: "Google sign-in reports as CONFIGURED and then rejects every real token with 401 'Invalid or expired Google token', because the id is the audience each token is checked against",
			Fix:    "set GOOGLE_CLIENT_ID to the OAuth client id from the Google Cloud console (a client SECRET or project number in this variable produces exactly this failure)",
		})
	}

	if c.ResendAPIKey != "" && c.ResendFromEmail == placeholderFromEmail {
		out = append(out, Warning{
			Event:  "mailer_from_is_the_placeholder",
			Reason: "RESEND_API_KEY is set but RESEND_FROM_EMAIL is still the built-in default, whose domain cannot be verified in Resend",
			Effect: "every send is rejected by Resend; the OTP and reset link are stored, the operation succeeds, and NO MAIL ARRIVES",
			Fix:    "set RESEND_FROM_EMAIL to an address on a domain verified in the Resend dashboard",
		})
	}

	if c.IsProduction() && isLoopback(c.FrontendURL) {
		out = append(out, Warning{
			Event:  "frontend_url_is_local",
			Reason: "NODE_ENV is production and APP_FRONTEND_URL still points at localhost",
			Effect: "password-reset emails carry a link to a host the recipient's browser cannot reach",
			Fix:    "set APP_FRONTEND_URL to the public origin of the web app",
		})
	}

	return out
}

func isLoopback(rawURL string) bool {
	u := strings.ToLower(rawURL)
	return strings.Contains(u, "localhost") ||
		strings.Contains(u, "127.0.0.1") ||
		strings.Contains(u, "[::1]")
}
