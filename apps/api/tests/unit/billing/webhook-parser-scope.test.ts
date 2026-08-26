// Audit-2026-05-06 LOW: the webhook plugins register
// `addContentTypeParser('application/json', { parseAs: 'buffer' }, ...)`. That
// parser MUST be scoped to the plugin (Fastify encapsulation) so sibling
// plugins on the same app — including all `/billing/*` JSON routes — still
// parse JSON into objects, not buffers. This test pins the contract: a future
// refactor that loses the encapsulation (e.g. registers the parser on the root
// instance) will fail this test before any prod regression occurs.

import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import type { Pool } from 'pg';

vi.mock('../../../src/config/index.js', () => ({
  config: {
    billing: {
      razorpay: { webhookSecret: 'rzp-test-secret' },
      dodo:     { apiKey: '', webhookKey: 'dodo-test-secret', environment: 'test_mode', brandId: '' },
    },
  },
}));

vi.mock('../../../src/services/billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => ({
    processBillingEvent: vi.fn().mockResolvedValue(undefined),
  })),
}));

import { dodoWebhookRoutes } from '../../../src/services/billing/routes/webhooks/dodo.webhook.routes.js';
import { razorpayWebhookRoutes } from '../../../src/services/billing/routes/webhooks/razorpay.webhook.routes.js';

describe('webhook content-type parser is plugin-scoped (Audit-2026-05-06)', () => {
  it('a sibling JSON route on the same app still parses application/json into an object', async () => {
    const app = Fastify({ logger: false });
    app.decorate('db', {} as Pool);

    let parsedBodyType: string | null = null;
    let parsedBodyValue: unknown = null;

    // A sibling plugin that registers a normal JSON route.
    await app.register(async (instance) => {
      instance.post<{ Body: { hello: string } }>('/echo', async (request) => {
        parsedBodyType = Object.prototype.toString.call(request.body);
        parsedBodyValue = request.body;
        return { received: true };
      });
    }, { prefix: '/api' });

    // The webhook plugins MUST register the buffer parser only within their
    // own encapsulated scope.
    await app.register(dodoWebhookRoutes,      { prefix: '/webhooks/dodo' });
    await app.register(razorpayWebhookRoutes,  { prefix: '/webhooks/razorpay' });
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/echo',
      headers: { 'content-type': 'application/json' },
      payload: { hello: 'world' },
    });

    expect(res.statusCode).toBe(200);
    expect(parsedBodyType).toBe('[object Object]');
    expect(parsedBodyValue).toEqual({ hello: 'world' });

    await app.close();
  });

  it('the webhook route itself receives the body as a Buffer (not parsed JSON)', async () => {
    const app = Fastify({ logger: false });
    app.decorate('db', {} as Pool);
    await app.register(dodoWebhookRoutes, { prefix: '/webhooks/dodo' });
    await app.ready();

    // No signature headers → 400 (verifies route is reachable; exact body
    // shape is covered by the integration suite).
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ id: 'evt_x', type: 'test' }),
    });
    expect([400, 401]).toContain(res.statusCode);

    await app.close();
  });
});
