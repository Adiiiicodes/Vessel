import { describe, it, expect, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  StripeProvider,
  mapStripeEventType,
  stripeProviderRef,
  mapIntentStatus,
  mapSubscriptionStatus,
  supportsApplicationFee,
} from '../../../src/services/payments/provider/stripe.provider.js';
import { money } from '../../../src/services/payments/provider/money.js';
import type { ConnectContext } from '../../../src/services/payments/provider/types.js';

const WEBHOOK_SECRET = 'whsec_test_secret';

const ctx: ConnectContext = {
  connectedAccountRef: 'acct_merchant123',
  mode: 'test',
  applicationFeeBps: 250,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function providerWith(fetchImpl: typeof fetch): StripeProvider {
  return new StripeProvider({
    liveSecretKey: 'sk_live_x',
    testSecretKey: 'sk_test_x',
    fetch: fetchImpl,
  });
}

/** Build a genuine Stripe-Signature header so the test exercises the real verifier. */
function signStripe(rawBody: string, secret = WEBHOOK_SECRET, timestamp?: number): string {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${sig}`;
}

describe('StripeProvider.createCheckout', () => {
  it('creates the session ON the connected account and attaches our fee', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }),
    );
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    const record = await provider.createCheckout({
      ctx,
      lines: [{ name: 'Mug', amount: money(1500, 'USD'), quantity: 2 }],
      customer: { email: 'buyer@example.com' },
      successUrl: 'https://app.example.com/ok',
      cancelUrl: 'https://app.example.com/cart',
      idempotencyKey: 'idem-1',
      metadata: { order_id: 'o-1' },
    });

    expect(record.handoff).toEqual({
      kind: 'redirect',
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
    });
    expect(record.providerRef).toBe('cs_test_1');
    // 2 x 15.00
    expect(record.amount).toEqual({ amountMinor: 3000, currency: 'USD' });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.stripe.com/v1/checkout/sessions');
    const headers = init.headers as Record<string, string>;
    expect(headers['Stripe-Account']).toBe('acct_merchant123');
    expect(headers['Idempotency-Key']).toBe('idem-1');
    expect(headers.Authorization).toBe('Bearer sk_test_x');

    const body = String(init.body);
    expect(body).toContain('mode=payment');
    expect(body).toContain('line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=1500');
    expect(body).toContain('line_items%5B0%5D%5Bquantity%5D=2');
    // 2.5% of 3000
    expect(body).toContain('payment_intent_data%5Bapplication_fee_amount%5D=75');
  });

  it('omits the fee entirely when the rate is zero, rather than sending an explicit 0', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'cs_1', url: 'https://x' }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    await provider.createCheckout({
      ctx: { ...ctx, applicationFeeBps: 0 },
      lines: [{ name: 'Free trial', amount: money(100, 'USD'), quantity: 1 }],
      customer: {},
      successUrl: 'https://a',
      cancelUrl: 'https://b',
      idempotencyKey: 'idem-2',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(init.body)).not.toContain('application_fee_amount');
  });

  it('uses live credentials only when the context says live', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'cs_1', url: 'https://x' }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    await provider.createCheckout({
      ctx: { ...ctx, mode: 'live' },
      lines: [{ name: 'Thing', amount: money(100, 'USD'), quantity: 1 }],
      customer: {},
      successUrl: 'https://a',
      cancelUrl: 'https://b',
      idempotencyKey: 'idem-3',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk_live_x');
  });

  it('fails loudly when Stripe returns a session with no redirect url', async () => {
    const provider = providerWith(
      vi.fn(async () => jsonResponse({ id: 'cs_1' })) as unknown as typeof fetch,
    );
    await expect(
      provider.createCheckout({
        ctx,
        lines: [{ name: 'Thing', amount: money(100, 'USD'), quantity: 1 }],
        customer: {},
        successUrl: 'https://a',
        cancelUrl: 'https://b',
        idempotencyKey: 'idem-4',
      }),
    ).rejects.toThrow(/redirect url/);
  });

  it('maps a provider error onto a canonical code', async () => {
    const provider = providerWith(
      vi.fn(async () =>
        jsonResponse({ error: { code: 'card_declined', message: 'Your card was declined' } }, 402),
      ) as unknown as typeof fetch,
    );
    await expect(
      provider.createCheckout({
        ctx,
        lines: [{ name: 'Thing', amount: money(100, 'USD'), quantity: 1 }],
        customer: {},
        successUrl: 'https://a',
        cancelUrl: 'https://b',
        idempotencyKey: 'idem-5',
      }),
    ).rejects.toMatchObject({ code: 'card_declined', provider: 'stripe' });
  });
});

describe('StripeProvider — BYO merchant key', () => {
  // The deployed model: Stripe lists India as sales-gated preview, so an
  // India-registered company cannot be a Connect platform. The merchant brings
  // their own restricted key instead, and it arrives on ctx.accessToken.
  const byoCtx: ConnectContext = { ...ctx, accessToken: 'rk_test_merchant_own_key' };

  it('authenticates as the merchant and sends NO account header', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'cs_1', url: 'https://x' }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    await provider.createCheckout({
      ctx: byoCtx,
      lines: [{ name: 'Thing', amount: money(1000, 'USD'), quantity: 1 }],
      customer: {},
      successUrl: 'https://a',
      cancelUrl: 'https://b',
      idempotencyKey: 'byo-1',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer rk_test_merchant_own_key');
    // Sending this alongside the merchant's own key would mean "act on a
    // connected account of THEIRS", which is not what we mean.
    expect(headers['Stripe-Account']).toBeUndefined();
  });

  it('omits the application fee — Stripe rejects it on a non-platform account', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'cs_1', url: 'https://x' }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    await provider.createCheckout({
      ctx: { ...byoCtx, applicationFeeBps: 250 },
      lines: [{ name: 'Thing', amount: money(10_000, 'USD'), quantity: 1 }],
      customer: {},
      successUrl: 'https://a',
      cancelUrl: 'https://b',
      idempotencyKey: 'byo-2',
    });

    const body = String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body);
    expect(body).not.toContain('application_fee_amount');
  });

  it('omits the subscription fee percent too', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'cs_1', url: 'https://x', currency: 'usd', amount_total: 0 }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    await provider.createSubscriptionCheckout({
      ctx: { ...byoCtx, applicationFeeBps: 250 },
      planRef: 'price_1',
      quantity: 1,
      customer: {},
      successUrl: 'https://a',
      cancelUrl: 'https://b',
      idempotencyKey: 'byo-3',
    });

    const body = String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body);
    expect(body).not.toContain('application_fee_percent');
  });

  it('still charges the fee under Connect, where the parameter is valid', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'cs_1', url: 'https://x' }));
    const provider = providerWith(fetchMock as unknown as typeof fetch);

    await provider.createCheckout({
      ctx: { ...ctx, applicationFeeBps: 250 },
      lines: [{ name: 'Thing', amount: money(10_000, 'USD'), quantity: 1 }],
      customer: {},
      successUrl: 'https://a',
      cancelUrl: 'https://b',
      idempotencyKey: 'connect-1',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk_test_x');
    expect(headers['Stripe-Account']).toBe('acct_merchant123');
    // Form-encoded with bracket nesting: payment_intent_data[application_fee_amount]
    expect(String(init.body)).toContain('payment_intent_data%5Bapplication_fee_amount%5D=250');
  });

  it('does not need a platform key configured at all', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: 'cs_1', url: 'https://x' }));
    const provider = new StripeProvider({
      liveSecretKey: '',
      testSecretKey: '',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(
      provider.createCheckout({
        ctx: byoCtx,
        lines: [{ name: 'Thing', amount: money(1000, 'USD'), quantity: 1 }],
        customer: {},
        successUrl: 'https://a',
        cancelUrl: 'https://b',
        idempotencyKey: 'byo-4',
      }),
    ).resolves.toMatchObject({ providerRef: 'cs_1' });
  });
});

describe('supportsApplicationFee', () => {
  it('is false exactly when a merchant key is present', () => {
    expect(supportsApplicationFee(ctx)).toBe(true);
    expect(supportsApplicationFee({ ...ctx, accessToken: 'rk_x' })).toBe(false);
  });
});

describe('StripeProvider.verifyWebhookSignature', () => {
  const provider = providerWith(vi.fn() as unknown as typeof fetch);
  const rawBody = Buffer.from(JSON.stringify({ id: 'evt_1', type: 'payment_intent.succeeded' }));

  it('accepts a genuine signature', () => {
    const header = signStripe(rawBody.toString());
    expect(
      provider.verifyWebhookSignature(rawBody, { 'stripe-signature': header }, WEBHOOK_SECRET),
    ).toBe(true);
  });

  it('rejects a body that was altered after signing', () => {
    const header = signStripe(rawBody.toString());
    const tampered = Buffer.from(JSON.stringify({ id: 'evt_1', type: 'payment_intent.succeeded', extra: 1 }));
    expect(
      provider.verifyWebhookSignature(tampered, { 'stripe-signature': header }, WEBHOOK_SECRET),
    ).toBe(false);
  });

  it('rejects a signature made with a different secret', () => {
    const header = signStripe(rawBody.toString(), 'whsec_other');
    expect(
      provider.verifyWebhookSignature(rawBody, { 'stripe-signature': header }, WEBHOOK_SECRET),
    ).toBe(false);
  });

  it('rejects a replay outside the tolerance window', () => {
    const old = Math.floor(Date.now() / 1000) - 3600;
    const header = signStripe(rawBody.toString(), WEBHOOK_SECRET, old);
    expect(
      provider.verifyWebhookSignature(rawBody, { 'stripe-signature': header }, WEBHOOK_SECRET),
    ).toBe(false);
  });

  it('accepts one valid signature among several, so secret rotation works', () => {
    const t = Math.floor(Date.now() / 1000);
    const good = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${rawBody.toString()}`).digest('hex');
    const header = `t=${t},v1=${'0'.repeat(64)},v1=${good}`;
    expect(
      provider.verifyWebhookSignature(rawBody, { 'stripe-signature': header }, WEBHOOK_SECRET),
    ).toBe(true);
  });

  it('rejects a missing header, an empty secret, and the legacy v0 scheme', () => {
    const t = Math.floor(Date.now() / 1000);
    expect(provider.verifyWebhookSignature(rawBody, {}, WEBHOOK_SECRET)).toBe(false);
    expect(
      provider.verifyWebhookSignature(rawBody, { 'stripe-signature': signStripe(rawBody.toString()) }, ''),
    ).toBe(false);
    expect(
      provider.verifyWebhookSignature(rawBody, { 'stripe-signature': `t=${t},v0=deadbeef` }, WEBHOOK_SECRET),
    ).toBe(false);
  });
});

