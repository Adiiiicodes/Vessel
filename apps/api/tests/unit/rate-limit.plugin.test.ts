// Unit tests for the rate-limit plugin.
//
// Key security assertion: the plugin must use request.ip (resolved by
// Fastify's trustProxy chain) rather than reading X-Forwarded-For directly.
// Direct XFF parsing lets an attacker rotate headers to bypass per-IP limits.
//
// Second assertion, and the reason the Redis mock below is a small real Redis
// rather than a counter: the window is FIXED. It opens on the request that
// creates the key and closes on schedule. A client that keeps polling while it
// is being refused must NOT be able to push its own deadline forward, and the
// Retry-After it is handed must be the time actually left on that deadline.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Redis } from 'ioredis';

// ── Module mock — override config before the plugin reads it ──────────────────

vi.mock('../../src/config/index.js', () => ({
  config: {
    rateLimit: {
      max: 3,        // low cap so 429 tests don't need many requests
      windowMs: 60000,
    },
  },
}));

// ── Import plugin AFTER mocking config ────────────────────────────────────────

// eslint-disable-next-line import/first
import rateLimitPlugin from '../../src/plugins/rate-limit.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** A miniature Redis: counters, per-key expiry, and a clock the test drives.
 *
 *  It has to model TTL rather than just count, because the bug this suite pins
 *  down is invisible to a pure counter — the old plugin called EXPIRE on every
 *  request and a counter mock has nowhere to record that the deadline moved.
 *  `clock.now` is virtual: nothing here waits on real time.
 */
function makeRedisMock() {
  const counters = new Map<string, number>();
  const expiresAt = new Map<string, number>();
  const incrKeys: string[] = [];
  const clock = { now: 0 };

  /** Drop a key whose TTL has passed — what Redis does lazily on access. */
  function sweep(key: string): void {
    const deadline = expiresAt.get(key);
    if (deadline !== undefined && clock.now >= deadline) {
      counters.delete(key);
      expiresAt.delete(key);
    }
  }

  // Spies live outside the per-call pipeline objects so assertions can span
  // every request a test makes, not just the last one.
  const incr = vi.fn();
  const pttl = vi.fn();

  function makePipeline() {
    const queued: Array<() => number> = [];
    const pipeline = {
      incr: (key: string) => {
        incr(key);
        incrKeys.push(key);
        queued.push(() => {
          sweep(key);
          const next = (counters.get(key) ?? 0) + 1;
          counters.set(key, next);
          return next;
        });
        return pipeline;
      },
      pttl: (key: string) => {
        pttl(key);
        queued.push(() => {
          if (!counters.has(key)) return -2;          // no such key
          const deadline = expiresAt.get(key);
          if (deadline === undefined) return -1;      // exists, no TTL
          return Math.max(0, deadline - clock.now);
        });
        return pipeline;
      },
      exec: vi.fn(async () => queued.map((op) => [null, op()] as [null, number])),
    };
    return pipeline;
  }

  const expire = vi.fn((key: string, secs: number) => {
    expiresAt.set(key, clock.now + secs * 1000);
    return 1;
  });

  const redis = {
    pipeline: vi.fn(() => makePipeline()),
    expire,
  } as unknown as Redis;

  return { redis, pipeline: { incr, pttl }, expire, incrKeys, counters, expiresAt, clock };
}

