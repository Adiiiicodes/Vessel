import { describe, it, expect, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  RazorpayProvider,
  mapRazorpayEventType,
  mapPaymentStatus,
  mapPaymentLinkStatus,
  mapSubscriptionStatus,
  razorpayEventId,
} from '../../../src/services/payments/provider/razorpay.provider.js';
import { money } from '../../../src/services/payments/provider/money.js';
import type { ConnectContext } from '../../../src/services/payments/provider/types.js';

const WEBHOOK_SECRET = 'rzp_webhook_secret';

const ctx: ConnectContext = {
  connectedAccountRef: 'acc_submerchant1',
  mode: 'test',
  applicationFeeBps: 250,
  // Razorpay authenticates AS the merchant on transactional endpoints, via a
  // token the merchant granted our partner app.
  accessToken: 'rzp_oauth_merchant_token',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function providerWith(fetchImpl: typeof fetch): RazorpayProvider {
  return new RazorpayProvider({
    liveKeyId: 'rzp_live_id',
    liveKeySecret: 'live_secret',
    testKeyId: 'rzp_test_id',
    testKeySecret: 'test_secret',
    fetch: fetchImpl,
  });
}

describe('RazorpayProvider.createCheckout', () => {
  it('creates a hosted payment link scoped to the sub-merchant', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ id: 'plink_1', short_url: 'https://rzp.io/i/abc', status: 'created' }),
    );
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    const record = await provider.createCheckout({
      ctx,
      lines: [{ name: 'Chai', amount: money(15_000, 'INR'), quantity: 2 }],
      customer: { email: 'buyer@example.in', name: 'Asha' },
      successUrl: 'https://app.example.com/ok',
      cancelUrl: 'https://app.example.com/cart',
      idempotencyKey: 'idem-r1',
      metadata: { order_id: 'o-1' },
    });

    expect(record.handoff).toEqual({ kind: 'redirect', url: 'https://rzp.io/i/abc' });
    expect(record.providerRef).toBe('plink_1');
    expect(record.amount).toEqual({ amountMinor: 30_000, currency: 'INR' });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.razorpay.com/v1/payment_links');
    const headers = init.headers as Record<string, string>;
    // Merchant-scoped bearer, NOT the partner's own Basic auth: Razorpay has no
    // documented "platform key plus account header" for transactional calls.
    expect(headers.Authorization).toBe('Bearer rzp_oauth_merchant_token');
    expect(headers['X-Razorpay-Account']).toBeUndefined();

    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.amount).toBe(30_000);
    expect(body.currency).toBe('INR');
    // reference_id is unique per merchant, which is how this adapter gets
    // idempotency without a provider-native Idempotency-Key header.
    expect(body.reference_id).toBe('idem-r1');
    expect(body.callback_method).toBe('get');
    expect(body.description).toBe('Chai x2');
  });

  it('never sends an application fee — the Partner model settles direct to the merchant', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'plink_1', short_url: 'https://x' }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    await provider.createCheckout({
      ctx,
      lines: [{ name: 'Thing', amount: money(10_000, 'INR'), quantity: 1 }],
      customer: {},
      successUrl: 'https://a',
      cancelUrl: 'https://b',
      idempotencyKey: 'idem-r2',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = String(init.body);
    expect(body).not.toContain('application_fee');
    expect(body).not.toContain('transfer');
  });

  it('omits undefined optional fields rather than sending nulls', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'plink_1', short_url: 'https://x' }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    await provider.createCheckout({
      ctx,
      lines: [{ name: 'Thing', amount: money(10_000, 'INR'), quantity: 1 }],
      customer: {},
      successUrl: 'https://a',
      cancelUrl: 'https://b',
      idempotencyKey: 'idem-r3',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(init.body)).not.toContain('null');
    expect(JSON.parse(String(init.body))).not.toHaveProperty('customer');
  });
});

describe('Razorpay credential separation', () => {
  it('fails loudly when the merchant access token is missing, rather than falling back to partner keys', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'plink_1', short_url: 'https://x' }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);
    const { accessToken: _drop, ...noToken } = ctx;

    await expect(
      provider.createCheckout({
        ctx: noToken,
        lines: [{ name: 'Thing', amount: money(10_000, 'INR'), quantity: 1 }],
        customer: {},
        successUrl: 'https://a',
        cancelUrl: 'https://b',
        idempotencyKey: 'idem-r4',
      }),
    ).rejects.toMatchObject({ code: 'authentication_failed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the PARTNER Basic auth for /v2 account management', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'acc_1', status: 'created' }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    await provider.createConnectedAccount({
      country: 'IN',
      email: 'merchant@example.in',
      mode: 'test',
      referenceId: 'ref-1',
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.razorpay.com/v2/accounts');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Basic ' + Buffer.from('rzp_test_id:test_secret').toString('base64'),
    );
  });
});

