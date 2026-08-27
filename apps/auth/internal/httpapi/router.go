package httpapi

import (
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
)

// The per-route limits, copied from `AuthContract`'s `rateLimit` metadata in
// the TypeScript API. They are not guesses:
//
//   - register 5/min — account creation is expensive (a bcrypt at cost 12) and
//     nobody legitimately creates six accounts a minute from one address.
//   - login 10/min — the password-spraying budget. Low enough to make an online
//     guessing attack useless, high enough for a person who cannot type.
//   - refresh 30/min — a busy client with several tabs refreshes far more often
//     than it logs in, and throttling refresh logs the user out.
const (
	registerPerMinute = 5
	loginPerMinute    = 10
	refreshPerMinute  = 30
	rateWindow        = time.Minute
)

// Routes are the paths this service owns. Written out rather than derived from
// a mount prefix, because these exact strings are also the rate-limit keys the
// TypeScript API writes (`rl:{ip}:{path}`), and a prefix that changed shape
// would silently give every client a second budget.
const (
	PathRegister = "/auth/register"
	PathLogin    = "/auth/login"
	PathRefresh  = "/auth/refresh"

	PathLogout    = "/auth/logout"
	PathLogoutAll = "/auth/logout-all"
)

// NewRouter wires the auth endpoints.
//
// Every route is registered under its FULL path, so the returned router can be
// mounted on a plain ServeMux under `/auth/` and still match. That keeps the
// health endpoints — which must answer whatever else is broken — on the
// standard library's mux, out of reach of anything added here.
func NewRouter(h *Handler, lim *Limiter, log *slog.Logger) http.Handler {
	r := chi.NewRouter()

	r.With(lim.Middleware(PathRegister, registerPerMinute, rateWindow)).
		Post(PathRegister, handle(log, h.Register))
	r.With(lim.Middleware(PathLogin, loginPerMinute, rateWindow)).
		Post(PathLogin, handle(log, h.Login))
	r.With(lim.Middleware(PathRefresh, refreshPerMinute, rateWindow)).
		Post(PathRefresh, handle(log, h.Refresh))

	// The two authenticated routes. RequireBearer is this service's copy of
	// `plugins/auth.ts`, and it is what puts the user id and the presented jti
	// on the request context — logout cannot blocklist a token it cannot name.
	//
	// Neither is rate-limited, because neither is in AuthContract's table: the
	// TypeScript API meters them with its GLOBAL `rl:{ip}` budget, which this
	// service does not implement. Adding a per-path counter here would be a
	// limit that exists on one service and not the other, and the request has
	// already presented a valid access token to get this far.
	r.With(h.RequireBearer).Post(PathLogout, handle(log, h.Logout))
	r.With(h.RequireBearer).Post(PathLogoutAll, handle(log, h.LogoutAll))

	// Google and GitHub sign-in, registered in oauth.go — which owns their
	// credentials, their rate limit and the 503 a deployment without them serves.
	mountOAuth(r, h, lim, log)

	// chi's defaults answer these with a bare text body; the envelope is what
	// every other response from this service looks like, and a client that
	// parses `error.code` should not have to special-case a typo in a URL.
	r.NotFound(func(w http.ResponseWriter, r *http.Request) {
		WriteError(w, log, &Error{
			Status:  http.StatusNotFound,
			Code:    "NOT_FOUND",
			Message: "Route " + r.Method + " " + r.URL.Path + " not found",
		})
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
		WriteError(w, log, &Error{
			Status:  http.StatusMethodNotAllowed,
			Code:    "METHOD_NOT_ALLOWED",
			Message: r.Method + " is not allowed on " + r.URL.Path,
		})
	})

	return r
}
