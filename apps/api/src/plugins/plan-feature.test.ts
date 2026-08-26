// `fastify.requirePlanFeature` — the guard itself, over a fake plans database.
//
// Spec §2.6: permissions server-side on every write, "not just hidden buttons".
// These tests are the proof that a `free` account calling a gated URL directly is
// rejected by the API, not merely by the absence of a button.

import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { AppError, createUserId } from '@vessel/shared';

import planFeaturePlugin, { PLAN_FEATURE_REQUIRED } from './plan-feature.js';

interface FakeRow {
  [column: string]: unknown;
}

/**
 * A pg pool that answers the two queries BillingRepository makes: the caller's
 * subscription and the plan it points at.
 */
function fakeDb(planCode: 'free' | 'pro' | 'business' | null): Pool {
  const plans: Record<string, FakeRow> = {
    free: { id: 'p-free', code: 'free', name: 'Free', has_admin_panel: false, has_advanced_admin_panel: false, has_rbac: false, has_advanced_analytics: false, supports_mobile: false, supports_private_projects: false, supports_payg: false },
    pro: { id: 'p-pro', code: 'pro', name: 'Pro', has_admin_panel: true, has_advanced_admin_panel: false, has_rbac: false, has_advanced_analytics: false, supports_mobile: true, supports_private_projects: true, supports_payg: true },
    business: { id: 'p-biz', code: 'business', name: 'Business', has_admin_panel: true, has_advanced_admin_panel: true, has_rbac: true, has_advanced_analytics: true, supports_mobile: true, supports_private_projects: true, supports_payg: true },
  };
  return {
    query: (text: string): Promise<{ rows: FakeRow[] }> => {
      if (/FROM subscriptions/.test(text)) {
        return Promise.resolve({
          rows: planCode ? [{ id: 's1', plan_id: plans[planCode]?.id }] : [],
        });
      }
      if (/FROM plans/.test(text)) {
        // No subscription ⇒ the repository looks the free plan up by code.
        const row = planCode ? plans[planCode] : plans.free;
        return Promise.resolve({ rows: row ? [row] : [] });
      }
      throw new Error(`unexpected query: ${text}`);
    },
  } as unknown as Pool;
}

/** Redis is optional to the resolver; an always-miss cache keeps tests isolated. */
function fakeRedis(): Redis {
  return {
    get: () => Promise.resolve(null),
    set: () => Promise.resolve('OK'),
    del: () => Promise.resolve(1),
  } as unknown as Redis;
}

async function buildApp(
  planCode: 'free' | 'pro' | 'business' | null,
  opts: { authenticated?: boolean } = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  // The plugin declares 'database' and 'redis' as dependencies; satisfy them with
  // the decorations the real plugins provide, under the same names.
  await app.register(
    fp(
      async (instance) => {
        instance.decorate('db', fakeDb(planCode));
      },
      { name: 'database' },
    ),
  );
  await app.register(
    fp(
      async (instance) => {
        instance.decorate('redis', fakeRedis());
      },
      { name: 'redis' },
    ),
  );
  app.addHook('onRequest', async (request) => {
    if (opts.authenticated !== false) {
      request.userId = createUserId('11111111-1111-4111-8111-111111111111');
    }
  });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ code: err.code, message: err.message });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    return reply
      .status(status)
      .send({ code: (err as { code?: string }).code ?? 'ERROR', message: err.message });
  });
  await app.register(planFeaturePlugin);
  app.get('/gated', { preHandler: [app.requirePlanFeature('has_admin_panel')] }, async () => ({
    ok: true,
  }));
  app.get('/business-only', { preHandler: [app.requirePlanFeature('has_rbac')] }, async () => ({
    ok: true,
  }));
  await app.ready();
  return app;
}

describe('requirePlanFeature', () => {
  it('allows a pro account through a has_admin_panel gate', async () => {
    const app = await buildApp('pro');
    const res = await app.inject({ method: 'GET', url: '/gated' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('allows a business account through both gates', async () => {
    const app = await buildApp('business');
    expect((await app.inject({ method: 'GET', url: '/gated' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/business-only' })).statusCode).toBe(200);
    await app.close();
  });

  it('rejects a free account with 403 PLAN_FEATURE_REQUIRED', async () => {
    const app = await buildApp('free');
    const res = await app.inject({ method: 'GET', url: '/gated' });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe(PLAN_FEATURE_REQUIRED);
    await app.close();
  });

  it('rejects a pro account on a business-only feature', async () => {
    const app = await buildApp('pro');
    const res = await app.inject({ method: 'GET', url: '/business-only' });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('treats a user with no subscription as free', async () => {
    const app = await buildApp(null);
    expect((await app.inject({ method: 'GET', url: '/gated' })).statusCode).toBe(403);
    await app.close();
  });

  it('401s rather than 403s when the request carries no identity', async () => {
    const app = await buildApp('pro', { authenticated: false });
    const res = await app.inject({ method: 'GET', url: '/gated' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('exposes the resolver for handlers that need the tier itself', async () => {
    const app = await buildApp('business');
    const plan = await app.planFeatures.forUser('11111111-1111-4111-8111-111111111111');
    expect(plan.tier).toBe('business');
    expect(plan.features.has_advanced_admin_panel).toBe(true);
    await app.close();
  });
});