describe('mapStripeEventType', () => {
  it('splits checkout.session.completed by mode', () => {
    expect(mapStripeEventType('checkout.session.completed', { mode: 'payment' })).toBe(
      'payment.succeeded',
    );
    expect(mapStripeEventType('checkout.session.completed', { mode: 'subscription' })).toBe(
      'subscription.created',
    );
  });

  it('keeps a subscription renewal distinct from a one-off payment', () => {
    expect(mapStripeEventType('invoice.paid', {})).toBe('subscription.renewed');
    expect(mapStripeEventType('payment_intent.succeeded', {})).toBe('payment.succeeded');
  });

  it('maps the lifecycle and dispute events', () => {
    expect(mapStripeEventType('payment_intent.payment_failed', {})).toBe('payment.failed');
    expect(mapStripeEventType('customer.subscription.deleted', {})).toBe('subscription.canceled');
    expect(mapStripeEventType('invoice.payment_failed', {})).toBe('subscription.payment_failed');
    expect(mapStripeEventType('charge.dispute.created', {})).toBe('dispute.created');
    expect(mapStripeEventType('account.updated', {})).toBe('account.updated');
  });

  it('sends anything unrecognised to the overflow bucket instead of throwing', () => {
    expect(mapStripeEventType('some.future.event', {})).toBe('provider.unmapped');
    expect(mapStripeEventType('refund.updated', {})).toBe('provider.unmapped');
  });
});

