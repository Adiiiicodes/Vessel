// Razorpay adapter — Partner-scoped calls against a sub-merchant account.
//
// WHY PARTNER AND NOT ROUTE. Razorpay Route splits a payment that has already
// landed in a platform-controlled account, which means the platform receives and
// forwards the end customer's money. Under RBI's Payment Aggregator guidelines
// that is payment aggregation and needs an RBI PA authorisation. The Partner
// model instead gives each user their OWN merchant account, onboarded through
// us, and funds settle directly to them. We stay a software vendor.
//
// TWO CREDENTIALS, NOT ONE. Razorpay does not work the way Stripe does. There is
// no "platform key + account header" for transactional calls:
//
//   /v2/accounts/**   partner Basic auth, sub-merchant identified in the URL PATH
//   /v1/**            a per-merchant OAuth bearer token obtained when the
//                     merchant authorises our partner app
//
// So `ctx.accessToken` is REQUIRED for every transactional call here, and the
// service layer is responsible for decrypting and refreshing it. Stripe's adapter
// ignores that field entirely.
//
// HOW WE GET PAID. Razorpay has no `application_fee` equivalent on any of these
// endpoints — a Service/Aggregator partner bills the sub-merchant its own markup
// out of band rather than deducting from the charge. `ctx.applicationFeeBps` is
// therefore accepted for interface symmetry and deliberately unused.
//
// > NOT YET EXERCISED AGAINST A LIVE PARTNER ACCOUNT. The /v2 onboarding shapes
// > and the OAuth-token transactional path below are built from Razorpay's
// > published documentation and must be confirmed in a partner sandbox before
// > this ships to a real merchant.
//
// v1 uses hosted Payment Links rather than the Checkout.js modal, so the handoff
// is a plain redirect on both providers. That keeps the generated app in PCI
// SAQ-A and is the only path that works inside an Expo WebView.

import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import type {
  PaymentProvider,
  ProviderCapabilities,
  CreateCheckoutInput,
  CreateSubscriptionCheckoutInput,
  CheckoutRecord,
  PaymentRecord,
  PaymentStatus,
  RefundInput,
  RefundRecord,
  SubscriptionRecord,
  SubscriptionStatus,
  ConnectOnboardInput,
  ConnectedAccountRecord,
  ConnectContext,
  PaymentMode,
  PaymentEvent,
  PaymentEventType,
} from './types.js';
import { money, multiplyMoney, sumMoney, type Money } from './money.js';
import { PaymentError } from './errors.js';
import { providerRequest, type FetchFn } from './http.js';
import {
  asRecord,
  asString,
  asNumber,
  dig,
  digString,
  epochSecondsToDate,
} from './json.js';

const RAZORPAY_API_BASE = 'https://api.razorpay.com';

export interface RazorpayProviderOptions {
  /** Partner key id / secret. Razorpay has no separate live vs test host — the key selects the mode. */
  liveKeyId: string;
  liveKeySecret: string;
  testKeyId: string;
  testKeySecret: string;
  fetch?: FetchFn;
}

export class RazorpayProvider implements PaymentProvider {
  readonly id = 'razorpay' as const;

  readonly capabilities: ProviderCapabilities = {
    paymentMethods: ['card', 'upi', 'netbanking', 'wallet'],
    subscriptions: true,
    // A UPI-Autopay or e-mandate subscription cannot be modified at all — only
    // cancelled and recreated. The UI reads this to decide whether to offer a
    // change-plan control, instead of offering one that would 400.
    subscriptionUpdates: 'card_only',
    proration: false,
    refunds: 'partial',
    // Razorpay accepts many presentment currencies but settles INR.
    multiCurrency: false,
    usageBilling: false,
    checkoutHandoffKinds: ['redirect'],
    merchantOfRecord: 'platform',
    disputeHandledBy: 'merchant',
    threeDS: true,
  };

  private readonly fetchFn: FetchFn;

