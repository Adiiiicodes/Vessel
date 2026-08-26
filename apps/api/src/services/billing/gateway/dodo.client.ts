// Dodo Payments (Merchant of Record) thin REST client — see
// DODO_PAYMENTS_INTEGRATION_PLAN.md §7.2 for the interface contract this
// implements. Modeled closely on the now-removed stripe.client.ts (D1 —
// Stripe deleted, no live customers): no SDK, built-in `fetch`, reads
// `process.env` directly (not the typed `config` object) so unit tests
// don't trigger `parseEnv()`, and every method degrades to a thrown,
// classifiable error rather than a 500 when the gateway isn't configured.
// The injectable-`fetch` constructor option follows razorpay.client.ts so
// tests never hit the network.
//
// AUDIT: never log full request/response bodies here — only an explicit
// allow-list of IDs, matching the existing rule at billing.service.ts:1480
// ("never dump the full webhook payload into warn logs"). This file has no
// logger at all: every failure is surfaced as a thrown Error whose message
// is limited to the HTTP status plus the gateway's own short error message,
// never the raw request or response body.

type FetchFn = typeof fetch;
type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/**
 * `proration_billing_mode` values accepted by `POST /subscriptions/{id}/change-plan`
 * and `POST /subscriptions/{id}/change-plan/preview`.
 *
 * Verified 2026-08-01 against docs.dodopayments.com/api-reference/subscriptions/change-plan.
 * `do_not_bill` was missing from the original hand-written union.
 */
export type DodoProrationMode =
  | 'prorated_immediately'
  | 'full_immediately'
  | 'difference_immediately'
  | 'do_not_bill';

interface DodoGatewayOptions {
  fetch?: FetchFn;
}

interface DodoApiError {
  message?: string;
  error?: string;
  code?: string;
}

export interface DodoCustomer {
  customer_id: string;
}

export interface DodoCheckoutSession {
  session_id: string;
  checkout_url: string;
}

export interface DodoPortalSession {
  link: string;
}

/**
 * Shape of `GET /checkouts/{session_id}`.
 *
 * VERIFIED 2026-08-23 against test.dodopayments.com by creating a session and
 * reading it back. An unpaid session returns
 * `{ id, payment_id: null, payment_status: null, customer_name,
 *    customer_email, created_at }`.
 *
 * This is what makes checkout reconciliation possible without a webhook: the
 * session id is persisted on the subscription row at checkout time
 * (`dodo_checkout_session_id`), so we can always ask Dodo what became of it.
 * Fields beyond the verified ones pass through the index signature.
 */
export interface DodoCheckoutSessionStatus {
  id: string;
  payment_id: string | null;
  /** null while unpaid; Dodo's payment states otherwise (`succeeded`, `failed`, …). */
  payment_status: string | null;
  customer_email?: string | null;
  customer_name?: string | null;
  created_at?: string;
  [key: string]: unknown;
}

/**
 * Shape of `GET /payments/{payment_id}`. `subscription_id` is the field
 * reconciliation needs — it is how a completed checkout maps to the Dodo
 * subscription that must be written onto our row. Left open via the index
 * signature: the full response is not in the plan's verified facts, and the
 * reconciler treats a missing `subscription_id` as "not settled yet" rather
 * than an error.
 */
export interface DodoPayment {
  payment_id: string;
  status?: string;
  subscription_id?: string | null;
  customer?: { customer_id: string };
  metadata?: Record<string, string>;
  [key: string]: unknown;
}

/**
 * Shape of `GET /subscriptions/{id}`. Known lifecycle states per the plan's
 * verified facts (§2.4): `active` (renewing), `on_hold` (renewal/plan-change
 * charge failed), `failed` (terminal, initial mandate failed). Webhook-only
 * states (`cancelled`, `expired`) can also appear here once reached. Kept as
 * `string` rather than a closed union — the full field list on this response
 * is not verified (not in the plan's §2/§17 excerpts), so unlisted fields
 * pass through via the index signature instead of being silently dropped.
 */
export interface DodoSubscription {
  subscription_id: string;
  status: string;
  product_id?: string;
  quantity?: number;
  customer?: { customer_id: string };
  metadata?: Record<string, string>;
  next_billing_date?: string;
  previous_billing_date?: string;
  cancel_at_next_billing_date?: boolean;
  [key: string]: unknown;
}

