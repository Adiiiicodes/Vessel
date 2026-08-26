// Tests for the Dodo Payments webhook route — Standard Webhooks signature
// verification, missing-header handling, and idempotency-key derivation from
// the `webhook-id` header (DODO_PAYMENTS_INTEGRATION_PLAN.md §7.3).
//
// Signature generation here mirrors dodo-signature.util.test.ts's `sign()`
// helper (same HMAC construction the util itself uses) so these tests don't
// depend on a captured payload — see that file's header comment for the
// caveat that this proves internal consistency, not that Dodo actually signs
// this way (plan §3 V3).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import Fastify from 'fastify';
import type { Pool } from 'pg';

const mockProcessBillingEvent = vi.fn().mockResolvedValue(undefined);

vi.mock('../../../src/services/billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => ({
    processBillingEvent: mockProcessBillingEvent,
  })),
}));

import { dodoWebhookRoutes } from '../../../src/services/billing/routes/webhooks/dodo.webhook.routes.js';

const SECRET_BASE64 = 'dGVzdC1zZWNyZXQta2V5LWJ5dGVzLTEyMzQ1Ng==';
const SECRET_WITH_PREFIX = `whsec_${SECRET_BASE64}`;

function nowTimestamp(offsetSeconds = 0): string {
  return String(Math.floor(Date.now() / 1000) + offsetSeconds);
}

/** Signs exactly the way dodo-signature.util.ts's verifyDodoSignature expects. */
function sign(webhookId: string, timestamp: string, rawBody: string, secret = SECRET_WITH_PREFIX): string {
  const keyMaterial = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  const key = Buffer.from(keyMaterial, 'base64');
  const content = `${webhookId}.${timestamp}.${rawBody}`;
  return createHmac('sha256', key).update(content).digest('base64');
}