async function buildApp(opts: {
  trustProxy?: number | boolean;
} = {}): Promise<{ app: FastifyInstance; redis: ReturnType<typeof makeRedisMock> }> {
  const redisMock = makeRedisMock();

  const app = Fastify({
    logger: false,
    trustProxy: opts.trustProxy ?? 0,  // default: trust no proxy → request.ip = socket IP
  });

  // Register a named 'redis' plugin to satisfy the rate-limit dependency declaration
  await app.register(fp(async (fastify) => {
    fastify.decorate('redis', redisMock.redis);
  }, { name: 'redis' }));

  // Register plugin under test
  await app.register(rateLimitPlugin);

  // Simple test route
  app.get('/test', async () => ({ ok: true }));
  app.get('/health', async () => ({ ok: true }));

  await app.ready();
  return { app, redis: redisMock };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('rate-limit plugin — IP resolution', () => {
  let app: FastifyInstance;
  let redisMock: ReturnType<typeof makeRedisMock>;

  afterEach(async () => {
    await app?.close();
    vi.clearAllMocks();
  });

  it('uses request.ip as the rate-limit key, not raw X-Forwarded-For', async () => {
    // trustProxy: 0 — Fastify does NOT trust any XFF header.
    // request.ip resolves to the raw socket IP (127.0.0.1 for inject).
    // The old code read XFF directly, so it would key on 'spoofed-ip' instead.
    ({ app, redis: redisMock } = await buildApp({ trustProxy: 0 }));

    await app.inject({
      method: 'GET',
      url: '/test',
      headers: { 'x-forwarded-for': 'spoofed-ip' },
    });

    // The key must NOT contain the spoofed header value
    expect(redisMock.incrKeys.some((k) => k.includes('spoofed-ip'))).toBe(false);
    // The key MUST be based on the real socket IP resolved by request.ip
    expect(redisMock.incrKeys[0]).toBe('rl:127.0.0.1');
  });

  it('does not take the first comma-separated XFF value as the key', async () => {
    ({ app, redis: redisMock } = await buildApp({ trustProxy: 0 }));

    await app.inject({
      method: 'GET',
      url: '/test',
      headers: { 'x-forwarded-for': 'evil-ip, real-ip, proxy-ip' },
    });

    expect(redisMock.incrKeys[0]).not.toBe('rl:evil-ip');
    expect(redisMock.incrKeys[0]).toBe('rl:127.0.0.1');
  });
});

describe('rate-limit plugin — counter behaviour', () => {
  let app: FastifyInstance;
  let redisMock: ReturnType<typeof makeRedisMock>;

  beforeEach(async () => {
    ({ app, redis: redisMock } = await buildApp());
  });

  afterEach(async () => {
    await app?.close();
    vi.clearAllMocks();
  });

  it('increments the Redis counter keyed on rl:<ip> for each request', async () => {
    await app.inject({ method: 'GET', url: '/test' });

    expect(redisMock.pipeline.incr).toHaveBeenCalledWith('rl:127.0.0.1');
    // The window is opened by the request that created the key — one EXPIRE,
    // issued outside the pipeline because it is conditional on the INCR result.
    expect(redisMock.expire).toHaveBeenCalledWith('rl:127.0.0.1', 60);
  });

  it('sets X-RateLimit-Limit and X-RateLimit-Remaining headers', async () => {
    const res = await app.inject({ method: 'GET', url: '/test' });

    expect(res.headers['x-ratelimit-limit']).toBe('3');
    expect(res.headers['x-ratelimit-remaining']).toBeDefined();
  });

  it('allows requests up to the cap', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ method: 'GET', url: '/test' });
      expect(res.statusCode).toBe(200);
    }
  });

  it('returns 429 when the cap is exceeded', async () => {
    // Exhaust the cap (max=3) then send one more
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: 'GET', url: '/test' });
    }
    const res = await app.inject({ method: 'GET', url: '/test' });

    expect(res.statusCode).toBe(429);
    const body = JSON.parse(res.body) as { error: { code: string } };
    expect(body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('includes Retry-After header in 429 response', async () => {
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: 'GET', url: '/test' });
    }
    const res = await app.inject({ method: 'GET', url: '/test' });

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('sets the expiry once per window, not once per request', async () => {
    for (let i = 0; i < 10; i++) {
      await app.inject({ method: 'GET', url: '/test' });
    }

    // Ten requests, one window: nine of them found a live TTL and left it alone.
    expect(redisMock.expire).toHaveBeenCalledTimes(1);
  });

  it('re-arms a counter that somehow exists without a TTL', async () => {
    // A crash between the INCR and the EXPIRE leaves a key with no expiry, and a
    // key with no expiry is a permanent ban. The next request must repair it.
    redisMock.counters.set('rl:127.0.0.1', 7);

    await app.inject({ method: 'GET', url: '/test' });

    expect(redisMock.expire).toHaveBeenCalledWith('rl:127.0.0.1', 60);
    expect(redisMock.expiresAt.get('rl:127.0.0.1')).toBe(60000);
  });
});

