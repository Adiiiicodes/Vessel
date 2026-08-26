// HTTP-level tests for the Dodo-related additions to billing.routes.ts:
//   GET /billing/portal                              (plan §7.11)
//   GET /billing/subscription/plan-change/preview     (plan §7.7)
//
// `billingSvc.getCustomerPortalUrl` / `previewPlanChange` are owned by the
// parallel billing.service.ts change and are mocked here — these tests pin
// the HTTP contract (route, auth requirement, response shape, error mapping),
// not the service's own Dodo-calling logic.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify';
import { AppError, createUserId } from '@vessel/shared';
import type { Pool } from 'pg';

const USER_ID = '11111111-1111-4111-8111-111111111111';

const mockGetCustomerPortalUrl = vi.fn();
const mockPreviewPlanChange = vi.fn();

vi.mock('../../../src/services/billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => ({
    getCustomerPortalUrl: mockGetCustomerPortalUrl,
    previewPlanChange: mockPreviewPlanChange,
  })),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

import { billingRoutes } from '../../../src/services/billing/routes/billing.routes.js';

/** Mirrors production's AppError -> JSON mapping (src/plugins/error-handler.ts). */
function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({
        error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
      });
    }
    const withStatus = err as { statusCode?: number; code?: string };
    return reply
      .status(withStatus.statusCode ?? 500)
      .send({ error: { code: withStatus.code ?? 'INTERNAL_ERROR', message: err.message } });
  });
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  installErrorHandler(app);
  app.decorate('db', {} as Pool);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.userId = createUserId(USER_ID);
  });
  await app.register(billingRoutes, { prefix: '/billing' });
  await app.ready();
  return app;
}

describe('GET /billing/portal', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it('returns the portal URL for a user with a Dodo customer', async () => {
    mockGetCustomerPortalUrl.mockResolvedValueOnce({ url: 'https://test.dodopayments.com/portal/session_abc' });

    const res = await app.inject({ method: 'GET', url: '/billing/portal' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ url: 'https://test.dodopayments.com/portal/session_abc' });
    expect(mockGetCustomerPortalUrl).toHaveBeenCalledWith(USER_ID);
  });

  it('maps NO_DODO_CUSTOMER to 404', async () => {
    mockGetCustomerPortalUrl.mockRejectedValueOnce(
      new AppError('No Dodo customer on file for this user', { code: 'NO_DODO_CUSTOMER', statusCode: 404 }),
    );

    const res = await app.inject({ method: 'GET', url: '/billing/portal' });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: { code: 'NO_DODO_CUSTOMER', message: 'No Dodo customer on file for this user' },
    });
  });

  it('requires authentication', async () => {
    const unauthApp = Fastify({ logger: false });
    installErrorHandler(unauthApp);
    unauthApp.decorate('db', {} as Pool);
    unauthApp.decorate('authenticate', async (_request: FastifyRequest, reply: FastifyReply) => {
      return reply.status(401).send({ error: { code: 'UNAUTHENTICATED', message: 'auth required' } });
    });
    await unauthApp.register(billingRoutes, { prefix: '/billing' });
    await unauthApp.ready();

    const res = await unauthApp.inject({ method: 'GET', url: '/billing/portal' });
    expect(res.statusCode).toBe(401);
    expect(mockGetCustomerPortalUrl).not.toHaveBeenCalled();

    await unauthApp.close();
  });
});

describe('GET /billing/subscription/plan-change/preview', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it('returns the proration preview for a valid plan_code + billing_period', async () => {
    mockPreviewPlanChange.mockResolvedValueOnce({
      plan_code: 'business',
      billing_period: 'monthly',
      proration_mode: 'difference_immediately',
      amount_due_cents: 1900,
      currency: 'USD',
    });

    const res = await app.inject({
      method: 'GET',
      url: '/billing/subscription/plan-change/preview?plan_code=business&billing_period=monthly',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      plan_code: 'business',
      billing_period: 'monthly',
      proration_mode: 'difference_immediately',
      amount_due_cents: 1900,
      currency: 'USD',
    });
    expect(mockPreviewPlanChange).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ plan_code: 'business', billing_period: 'monthly' }),
    );
  });

  it('passes the optional credits querystring through as a number', async () => {
    mockPreviewPlanChange.mockResolvedValueOnce({});

    await app.inject({
      method: 'GET',
      url: '/billing/subscription/plan-change/preview?plan_code=pro&billing_period=annual&credits=400',
    });

    expect(mockPreviewPlanChange).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ plan_code: 'pro', billing_period: 'annual', credits: 400 }),
    );
  });

  it('tolerates a response that omits every optional field (CAREFUL note — no 500 on partial shapes)', async () => {
    mockPreviewPlanChange.mockResolvedValueOnce({});

    const res = await app.inject({
      method: 'GET',
      url: '/billing/subscription/plan-change/preview?plan_code=pro&billing_period=monthly',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({});
  });

  it('400s when billing_period is missing', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/billing/subscription/plan-change/preview?plan_code=pro',
    });
    expect(res.statusCode).toBe(400);
    expect(mockPreviewPlanChange).not.toHaveBeenCalled();
  });

  it('400s when plan_code is missing', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/billing/subscription/plan-change/preview?billing_period=monthly',
    });
    expect(res.statusCode).toBe(400);
  });

  it('400s when billing_period is not monthly/annual', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/billing/subscription/plan-change/preview?plan_code=pro&billing_period=weekly',
    });
    expect(res.statusCode).toBe(400);
  });

  it('requires authentication', async () => {
    const unauthApp = Fastify({ logger: false });
    installErrorHandler(unauthApp);
    unauthApp.decorate('db', {} as Pool);
    unauthApp.decorate('authenticate', async (_request: FastifyRequest, reply: FastifyReply) => {
      return reply.status(401).send({ error: { code: 'UNAUTHENTICATED', message: 'auth required' } });
    });
    await unauthApp.register(billingRoutes, { prefix: '/billing' });
    await unauthApp.ready();

    const res = await unauthApp.inject({
      method: 'GET',
      url: '/billing/subscription/plan-change/preview?plan_code=pro&billing_period=monthly',
    });
    expect(res.statusCode).toBe(401);
    expect(mockPreviewPlanChange).not.toHaveBeenCalled();

    await unauthApp.close();
  });
});