  constructor(private readonly opts: RazorpayProviderOptions) {
    this.fetchFn = opts.fetch ?? globalThis.fetch;
  }

  // ─── Checkout ──────────────────────────────────────────────────────────────

  async createCheckout(input: CreateCheckoutInput): Promise<CheckoutRecord> {
    const total = sumMoney(input.lines.map((line) => multiplyMoney(line.amount, line.quantity)));

    const description = input.lines
      .map((line) => (line.quantity > 1 ? `${line.name} x${line.quantity}` : line.name))
      .join(', ')
      .slice(0, 2048);

    const link = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: '/v1/payment_links',
      ctx: input.ctx,
      body: {
        amount: total.amountMinor,
        currency: total.currency,
        description,
        // `reference_id` is unique per merchant, so Razorpay itself rejects a
        // duplicate. That is this adapter's idempotency mechanism — Razorpay has
        // no Idempotency-Key header on this endpoint.
        reference_id: input.idempotencyKey,
        customer: {
          email: input.customer.email,
          name: input.customer.name,
        },
        notify: { email: false, sms: false },
        reminder_enable: false,
        callback_url: input.successUrl,
        callback_method: 'get',
        notes: input.metadata,
      },
    });

    return this.toCheckoutRecord(link, total);
  }

  async createSubscriptionCheckout(input: CreateSubscriptionCheckoutInput): Promise<CheckoutRecord> {
    const subscription = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: '/v1/subscriptions',
      ctx: input.ctx,
      body: {
        plan_id: input.planRef,
        // Razorpay requires a finite billing-cycle count. 120 monthly cycles is
        // ten years — long enough to read as "until cancelled" while satisfying
        // the API, which rejects an unbounded subscription.
        total_count: 120,
        quantity: input.quantity,
        customer_notify: 1,
        // Razorpay expresses a trial as "start charging later" rather than as a
        // trial flag.
        start_at:
          input.trialDays !== undefined && input.trialDays > 0
            ? Math.floor(Date.now() / 1000) + input.trialDays * 86_400
            : undefined,
        notes: { ...input.metadata, md_idempotency_key: input.idempotencyKey },
      },
    });

    const shortUrl = asString(subscription['short_url']);
    if (shortUrl === undefined || shortUrl === '') {
      throw new PaymentError(
        'invalid_request',
        'Razorpay subscription came back without a short_url to redirect to',
        { provider: 'razorpay' },
      );
    }
    const id = asString(subscription['id']);
    if (id === undefined) {
      throw new PaymentError('invalid_request', 'Razorpay subscription came back without an id', {
        provider: 'razorpay',
      });
    }
    return {
      provider: 'razorpay',
      providerRef: id,
      handoff: { kind: 'redirect', url: shortUrl },
      // The first charge amount lives on the plan, not the subscription.
      amount: money(0, 'INR'),
      raw: subscription,
    };
  }

  private toCheckoutRecord(link: Record<string, unknown>, total: Money): CheckoutRecord {
    const shortUrl = asString(link['short_url']);
    if (shortUrl === undefined || shortUrl === '') {
      throw new PaymentError(
        'invalid_request',
        'Razorpay payment link came back without a short_url',
        { provider: 'razorpay' },
      );
    }
    const id = asString(link['id']);
    if (id === undefined) {
      throw new PaymentError('invalid_request', 'Razorpay payment link came back without an id', {
        provider: 'razorpay',
      });
    }
    return {
      provider: 'razorpay',
      providerRef: id,
      handoff: { kind: 'redirect', url: shortUrl },
      amount: total,
      raw: link,
    };
  }

  // ─── Payments ──────────────────────────────────────────────────────────────

  async getPayment(paymentRef: string, ctx: ConnectContext): Promise<PaymentRecord> {
    // The app holds whichever ref createCheckout returned, which for a one-time
    // purchase is a payment link (`plink_…`), not a payment.
    if (paymentRef.startsWith('plink_')) {
      const link = await this.request<Record<string, unknown>>({
        method: 'GET',
        path: `/v1/payment_links/${encodeURIComponent(paymentRef)}`,
        ctx,
      });
      const status = asString(link['status']);
      const amountPaid = asNumber(link['amount_paid']) ?? 0;
      const amount = asNumber(link['amount']) ?? 0;
      const currency = asString(link['currency']) ?? 'INR';
      return {
        provider: 'razorpay',
        providerRef: paymentRef,
        status: mapPaymentLinkStatus(status, amountPaid, amount),
        amount: money(amount, currency),
        settlementCurrency: 'INR',
        raw: link,
      };
    }

    const payment = await this.request<Record<string, unknown>>({
      method: 'GET',
      path: `/v1/payments/${encodeURIComponent(paymentRef)}`,
      ctx,
    });

    const record: PaymentRecord = {
      provider: 'razorpay',
      providerRef: asString(payment['id']) ?? paymentRef,
      status: mapPaymentStatus(asString(payment['status'])),
      amount: money(asNumber(payment['amount']) ?? 0, asString(payment['currency']) ?? 'INR'),
      settlementCurrency: 'INR',
      raw: payment,
    };
    const errorCode = asString(payment['error_code']);
    if (errorCode !== undefined && errorCode !== '') record.failureCode = errorCode;
    return record;
  }

  async refundPayment(input: RefundInput): Promise<RefundRecord> {
    if (!input.paymentRef.startsWith('pay_')) {
      // Refunds act on a payment, never on the payment link that produced it.
      throw new PaymentError(
        'invalid_request',
        `Razorpay refunds need a payment id (pay_…), got "${input.paymentRef}"`,
        { provider: 'razorpay' },
      );
    }

    const refund = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: `/v1/payments/${encodeURIComponent(input.paymentRef)}/refund`,
      ctx: input.ctx,
      body: {
        amount: input.amount?.amountMinor,
        // 'normal' settles through the standard cycle at no extra cost;
        // 'optimum' is Razorpay's paid instant-refund option. Never opt a
        // merchant into a cost they did not ask for.
        speed: 'normal',
        receipt: input.idempotencyKey,
        notes: input.reason !== undefined ? { reason: input.reason } : undefined,
      },
    });

    const record: RefundRecord = {
      provider: 'razorpay',
      providerRef: asString(refund['id']) ?? '',
      status: mapRefundStatus(asString(refund['status'])),
      raw: refund,
    };
    const amountMinor = asNumber(refund['amount']);
    const currency = asString(refund['currency']);
    if (amountMinor !== undefined && currency !== undefined) {
      record.amount = money(amountMinor, currency);
    }
    return record;
  }

  // ─── Subscriptions ─────────────────────────────────────────────────────────

  async getSubscription(subscriptionRef: string, ctx: ConnectContext): Promise<SubscriptionRecord> {
    const sub = await this.request<Record<string, unknown>>({
      method: 'GET',
      path: `/v1/subscriptions/${encodeURIComponent(subscriptionRef)}`,
      ctx,
    });
    return toSubscriptionRecord(sub, subscriptionRef);
  }

  async cancelSubscription(
    subscriptionRef: string,
    ctx: ConnectContext,
    opts: { atPeriodEnd?: boolean } = {},
  ): Promise<SubscriptionRecord> {
    const sub = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: `/v1/subscriptions/${encodeURIComponent(subscriptionRef)}/cancel`,
      ctx,
      body: { cancel_at_cycle_end: opts.atPeriodEnd === false ? 0 : 1 },
    });
    return toSubscriptionRecord(sub, subscriptionRef);
  }

  // ─── Partner onboarding ────────────────────────────────────────────────────

  /**
   * Prove a pasted Razorpay key pair works.
   *
   * Razorpay has no "whoami" endpoint, so this lists one payment purely to
   * exercise authentication — a 401 means bad keys, a 200 means good ones, and
   * an empty list on a brand-new account is still a pass.
   *
   * Test keys (`rzp_test_…`) and live keys (`rzp_live_…`) are distinguishable by
   * prefix, which is the only signal available for which mode a merchant handed
   * us; nothing else in the response says.
   */
  async verifyMerchantCredential(ctx: ConnectContext): Promise<ConnectedAccountRecord> {
    await this.request<Record<string, unknown>>({
      method: 'GET',
      path: '/v1/payments?count=1',
      ctx,
    });

    const keyId = ctx.merchantKeyId ?? '';
    return {
      provider: 'razorpay',
      providerAccountRef: keyId !== '' ? keyId : ctx.connectedAccountRef,
      // Razorpay does not report a charges-enabled flag; a key that authenticates
      // belongs to an account that has passed their KYC, so accept it.
      chargesEnabled: true,
      payoutsEnabled: true,
      country: 'IN',
      defaultCurrency: 'INR',
      raw: { verified: true },
    };
  }

  async createConnectedAccount(input: ConnectOnboardInput): Promise<ConnectedAccountRecord> {
    if (input.country.toUpperCase() !== 'IN') {
      throw new PaymentError(
        'unsupported_operation',
        `Razorpay sub-merchant accounts are India-only; got country "${input.country}"`,
        { provider: 'razorpay' },
      );
    }

    const account = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: '/v2/accounts',
      mode: input.mode,
      body: {
        email: input.email,
        type: 'standard',
        reference_id: input.referenceId,
        legal_business_name: input.businessName ?? input.email,
        business_type: 'individual',
        notes: { microdolphin_reference_id: input.referenceId },
      },
    });
    return toConnectedAccountRecord(account);
  }

  async getConnectedAccount(accountRef: string, mode: PaymentMode): Promise<ConnectedAccountRecord> {
    const account = await this.request<Record<string, unknown>>({
      method: 'GET',
      path: `/v2/accounts/${encodeURIComponent(accountRef)}`,
      mode,
    });
    return toConnectedAccountRecord(account);
  }

  createOnboardingLink(): Promise<{ url: string; expiresAt?: Date }> {
    // Razorpay has no account_links analogue: a sub-merchant completes KYC
    // through Razorpay's own onboarding, reached from the account created above,
    // not from a link the partner mints. Failing loudly here is deliberate —
    // returning a plausible-looking URL would strand the user mid-onboarding.
    return Promise.reject(
      new PaymentError(
        'unsupported_operation',
        'Razorpay does not expose a hosted onboarding link API; the sub-merchant ' +
          'completes activation through Razorpay directly after account creation.',
        { provider: 'razorpay' },
      ),
    );
  }

  // ─── Webhooks ──────────────────────────────────────────────────────────────

  /** `X-Razorpay-Signature` is a hex HMAC-SHA256 over the exact raw body. */
  verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string>,
    secret: string,
  ): boolean {
    const signature = headers['x-razorpay-signature'];
    if (signature === undefined || signature === '' || secret === '') return false;

    const expected = createHmac('sha256', secret)
      .update(rawBody as unknown as Uint8Array)
      .digest('hex');

    const expectedBuf = Buffer.from(expected, 'hex');
    const receivedBuf = Buffer.from(signature, 'hex');
    if (expectedBuf.length !== receivedBuf.length) return false;
    return timingSafeEqual(
      expectedBuf as unknown as Uint8Array,
      receivedBuf as unknown as Uint8Array,
    );
  }

  parseWebhookEvent(rawBody: Buffer, headers: Record<string, string>): PaymentEvent {
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch (cause) {
      throw new PaymentError('invalid_request', 'Razorpay webhook body was not JSON', {
        provider: 'razorpay',
        cause,
      });
    }

    const nativeType = digString(payload, 'event') ?? '';
    const type = mapRazorpayEventType(nativeType);

    const event: PaymentEvent = {
      type,
      provider: 'razorpay',
      providerEventId: razorpayEventId(payload, headers, nativeType),
      occurredAt: epochSecondsToDate(dig(payload, 'created_at')) ?? new Date(),
      raw: payload,
    };

    // Partner deliveries carry the sub-merchant on the envelope. This is how the
    // relay maps an event to a project.
    const accountId = digString(payload, 'account_id');
    if (accountId !== undefined) event.connectedAccountRef = accountId;

    const ref = razorpayProviderRef(payload, nativeType);
    if (ref !== undefined) event.providerRef = ref;

    const projectRef = razorpayProjectRef(payload, nativeType);
    if (projectRef !== undefined) event.projectRef = projectRef;

    if (type === 'provider.unmapped') event.nativeType = nativeType;

    const entity = primaryEntity(payload, nativeType);
    const amountMinor = asNumber(entity?.['amount']);
    const currency = asString(entity?.['currency']);
    if (amountMinor !== undefined && currency !== undefined) {
      event.amount = money(amountMinor, currency);
    }

    return event;
  }

  // ─── Transport ─────────────────────────────────────────────────────────────

  /** Partner Basic auth. Used ONLY for /v2/accounts management calls. */
  private partnerAuthHeader(mode: PaymentMode): string {
    const keyId = mode === 'live' ? this.opts.liveKeyId : this.opts.testKeyId;
    const keySecret = mode === 'live' ? this.opts.liveKeySecret : this.opts.testKeySecret;
    if (keyId === '' || keySecret === '') {
      throw new PaymentError(
        'authentication_failed',
        `Razorpay ${mode}-mode partner credentials are not configured`,
        { provider: 'razorpay' },
      );
    }
    return 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  }

  /**
   * Merchant-scoped auth for every transactional /v1 call.
   *
   * Two shapes, because a merchant reaches us two ways. BYO gives us their own
   * key_id/key_secret pair, which is plain Basic auth — that path needs no
   * partner relationship at all. Partner OAuth gives us a bearer token they
   * granted. BYO wins when both are present, since an explicitly pasted key is a
   * more recent statement of intent than a stored token.
   */
  private merchantAuthHeader(ctx: ConnectContext): string {
    if (
      ctx.merchantKeyId !== undefined &&
      ctx.merchantKeyId !== '' &&
      ctx.merchantKeySecret !== undefined &&
      ctx.merchantKeySecret !== ''
    ) {
      return (
        'Basic ' +
        Buffer.from(`${ctx.merchantKeyId}:${ctx.merchantKeySecret}`).toString('base64')
      );
    }
    if (ctx.accessToken !== undefined && ctx.accessToken !== '') {
      return `Bearer ${ctx.accessToken}`;
    }
    throw new PaymentError(
      'authentication_failed',
      `No Razorpay credential for merchant ${ctx.connectedAccountRef}. Either the merchant ` +
        'has not supplied their API keys, or a stored partner token needs refreshing.',
      { provider: 'razorpay' },
    );
  }

  private async request<T>(args: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    path: string;
    body?: Record<string, unknown>;
    /** Present for merchant-scoped /v1 calls. */
    ctx?: ConnectContext;
    /** Present for partner-scoped /v2 management calls. */
    mode?: PaymentMode;
  }): Promise<T> {
    const headers: Record<string, string> = {
      Authorization:
        args.ctx !== undefined
          ? this.merchantAuthHeader(args.ctx)
          : this.partnerAuthHeader(args.mode ?? 'test'),
    };
    if (args.body !== undefined) headers['Content-Type'] = 'application/json';

    const req = {
      fetch: this.fetchFn,
      method: args.method,
      url: `${RAZORPAY_API_BASE}${args.path}`,
      headers,
      provider: 'razorpay',
    };
    return providerRequest<T>(
      args.body !== undefined ? { ...req, body: JSON.stringify(stripUndefined(args.body)) } : req,
    );
  }
}