/**
 * GUESS — flagged for sandbox verification (plan §3 V6 is explicitly open on
 * plan-change webhook behaviour, and the preview response shape is not in
 * the verified facts at all). Named fields are a best-effort reconstruction
 * from the `change-plan` request shape; the index signature keeps unknown
 * fields available rather than dropping them.
 */
export interface DodoChangePreview {
  subscription_id?: string;
  product_id?: string;
  proration_billing_mode?: string;
  total_amount?: number;
  currency?: string;
  next_billing_date?: string;
  [key: string]: unknown;
}

export interface DodoOnDemandMandate {
  subscription_id: string;
  payment_link?: string;
}

export interface DodoChargeResult {
  payment_id: string;
}

/**
 * THE SINGLE SOURCE OF TRUTH for "are we in Dodo test or live mode".
 *
 * This used to be decided in two places that disagreed: `baseUrl()` picked the
 * LIVE host only on `DODO_ENVIRONMENT === 'live_mode'` (so anything else, incl.
 * unset, meant TEST), while billing.service.ts's own copy of
 * `resolveDodoEnvironment()` returned `'live'` unless the value was exactly
 * `'test_mode'` (so anything else, incl. unset, meant LIVE catalogue rows).
 *
 * An unset or misspelled `DODO_ENVIRONMENT` therefore sent LIVE product ids to
 * the TEST API — a 404/422 at checkout with nothing in the logs pointing at the
 * env var. Both readers now derive from this one function, so they cannot drift.
 *
 * Unset/unrecognised resolves to TEST: the failure mode of accidentally running
 * test-mode in production is a loud, harmless "product not found", whereas
 * accidentally running live-mode in staging bills real cards.
 */
export function resolveDodoEnvironment(): 'test' | 'live' {
  return process.env.DODO_ENVIRONMENT === 'live_mode' ? 'live' : 'test';
}

/**
 * Audit-2026-07-27 (mirrors stripe.client.ts:47): build the redirect URL from
 * a caller override or the configured base. No hardcoded prod fallback — a
 * deployment with neither var configured fails loudly here rather than
 * silently sending Dodo checkout traffic back to production.
 *
 * 2026-08-23: prefer `APP_FRONTEND_URL` over `APP_BASE_URL`. Every path passed
 * here (`/billing/subscribe/return`, `/billing/topup/return`) is a **frontend**
 * page, but `APP_BASE_URL` is the API origin — on the testing box it is
 * `https://testing.microdolphin.com` while the app is served from
 * `https://app.microdolphin.com`. A customer who paid was redirected to a 404
 * on the API host and never saw a confirmation. It went unnoticed only because
 * no checkout had ever completed (see the free→paid 400 in `changePlan`).
 * `APP_BASE_URL` stays as the fallback so a deployment that only sets that one
 * keeps working exactly as before.
 */
