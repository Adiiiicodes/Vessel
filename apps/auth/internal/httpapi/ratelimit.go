package httpapi

import (
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// Limiter is a Redis-backed FIXED-window counter, per client IP per route.
//
// FIXED is the load-bearing word, and it is a property of WHEN THE EXPIRY IS
// SET rather than of the counter. The window opens on the request that creates
// the key and closes on schedule, whatever arrives in between — including the
// requests this middleware itself refuses. A limiter that re-arms the expiry on
// every request it sees can never let a polling client out: each 429 pushes the
// deadline another full window into the future, so the client that retries most
// obediently is the one that stays banned longest, and the Retry-After it was
// handed is the advice that keeps it there. See `hit` below; the TypeScript
// limiter had the identical bug and was fixed in cd9f091.
//
// > [!important]
// > THE KEY FORMAT IS SHARED WITH THE TYPESCRIPT API ON PURPOSE.
// > `plugins/rate-limit.ts` uses `rl:{ip}:{path}` for exactly these routes with
// > exactly these limits. While both services are deployed — which is the whole
// > of M2 — a different key here would hand every client a second, independent
// > budget for the same endpoint, and the limit that is documented as 5/min
// > would in fact be 10/min.
type Limiter struct {
	rdb redis.UniversalClient
	log *slog.Logger
}

// NewLimiter wraps a Redis client.
func NewLimiter(rdb redis.UniversalClient, log *slog.Logger) *Limiter {
	return &Limiter{rdb: rdb, log: log}
}

// Middleware caps `max` requests per `window` per client IP for one route.
//
// The path is passed in rather than read from the request so the key cannot
// drift with routing: `r.URL.Path` would key `/auth/login/` separately from
// `/auth/login`, which is a rate limit an attacker bypasses with a slash.
func (l *Limiter) Middleware(path string, max int, window time.Duration) func(http.Handler) http.Handler {
	windowSecs := int(window.Seconds())
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ip := ClientIP(r)
			key := "rl:" + ip + ":" + path

			count, ttl, err := l.hit(r, key, window)
			if err != nil {
				// FAIL OPEN, LOUDLY. A rate limit is a mitigation, not an
				// authorization decision: a Redis outage that makes every login
				// in the product fail is a larger incident than a window during
				// which logins are unthrottled. This is the same judgement the
				// spec already makes for the revocation epoch ("an absent or
				// unparseable epoch means NOT revoked") and for the rotation
				// cache ("best-effort ... never fail the winning refresh").
				l.log.Warn("rate_limit_unavailable", "err", err, "path", path, "ip", ip)
				next.ServeHTTP(w, r)
				return
			}

			remaining := max - count
			if remaining < 0 {
				remaining = 0
			}
			w.Header().Set("X-RateLimit-Limit", strconv.Itoa(max))
			w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(remaining))

			if count > max {
				// Measured off the key we just read, never a constant. This
				// request did NOT extend anything: `hit` left the expiry alone,
				// so the number below is the real deadline and it counts down.
				retryAfter := retryAfterSeconds(ttl)
				w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
				l.log.Warn("rate_limited", "path", path, "ip", ip, "count", count, "max", max,
					"window_s", windowSecs, "retry_after_s", retryAfter)
				WriteError(w, l.log, TooManyRequests("Too many requests — please slow down"))
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// hit counts one request against `key` and reports how long the window it
// landed in still has to run.
//
// INCR and PTTL ride the same pipeline, so the ordinary path is one round trip,
// exactly as the old INCR+EXPIRE was. What changed is that the EXPIRE is now
// CONDITIONAL, and both of its arms are load-bearing:
//
//   - `count == 1` is the request that created the key. Under concurrency INCR
//     hands 1 to exactly one racing request, so exactly one of them opens the
//     window. This is the whole fix: every later request — including the ones
//     the caller is about to answer 429 — leaves the deadline where it is.
//     Re-arming on all of them is what let a throttled client keep its own ban
//     alive by knocking, and the more obediently it retried the longer it
//     stayed out. The T096 entry has the e2e helper doing precisely that:
//     Sign In once a second for ninety seconds against a sixty-second window,
//     adding sixty counts a minute to a counter that needed to drain.
//
//   - `ttl < 0` is a key that exists with no expiry on it — PTTL answers -1 —
//     which is what a crash between the INCR and the EXPIRE leaves behind. A
//     counter with no expiry never resets, so that is a permanent ban on an
//     address, and the next request through repairs it. PTTL also answers -2
//     for a key that does not exist, which cannot follow our own INCR; the same
//     arm covers it harmlessly.
//
// The repair costs a second round trip, and only on the request that opens (or
// rescues) a window.
func (l *Limiter) hit(r *http.Request, key string, window time.Duration) (int, time.Duration, error) {
	ctx := r.Context()
	pipe := l.rdb.Pipeline()
	n := pipe.Incr(ctx, key)
	pttl := pipe.PTTL(ctx, key)
	if _, err := pipe.Exec(ctx); err != nil {
		return 0, 0, err
	}

	count := int(n.Val())
	ttl := pttl.Val()
	if count == 1 || ttl < 0 {
		if err := l.rdb.Expire(ctx, key, window).Err(); err != nil {
			return 0, 0, err
		}
		ttl = window
	}
	return count, ttl, nil
}

// retryAfterSeconds is the time left on THIS window, rounded UP and floored at
// one second.
//
// It replaces a flat `AuthRetryAfterSeconds = 120`. That constant was deliberate
// — longer than the window it guarded, to deter password-spraying — but it was
// wrong in both directions: it told a client to come back in two minutes when
// the window had three seconds left, and it went on saying 120 at every
// subsequent poll while the real deadline never moved. A header naming a
// deadline the limiter is not consulting is a guess. Refusing for longer than
// the counter lasts is a job for the per-account lockout in otp.go, which can
// actually enforce it.
//
// The rounding is up and the floor is one second so a caller that asks in the
// last few hundred milliseconds is never told to retry in zero seconds, and a
// negative PTTL never becomes a negative header.
func retryAfterSeconds(ttl time.Duration) int {
	if ttl <= 0 {
		return 1
	}
	return int((ttl + time.Second - 1) / time.Second)
}

// ClientIP resolves the address a limit is counted against.
//
// > [!warning]
// > IT TAKES THE **LAST** X-Forwarded-For ENTRY, NOT THE FIRST.
// > The header is client-supplied and only the parts our own proxy appended can
// > be trusted. Caddy APPENDS the peer address it actually saw, so with one
// > trusted hop in front of this service the last entry is the real client and
// > every earlier entry is whatever the client felt like claiming. Reading the
// > first entry — the usual reading — lets any caller rotate through invented
// > addresses and never meet the limit at all.
//
// With no header at all (a direct call, or a proxy that does not set one) the
// socket's own peer address is used.
func ClientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		parts := strings.Split(xff, ",")
		for i := len(parts) - 1; i >= 0; i-- {
			if ip := strings.TrimSpace(parts[i]); ip != "" {
				return ip
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