// ─── Pure mapping helpers ────────────────────────────────────────────────────

/** Razorpay rejects explicit nulls on several endpoints; omit instead. */
function stripUndefined(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (inner === undefined) continue;
    const nested = asRecord(inner);
    if (nested !== undefined) {
      const cleaned = stripUndefined(nested);
      if (Object.keys(cleaned).length > 0) out[key] = cleaned;
      continue;
    }
    out[key] = inner;
  }
  return out;
}

export function mapPaymentStatus(status: string | undefined): PaymentStatus {
  switch (status) {
    case 'captured':
    case 'refunded':
      return 'succeeded';
    case 'authorized':
      // Authorized but not captured. v1 is auto-capture, so this is a transient
      // state, not a terminal success — never fulfil on it.
      return 'processing';
    case 'created':
      return 'requires_action';
    case 'failed':
      return 'failed';
    default:
      return 'processing';
  }
}

export function mapPaymentLinkStatus(
  status: string | undefined,
  amountPaid: number,
  amount: number,
): PaymentStatus {
  if (status === 'paid') return 'succeeded';
  if (status === 'cancelled') return 'canceled';
  if (status === 'expired') return 'failed';
  // `partially_paid` is not success. Treating it as paid would fulfil an order
  // that has not been paid for.
  if (status === 'partially_paid' && amountPaid < amount) return 'processing';
  return 'requires_action';
}

