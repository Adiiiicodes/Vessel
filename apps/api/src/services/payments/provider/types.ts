// The provider-agnostic payment contract.
//
// Shape follows the convergent prior art — ActiveMerchant (2006) through
// Omnipay, Medusa's AbstractPaymentProvider, Adyen's unified /payments and
// Hyperswitch's connector traits all settle on the same small verb set plus a
// typed escape hatch. Two rules carried over from all of them:
//
//   1. Normalize the universal 80% into guaranteed typed fields; attach the
//      untouched provider payload as `raw` for the rest. Never a "we handle
//      everything" promise, never a bare JSON bag.
//   2. Closed discriminated unions for anything a caller branches on, so a
//      missing case is a compile error rather than a production gap.
//
// Only the v1 surface is declared here. Manual capture is deliberately absent:
// Stripe's capture window varies by payment method while Razorpay hard
// auto-refunds an uncaptured authorization at ~3 days, so v1 is automatic
// capture only and the asymmetry never reaches a call site.

import type { Money } from './money.js';

export type ProviderId =
  | 'stripe'
  | 'razorpay'
  | 'paypal'
  | 'paddle'
  | 'lemonsqueezy'
  | 'dodo'
  | 'phonepe'
  | 'cashfree';

/** Only the providers this build actually ships an adapter for. */
export const IMPLEMENTED_PROVIDERS: readonly ProviderId[] = ['stripe', 'razorpay'];

export type PaymentMethodType =
  | 'card'
  | 'upi'
  | 'netbanking'
  | 'wallet'
  | 'bank_redirect'
  | 'bank_transfer';

/** test never moves real money; live does. Bound to a project, enforced by the broker. */
export type PaymentMode = 'test' | 'live';

export type PaymentStatus =
  | 'requires_action'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'canceled';

/**
 * Subscription lifecycle. `mandate_pending` and `mandate_revoked` exist for
 * India: an RBI e-mandate / UPI Autopay subscription is not chargeable until the
 * mandate is authenticated, and the customer can revoke it at their bank
 * entirely outside the app. Neither state has a Stripe analogue, and folding
 * them into `incomplete`/`canceled` loses the distinction that decides whether
 * retrying is even possible.
 */
export type SubscriptionStatus =
  | 'mandate_pending'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'paused'
  | 'canceled'
  | 'halted'
  | 'mandate_revoked';

/**
 * What the client must do after the server creates a checkout.
 *
 * This union is the reason a single "start checkout" return type is impossible:
 * Stripe redirects to a hosted page, Razorpay's Checkout.js opens a modal in
 * place, and Paddle/Lemon Squeezy overlay an iframe. Hyperswitch's `next_action`,
 * Stripe's `next_action` and Adyen's `action` are all the same idea.
 *
 * v1 only ever emits `redirect` — hosted checkout keeps generated apps in PCI
 * SAQ-A, needs no client SDK, and is the only path that works inside an Expo
 * WebView. The other variants exist so adding a provider that needs one is an
 * additive change with a compile error at each site that renders checkout UI.
 */
export type CheckoutHandoff =
  | { kind: 'redirect'; url: string }
  | { kind: 'client_sdk'; provider: ProviderId; publishableKey: string; params: Record<string, unknown> }
  | { kind: 'embedded'; provider: ProviderId; clientSecret: string }
  | { kind: 'overlay'; provider: ProviderId; checkoutUrl: string }
  | { kind: 'no_action_required' };

/**
 * Static per-provider capability declaration.
 *
 * Checked before calling an optional method, and surfaced to both the product UI
 * and the codegen instructions so a generated app never offers a control the
 * provider cannot honour (the concrete case: Razorpay cannot modify a UPI or
 * e-mandate subscription at all, so the UI must offer cancel-and-resubscribe
 * instead of change-plan).
 */
export interface ProviderCapabilities {
  paymentMethods: readonly PaymentMethodType[];
  subscriptions: boolean;
  /** Stripe: full proration + schedules. Razorpay: card-authorized only. */
  subscriptionUpdates: 'full' | 'card_only' | 'none';
  proration: boolean;
  refunds: 'full' | 'partial' | 'none';
  multiCurrency: boolean;
  /** Stripe Meters. Razorpay has no equivalent. */
  usageBilling: boolean;
  checkoutHandoffKinds: readonly CheckoutHandoff['kind'][];
  /** Stripe and Razorpay are PSPs; Paddle, Dodo and Lemon Squeezy are MoR. */
  merchantOfRecord: 'platform' | 'provider';
  disputeHandledBy: 'merchant' | 'provider';
  threeDS: boolean;
}