function resolveRedirectUrl(override: string | undefined, path: string): string {
  if (override) return override;
  const base = (process.env.APP_FRONTEND_URL || process.env.APP_BASE_URL)?.replace(/\/+$/, '');
  if (!base) {
    throw new Error(
      'APP_FRONTEND_URL is not configured — set APP_FRONTEND_URL (or APP_BASE_URL) or pass an override',
    );
  }
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

/** Append a query param to a redirect URL, preserving any existing query string. */
function withQueryParam(url: string, key: string, value: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`;
}

export class DodoGateway {
  private readonly fetchFn: FetchFn;

  constructor(opts: DodoGatewayOptions = {}) {
    this.fetchFn = opts.fetch ?? globalThis.fetch;
  }

  isConfigured(): boolean {
    return !!process.env.DODO_PAYMENTS_API_KEY;
  }

  /**
   * Base URL is derived from `DODO_ENVIRONMENT` via the shared
   * `resolveDodoEnvironment()`, never from a dedicated env var (plan §7.1) —
   * one fewer place for test/live to drift apart.
   */
  private baseUrl(): string {
    return resolveDodoEnvironment() === 'live'
      ? 'https://live.dodopayments.com'
      : 'https://test.dodopayments.com';
  }

  /**
   * Shared fetch wrapper. Every network-hitting method funnels through here,
   * so the `isConfigured()` gate and error-shape are enforced in one place
   * (matches stripe.client.ts's `post()`/`get()` pattern).
   *
   * Response parsing tolerates an empty body (`res.text()` first, parse only
   * if non-empty) because several endpoints here (`change-plan`,
   * `cancel-change-plan`, the `cancel_at_next_billing_date` PATCH) are used
   * for their side effect only and Dodo's exact response shape for those is
   * unverified — failing to parse a 200-with-empty-body would be a worse bug
   * than tolerating it.
   */
  private async request<T>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> {
    const apiKey = process.env.DODO_PAYMENTS_API_KEY;
    if (!apiKey) throw new Error('dodo_not_configured');

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    const res = await this.fetchFn(`${this.baseUrl()}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as DodoApiError;
      throw new Error(
        `dodo_api_error: ${res.status} ${errBody.message ?? errBody.error ?? res.statusText}`,
      );
    }

    const text = await res.text().catch(() => '');
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** `customer_id` (existing customer) or `email` (Dodo creates one at checkout) — one is required. */
  private buildCustomerRef(
    customerId: string | undefined,
    customerEmail: string | undefined,
  ): { customer_id: string } | { email: string } {
    if (customerId) return { customer_id: customerId };
    if (customerEmail) return { email: customerEmail };
    throw new Error('dodo_checkout_missing_customer: pass customerId or customerEmail');
  }

  // ── Customers ──────────────────────────────────────────────────────────

  async createCustomer(a: { email: string; name?: string }): Promise<DodoCustomer> {
    return this.request<DodoCustomer>('POST', '/customers', {
      email: a.email,
      ...(a.name ? { name: a.name } : {}),
    });
  }

  /**
   * `returnUrl` is passed straight through as an override when given; unlike
   * the checkout flows below, the portal's `return_url` query param is
   * optional at the API level (plan §2.2), so we don't force `APP_BASE_URL`
   * to be configured just to open a portal session with no override.
   */
  async createPortalSession(a: { customerId: string; returnUrl?: string }): Promise<DodoPortalSession> {
    const params = new URLSearchParams();
    if (a.returnUrl) params.set('return_url', a.returnUrl);
    const qs = params.toString();
    return this.request<DodoPortalSession>(
      'POST',
      `/customers/${encodeURIComponent(a.customerId)}/customer-portal/session${qs ? `?${qs}` : ''}`,
    );
  }

  // ── Checkout ───────────────────────────────────────────────────────────

  /**
   * Hosted checkout for a subscription. `return_url` always carries
   * `subscription_id` in the query string in addition to `metadata`
   * (plan §7.6) — the return page polls our API for authoritative status,
   * because the webhook can land after the redirect.
   */
  async createSubscriptionCheckout(a: {
    userId: string;
    subscriptionId: string;
    productId: string;
    customerId?: string;
    customerEmail?: string;
    countryCode: string;
  }): Promise<DodoCheckoutSession> {
    const customer = this.buildCustomerRef(a.customerId, a.customerEmail);
    const returnUrl = withQueryParam(
      resolveRedirectUrl(undefined, '/billing/subscribe/return'),
      'subscription_id',
      a.subscriptionId,
    );
    return this.request<DodoCheckoutSession>('POST', '/checkouts', {
      product_cart: [{ product_id: a.productId, quantity: 1 }],
      customer,
      billing_address: { country: a.countryCode },
      return_url: returnUrl,
      metadata: { user_id: a.userId, subscription_id: a.subscriptionId, kind: 'subscription' },
    });
  }

  /** Hosted checkout for a top-up purchase. Mirrors createSubscriptionCheckout — see plan §7.8. */
  async createTopupCheckout(a: {
    userId: string;
    topupId: string;
    productId: string;
    customerId?: string;
    customerEmail?: string;
    countryCode: string;
    credits: number;
  }): Promise<DodoCheckoutSession> {
    const customer = this.buildCustomerRef(a.customerId, a.customerEmail);
    const returnUrl = withQueryParam(
      resolveRedirectUrl(undefined, '/billing/topup/return'),
      'topup_id',
      a.topupId,
    );
    return this.request<DodoCheckoutSession>('POST', '/checkouts', {
      product_cart: [{ product_id: a.productId, quantity: 1 }],
      customer,
      billing_address: { country: a.countryCode },
      return_url: returnUrl,
      // GUESS: plan §7.8 doesn't require `credits` in metadata, only
      // { user_id, topup_id, kind }, but the caller-facing interface (§7.2)
      // takes `credits` as an argument, so we thread it through for
      // correlation/debugging. Harmless if Dodo ignores unknown metadata keys.
      metadata: { user_id: a.userId, topup_id: a.topupId, kind: 'topup', credits: String(a.credits) },
    });
  }

  // ── Subscriptions ──────────────────────────────────────────────────────

  /**
   * Read back a hosted-checkout session. Used by subscription/topup
   * reconciliation to settle a row the webhook never arrived for — see
   * `BillingService.reconcilePendingSubscription`.
   */
  async getCheckoutSession(sessionId: string): Promise<DodoCheckoutSessionStatus> {
    return this.request<DodoCheckoutSessionStatus>(
      'GET',
      `/checkouts/${encodeURIComponent(sessionId)}`,
    );
  }

  /** Read a payment — reconciliation reads `subscription_id` off it. */
  async getPayment(paymentId: string): Promise<DodoPayment> {
    return this.request<DodoPayment>('GET', `/payments/${encodeURIComponent(paymentId)}`);
  }

  async getSubscription(id: string): Promise<DodoSubscription> {
    return this.request<DodoSubscription>('GET', `/subscriptions/${encodeURIComponent(id)}`);
  }

  /**
   * VERIFIED 2026-08-01 against the live API reference: this is **POST**, not
   * PATCH. It was written as PATCH from the plan's prose, which would have
   * made every Dodo upgrade/downgrade fail at the gateway.
   * `product_id`, `quantity` and `proration_billing_mode` are all required.
   */
  async changePlan(a: {
    subscriptionId: string;
    productId: string;
    quantity: number;
    prorationMode: DodoProrationMode;
  }): Promise<void> {
    await this.request<unknown>(
      'POST',
      `/subscriptions/${encodeURIComponent(a.subscriptionId)}/change-plan`,
      {
        product_id: a.productId,
        quantity: a.quantity,
        proration_billing_mode: a.prorationMode,
      },
    );
  }

  /**
   * VERIFIED 2026-08-01: the path is `/change-plan/preview` (not
   * `/preview-change-plan`), and `quantity` + `proration_billing_mode` are
   * REQUIRED alongside `product_id` — sending `product_id` alone 422s. The
   * preview must be quoted with the same proration mode the real change will
   * use, or the amount shown to the user is not the amount they get charged.
   */
  async previewChangePlan(a: {
    subscriptionId: string;
    productId: string;
    quantity: number;
    prorationMode: DodoProrationMode;
  }): Promise<DodoChangePreview> {
    return this.request<DodoChangePreview>(
      'POST',
      `/subscriptions/${encodeURIComponent(a.subscriptionId)}/change-plan/preview`,
      {
        product_id: a.productId,
        quantity: a.quantity,
        proration_billing_mode: a.prorationMode,
      },
    );
  }

  /**
   * VERIFIED 2026-08-01: `DELETE /subscriptions/{id}/change-plan/scheduled`
   * (204 No Content, no body) — not `POST .../cancel-change-plan`.
   */
  async cancelScheduledChange(subscriptionId: string): Promise<void> {
    await this.request<unknown>(
      'DELETE',
      `/subscriptions/${encodeURIComponent(subscriptionId)}/change-plan/scheduled`,
    );
  }

  /**
   * VERIFIED 2026-08-01: `PATCH /subscriptions/{id}` accepts BOTH
   * `cancel_at_next_billing_date` (stay active to the end of the paid period)
   * and `status` (SubscriptionStatus enum, which includes `cancelled` — an
   * immediate termination). The previous implementation threw
   * `dodo_immediate_cancel_not_verified` for the immediate case because the
   * plan's excerpt only documented the former; both are real, so both are
   * implemented.
   *
   * `atPeriodEnd: false` ends access NOW and is not refund-bearing — Dodo
   * issues no automatic proration credit on an immediate cancel, so prefer
   * `true` for ordinary user-initiated churn and reserve `false` for abuse
   * or dispute handling.
   */
  async cancelSubscription(a: { subscriptionId: string; atPeriodEnd: boolean }): Promise<void> {
    await this.request<unknown>(
      'PATCH',
      `/subscriptions/${encodeURIComponent(a.subscriptionId)}`,
      a.atPeriodEnd ? { cancel_at_next_billing_date: true } : { status: 'cancelled' },
    );
  }

  // ── PAYG on-demand mandate ─────────────────────────────────────────────

  /** Body shape confirmed by the plan's verified facts (KEY FACTS / §17). */
  async createOnDemandMandate(a: {
    userId: string;
    productId: string;
    customerId: string;
    countryCode: string;
    capCents: number;
  }): Promise<DodoOnDemandMandate> {
    return this.request<DodoOnDemandMandate>('POST', '/subscriptions', {
      product_id: a.productId,
      quantity: 1,
      customer: { customer_id: a.customerId },
      billing: { country: a.countryCode },
      metadata: { user_id: a.userId, kind: 'payg' },
      on_demand: { mandate_only: true, product_price: a.capCents },
    });
  }

  /**
   * Idempotency: `Idempotency-Key: overflow_${overflowChargeId}` mirrors the
   * existing Stripe PAYG protection against cron re-runs double-charging
   * (stripe.client.ts `chargeOverflowOffSession`, `overflow_<id>` key). If
   * Dodo does not honour this header, the real protection is the DB-level
   * guard that refuses to charge an overflow row whose status is not
   * 'pending' (monthly-payg-billing.job.ts) — the header is defense in
   * depth, not the sole safeguard.
   *
   * GUESS: `product_price` as the charge-amount field name is not confirmed
   * for this endpoint specifically — the plan's verified facts only say
   * "custom amount for PAYG overflow" (KEY FACTS) without naming the field.
   * We reuse `product_price` for consistency with the mandate-creation body
   * above (`on_demand.product_price`); confirm the real field name against
   * the sandbox before relying on this in production.
   */
  async chargeOnDemand(a: {
    subscriptionId: string;
    amountCents: number;
    overflowChargeId: string;
    userId: string;
  }): Promise<DodoChargeResult> {
    return this.request<DodoChargeResult>(
      'POST',
      `/subscriptions/${encodeURIComponent(a.subscriptionId)}/charge`,
      {
        product_price: a.amountCents,
        metadata: { user_id: a.userId, overflow_charge_id: a.overflowChargeId, kind: 'payg' },
      },
      `overflow_${a.overflowChargeId}`,
    );
  }

  // ── Maintenance (PM6, DODO_PAYMENTS_INTEGRATION_PLAN.md §6.1/§13.1) ──────
  // Additive-only: neither method below changes any existing signature.

  /**
   * Direct (non-checkout) subscription creation for the maintenance product.
   * Mirrors `createOnDemandMandate`'s body shape but omits `on_demand` —
   * this is a real, immediately-billed recurring subscription (quantity =
   * number of maintained apps), not a zero-charge mandate.
   *
   * GUESS: whether a customer with no saved payment method gets a
   * `payment_link` back from this endpoint (vs. a hard 400) is unverified —
   * same class of gap as `createOnDemandMandate`'s own `payment_link?`
   * field, reused here for exactly that reason. Treat a present
   * `payment_link` as "send the user there to add a card before the
   * subscription activates"; treat its absence as "charged immediately
   * against the customer's existing payment method." Needs P0-style sandbox
   * verification before this is trusted in production.
   */
  async createDirectSubscription(a: {
    userId: string;
    productId: string;
    quantity: number;
    customerId: string;
    countryCode: string;
    kind: string;
  }): Promise<DodoOnDemandMandate> {
    return this.request<DodoOnDemandMandate>('POST', '/subscriptions', {
      product_id: a.productId,
      quantity: a.quantity,
      customer: { customer_id: a.customerId },
      billing: { country: a.countryCode },
      metadata: { user_id: a.userId, kind: a.kind },
    });
  }

  /**
   * VERIFIED 2026-08-01 — and the original guess was WRONG. `quantity` is NOT
   * a field on `PatchSubscriptionRequest`; the documented body is
   * billing / cancel_at_next_billing_date / cancel_reason /
   * cancellation_comment / cancellation_feedback / credit_entitlement_cart /
   * customer_business_name / customer_name / disable_on_demand / metadata /
   * next_billing_date / status / subscription_period_count /
   * subscription_period_interval / tax_id. A bare `{ quantity }` PATCH would
   * therefore have been accepted-and-ignored or rejected — either way the
   * maintenance subscription would never have re-priced, so every app added
   * after the first was maintained for free and every app removed kept
   * billing.
   *
   * The fix is the fallback this file's own note already predicted: route
   * through `POST /subscriptions/{id}/change-plan` with the SAME product and
   * the new quantity. `prorated_immediately` is correct in both directions —
   * adding an app mid-cycle charges only the remaining-days share, removing
   * one credits it back.
   */
  async updateSubscriptionQuantity(a: {
    subscriptionId: string;
    productId: string;
    quantity: number;
  }): Promise<void> {
    await this.changePlan({
      subscriptionId: a.subscriptionId,
      productId: a.productId,
      quantity: a.quantity,
      prorationMode: 'prorated_immediately',
    });
  }
}

export const dodoGateway = new DodoGateway();