function mapRefundStatus(status: string | undefined): RefundRecord['status'] {
  if (status === 'processed') return 'succeeded';
  if (status === 'failed') return 'failed';
  return 'pending';
}

export function mapSubscriptionStatus(status: string | undefined): SubscriptionStatus {
  switch (status) {
    case 'created':
      // Awaiting mandate authentication — the India-specific state that has no
      // Stripe analogue and decides whether a retry is even possible.
      return 'mandate_pending';
    case 'authenticated':
      return 'mandate_pending';
    case 'active':
      return 'active';
    case 'pending':
      return 'past_due';
    case 'paused':
      return 'paused';
    case 'halted':
      return 'halted';
    case 'cancelled':
    case 'completed':
    case 'expired':
      return 'canceled';
    default:
      return 'mandate_pending';
  }
}

function toSubscriptionRecord(
  sub: Record<string, unknown>,
  fallbackRef: string,
): SubscriptionRecord {
  const record: SubscriptionRecord = {
    provider: 'razorpay',
    providerRef: asString(sub['id']) ?? fallbackRef,
    status: mapSubscriptionStatus(asString(sub['status'])),
    // Razorpay has no "cancel at period end" flag on the object; the cancel call
    // takes it as a parameter instead. Report false rather than invent a value.
    cancelAtPeriodEnd: false,
    raw: sub,
  };
  const start = epochSecondsToDate(sub['current_start']);
  const end = epochSecondsToDate(sub['current_end']);
  if (start !== undefined) record.currentPeriodStart = start;
  if (end !== undefined) record.currentPeriodEnd = end;
  return record;
}

