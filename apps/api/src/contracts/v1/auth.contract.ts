// Auth API contract v1 — WHAT IS LEFT OF IT, AND WHY IT IS STILL HERE.
//
// This file used to be schema-first route metadata for `/auth/*` in this
// service: TypeBox bodies, per-status response schemas, and a rate limit. The
// routes moved to the Go auth service in M2 and `services/auth` was deleted
// with them (T059), so the schemas went too — they described request bodies
// this process will never parse again, and `apps/auth/internal/httpapi/validate.go`
// is the validator that runs now.
//
// > [!important] THE RATE LIMITS SURVIVED THE ROUTES, BECAUSE THEY ARE NOT
// > THIS SERVICE'S RATE LIMITS. THEY ARE SHARED STATE.
// >
// > `plugins/rate-limit.ts` builds its per-path table from the entries below
// > and keys each counter `rl:{ip}:{path}`. `apps/auth/internal/httpapi`
// > declares the same numbers as Go constants and writes THE SAME KEYS
// > (`router.go` says so, at length). While both services are deployed these
// > are not two limits — they are ONE counter with two writers, and a number
// > changed on one side means the same key compared against 10 by one process
// > and 5 by the other, with the limit a caller meets depending on which
// > service answered.
// >
// > So this table is the written-down half of a cross-language agreement.
// > Changing a number here without changing the Go constant, or deleting an
// > entry because "the API does not serve that route any more", silently
// > desynchronises the two. Neither compiler will notice.
//
// The edge sends every `/auth/*` request to the Go service
// (`infra/edge/Caddyfile`), so in the normal path these limits are enforced by
// authd and this table only mirrors them. It still bites on the counter a
// request that reaches `api:3000` directly would increment — a developer
// bypassing the edge — which is the reason the paths must stay byte-identical.

export const AuthContract = {
  register: {
    method: 'POST' as const,
    path: '/auth/register',
    // Account creation is expensive (a bcrypt at cost 12) and nobody
    // legitimately creates six accounts a minute from one address.
    rateLimit: { max: 5, timeWindow: '1m' },
    description: 'Create a new user account',
  },

  login: {
    method: 'POST' as const,
    path: '/auth/login',
    // The password-spraying budget: low enough that online guessing is
    // useless, high enough for a person who cannot type.
    rateLimit: { max: 10, timeWindow: '1m' },
    description: 'Authenticate with email and password',
  },

  refresh: {
    method: 'POST' as const,
    path: '/auth/refresh',
    // A busy client with several tabs refreshes far more often than it logs
    // in, and throttling refresh logs the user out.
    rateLimit: { max: 30, timeWindow: '1m' },
    description: 'Exchange refresh token for new access token',
  },

  logout: {
    method: 'POST' as const,
    path: '/auth/logout',
    // DELIBERATELY no per-path limit: it is metered by the global `rl:{ip}`
    // bucket, which the Go limiter does not implement. A per-path counter here
    // would be a limit that exists on one service and not the other, against a
    // caller who has already presented a valid access token. The entry stays
    // so that "logout has no per-path limit" is written down rather than
    // inferred from an absence.
    requiresAuth: true,
    description: 'Revoke refresh token and invalidate session',
  },

  google: {
    method: 'POST' as const,
    path: '/auth/google',
    // Same budget as login, for the same reason: it mints a session.
    rateLimit: { max: 10, timeWindow: '1m' },
    description: 'Authenticate with Google OAuth ID token',
  },

  github: {
    method: 'POST' as const,
    path: '/auth/github',
    rateLimit: { max: 10, timeWindow: '1m' },
    description: 'Authenticate with a GitHub OAuth authorization code',
  },

  apple: {
    method: 'POST' as const,
    path: '/auth/apple',
    rateLimit: { max: 10, timeWindow: '1m' },
    // NOT IMPLEMENTED ANYWHERE. Apple sign-in was a 503 scaffold in the
    // TypeScript service and was not part of the Go rewrite's scope, so this
    // path currently 404s from authd. The entry is kept because the limit is
    // half of the shared agreement above and deleting it would make the two
    // tables differ for a reason unrelated to rate limiting.
    description: 'Authenticate with a Sign in with Apple id_token (not implemented)',
  },

  verifyEmail: {
    method: 'POST' as const,
    path: '/auth/verify-email',
    // Tight: each attempt consumes one of the five guesses the account gets
    // before a 30-minute lockout, so the HTTP limit only has to stop a script
    // exhausting somebody else's allowance in a burst.
    rateLimit: { max: 10, timeWindow: '5m' },
    description: 'Submit a 6-digit OTP to verify an email address',
  },

  resendOtp: {
    method: 'POST' as const,
    path: '/auth/resend-otp',
    // Coarse anti-OTP-bomb; the real defence is the 30-second per-account
    // cooldown, which this backs up for an attacker rotating addresses.
    rateLimit: { max: 5, timeWindow: '10m' },
    description: 'Request a new email verification OTP',
  },

  forgotPassword: {
    method: 'POST' as const,
    path: '/auth/forgot-password',
    // Mails a live reset link to a third party, so the cost of an unthrottled
    // endpoint is paid by the victim's inbox.
    rateLimit: { max: 5, timeWindow: '15m' },
    description: 'Request a password-reset link',
  },

  resetPassword: {
    method: 'POST' as const,
    path: '/auth/reset-password',
    // Guessing a 32-byte token is hopeless; a throttle turns hopeless into
    // pointless.
    rateLimit: { max: 10, timeWindow: '15m' },
    description: 'Complete a password reset with a token + new password',
  },
} as const;
