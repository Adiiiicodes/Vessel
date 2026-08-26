// Stripe adapter — two credential modes.
//
// BYO (the default for this deployment). The merchant creates their own Stripe
// account and gives us a RESTRICTED key, which arrives on `ctx.accessToken`. We
// call Stripe as them: their key, no account header. Chosen because Stripe lists
// India as sales-gated preview, so an India-registered company cannot self-serve
// a Stripe account and therefore cannot be a Connect platform at all.
//
// CONNECT (kept for later). The PLATFORM secret key plus a `Stripe-Account`
// header. A connected account's own keys are not obtainable by a platform, by
// design. Used when `ctx.accessToken` is absent.
//
// Either way the credential never reaches a sandbox container — that is what the
// broker is for, and it matters MORE under BYO, where the key is a real
// merchant's own secret rather than a scoped platform grant.
//
// `application_fee_amount` only exists under Connect. On a BYO account we are not
// the platform and Stripe rejects the parameter, so the fee is omitted there —
// see `supportsApplicationFee`.
//
// v1 uses hosted Checkout only. That keeps the generated app in PCI SAQ-A, needs
// no client-side Stripe SDK, and is the only checkout that works inside an Expo
// WebView.

import { createHmac, timingSafeEqual } from 'node:crypto';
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
import { money, multiplyMoney, sumMoney, applicationFee, type Money } from './money.js';
import { PaymentError } from './errors.js';
import { providerRequest, formEncode, type FetchFn, type FormObject } from './http.js';
import {
  asRecord,
  asString,
  asBoolean,
  dig,
  digString,
  digNumber,
  digFirstString,
  epochSecondsToDate,
} from './json.js';

const STRIPE_API_BASE = 'https://api.stripe.com';

/**
 * Pinned so a Stripe-side default-version bump can never change the shape of a
 * request we build.
 *
 * Webhook payloads render at the version pinned on the ENDPOINT (falling back to
 * the account default), not at this one — so the parser below still reads both
 * the pre- and post-Basil locations for fields that moved, since a connected
 * account may sit on an older default. `invoice.subscription` was removed in
 * 2025-03-31.basil in favour of `invoice.parent.subscription_details.subscription`;
 * only one of the two is populated on any given payload.
 */
const STRIPE_API_VERSION = '2026-07-29.dahlia';

const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

export interface StripeProviderOptions {
  /** Platform secret key for live mode. */
  liveSecretKey: string;
  /** Platform secret key for test mode. */
  testSecretKey: string;
  fetch?: FetchFn;
}

export class StripeProvider implements PaymentProvider {
  readonly id = 'stripe' as const;

  readonly capabilities: ProviderCapabilities = {
    paymentMethods: ['card', 'wallet', 'bank_redirect'],
    subscriptions: true,
    subscriptionUpdates: 'full',
    proration: true,
    refunds: 'partial',
    multiCurrency: true,
    usageBilling: true,
    checkoutHandoffKinds: ['redirect'],
    merchantOfRecord: 'platform',
    disputeHandledBy: 'merchant',
    threeDS: true,
  };

  private readonly fetchFn: FetchFn;

  constructor(private readonly opts: StripeProviderOptions) {
    this.fetchFn = opts.fetch ?? globalThis.fetch;
  }

  // ─── Checkout ──────────────────────────────────────────────────────────────