describe('stripeProviderRef', () => {
  it('gives a checkout session and its payment intent the SAME ref', () => {
    // Both events fire for one hosted-checkout purchase with different event ids,
    // so only a shared ref lets the app collapse them.
    const sessionRef = stripeProviderRef('checkout.session.completed', {
      id: 'cs_1',
      mode: 'payment',
      payment_intent: 'pi_1',
    });
    const intentRef = stripeProviderRef('payment_intent.succeeded', { id: 'pi_1' });
    expect(sessionRef).toBe('pi_1');
    expect(intentRef).toBe('pi_1');
  });

  it('uses the subscription for a subscription-mode session', () => {
    expect(
      stripeProviderRef('checkout.session.completed', {
        id: 'cs_2',
        mode: 'subscription',
        subscription: 'sub_1',
      }),
    ).toBe('sub_1');
  });

  it('reads the subscription off an invoice in either API-version shape', () => {
    expect(stripeProviderRef('invoice.paid', { id: 'in_1', subscription: 'sub_9' })).toBe('sub_9');
    expect(
      stripeProviderRef('invoice.paid', {
        id: 'in_1',
        parent: { subscription_details: { subscription: 'sub_9' } },
      }),
    ).toBe('sub_9');
  });
});

describe('StripeProvider.parseWebhookEvent', () => {
  const provider = providerWith(vi.fn() as unknown as typeof fetch);

  it('extracts the connected account, which is how the relay routes to a project', () => {
    const body = Buffer.from(
      JSON.stringify({
        id: 'evt_1',
        type: 'checkout.session.completed',
        account: 'acct_merchant123',
        created: 1_800_000_000,
        data: {
          object: { id: 'cs_1', mode: 'payment', payment_intent: 'pi_1', amount_total: 3000, currency: 'usd' },
        },
      }),
    );

    const event = provider.parseWebhookEvent(body, {});
    expect(event.type).toBe('payment.succeeded');
    expect(event.providerEventId).toBe('evt_1');
    expect(event.connectedAccountRef).toBe('acct_merchant123');
    expect(event.providerRef).toBe('pi_1');
    expect(event.amount).toEqual({ amountMinor: 3000, currency: 'USD' });
    expect(event.occurredAt.getTime()).toBe(1_800_000_000_000);
  });

  it('records the native name when it cannot map an event', () => {
    const body = Buffer.from(
      JSON.stringify({ id: 'evt_2', type: 'radar.early_fraud_warning.created', data: { object: { id: 'x' } } }),
    );
    const event = provider.parseWebhookEvent(body, {});
    expect(event.type).toBe('provider.unmapped');
    expect(event.nativeType).toBe('radar.early_fraud_warning.created');
  });

  it('throws only on a body that is not JSON at all', () => {
    expect(() => provider.parseWebhookEvent(Buffer.from('not json'), {})).toThrow(/not JSON/);
  });
});

describe('status mapping', () => {
  it('never reports an unfinished intent as succeeded', () => {
    expect(mapIntentStatus('succeeded')).toBe('succeeded');
    expect(mapIntentStatus('requires_action')).toBe('requires_action');
    expect(mapIntentStatus('requires_capture')).toBe('requires_action');
    expect(mapIntentStatus('processing')).toBe('processing');
    expect(mapIntentStatus('canceled')).toBe('canceled');
    expect(mapIntentStatus(undefined)).toBe('failed');
  });

  it('maps subscription statuses, treating unpaid as halted', () => {
    expect(mapSubscriptionStatus('trialing')).toBe('trialing');
    expect(mapSubscriptionStatus('active')).toBe('active');
    expect(mapSubscriptionStatus('past_due')).toBe('past_due');
    expect(mapSubscriptionStatus('unpaid')).toBe('halted');
    expect(mapSubscriptionStatus('incomplete')).toBe('mandate_pending');
  });
});