function validHeaders(webhookId: string, rawBody: string, timestamp = nowTimestamp()): Record<string, string> {
  return {
    'webhook-id': webhookId,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${sign(webhookId, timestamp, rawBody)}`,
    'content-type': 'application/json',
  };
}

async function buildApp() {
  const app = Fastify({ logger: false });
  app.decorate('db', {} as Pool);
  await app.register(dodoWebhookRoutes, { prefix: '/webhooks/dodo' });
  await app.ready();
  return app;
}

describe('POST /webhooks/dodo', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let originalSecret: string | undefined;

  beforeEach(async () => {
    originalSecret = process.env['DODO_PAYMENTS_WEBHOOK_KEY'];
    process.env['DODO_PAYMENTS_WEBHOOK_KEY'] = SECRET_WITH_PREFIX;
    mockProcessBillingEvent.mockResolvedValue(undefined);
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
    if (originalSecret === undefined) delete process.env['DODO_PAYMENTS_WEBHOOK_KEY'];
    else process.env['DODO_PAYMENTS_WEBHOOK_KEY'] = originalSecret;
  });

  it('returns 400 when webhook-id header is missing', async () => {
    const body = JSON.stringify({ type: 'payment.succeeded', data: { id: 'pay_1' } });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: {
        'webhook-timestamp': nowTimestamp(),
        'webhook-signature': 'v1,x',
        'content-type': 'application/json',
      },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
    expect(mockProcessBillingEvent).not.toHaveBeenCalled();
  });

  it('returns 400 when webhook-signature header is missing', async () => {
    const body = JSON.stringify({ type: 'payment.succeeded', data: {} });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: { 'webhook-id': 'msg_1', 'webhook-timestamp': nowTimestamp(), 'content-type': 'application/json' },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when webhook-timestamp header is missing', async () => {
    const body = JSON.stringify({ type: 'payment.succeeded', data: {} });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: { 'webhook-id': 'msg_1', 'webhook-signature': 'v1,x', 'content-type': 'application/json' },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 401 when the signature is invalid — and never calls processBillingEvent', async () => {
    const body = JSON.stringify({ type: 'payment.succeeded', data: { id: 'pay_1' } });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: {
        'webhook-id': 'msg_bad_sig',
        'webhook-timestamp': nowTimestamp(),
        'webhook-signature': 'v1,dGhpcyBpcyBub3QgcmlnaHQ=',
        'content-type': 'application/json',
      },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    expect(mockProcessBillingEvent).not.toHaveBeenCalled();
  });

  it('returns 401 when the signature was made with the wrong secret', async () => {
    const body = JSON.stringify({ type: 'payment.succeeded', data: {} });
    const timestamp = nowTimestamp();
    const wrongSecretSig = sign('msg_wrong_secret', timestamp, body, `whsec_${Buffer.from('a-different-key').toString('base64')}`);
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: {
        'webhook-id': 'msg_wrong_secret',
        'webhook-timestamp': timestamp,
        'webhook-signature': `v1,${wrongSecretSig}`,
        'content-type': 'application/json',
      },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 200 and forwards provider/eventType/payload on a valid signature', async () => {
    const body = JSON.stringify({ type: 'subscription.active', data: { subscription_id: 'sub_1' } });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: validHeaders('msg_valid_1', body),
      payload: body,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });
    expect(mockProcessBillingEvent).toHaveBeenCalledOnce();

    const call = mockProcessBillingEvent.mock.calls[0]![0] as {
      provider: string;
      providerEventId: string;
      eventType: string;
      payload: unknown;
    };
    expect(call.provider).toBe('dodo');
    expect(call.providerEventId).toBe('msg_valid_1');
    expect(call.eventType).toBe('subscription.active');
    expect(call.payload).toEqual({ subscription_id: 'sub_1' });
  });

  it('uses the webhook-id header as a stable idempotency key across replays', async () => {
    const body = JSON.stringify({ type: 'payment.succeeded', data: { payment_id: 'pay_replay' } });
    const headers = validHeaders('msg_replay_1', body);

    const first = await app.inject({ method: 'POST', url: '/webhooks/dodo/', headers, payload: body });
    const second = await app.inject({ method: 'POST', url: '/webhooks/dodo/', headers, payload: body });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(mockProcessBillingEvent).toHaveBeenCalledTimes(2);

    const firstId = (mockProcessBillingEvent.mock.calls[0]![0] as { providerEventId: string }).providerEventId;
    const secondId = (mockProcessBillingEvent.mock.calls[1]![0] as { providerEventId: string }).providerEventId;
    // Both calls carry the SAME provider_event_id — that's what makes
    // payment_webhook_events' UNIQUE(provider, provider_event_id) + the
    // upsertWebhookEvent dedup in processBillingEvent an effective replay
    // guard. The route's job is just to derive it deterministically from the
    // header, not from a random per-request id.
    expect(firstId).toBe('msg_replay_1');
    expect(secondId).toBe('msg_replay_1');
  });

  it('returns 500 when processBillingEvent throws, so Dodo retries', async () => {
    mockProcessBillingEvent.mockRejectedValueOnce(new Error('db down'));
    const body = JSON.stringify({ type: 'payment.succeeded', data: {} });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: validHeaders('msg_fail_1', body),
      payload: body,
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
  });

  it('returns 400 on malformed JSON after a valid signature', async () => {
    const body = 'not json';
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: validHeaders('msg_bad_json', body),
      payload: body,
    });
    expect(res.statusCode).toBe(400);
    expect(mockProcessBillingEvent).not.toHaveBeenCalled();
  });

  it('fails closed (401) rather than throwing for a garbage signature header', async () => {
    const body = JSON.stringify({ type: 'payment.succeeded', data: {} });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/dodo/',
      headers: {
        'webhook-id': 'msg_garbage',
        'webhook-timestamp': nowTimestamp(),
        'webhook-signature': 'v1,%%%not-base64%%%',
        'content-type': 'application/json',
      },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
  });
});