function toConnectedAccountRecord(account: Record<string, unknown>): ConnectedAccountRecord {
  const status = asString(account['status']);
  const record: ConnectedAccountRecord = {
    provider: 'razorpay',
    providerAccountRef: asString(account['id']) ?? '',
    // Razorpay reports account state as a single status rather than Stripe's two
    // independent booleans; both derive from the same value here.
    chargesEnabled: status === 'activated',
    payoutsEnabled: status === 'activated',
    country: 'IN',
    defaultCurrency: 'INR',
    raw: account,
  };
  if (status !== undefined && status !== 'activated') record.disabledReason = status;
  return record;
}

/**
 * Native Razorpay event -> canonical type.
 *
 * The load-bearing decision here is which events are DELIBERATELY left unmapped.
 * Razorpay fires several events for one transaction: a paid payment link also
 * fires `payment.captured` and `order.paid`, and a subscription charge fires
 * `payment.captured` as well as `subscription.charged`. Each carries a different
 * entity id, so event-id dedup does not collapse them — mapping them all to a
 * success event is exactly how a platform credits a customer two or three times.
 *
 * So exactly one event is canonical per flow:
 *   one-time purchase -> payment_link.paid
 *   subscription      -> subscription.charged
 * and the duplicates fall through to `provider.unmapped`, where they are stored
 * and logged but trigger no state change.
 */
