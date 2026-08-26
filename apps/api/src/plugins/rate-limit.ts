// Rate limiting plugin — layered defense (practice #68)
// Global sliding-window counter backed by Redis so it works across multiple pods.
// Auth endpoints use per-path counters sourced directly from AuthContract metadata,
// with a 120 s Retry-After to deter password-spraying.

import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/index.js';
import { AuthContract } from '../contracts/v1/auth.contract.js';

const GLOBAL_MAX = config.rateLimit.max;       // default: 100
const GLOBAL_WINDOW_MS = config.rateLimit.windowMs; // default: 60000

// Routes that bypass global rate limiting entirely (internal or health)
const BYPASSED_PREFIXES = ['/health'];

// Retry-After for auth endpoint 429s — intentionally longer than the 1 m window
// to discourage immediate retry against password-touching endpoints.
const AUTH_RETRY_AFTER_SECS = 120;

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
    if (process.env.TEST_MODE === 'true' && request.headers['x-lab-token']) return;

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
    // Auth endpoints use isolated counters so they don't share budget with other routes
    const key = perRoute ? `rl:${ip}:${path}` : `rl:${ip}`;

    // Atomic increment + set expiry in a single Redis pipeline
    const pipe = fastify.redis.pipeline();
    pipe.incr(key);
    pipe.expire(key, windowSecs);
    const results = await pipe.exec();

    // incr result is at index 0; value is [err, count]
    const incrResult = results?.[0];
    const count = incrResult && !incrResult[0] ? (incrResult[1] as number) : 1;
    const remaining = Math.max(0, max - count);

    void reply.header('X-RateLimit-Limit', String(max));
    void reply.header('X-RateLimit-Remaining', String(remaining));

    if (count > max) {
      const retryAfter = perRoute ? AUTH_RETRY_AFTER_SECS : windowSecs;
      void reply.header('Retry-After', String(retryAfter));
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