/**
 * Which connected merchant a call acts on behalf of, and on what terms.
 *
 * Threaded through every mutating method so one adapter instance serves every
 * tenant — the platform credential lives in the adapter, the tenant identity
 * lives in the call. This is what makes Connect work without a per-tenant client.
 */
export interface ConnectContext {
  /** Stripe `acct_…`; Razorpay sub-merchant `acc_…`. */
  connectedAccountRef: string;
  mode: PaymentMode;
  /**
   * Our cut, basis points. Only meaningful where the provider supports a
   * platform fee on the charge itself (Stripe `application_fee_amount`).
   * Razorpay has no such parameter — a partner there bills the sub-merchant
   * its own markup out of band — so the Razorpay adapter ignores this.
   */
  applicationFeeBps: number;
  /**
   * A merchant-supplied bearer credential.
   *
   * Stripe BYO: the merchant's own restricted key (`rk_…`), which Stripe accepts
   * as a bearer token. Razorpay OAuth: the access token the merchant granted our
   * partner app, which expires and is refreshed by the service layer.
   *
   * Absent means "act as the platform" — Stripe Connect's platform key plus a
   * `Stripe-Account` header.
   */
  accessToken?: string;

  /**
   * Razorpay BYO: the merchant's own key pair, sent as HTTP Basic auth.
   *
   * Razorpay has no single-token equivalent of a Stripe restricted key, so a
   * merchant who has not gone through partner OAuth supplies both halves. Takes
   * precedence over `accessToken` when present.
   */
  merchantKeyId?: string;
  merchantKeySecret?: string;
}

export interface CheckoutCustomer {
  email?: string;
  name?: string;
  /** Provider-native customer id, when the app already has one. */
  providerCustomerRef?: string;
}

/** One priced line. `amount` is the UNIT price; the adapter multiplies by quantity. */
export interface CheckoutLine {
  name: string;
  amount: Money;
  quantity: number;
}

export interface CreateCheckoutInput {
  ctx: ConnectContext;
  lines: readonly CheckoutLine[];
  customer: CheckoutCustomer;
  successUrl: string;
  cancelUrl: string;
  /** Caller-generated. Every adapter honours it natively or emulates it. */
  idempotencyKey: string;
  metadata?: Record<string, string>;
}

export interface CreateSubscriptionCheckoutInput {
  ctx: ConnectContext;
  /** Provider-native plan/price id, created ahead of time on the connected account. */
  planRef: string;
  quantity: number;
  customer: CheckoutCustomer;
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
  trialDays?: number;
  metadata?: Record<string, string>;
}

export interface CheckoutRecord {
  provider: ProviderId;
  /** Provider-native id of the checkout session / order / subscription. */
  providerRef: string;
  handoff: CheckoutHandoff;
  amount: Money;
  raw: unknown;
}

export interface PaymentRecord {
  provider: ProviderId;
  providerRef: string;
  status: PaymentStatus;
  amount: Money;
  /**
   * Razorpay settles to INR regardless of the currency charged, so the currency
   * a merchant is paid in is not always the currency the customer saw.
   * Reconciliation that assumes they are equal breaks on exactly that path.
   */
  settlementCurrency?: string;
  failureCode?: string;
  raw: unknown;
}

export interface RefundInput {
  ctx: ConnectContext;
  /** The payment to refund, provider-native. */
  paymentRef: string;
  /** Omit for a full refund. */
  amount?: Money;
  reason?: string;
  idempotencyKey: string;
}

export interface RefundRecord {
  provider: ProviderId;
  providerRef: string;
  status: 'pending' | 'succeeded' | 'failed';
  amount?: Money;
  raw: unknown;
}

export interface SubscriptionRecord {
  provider: ProviderId;
  providerRef: string;
  status: SubscriptionStatus;
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  cancelAtPeriodEnd: boolean;
  raw: unknown;
}

// ─── Merchant onboarding (the platform half of Connect / Partner) ────────────

export interface ConnectOnboardInput {
  /** ISO 3166-1 alpha-2. Decides Stripe vs Razorpay upstream of this call. */
  country: string;
  email: string;
  businessName?: string;
  mode: PaymentMode;
  /** Our own reference, echoed back in provider metadata for reconciliation. */
  referenceId: string;
}

export interface ConnectedAccountRecord {
  provider: ProviderId;
  providerAccountRef: string;
  /** Can this account accept a charge right now? */
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  /** Set when the provider is blocking activation, e.g. outstanding KYC. */
  disabledReason?: string;
  country?: string;
  defaultCurrency?: string;
  raw: unknown;
}