export function mapRazorpayEventType(nativeType: string): PaymentEventType {
  switch (nativeType) {
    case 'payment_link.paid':
      return 'payment.succeeded';
    case 'payment_link.cancelled':
      return 'payment.canceled';
    case 'payment_link.expired':
      return 'payment.failed';
    case 'payment.failed':
      return 'payment.failed';
    case 'refund.processed':
      return 'refund.succeeded';
    case 'refund.failed':
      return 'refund.failed';
    case 'subscription.activated':
      return 'subscription.created';
    case 'subscription.charged':
      return 'subscription.renewed';
    case 'subscription.updated':
      return 'subscription.updated';
    case 'subscription.pending':
      return 'subscription.payment_failed';
    case 'subscription.halted':
      return 'subscription.halted';
    case 'subscription.cancelled':
    case 'subscription.completed':
    case 'subscription.expired':
      return 'subscription.canceled';
    case 'payment.dispute.created':
      return 'dispute.created';
    // Deliberately unmapped, see the note above:
    //   payment.captured  duplicates payment_link.paid and subscription.charged
    //   order.paid        duplicates payment_link.paid
    //   payment.authorized  pre-capture, never a fulfilment signal
    default:
      return 'provider.unmapped';
  }
}

/** The entity a Razorpay event is primarily about. */
function primaryEntity(
  payload: unknown,
  nativeType: string,
): Record<string, unknown> | undefined {
  const topic = nativeType.split('.')[0] ?? '';
  const byTopic = asRecord(dig(payload, `payload.${topic}.entity`));
  if (byTopic !== undefined) return byTopic;
  for (const key of ['payment_link', 'subscription', 'payment', 'refund', 'order']) {
    const entity = asRecord(dig(payload, `payload.${key}.entity`));
    if (entity !== undefined) return entity;
  }
  return undefined;
}

