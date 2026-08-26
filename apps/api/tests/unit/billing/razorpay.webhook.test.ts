// Tests for the Razorpay webhook route — covers signature verification,
// idempotency key building, and HTTP response codes.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import type { Pool } from 'pg';

// NOTE: vi.mock factories are hoisted before any const declarations, so
// top-level variable references inside factories fail. Use literals here.
vi.mock('../../../src/config/index.js', () => ({
  config: {
    billing: {
      razorpay: { webhookSecret: 'test_webhook_secret_abc123' },
    },
  },
}));

const mockProcessBillingEvent = vi.fn().mockResolvedValue(undefined);

vi.mock('../../../src/services/billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => ({
    processBillingEvent: mockProcessBillingEvent,
  })),
}));

import { razorpayWebhookRoutes } from '../../../src/services/billing/routes/webhooks/razorpay.webhook.routes.js';

const WEBHOOK_SECRET = 'test_webhook_secret_abc123';

function makeValidSignature(body: string): string {
  return crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
}

async function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('db', {} as Pool);
  await app.register(razorpayWebhookRoutes, { prefix: '/webhooks/razorpay' });
  await app.ready();
  return app;
}

describe('POST /webhooks/razorpay', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    mockProcessBillingEvent.mockResolvedValue(undefined);
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it('returns 401 when X-Razorpay-Signature header is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/razorpay/',
      headers: { 'content-type': 'application/json' },
      payload: '{"event":"payment.captured","payload":{}}',
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 when signature is invalid', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/razorpay/',
      headers: { 'x-razorpay-signature': 'deadbeef', 'content-type': 'application/json' },
      payload: '{"event":"payment.captured","payload":{}}',
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 200 when signature is valid', async () => {
    const body = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_1', notes: { topup_id: 'topup_1' } } } },
    });
    const sig = makeValidSignature(body);
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/razorpay/',
      headers: { 'x-razorpay-signature': sig, 'content-type': 'application/json' },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });
  });

  it('returns 500 when processBillingEvent throws so Razorpay retries', async () => {
    mockProcessBillingEvent.mockRejectedValueOnce(new Error('db down'));
    const body = JSON.stringify({ event: 'subscription.activated', payload: {} });
    const sig = makeValidSignature(body);
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/razorpay/',
      headers: { 'x-razorpay-signature': sig, 'content-type': 'application/json' },
      payload: body,
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
  });

  it('does not throw on malformed signature — returns 401', async () => {
    for (const badSig of ['', 'x', 'zz'.repeat(32)]) {
      const res = await app.inject({
        method: 'POST',
        url: '/webhooks/razorpay/',
        headers: { 'x-razorpay-signature': badSig, 'content-type': 'application/json' },
        payload: '{"event":"payment.captured","payload":{}}',
      });
      expect(res.statusCode).toBe(401);
    }
  });

  it('calls processBillingEvent with provider razorpay on valid request', async () => {
    const body = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_abc' } } },
    });
    const sig = makeValidSignature(body);
    await app.inject({
      method: 'POST',
      url: '/webhooks/razorpay/',
      headers: { 'x-razorpay-signature': sig, 'content-type': 'application/json' },
      payload: body,
    });
    expect(mockProcessBillingEvent).toHaveBeenCalledOnce();
    const call = mockProcessBillingEvent.mock.calls[0]![0] as { provider: string; eventType: string; providerEventId: string };
    expect(call.provider).toBe('razorpay');
    expect(call.eventType).toBe('payment.captured');
    // Idempotency key is eventType:paymentId
    expect(call.providerEventId).toBe('payment.captured:pay_abc');
  });
});
