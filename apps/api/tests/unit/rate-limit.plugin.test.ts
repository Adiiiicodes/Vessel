// Unit tests for the rate-limit plugin.
//
// Key security assertion: the plugin must use request.ip (resolved by
// Fastify's trustProxy chain) rather than reading X-Forwarded-For directly.
// Direct XFF parsing lets an attacker rotate headers to bypass per-IP limits.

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

/** Build a counter-backed Redis pipeline mock.
 *  Each call to incr(key) increments an in-memory counter for that key. */
function makeRedisMock() {
  const counters: Record<string, number> = {};
  const incrKeys: string[] = [];

  const pipeline = {
    incr: vi.fn((key: string) => {
      counters[key] = (counters[key] ?? 0) + 1;
      incrKeys.push(key);
      return pipeline;
    }),
    expire: vi.fn(() => pipeline),
    exec: vi.fn(async () => [[null, counters[incrKeys[incrKeys.length - 1]!] ?? 1]]),
  };

  const redis = {
    pipeline: vi.fn(() => pipeline),
  } as unknown as Redis;

  return { redis, pipeline, incrKeys, counters };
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
    expect(redisMock.pipeline.expire).toHaveBeenCalledWith('rl:127.0.0.1', 60);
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
// share counters with the global bucket, and return Retry-After: 120 s.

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

  it('sets Retry-After to 120 s on auth route 429 responses', async () => {
    for (let i = 0; i < 5; i++) {
      await app.inject({ method: 'POST', url: '/auth/register' });
    }
    const res = await app.inject({ method: 'POST', url: '/auth/register' });

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('120');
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