describe('RazorpayProvider.refundPayment', () => {
  it('refuses a payment-link id, because refunds act on a payment', async () => {
    const provider = providerWith(vi.fn() as unknown as typeof fetch);
    await expect(
      provider.refundPayment({ ctx, paymentRef: 'plink_1', idempotencyKey: 'r1' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('uses the free settlement speed, never opting a merchant into a paid instant refund', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ id: 'rfnd_1', status: 'processed', amount: 5000, currency: 'INR' }),
    );
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    const refund = await provider.refundPayment({
      ctx,
      paymentRef: 'pay_1',
      amount: money(5000, 'INR'),
      idempotencyKey: 'r2',
    });

    expect(refund.status).toBe('succeeded');
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((JSON.parse(String(init.body)) as Record<string, unknown>).speed).toBe('normal');
  });
});

describe('RazorpayProvider.createOnboardingLink', () => {
  it('fails loudly instead of returning a plausible but useless URL', async () => {
    const provider = providerWith(vi.fn() as unknown as typeof fetch);
    await expect(
      provider.createOnboardingLink('acc_1', 'test', { returnUrl: 'https://a', refreshUrl: 'https://b' }),
    ).rejects.toMatchObject({ code: 'unsupported_operation' });
  });
});

describe('RazorpayProvider.createConnectedAccount', () => {
  it('refuses a non-India country rather than creating an unusable account', async () => {
    const provider = providerWith(vi.fn() as unknown as typeof fetch);
    await expect(
      provider.createConnectedAccount({
        country: 'US',
        email: 'a@b.com',
        mode: 'test',
        referenceId: 'ref-1',
      }),
    ).rejects.toMatchObject({ code: 'unsupported_operation' });
  });
});

describe('RazorpayProvider.verifyWebhookSignature', () => {
  const provider = providerWith(vi.fn() as unknown as typeof fetch);
  const rawBody = Buffer.from(JSON.stringify({ event: 'payment_link.paid' }));
  const sign = (body: Buffer, secret = WEBHOOK_SECRET): string =>
    createHmac('sha256', secret).update(body as unknown as Uint8Array).digest('hex');

  it('accepts a genuine hex HMAC over the raw body', () => {
    expect(
      provider.verifyWebhookSignature(rawBody, { 'x-razorpay-signature': sign(rawBody) }, WEBHOOK_SECRET),
    ).toBe(true);
  });

  it('rejects a tampered body and a wrong secret', () => {
    const other = Buffer.from(JSON.stringify({ event: 'payment.failed' }));
    expect(
      provider.verifyWebhookSignature(other, { 'x-razorpay-signature': sign(rawBody) }, WEBHOOK_SECRET),
    ).toBe(false);
    expect(
      provider.verifyWebhookSignature(rawBody, { 'x-razorpay-signature': sign(rawBody, 'nope') }, WEBHOOK_SECRET),
    ).toBe(false);
  });

  it('rejects a missing header or empty secret', () => {
    expect(provider.verifyWebhookSignature(rawBody, {}, WEBHOOK_SECRET)).toBe(false);
    expect(
      provider.verifyWebhookSignature(rawBody, { 'x-razorpay-signature': sign(rawBody) }, ''),
    ).toBe(false);
  });
});

describe('mapRazorpayEventType — the double-credit trap', () => {
  it('treats payment_link.paid as the ONE canonical one-time success', () => {
    expect(mapRazorpayEventType('payment_link.paid')).toBe('payment.succeeded');
  });

  it('does NOT also map payment.captured or order.paid to success', () => {
    // Razorpay fires all three for a single paid payment link, each with a
    // different entity id, so event-id dedup cannot collapse them. Mapping more
    // than one to a success event credits the customer two or three times.
    expect(mapRazorpayEventType('payment.captured')).toBe('provider.unmapped');
    expect(mapRazorpayEventType('order.paid')).toBe('provider.unmapped');
  });

  it('keeps a subscription charge separate from a one-off payment', () => {
    expect(mapRazorpayEventType('subscription.charged')).toBe('subscription.renewed');
    expect(mapRazorpayEventType('subscription.activated')).toBe('subscription.created');
  });

  it('never treats a pre-capture authorization as success', () => {
    expect(mapRazorpayEventType('payment.authorized')).toBe('provider.unmapped');
  });

  it('maps the failure, refund and dispute events', () => {
    expect(mapRazorpayEventType('payment.failed')).toBe('payment.failed');
    expect(mapRazorpayEventType('refund.processed')).toBe('refund.succeeded');
    expect(mapRazorpayEventType('refund.failed')).toBe('refund.failed');
    expect(mapRazorpayEventType('subscription.halted')).toBe('subscription.halted');
    expect(mapRazorpayEventType('subscription.pending')).toBe('subscription.payment_failed');
    expect(mapRazorpayEventType('payment.dispute.created')).toBe('dispute.created');
  });
});

describe('RazorpayProvider.parseWebhookEvent', () => {
  const provider = providerWith(vi.fn() as unknown as typeof fetch);

  it('routes by the sub-merchant on the envelope', () => {
    const body = Buffer.from(
      JSON.stringify({
        entity: 'event',
        account_id: 'acc_submerchant1',
        event: 'payment_link.paid',
        contains: ['payment_link', 'payment'],
        payload: {
          payment_link: { entity: { id: 'plink_1', amount: 30_000, currency: 'INR', status: 'paid' } },
          payment: { entity: { id: 'pay_1', amount: 30_000, currency: 'INR' } },
        },
        created_at: 1_800_000_000,
      }),
    );

    const event = provider.parseWebhookEvent(body, { 'x-razorpay-event-id': 'evt_rzp_1' });
    expect(event.type).toBe('payment.succeeded');
    expect(event.connectedAccountRef).toBe('acc_submerchant1');
    expect(event.providerEventId).toBe('evt_rzp_1');
    // The ref must be the payment LINK, because that is what createCheckout returned.
    expect(event.providerRef).toBe('plink_1');
    expect(event.amount).toEqual({ amountMinor: 30_000, currency: 'INR' });
  });

  it('derives a deterministic event id when the header is absent', () => {
    const payload = {
      event: 'payment_link.paid',
      payload: { payment_link: { entity: { id: 'plink_9' } } },
    };
    const body = Buffer.from(JSON.stringify(payload));
    const first = provider.parseWebhookEvent(body, {}).providerEventId;
    const second = provider.parseWebhookEvent(body, {}).providerEventId;
    expect(first).toBe('payment_link.paid:plink_9');
    // Determinism is the point: a retry must dedupe against the first delivery.
    expect(second).toBe(first);
  });

  it('falls back to a body hash when there is no entity id at all', () => {
    const body = Buffer.from(JSON.stringify({ event: 'weird.event', payload: {} }));
    const id = provider.parseWebhookEvent(body, {}).providerEventId;
    expect(id).toMatch(/^weird\.event:[0-9a-f]{32}$/);
  });

  it('stores an unmapped event with its native name instead of throwing', () => {
    const body = Buffer.from(
      JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1' } } } }),
    );
    const event = provider.parseWebhookEvent(body, {});
    expect(event.type).toBe('provider.unmapped');
    expect(event.nativeType).toBe('payment.captured');
  });
});

describe('razorpayEventId', () => {
  it('prefers the provider header over anything derived', () => {
    expect(razorpayEventId({}, { 'x-razorpay-event-id': 'evt_x' }, 'payment.failed')).toBe('evt_x');
  });
});

describe('status mapping', () => {
  it('never reports an authorized-but-uncaptured payment as succeeded', () => {
    expect(mapPaymentStatus('authorized')).toBe('processing');
    expect(mapPaymentStatus('captured')).toBe('succeeded');
    expect(mapPaymentStatus('failed')).toBe('failed');
  });

  it('never reports a partially paid link as paid', () => {
    expect(mapPaymentLinkStatus('partially_paid', 100, 30_000)).toBe('processing');
    expect(mapPaymentLinkStatus('paid', 30_000, 30_000)).toBe('succeeded');
    expect(mapPaymentLinkStatus('expired', 0, 30_000)).toBe('failed');
    expect(mapPaymentLinkStatus('cancelled', 0, 30_000)).toBe('canceled');
  });

  it('models the India-only mandate states rather than collapsing them', () => {
    expect(mapSubscriptionStatus('created')).toBe('mandate_pending');
    expect(mapSubscriptionStatus('authenticated')).toBe('mandate_pending');
    expect(mapSubscriptionStatus('active')).toBe('active');
    expect(mapSubscriptionStatus('pending')).toBe('past_due');
    expect(mapSubscriptionStatus('halted')).toBe('halted');
    expect(mapSubscriptionStatus('cancelled')).toBe('canceled');
  });
});