describe('rate-limit plugin — bypass paths', () => {
  let app: FastifyInstance;
  let redisMock: ReturnType<typeof makeRedisMock>;

  beforeEach(async () => {
    ({ app, redis: redisMock } = await buildApp());
  });

  afterEach(async () => {
    await app?.close();
    vi.clearAllMocks();
  });

  it('does not touch Redis for /health requests', async () => {
    await app.inject({ method: 'GET', url: '/health' });

    expect(redisMock.redis.pipeline).not.toHaveBeenCalled();
  });

  it('still rate-limits non-health routes', async () => {
    await app.inject({ method: 'GET', url: '/test' });

    expect(redisMock.redis.pipeline).toHaveBeenCalledOnce();
  });
});

// ── Per-route auth override tests ─────────────────────────────────────────────
// AuthContract declares per-route limits that must be enforced:
//   /auth/register  → max 5  (stricter than global mock max of 3)
//   /auth/login     → max 10
//   /auth/refresh   → max 30
//   /auth/google    → max 10
// Per-route limits use isolated Redis keys (rl:<ip>:<path>) so they don't
// share counters with the global bucket. That key shape is shared with the Go
// auth service, which reads the same keys out of the same Redis.

async function buildAuthTestApp(): Promise<{ app: FastifyInstance; redis: ReturnType<typeof makeRedisMock> }> {
  const redisMock = makeRedisMock();

  const app = Fastify({ logger: false, trustProxy: 0 });

  await app.register(fp(async (fastify) => {
    fastify.decorate('redis', redisMock.redis);
  }, { name: 'redis' }));

  await app.register(rateLimitPlugin);

  // Routes at the exact paths AuthContract defines — no extra config needed;
  // the plugin reads the contract metadata directly.
  app.post('/auth/register', async () => ({ ok: true }));
  app.post('/auth/login', async () => ({ ok: true }));
  app.post('/auth/refresh', async () => ({ ok: true }));
  app.post('/auth/google', async () => ({ ok: true }));
  app.get('/test', async () => ({ ok: true }));

  await app.ready();
  return { app, redis: redisMock };
}

describe('rate-limit plugin — per-route auth limits', () => {
  let app: FastifyInstance;
  let redisMock: ReturnType<typeof makeRedisMock>;

  beforeEach(async () => {
    ({ app, redis: redisMock } = await buildAuthTestApp());
  });

  afterEach(async () => {
    await app?.close();
    vi.clearAllMocks();
  });

  it('allows /auth/register up to its contract limit of 5 (above the global mock max of 3)', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({ method: 'POST', url: '/auth/register' });
      expect(res.statusCode).toBe(200);
    }
  });

  it('returns 429 on the 6th request to /auth/register', async () => {
    for (let i = 0; i < 5; i++) {
      await app.inject({ method: 'POST', url: '/auth/register' });
    }
    const res = await app.inject({ method: 'POST', url: '/auth/register' });

    expect(res.statusCode).toBe(429);
    const body = JSON.parse(res.body) as { error: { code: string } };
    expect(body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('sets Retry-After from the window actually left on an auth 429', async () => {
    // This used to be a flat 120 — deliberately longer than the 1 m window, to
    // deter password-spraying. It cannot stay: the number has to be the deadline
    // the limiter will honour, and this route's window is 60 s. Refusing for
    // longer is a job for the auth service's own lockout, not for a header that
    // describes when this counter resets.
    for (let i = 0; i < 5; i++) {
      await app.inject({ method: 'POST', url: '/auth/register' });
    }
    const res = await app.inject({ method: 'POST', url: '/auth/register' });

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('60');
  });

  it('counts Retry-After down as the window drains', async () => {
    for (let i = 0; i < 6; i++) {
      await app.inject({ method: 'POST', url: '/auth/register' });
    }

    redisMock.clock.now += 45_000;
    const late = await app.inject({ method: 'POST', url: '/auth/register' });

    expect(late.statusCode).toBe(429);
    expect(late.headers['retry-after']).toBe('15');
  });

  it('reflects the per-route max in X-RateLimit-Limit (5 for /auth/register)', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/register' });

    expect(res.headers['x-ratelimit-limit']).toBe('5');
  });

  it('uses a path-scoped Redis key for auth routes', async () => {
    await app.inject({ method: 'POST', url: '/auth/login' });

    expect(redisMock.incrKeys.some((k) => k.includes('/auth/login'))).toBe(true);
  });

  it('non-auth /test route still 429s at global mock max (3)', async () => {
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: 'GET', url: '/test' });
    }
    const res = await app.inject({ method: 'GET', url: '/test' });

    expect(res.statusCode).toBe(429);
  });

  it('global Retry-After remains at window seconds (60) for non-auth routes', async () => {
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: 'GET', url: '/test' });
    }
    const res = await app.inject({ method: 'GET', url: '/test' });

    expect(res.headers['retry-after']).toBe('60');
  });

  it('auth and global counters are isolated — exhausting /test does not block /auth/login', async () => {
    // Drive /test to its limit (global max = 3), then verify auth route still accepts requests
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: 'GET', url: '/test' });
    }
    const blocked = await app.inject({ method: 'GET', url: '/test' });
    expect(blocked.statusCode).toBe(429);

    const authRes = await app.inject({ method: 'POST', url: '/auth/login' });
    expect(authRes.statusCode).toBe(200);
  });
});

