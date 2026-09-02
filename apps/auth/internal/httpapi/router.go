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

// The credential-recovery limits, also copied from `AuthContract` rather than
// chosen — and copied for a harder reason than the three above.
//
// > [!important] THE COUNTER IS SHARED WITH THE TYPESCRIPT API.
// > `plugins/rate-limit.ts` builds its table from the SAME AuthContract entries
// > and keys them `rl:{ip}:{path}` — the identical key this Limiter writes. So
// > while both services are deployed these are not two limits, they are one
// > counter with two writers. A "modest 10/min" here would not be a stricter
// > local policy; it would mean the same key is compared against 10 by one
// > process and against 5 by the other, and which limit a caller met would
// > depend on which service answered.
//
// The windows are minutes to hours rather than the one minute the three routes
// above use, because these are the endpoints an attacker sprays and a real user
// touches twice a year:
//
//   - verify-email 10/5m — every attempt consumes one of the FIVE guesses the
//     account gets before a 30-minute lockout, so the HTTP limit only has to
//     stop a script exhausting somebody else's allowance in a burst.
//   - resend-otp 5/10m — coarse anti-OTP-bomb; the real defence is the 30-second
//     per-account cooldown, which this backs up for an attacker rotating
//     addresses.
//   - forgot-password 5/15m — mails a live reset link to a third party, so the
//     cost of an unthrottled endpoint is paid by the victim's inbox.
//   - reset-password 10/15m — guessing a 32-byte token is hopeless, but a
//     throttle turns hopeless into pointless.
const (
	verifyEmailMax    = 10
	verifyEmailWindow = 5 * time.Minute

	resendOTPMax    = 5
	resendOTPWindow = 10 * time.Minute

	forgotPasswordMax    = 5
	forgotPasswordWindow = 15 * time.Minute

	resetPasswordMax    = 10
	resetPasswordWindow = 15 * time.Minute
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
	// PathMe is declared in me.go, beside the handler and the reasoning for its
	// name — as PathGoogle and PathGitHub are in oauth.go.

	PathVerifyEmail    = "/auth/verify-email"
	PathResendOTP      = "/auth/resend-otp"
	PathForgotPassword = "/auth/forgot-password"
	PathResetPassword  = "/auth/reset-password"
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

	// The third authenticated route, and the one a client calls on every page
	// load: "who is this token for". Same guard, same reason it carries no
	// per-path limit. See me.go for why it lives here and not on /users/me.
	r.With(h.RequireBearer).Get(PathMe, handle(log, h.Me))

	// Email verification and password recovery. All four are unauthenticated by
	// necessity — the caller is someone who cannot get in.
	r.With(lim.Middleware(PathVerifyEmail, verifyEmailMax, verifyEmailWindow)).
		Post(PathVerifyEmail, handle(log, h.VerifyEmail))
	r.With(lim.Middleware(PathResendOTP, resendOTPMax, resendOTPWindow)).
		Post(PathResendOTP, handle(log, h.ResendOTP))
	r.With(lim.Middleware(PathForgotPassword, forgotPasswordMax, forgotPasswordWindow)).
		Post(PathForgotPassword, handle(log, h.ForgotPassword))
	r.With(lim.Middleware(PathResetPassword, resetPasswordMax, resetPasswordWindow)).
		Post(PathResetPassword, handle(log, h.ResetPassword))

	// What this deployment can actually do, as booleans — see capabilities.go.
	// Unauthenticated and unmetered by design: the sign-in page reads it before
	// anybody has a token, and it touches no datastore.
	r.Get(PathCapabilities, handle(log, h.GetCapabilities))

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