export function razorpayProviderRef(payload: unknown, nativeType: string): string | undefined {
  return asString(primaryEntity(payload, nativeType)?.['id']);
}

/** Razorpay calls its metadata bag `notes`; this is the key the broker stamps. */
export const PROJECT_NOTES_KEY = 'md_project_id';

/**
 * Our project id, read back from the `notes` of whichever entity carries it.
 *
 * A payment-link payload carries several entities and only some of them keep the
 * notes we set, so check the primary entity first and then the rest rather than
 * assuming one location.
 */
export function razorpayProjectRef(payload: unknown, nativeType: string): string | undefined {
  const fromPrimary = asString(
    asRecord(primaryEntity(payload, nativeType)?.['notes'])?.[PROJECT_NOTES_KEY],
  );
  if (fromPrimary !== undefined) return fromPrimary;

  for (const key of ['payment_link', 'subscription', 'payment', 'order', 'refund']) {
    const notes = asRecord(dig(payload, `payload.${key}.entity.notes`));
    const value = asString(notes?.[PROJECT_NOTES_KEY]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Dedup key for a Razorpay delivery.
 *
 * Razorpay puts its event id in a header rather than the body. When that header
 * is absent we derive a stable key from the event name plus the entity id, and
 * fall back to hashing the body — the same approach the platform-billing webhook
 * already takes, and it must be deterministic or a retry would be processed twice.
 */
export function razorpayEventId(
  payload: unknown,
  headers: Record<string, string>,
  nativeType: string,
): string {
  const headerId = headers['x-razorpay-event-id'];
  if (headerId !== undefined && headerId !== '') return headerId;

  const entityId = razorpayProviderRef(payload, nativeType);
  if (entityId !== undefined) return `${nativeType}:${entityId}`;

  const hash = createHash('sha256')
    .update(JSON.stringify(payload) ?? '')
    .digest('hex')
    .slice(0, 32);
  return `${nativeType}:${hash}`;
}