// ── The ban a client could refresh by knocking ────────────────────────────────
// The regression these tests exist for: EXPIRE ran on every request, including
// the ones answered 429, so each retry reset the window to a full 60 s. A client
// obeying its own Retry-After never got out, and the log for T093 records ~20
// minutes spent looking for the fault everywhere except the limiter.

describe('rate-limit plugin — a client cannot refresh its own ban', () => {
  const LOGIN = { method: 'POST' as const, url: '/auth/login' };
  const KEY = 'rl:127.0.0.1:/auth/login';

  let app: FastifyInstance;
  let redisMock: ReturnType<typeof makeRedisMock>;

  beforeEach(async () => {
    ({ app, redis: redisMock } = await buildAuthTestApp());
  });

  afterEach(async () => {
    await app?.close();
    vi.clearAllMocks();
  });

  it('11 rapid requests: the 11th is 429 with Retry-After no longer than the window', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await app.inject(LOGIN);
      expect(res.statusCode).toBe(200);
    }
    const eleventh = await app.inject(LOGIN);

    expect(eleventh.statusCode).toBe(429);
    const retryAfter = Number(eleventh.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  it('20 further requests during the ban do not move the deadline', async () => {
    for (let i = 0; i < 11; i++) await app.inject(LOGIN);

    const deadline = redisMock.expiresAt.get(KEY);
    expect(deadline).toBe(60_000);

    // Poll once a second for 20 s, the way a client following a stale
    // Retry-After would. Every one of these is refused, and not one of them may
    // touch the expiry.
    for (let i = 0; i < 20; i++) {
      redisMock.clock.now += 1_000;
      const res = await app.inject(LOGIN);
      expect(res.statusCode).toBe(429);
    }

    expect(redisMock.expiresAt.get(KEY)).toBe(deadline);
    expect(redisMock.expire).toHaveBeenCalledTimes(1);

    // …and the advice shrank with the real deadline instead of restating 60.
    const last = await app.inject(LOGIN);
    expect(last.headers['retry-after']).toBe('40');
  });

  it('the counter resets once the original window ends, however hard it was hit', async () => {
    for (let i = 0; i < 11; i++) await app.inject(LOGIN);
    for (let i = 0; i < 20; i++) {
      redisMock.clock.now += 1_000;
      await app.inject(LOGIN);
    }

    // One millisecond before the ORIGINAL deadline: still refused.
    redisMock.clock.now = 59_999;
    expect((await app.inject(LOGIN)).statusCode).toBe(429);

    // At the deadline the key is gone and the client is served again.
    redisMock.clock.now = 60_000;
    const released = await app.inject(LOGIN);

    expect(released.statusCode).toBe(200);
    expect(released.headers['x-ratelimit-remaining']).toBe('9');
    expect(redisMock.expire).toHaveBeenCalledTimes(2);   // one per window, no more
  });
});