// ─── Webhooks ────────────────────────────────────────────────────────────────

/**
 * The canonical event vocabulary.
 *
 * `provider.unmapped` is the overflow bucket, and it is load-bearing: a provider
 * can ship before every one of its events has a canonical mapping, and an
 * unrecognised event is logged rather than throwing (which, on a webhook
 * endpoint, would turn into a retry storm).
 *
 * `subscription.renewed` is deliberately distinct from `payment.succeeded`.
 * Razorpay fires BOTH `payment.captured` and `subscription.charged` for a single
 * subscription charge, and treating them as one event is how a platform
 * double-credits a customer — the failure mode already present in this
 * codebase's own billing domain.
 */
export type PaymentEventType =
  | 'payment.succeeded'
  | 'payment.failed'
  | 'payment.requires_action'
  | 'payment.canceled'
  | 'refund.succeeded'
  | 'refund.failed'
  | 'subscription.created'
  | 'subscription.renewed'
  | 'subscription.updated'
  | 'subscription.payment_failed'
  | 'subscription.canceled'
  | 'subscription.halted'
  | 'dispute.created'
  | 'account.updated'
  | 'provider.unmapped';

export interface PaymentEvent {
  type: PaymentEventType;
  provider: ProviderId;
  /** Dedup key. Unique per provider; the relay's unique constraint uses it. */
  providerEventId: string;
  /** Which connected merchant this is about — the relay's first routing key. */
  connectedAccountRef?: string;
  /**
   * Our project id, echoed back from the metadata the broker set at checkout.
   *
   * The account alone is not enough: one merchant account can back several of a
   * user's projects, and then an event carrying only the account is ambiguous.
   * Absent on account-level events, which have no project.
   */
  projectRef?: string;
  occurredAt: Date;
  /** The payment / subscription / refund / account the event concerns. */
  providerRef?: string;
  /** Set only when `type` is `provider.unmapped`. */
  nativeType?: string;
  amount?: Money;
  raw: unknown;
}

// ─── The interface ───────────────────────────────────────────────────────────

export interface PaymentProvider {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;

  createCheckout(input: CreateCheckoutInput): Promise<CheckoutRecord>;
  getPayment(paymentRef: string, ctx: ConnectContext): Promise<PaymentRecord>;
  refundPayment(input: RefundInput): Promise<RefundRecord>;

  /** Guarded by `capabilities.subscriptions`. */
  createSubscriptionCheckout?(input: CreateSubscriptionCheckoutInput): Promise<CheckoutRecord>;
  getSubscription?(subscriptionRef: string, ctx: ConnectContext): Promise<SubscriptionRecord>;
  cancelSubscription?(
    subscriptionRef: string,
    ctx: ConnectContext,
    opts?: { atPeriodEnd?: boolean },
  ): Promise<SubscriptionRecord>;

  /**
   * Prove a merchant-supplied credential works, and read back what it is for.
   *
   * Called the moment a user pastes a key, so a typo or a revoked key is a clear
   * error in the settings dialog rather than a failed checkout in front of their
   * first customer. Also populates country and currency without a second call.
   */
  verifyMerchantCredential(ctx: ConnectContext): Promise<ConnectedAccountRecord>;

  createConnectedAccount(input: ConnectOnboardInput): Promise<ConnectedAccountRecord>;
  getConnectedAccount(accountRef: string, mode: PaymentMode): Promise<ConnectedAccountRecord>;
  createOnboardingLink(
    accountRef: string,
    mode: PaymentMode,
    urls: { returnUrl: string; refreshUrl: string },
  ): Promise<{ url: string; expiresAt?: Date }>;

  /**
   * Verify against the RAW request bytes. Must be called before any parse —
   * both providers sign the bytes, so a framework that parsed and re-serialised
   * the body silently invalidates every signature.
   */
  verifyWebhookSignature(rawBody: Buffer, headers: Record<string, string>, secret: string): boolean;

  /**
   * Parse a VERIFIED payload into the canonical event. Never throws on an
   * unknown event type — an unrecognised event becomes `provider.unmapped`,
   * because throwing on a webhook endpoint turns into a day-long retry storm.
   *
   * Headers are needed as well as the body: Razorpay carries its event id in
   * `x-razorpay-event-id` rather than in the payload.
   */
  parseWebhookEvent(rawBody: Buffer, headers: Record<string, string>): PaymentEvent;
}
