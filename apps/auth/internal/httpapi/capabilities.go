package httpapi

import (
	"net/http"
)

// PathCapabilities is the machine-readable answer to "what can this deployment
// actually do".
//
// It lives under /auth/ rather than /health/ because the WEB APP is one of its
// two readers, and the edge routes /auth/* to this service — a capability
// report the frontend cannot reach is a report that only an operator with a
// shell can use. The operator's copy is served at GET /health/capabilities by
// cmd/authd, from this same struct, so the two can never disagree.
const PathCapabilities = "/auth/capabilities"

// > [!important] BOOLEANS ONLY. NEVER A VALUE.
// > This endpoint is UNAUTHENTICATED — it has to be, because the sign-in page
// > renders before anybody has a token. "Is Google configured" is not a secret;
// > the client id, the API key and the from-address are, and none of them may
// > appear here however convenient it would be for debugging. A capability
// > report that leaks the thing it reports on is a credential endpoint.

// OAuthCapabilities is one boolean per third-party provider.
type OAuthCapabilities struct {
	Google bool `json:"google"`
	GitHub bool `json:"github"`
}

// Capabilities is the whole report.
//
// `Degraded` names — by capability, not by variable — everything that is off,
// so an operator reading one line of JSON at 3am does not have to diff two
// objects to see what is missing. It is the same information as the booleans,
// in the shape a human reads.
type Capabilities struct {
	OAuth OAuthCapabilities `json:"oauth"`
	Email bool              `json:"email"`

	// Degraded is sorted and never nil: `[]` and a missing member mean
	// different things to a client, and "everything works" must be expressible.
	Degraded []string `json:"degraded"`
}

// Capabilities reports what this deployment can serve, from the SAME state the
// handlers act on — the Handler's own OAuth config and its own Mailer — rather
// than by re-reading the environment. A report derived from a second source is
// a report that can be right about an environment the service is not using.
func (h *Handler) Capabilities() Capabilities {
	c := Capabilities{
		OAuth: OAuthCapabilities{
			Google: h.OAuth.GoogleConfigured(),
			GitHub: h.OAuth.GitHubConfigured(),
		},
		// A nil Mailer is a wiring bug and reports as "no email", which is the
		// honest answer: nothing would be delivered.
		Email:    h.Mailer != nil && !h.Mailer.Stub(),
		Degraded: []string{},
	}
	// Alphabetical, so the list is stable across restarts and diffable.
	if !c.Email {
		c.Degraded = append(c.Degraded, "email")
	}
	if !c.OAuth.GitHub {
		c.Degraded = append(c.Degraded, "oauth.github")
	}
	if !c.OAuth.Google {
		c.Degraded = append(c.Degraded, "oauth.google")
	}
	return c
}

// GetCapabilities serves the report.
//
// No rate limit and no datastore: it reads two struct fields, it must answer
// while Postgres is down — a frontend that cannot learn whether to draw the
// Google button falls back to drawing it and failing — and it is the one
// endpoint a probe may poll freely.
func (h *Handler) GetCapabilities(w http.ResponseWriter, r *http.Request) error {
	WriteJSON(w, http.StatusOK, h.Capabilities())
	return nil
}
