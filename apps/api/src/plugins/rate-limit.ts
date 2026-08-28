// Rate limiting plugin — layered defense (practice #68)
// Global FIXED-window counter backed by Redis so it works across multiple pods.
// Auth endpoints use per-path counters sourced directly from AuthContract metadata.
//
// FIXED window, not sliding: the window opens on the first request that creates
// the key and closes on schedule, whatever happens in between. The expiry is set
// ONCE, by the request that created the counter — never on the requests that are
// already being refused. A limiter that re-expires on every request cannot ever
// let a polling client out: each 429 pushes the deadline another full window
// into the future, so the client that retries most often is the one that stays
// banned longest, and the Retry-After it was handed is the advice that keeps it
// there.

import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/index.js';
import { AuthContract } from '../contracts/v1/auth.contract.js';

const GLOBAL_MAX = config.rateLimit.max;       // default: 100
const GLOBAL_WINDOW_MS = config.rateLimit.windowMs; // default: 60000

// Routes that bypass global rate limiting entirely (internal or health)
const BYPASSED_PREFIXES = ['/health'];

function parseTimeWindow(tw: string): number {
  const m = /^(\d+)(s|m|h)$/.exec(tw);
  if (!m) return Math.ceil(GLOBAL_WINDOW_MS / 1000);
  const n = parseInt(m[1]!, 10);
  const multipliers: Record<string, number> = { s: 1, m: 60, h: 3600 };
  return n * (multipliers[m[2]!] ?? 1);
}

// Build a path → { max, windowSecs } lookup from AuthContract at module init.
// Routes not present in this map fall back to the global limit.
const PER_PATH_LIMITS = new Map<string, { max: number; windowSecs: number }>();
for (const entry of Object.values(AuthContract)) {
  if ('rateLimit' in entry && entry.rateLimit) {
    PER_PATH_LIMITS.set(entry.path, {
      max: entry.rateLimit.max,
      windowSecs: parseTimeWindow(entry.rateLimit.timeWindow),
    });
  }
}

async function rateLimitPlugin(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('onRequest', async (request, reply) => {
    // Skip health probes to avoid cluttering Redis with probe traffic
    if (BYPASSED_PREFIXES.some((p) => request.url.startsWith(p))) return;

    // Lab test token bypasses rate limiting entirely so the lab UI is never
    // throttled during test runs.

    // Key on the IP Fastify resolves via its trustProxy chain.
    // Do NOT read X-Forwarded-For directly — that lets any client spoof their
    // source IP and rotate past the per-IP cap. Fastify strips the correct
    // number of proxy hops (configured via server.proxyHops / TRUST_PROXY_HOPS)
    // and exposes the real client address through request.ip.
    const ip = request.ip ?? 'unknown';

    // Strip query string before looking up per-route limit
    const path = request.url.split('?')[0]!;
    const perRoute = PER_PATH_LIMITS.get(path);

    const max = perRoute?.max ?? GLOBAL_MAX;
    const windowSecs = perRoute?.windowSecs ?? Math.ceil(GLOBAL_WINDOW_MS / 1000);
    // Auth endpoints use isolated counters so they don't share budget with other
    // routes. This key shape is a SHARED CONTRACT: the Go auth service reads and
    // writes the same `rl:<ip>:<path>` keys against the same Redis. Do not
    // change the format without changing it there too.
    const key = perRoute ? `rl:${ip}:${path}` : `rl:${ip}`;

    // One round trip for both the count and the time left on the window.
    // INCR is what makes this safe under concurrency: exactly one racing request
    // can be handed a count of 1, so exactly one of them opens the window.
    const pipe = fastify.redis.pipeline();
    pipe.incr(key);
    pipe.pttl(key);
    const results = await pipe.exec();

    // Each result is [err, value]; incr is index 0, pttl index 1.
    const incrResult = results?.[0];
    const count = incrResult && !incrResult[0] ? (incrResult[1] as number) : 1;
    const pttlResult = results?.[1];
    let ttlMs = pttlResult && !pttlResult[0] ? (pttlResult[1] as number) : -1;

    // Set the expiry ONLY when this request opened the window. The `ttlMs < 0`
    // arm is not redundant: PTTL answers -1 for a key that exists without a TTL,
    // which is what a crash between the INCR and the EXPIRE below leaves behind,
    // and without this that counter would never expire and the client would be
    // banned permanently.
    if (count === 1 || ttlMs < 0) {
      await fastify.redis.expire(key, windowSecs);
      ttlMs = windowSecs * 1000;
    }

    const remaining = Math.max(0, max - count);
    // Seconds left on THIS window, rounded up, floored at 1 so a client that
    // asks in the last few hundred ms is never told to retry in 0 seconds.
    const retryAfterSecs = Math.max(1, Math.ceil(ttlMs / 1000));

    void reply.header('X-RateLimit-Limit', String(max));
    void reply.header('X-RateLimit-Remaining', String(remaining));

    if (count > max) {
      // Measured, not guessed. A constant here is a promise about a deadline the
      // limiter is not consulting, and it was wrong in both directions: it told a
      // client to come back in 60 s when the window had 3 s left, and it kept
      // saying 60 s at every subsequent poll while the real deadline never moved.
      void reply.header('Retry-After', String(retryAfterSecs));
      return reply.status(429).send({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests — please slow down',
        },
      });
    }
  });

  fastify.log.info(
    { max: GLOBAL_MAX, windowMs: GLOBAL_WINDOW_MS, perPathRoutes: PER_PATH_LIMITS.size },
    'Rate limiting configured (Redis-backed)',
  );
}

export default fp(rateLimitPlugin, {
  name: 'rate-limit',
  dependencies: ['redis'],
});
