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

// AuthRetryAfterSeconds is deliberately longer than the window it guards.
//
// Copied from `plugins/rate-limit.ts`: a caller that has just been throttled on
// a password-touching endpoint should not be invited back in a few seconds, and
// a password-spraying script that honours Retry-After is slowed by exactly the
// amount we tell it to wait.
const AuthRetryAfterSeconds = 120

// Limiter is a Redis-backed fixed-window counter, per client IP per route.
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

			count, err := l.incr(r, key, window)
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
				w.Header().Set("Retry-After", strconv.Itoa(AuthRetryAfterSeconds))
				l.log.Warn("rate_limited", "path", path, "ip", ip, "count", count, "max", max, "window_s", windowSecs)
				WriteError(w, l.log, TooManyRequests("Too many requests — please slow down"))
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// incr is INCR plus EXPIRE in one round trip, as the TS plugin's pipeline is.
//
// The EXPIRE is unconditional rather than "only when the counter is new": a key
// that somehow lost its TTL would otherwise count forever and lock the address
// out permanently, and re-arming it costs nothing on a pipelined call.
func (l *Limiter) incr(r *http.Request, key string, window time.Duration) (int, error) {
	ctx := r.Context()
	pipe := l.rdb.Pipeline()
	n := pipe.Incr(ctx, key)
	pipe.Expire(ctx, key, window)
	if _, err := pipe.Exec(ctx); err != nil {
		return 0, err
	}
	return int(n.Val()), nil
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