  async createCheckout(input: CreateCheckoutInput): Promise<CheckoutRecord> {
    const lineTotals = input.lines.map((line) => multiplyMoney(line.amount, line.quantity));
    const total = sumMoney(lineTotals);
    const fee = applicationFee(total, input.ctx.applicationFeeBps);

    const body: FormObject = {
      mode: 'payment',
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      client_reference_id: input.idempotencyKey,
      line_items: input.lines.map((line) => ({
        quantity: line.quantity,
        price_data: {
          currency: line.amount.currency.toLowerCase(),
          unit_amount: line.amount.amountMinor,
          product_data: { name: line.name },
        },
      })),
      payment_intent_data: {
        // Omitted entirely on a BYO account (Stripe rejects it — we are not the
        // platform there) and when the rate is zero, so a misconfigured fee never
        // silently becomes an explicit zero-fee charge.
        application_fee_amount:
          supportsApplicationFee(input.ctx) && fee.amountMinor > 0 ? fee.amountMinor : undefined,
        metadata: input.metadata,
      },
      customer_email: input.customer.email,
      customer: input.customer.providerCustomerRef,
      metadata: input.metadata,
    };

    const session = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: '/v1/checkout/sessions',
      body: formEncode(body),
      ctx: input.ctx,
      idempotencyKey: input.idempotencyKey,
    });

    return this.toCheckoutRecord(session, total);
  }

  async createSubscriptionCheckout(input: CreateSubscriptionCheckoutInput): Promise<CheckoutRecord> {
    const body: FormObject = {
      mode: 'subscription',
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      client_reference_id: input.idempotencyKey,
      line_items: [{ price: input.planRef, quantity: input.quantity }],
      subscription_data: {
        // Percentage, not an absolute amount: a subscription's charge amount
        // varies over its life (proration, quantity changes), so an absolute fee
        // fixed at checkout would drift out of line with the invoice. Omitted on
        // BYO for the same reason as the one-off fee above.
        application_fee_percent:
          supportsApplicationFee(input.ctx) && input.ctx.applicationFeeBps > 0
            ? input.ctx.applicationFeeBps / 100
            : undefined,
        trial_period_days: input.trialDays,
        metadata: input.metadata,
      },
      customer_email: input.customer.email,
      customer: input.customer.providerCustomerRef,
      metadata: input.metadata,
    };

    const session = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: '/v1/checkout/sessions',
      body: formEncode(body),
      ctx: input.ctx,
      idempotencyKey: input.idempotencyKey,
    });

    // A subscription checkout has no fixed total up front (trials, proration),
    // so report the session's own amount_total when Stripe provides one.
    const currency = digString(session, 'currency') ?? 'usd';
    const amountTotal = digNumber(session, 'amount_total') ?? 0;
    return this.toCheckoutRecord(session, money(amountTotal, currency.toUpperCase()));
  }

  private toCheckoutRecord(session: Record<string, unknown>, amount: Money): CheckoutRecord {
    const url = asString(session['url']);
    if (url === undefined || url === '') {
      throw new PaymentError(
        'invalid_request',
        'Stripe checkout session came back without a redirect url',
        { provider: 'stripe' },
      );
    }
    const id = asString(session['id']);
    if (id === undefined) {
      throw new PaymentError('invalid_request', 'Stripe checkout session came back without an id', {
        provider: 'stripe',
      });
    }
    return {
      provider: 'stripe',
      providerRef: id,
      handoff: { kind: 'redirect', url },
      amount,
      raw: session,
    };
  }

  // ─── Payments ──────────────────────────────────────────────────────────────

  async getPayment(paymentRef: string, ctx: ConnectContext): Promise<PaymentRecord> {
    // Accept either a PaymentIntent or a Checkout Session id, because the app's
    // return page holds whichever one it started with.
    if (paymentRef.startsWith('cs_')) {
      const session = await this.request<Record<string, unknown>>({
        method: 'GET',
        path: `/v1/checkout/sessions/${encodeURIComponent(paymentRef)}`,
        ctx,
      });
      const intentRef = digFirstString(session, 'payment_intent');
      if (intentRef !== undefined) return this.getPayment(intentRef, ctx);

      // A subscription-mode session has no PaymentIntent of its own.
      const paid = digString(session, 'payment_status') === 'paid';
      return {
        provider: 'stripe',
        providerRef: paymentRef,
        status: paid ? 'succeeded' : 'processing',
        amount: money(
          digNumber(session, 'amount_total') ?? 0,
          (digString(session, 'currency') ?? 'usd').toUpperCase(),
        ),
        raw: session,
      };
    }

    const intent = await this.request<Record<string, unknown>>({
      method: 'GET',
      path: `/v1/payment_intents/${encodeURIComponent(paymentRef)}`,
      ctx,
    });

    const record: PaymentRecord = {
      provider: 'stripe',
      providerRef: asString(intent['id']) ?? paymentRef,
      status: mapIntentStatus(asString(intent['status'])),
      amount: money(
        digNumber(intent, 'amount') ?? 0,
        (digString(intent, 'currency') ?? 'usd').toUpperCase(),
      ),
      raw: intent,
    };
    const failureCode = digFirstString(intent, 'last_payment_error.decline_code', 'last_payment_error.code');
    if (failureCode !== undefined) record.failureCode = failureCode;
    return record;
  }

  async refundPayment(input: RefundInput): Promise<RefundRecord> {
    const body: FormObject = {
      payment_intent: input.paymentRef,
      amount: input.amount?.amountMinor,
      // Stripe only accepts a fixed vocabulary here; anything else is a 400. Our
      // free-text reason goes to metadata instead so it is never lost.
      reason: normaliseRefundReason(input.reason),
      metadata: input.reason !== undefined ? { app_reason: input.reason } : undefined,
      // Hand our cut back proportionally, so a refund does not leave the platform
      // holding a fee on money the customer got back.
      refund_application_fee: true,
    };

    const refund = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: '/v1/refunds',
      body: formEncode(body),
      ctx: input.ctx,
      idempotencyKey: input.idempotencyKey,
    });

    const record: RefundRecord = {
      provider: 'stripe',
      providerRef: asString(refund['id']) ?? '',
      status: mapRefundStatus(asString(refund['status'])),
      raw: refund,
    };
    const amountMinor = digNumber(refund, 'amount');
    const currency = digString(refund, 'currency');
    if (amountMinor !== undefined && currency !== undefined) {
      record.amount = money(amountMinor, currency.toUpperCase());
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
    const atPeriodEnd = opts.atPeriodEnd ?? true;
    const sub = atPeriodEnd
      ? await this.request<Record<string, unknown>>({
          method: 'POST',
          path: `/v1/subscriptions/${encodeURIComponent(subscriptionRef)}`,
          body: formEncode({ cancel_at_period_end: true }),
          ctx,
        })
      : await this.request<Record<string, unknown>>({
          method: 'DELETE',
          path: `/v1/subscriptions/${encodeURIComponent(subscriptionRef)}`,
          ctx,
        });
    return toSubscriptionRecord(sub, subscriptionRef);
  }

  // ─── Connect onboarding ────────────────────────────────────────────────────

  /**
   * `GET /v1/account` with the merchant's own key.
   *
   * Works with a restricted key and returns everything the settings row needs —
   * whether they can actually charge, their country and their currency — so a
   * pasted key is validated and described in one round trip.
   */
  async verifyMerchantCredential(ctx: ConnectContext): Promise<ConnectedAccountRecord> {
    const account = await this.request<Record<string, unknown>>({
      method: 'GET',
      path: '/v1/account',
      ctx,
    });
    return toConnectedAccountRecord(account);
  }

  async createConnectedAccount(input: ConnectOnboardInput): Promise<ConnectedAccountRecord> {
    // `type` is deprecated in favour of explicit `controller` properties. These
    // three reproduce what `type=express` used to mean — Stripe hosts onboarding
    // and the merchant dashboard, the platform pays Stripe's fees and carries
    // payment losses — without inheriting the legacy alias.
    //
    // Worth knowing if this is ever read back: `type=express` sets
    // `controller.fees.payer` to `application_express`, whereas setting the
    // controller directly yields plain `application`. Never branch on that
    // string's exact value.
    const body: FormObject = {
      country: input.country.toUpperCase(),
      email: input.email,
      controller: {
        stripe_dashboard: { type: 'express' },
        fees: { payer: 'application' },
        losses: { payments: 'application' },
      },
      business_profile: { name: input.businessName },
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
      metadata: { microdolphin_reference_id: input.referenceId },
    };

    const account = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: '/v1/accounts',
      body: formEncode(body),
      mode: input.mode,
    });
    return toConnectedAccountRecord(account);
  }

  async getConnectedAccount(accountRef: string, mode: PaymentMode): Promise<ConnectedAccountRecord> {
    const account = await this.request<Record<string, unknown>>({
      method: 'GET',
      path: `/v1/accounts/${encodeURIComponent(accountRef)}`,
      mode,
    });
    return toConnectedAccountRecord(account);
  }

  async createOnboardingLink(
    accountRef: string,
    mode: PaymentMode,
    urls: { returnUrl: string; refreshUrl: string },
  ): Promise<{ url: string; expiresAt?: Date }> {
    const link = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: '/v1/account_links',
      body: formEncode({
        account: accountRef,
        refresh_url: urls.refreshUrl,
        return_url: urls.returnUrl,
        type: 'account_onboarding',
      }),
      mode,
    });
    const url = asString(link['url']);
    if (url === undefined) {
      throw new PaymentError('invalid_request', 'Stripe account link came back without a url', {
        provider: 'stripe',
      });
    }
    const expiresAt = epochSecondsToDate(link['expires_at']);
    return expiresAt !== undefined ? { url, expiresAt } : { url };
  }

  // ─── Webhooks ──────────────────────────────────────────────────────────────

  /**
   * Verify `Stripe-Signature`: HMAC-SHA256 over `${timestamp}.${rawBody}`.
   *
   * The timestamp is inside the signed payload, so an attacker cannot replay an
   * old delivery with a fresh timestamp without also forging the MAC. The
   * tolerance window bounds how long a captured-and-held delivery stays usable.
   */
  verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string>,
    secret: string,
  ): boolean {
    const header = headers['stripe-signature'];
    if (header === undefined || secret === '') return false;

    let timestamp: string | undefined;
    const candidates: string[] = [];
    for (const part of header.split(',')) {
      const [key, value] = part.trim().split('=', 2);
      if (value === undefined) continue;
      if (key === 't') timestamp = value;
      // v1 only. v0 is Stripe's legacy test-mode scheme and must not be accepted.
      if (key === 'v1') candidates.push(value);
    }
    if (timestamp === undefined || candidates.length === 0) return false;

    const sentAt = Number.parseInt(timestamp, 10);
    if (!Number.isFinite(sentAt)) return false;
    const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - sentAt);
    if (ageSeconds > STRIPE_SIGNATURE_TOLERANCE_SECONDS) return false;

    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody.toString('utf8')}`)
      .digest('hex');
    const expectedBuf = Buffer.from(expected, 'hex');

    // A signature list means a rotating secret; any match is valid.
    return candidates.some((candidate) => {
      const received = Buffer.from(candidate, 'hex');
      if (received.length !== expectedBuf.length) return false;
      return timingSafeEqual(
        expectedBuf as unknown as Uint8Array,
        received as unknown as Uint8Array,
      );
    });
  }

  /** Stripe carries its event id in the body, so `headers` is unused here. */
  parseWebhookEvent(rawBody: Buffer, _headers: Record<string, string> = {}): PaymentEvent {
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch (cause) {
      throw new PaymentError('invalid_request', 'Stripe webhook body was not JSON', {
        provider: 'stripe',
        cause,
      });
    }

    const nativeType = digString(payload, 'type') ?? '';
    const object = asRecord(dig(payload, 'data.object')) ?? {};
    const type = mapStripeEventType(nativeType, object);

    const event: PaymentEvent = {
      type,
      provider: 'stripe',
      providerEventId: digString(payload, 'id') ?? '',
      occurredAt: epochSecondsToDate(dig(payload, 'created')) ?? new Date(),
      raw: payload,
    };

    // `account` is present on Connect deliveries and is how the relay maps an
    // event to a project. Absent on platform-level events.
    const account = digString(payload, 'account');
    if (account !== undefined) event.connectedAccountRef = account;

    const ref = stripeProviderRef(nativeType, object);
    if (ref !== undefined) event.providerRef = ref;

    const projectRef = stripeProjectRef(object);
    if (projectRef !== undefined) event.projectRef = projectRef;

    if (type === 'provider.unmapped') event.nativeType = nativeType;

    const amountMinor = digNumber(object, 'amount_total') ?? digNumber(object, 'amount');
    const currency = digString(object, 'currency');
    if (amountMinor !== undefined && currency !== undefined) {
      event.amount = money(amountMinor, currency.toUpperCase());
    }

    return event;
  }

  // ─── Transport ─────────────────────────────────────────────────────────────

  private secretKeyFor(mode: PaymentMode): string {
    const key = mode === 'live' ? this.opts.liveSecretKey : this.opts.testSecretKey;
    if (key === '') {
      throw new PaymentError(
        'authentication_failed',
        `Stripe ${mode}-mode platform secret key is not configured`,
        { provider: 'stripe' },
      );
    }
    return key;
  }

  private async request<T>(args: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    path: string;
    body?: string;
    /** Present for merchant-scoped calls; omitted for platform-level ones. */
    ctx?: ConnectContext;
    mode?: PaymentMode;
    idempotencyKey?: string;
  }): Promise<T> {
    const mode = args.ctx?.mode ?? args.mode ?? 'test';
    const merchantKey = args.ctx?.accessToken;

    const headers: Record<string, string> = {
      // BYO: authenticate AS the merchant with their own restricted key.
      // Connect: authenticate as the platform and name the account in a header.
      Authorization: `Bearer ${merchantKey ?? this.secretKeyFor(mode)}`,
      'Stripe-Version': STRIPE_API_VERSION,
    };
    if (args.body !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    // Sending Stripe-Account alongside a merchant's own key would tell Stripe to
    // act on a connected account of THEIRS, which is not what we mean.
    if (args.ctx !== undefined && merchantKey === undefined) {
      headers['Stripe-Account'] = args.ctx.connectedAccountRef;
    }
    if (args.idempotencyKey !== undefined) {
      headers['Idempotency-Key'] = args.idempotencyKey;
    }

    const req = {
      fetch: this.fetchFn,
      method: args.method,
      url: `${STRIPE_API_BASE}${args.path}`,
      headers,
      provider: 'stripe',
    };
    return providerRequest<T>(args.body !== undefined ? { ...req, body: args.body } : req);
  }
}

// ─── Pure mapping helpers ────────────────────────────────────────────────────

/**
 * Can we take a platform fee on this call?
 *
 * Only under Connect. `application_fee_amount` and `application_fee_percent` are
 * platform-only parameters; on a merchant's own account — which is exactly what a
 * BYO key gives us — Stripe rejects them outright. The presence of a merchant key
 * is therefore the signal, rather than a config flag that could disagree with
 * which credential is actually being used.
 */
export function supportsApplicationFee(ctx: ConnectContext): boolean {
  return ctx.accessToken === undefined;
}

export function mapIntentStatus(status: string | undefined): PaymentStatus {
  switch (status) {
    case 'succeeded':
      return 'succeeded';
    case 'processing':
      return 'processing';
    case 'canceled':
      return 'canceled';
    case 'requires_payment_method':
    case 'requires_confirmation':
    case 'requires_action':
    case 'requires_capture':
      return 'requires_action';
    default:
      return 'failed';
  }
}

function mapRefundStatus(status: string | undefined): RefundRecord['status'] {
  if (status === 'succeeded') return 'succeeded';
  if (status === 'failed' || status === 'canceled') return 'failed';
  return 'pending';
}

export function mapSubscriptionStatus(status: string | undefined): SubscriptionStatus {
  switch (status) {
    case 'trialing':
      return 'trialing';
    case 'active':
      return 'active';
    case 'past_due':
      return 'past_due';
    case 'paused':
      return 'paused';
    case 'canceled':
      return 'canceled';
    case 'unpaid':
      return 'halted';
    case 'incomplete':
    case 'incomplete_expired':
      return 'mandate_pending';
    default:
      return 'canceled';
  }
}

function toSubscriptionRecord(sub: Record<string, unknown>, fallbackRef: string): SubscriptionRecord {
  const record: SubscriptionRecord = {
    provider: 'stripe',
    providerRef: asString(sub['id']) ?? fallbackRef,
    status: mapSubscriptionStatus(asString(sub['status'])),
    cancelAtPeriodEnd: asBoolean(sub['cancel_at_period_end']) ?? false,
    raw: sub,
  };
  const start = epochSecondsToDate(sub['current_period_start']);
  const end = epochSecondsToDate(sub['current_period_end']);
  if (start !== undefined) record.currentPeriodStart = start;
  if (end !== undefined) record.currentPeriodEnd = end;
  return record;
}

function toConnectedAccountRecord(account: Record<string, unknown>): ConnectedAccountRecord {
  const record: ConnectedAccountRecord = {
    provider: 'stripe',
    providerAccountRef: asString(account['id']) ?? '',
    chargesEnabled: asBoolean(account['charges_enabled']) ?? false,
    payoutsEnabled: asBoolean(account['payouts_enabled']) ?? false,
    raw: account,
  };
  const country = asString(account['country']);
  const currency = asString(account['default_currency']);
  const disabled = digString(account, 'requirements.disabled_reason');
  if (country !== undefined) record.country = country.toUpperCase();
  if (currency !== undefined) record.defaultCurrency = currency.toUpperCase();
  if (disabled !== undefined) record.disabledReason = disabled;
  return record;
}

function normaliseRefundReason(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  const allowed = new Set(['duplicate', 'fraudulent', 'requested_by_customer']);
  return allowed.has(reason) ? reason : 'requested_by_customer';
}

/**
 * Native Stripe event -> canonical type.
 *
 * `checkout.session.completed` is deliberately mode-sensitive: the same event
 * means "a one-off payment landed" or "a subscription started" depending on the
 * session's mode, and collapsing the two is how a subscription signup gets
 * fulfilled as a single purchase.
 */
export function mapStripeEventType(
  nativeType: string,
  object: Record<string, unknown>,
): PaymentEventType {
  switch (nativeType) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return asString(object['mode']) === 'subscription'
        ? 'subscription.created'
        : 'payment.succeeded';
    case 'checkout.session.async_payment_failed':
      return 'payment.failed';
    case 'payment_intent.succeeded':
      return 'payment.succeeded';
    case 'payment_intent.payment_failed':
      return 'payment.failed';
    case 'payment_intent.requires_action':
      return 'payment.requires_action';
    case 'payment_intent.canceled':
      return 'payment.canceled';
    case 'charge.refunded':
      return 'refund.succeeded';
    case 'refund.failed':
      return 'refund.failed';
    // `refund.updated` deliberately falls through to unmapped: it fires for
    // both success and failure, so mapping it to either one invents a signal.
    case 'customer.subscription.created':
      return 'subscription.created';
    case 'customer.subscription.updated':
      return 'subscription.updated';
    case 'customer.subscription.deleted':
      return 'subscription.canceled';
    case 'invoice.paid':
    case 'invoice.payment_succeeded':
      return 'subscription.renewed';
    case 'invoice.payment_failed':
      return 'subscription.payment_failed';
    case 'charge.dispute.created':
      return 'dispute.created';
    case 'account.updated':
      return 'account.updated';
    default:
      return 'provider.unmapped';
  }
}

/** The metadata key the broker stamps on everything it creates. */
export const PROJECT_METADATA_KEY = 'md_project_id';

/**
 * Our project id, read back from whichever metadata bag this object carries.
 *
 * Stripe copies a Checkout Session's `subscription_data.metadata` onto the
 * subscription and `payment_intent_data.metadata` onto the PaymentIntent, but an
 * invoice carries its own, so several locations are worth checking before giving
 * up and falling back to account-based routing.
 */
export function stripeProjectRef(object: Record<string, unknown>): string | undefined {
  return digFirstString(
    object,
    `metadata.${PROJECT_METADATA_KEY}`,
    `subscription_details.metadata.${PROJECT_METADATA_KEY}`,
    `parent.subscription_details.metadata.${PROJECT_METADATA_KEY}`,
    `lines.data.0.metadata.${PROJECT_METADATA_KEY}`,
  );
}

/**
 * The object an event is *about*, chosen so that every event describing the same
 * underlying payment or subscription carries the SAME ref.
 *
 * This matters because Stripe fires both `checkout.session.completed` and
 * `payment_intent.succeeded` for one hosted-checkout purchase. They have
 * different event ids, so event-id dedup alone will not collapse them — giving
 * both the PaymentIntent ref lets the app's state transition be idempotent.
 */
export function stripeProviderRef(
  nativeType: string,
  object: Record<string, unknown>,
): string | undefined {
  if (nativeType.startsWith('checkout.session.')) {
    return asString(object['mode']) === 'subscription'
      ? digFirstString(object, 'subscription')
      : digFirstString(object, 'payment_intent') ?? asString(object['id']);
  }
  if (nativeType.startsWith('invoice.')) {
    // Stripe relocated this field in 2025; read both shapes so the parser works
    // regardless of the connected account's own API version.
    return digFirstString(
      object,
      'subscription',
      'parent.subscription_details.subscription',
    );
  }
  if (nativeType === 'charge.refunded') {
    return digFirstString(object, 'payment_intent') ?? asString(object['id']);
  }
  if (nativeType === 'charge.dispute.created') {
    return digFirstString(object, 'payment_intent', 'charge') ?? asString(object['id']);
  }
  return asString(object['id']);
}
