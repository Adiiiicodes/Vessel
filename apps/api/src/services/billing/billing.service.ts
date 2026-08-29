// Billing service — orchestrates subscription lifecycle, topup, PAYG billing
// Called by webhook consumer after payment events are verified

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import { AppError } from '@vessel/shared';
import { BillingRepository } from './billing.repository.js';
import { WalletService } from './wallet.service.js';
import { GatewayService } from './gateway.service.js';
import { Plan } from './models/plan.model.js';
import {
  PlanFeatureService,
  planFeaturesFromRecord,
  type PlanFeatures,
} from './plan-features.js';
import { Subscription } from './models/subscription.model.js';
import { Wallet } from './models/wallet.model.js';
import { getBaseCreditCost, parseActionType } from './utils/credit-calculator.util.js';
import { computeCreditsFromCost, loadPricingConfigFromEnv } from './utils/cost-pricing.util.js';
import {
  classifyPromptCost,
  OpenRouterError as ClassifierError,
  type ClassifierResult,
} from './utils/prompt-classifier.util.js';
import {
  getCachedClassifierResult,
  setCachedClassifierResult,
  allowClassifierCall,
} from './utils/wallet-classifier-cache.util.js';
import { paygCreditsToCents } from './utils/payg.util.js';
import { resolveRazorpayTopupPaisePerCredit } from './utils/razorpay-topup.util.js';
import { RazorpayClient, resolveRazorpayCredentials } from './gateway/razorpay.client.js';
import {
  dodoGateway,
  resolveDodoEnvironment,
  type DodoChangePreview,
  type DodoCheckoutSession,
  type DodoProrationMode,
} from './gateway/dodo.client.js';
import { adapters } from './gateway/adapters/index.js';
import type {
  PaymentGateway,
  DeductionResult,
  PlanRecord,
  SubscriptionRecord,
  MonthlyOverflowChargeRecord,
} from './types/billing.types.js';
import type {
  CreateSubscriptionBody,
  DeductCreditsBody,
  InitiateTopupBody,
  PlanDto,
  WalletDto,
} from './types/billing.dto.js';

/**
 * Generic charge/refund payload shape shared by every non-Razorpay provider
 * (`handlePaymentRefunded`'s `else` branch). Originally modeled on Stripe's
 * `charge.refunded` payload; Dodo's `refund.succeeded` is assumed (GUESS,
 * unverified — plan §3 V5) to mirror the same cumulative-amount shape, which
 * is why the field names below still read as Stripe's.
 */
interface ChargeRefundEventData {
  id?: string;
  amount?: number;
  amount_refunded?: number;
  payment_intent?: string;
  refunded?: boolean;
  metadata?: { topup_id?: string; user_id?: string };
}

/**
 * §6.2 ladder rung + §9.6 currency guard: two fields the routes/DTO
 * workstream (owned separately, landing alongside this change) may or may
 * not have widened `CreateSubscriptionBodySchema` with yet. Typed as a local
 * superset — every extra field is optional — so `createSubscription` /
 * `changePlan` compile and work correctly whether or not the shared DTO has
 * been widened: `credits` selects a non-base credit-tier rung; the currency
 * guard reads a client-supplied `billing_currency` display toggle and NEVER
 * trusts it for the actual charge currency (see the guard itself, below).
 */
type CreateSubscriptionBodyExt = CreateSubscriptionBody & {
  credits?: number;
  billing_currency?: string;
};

interface PreviewPlanChangeBody {
  plan_code: string;
  billing_period?: 'monthly' | 'annual';
  /**
   * Target credit-ladder rung. `PlanChangePreviewQuerySchema` has always
   * accepted this, but this interface omitted it — so the route parsed it and
   * the service then silently priced every preview at the plan's BASE rung.
   */
  credits?: number;
}

const SUBSCRIPTION_PERIOD_FALLBACK_MONTHS = 1;

/**
 * PAYG mandate placeholder ceiling used only when a subscription enables
 * PAYG without ever having set `payg_monthly_cap_cents` (default 0 means
 * "disabled" per wallet.service.ts's audit note — a mandate can't be created
 * at a $0 ceiling). $100 is a conservative starting authorisation; the user
 * can raise it later via `updatePaygCap`, which — above this ceiling —
 * requires a fresh mandate per §7.9.
 */
const DEFAULT_PAYG_MANDATE_CAP_CENTS = 10000;

// The `dodo_products` catalogue key ('test' | 'live', migration 044) now comes
// from the SAME resolver the API client uses to pick its host — see
// gateway/dodo.client.ts. The local copy that used to live here defaulted the
// other way (live), so an unset DODO_ENVIRONMENT looked up live product ids and
// sent them to the test API.

/**
 * §7.0 refactor: `handlePaymentDisputed` used to hard-return on
 * `provider !== 'stripe'` — silently never freezing the wallet on a Dodo
 * chargeback (plan §7.10 calls generalising this guard "mandatory, not
 * optional"). Unlike `subscription.updated` (see `handleSubscriptionUpdated`
 * below), the actual freeze logic here (`setWalletFrozen` + a ledger marker)
 * is not provider-specific — only the payment-id extraction and topup lookup
 * are, and both are now handled generically via the adapter +
 * `findTopupPurchaseByProviderPaymentId`. So Dodo gets real support, not
 * just a logged skip. Razorpay stays out of the allow-list because Razorpay
 * never dispatches a `payment_disputed` action today (its
 * `normalizeEventType` map has no dispute mapping) — this is a defensive
 * allow-list, not a behaviour change for Razorpay. Stripe is gone
 * (DODO_PAYMENTS_INTEGRATION_PLAN.md D1) so it is no longer a member.
 */
const DISPUTE_SUPPORTED_PROVIDERS = new Set<PaymentGateway>(['dodo']);

/**
 * Audit-Pass2-2026-05-06: detect a Postgres unique-violation (`23505`) on a
 * specific named constraint. Used to catch the race window on the
 * `subscriptions(user_id) WHERE status IN (...)` partial unique index added
 * by migration 009 without accidentally swallowing 23505 errors from any
 * other constraint (UUID collisions, idempotency uniques, etc.).
 */
function isUniqueViolation(err: unknown, constraint: string): boolean {
  if (err === null || typeof err !== 'object') return false;
  const e = err as { code?: unknown; constraint?: unknown };
  return e.code === '23505' && e.constraint === constraint;
}

/**
 * Audit-Pass2-2026-05-06 LOW: classify a thrown error as a "soft" gateway
 * error that the caller can swallow (transient gateway 5xx, missing API
 * keys) vs. anything else that must propagate. The previous catch-all
 * silently swallowed `APP_BASE_URL is not configured` and returned a topup /
 * subscription with no `payment_url`, leaving the user with a blank
 * checkout screen and no error code to debug.
 */
function isSoftGatewayError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.startsWith('razorpay_not_configured') ||
    message.startsWith('razorpay_api_error') ||
    // dodo.client.ts throws exactly these two prefixes for "no API key" and
    // "gateway returned non-2xx" — the Dodo analogues of the Razorpay pair
    // above. Everything else Dodo throws (dodo_checkout_missing_customer,
    // dodo_immediate_cancel_not_verified, DODO_PRODUCT_NOT_CONFIGURED, and
    // APP_BASE_URL misconfig) is a real bug/misconfiguration and must
    // propagate, not be swallowed into a silent pending row.
    message.startsWith('dodo_not_configured') ||
    // Only TRANSIENT Dodo failures are soft. A 4xx means we sent Dodo a request
    // it cannot accept — a permanent bug in our payload — and swallowing it
    // leaves the user with a `pending` row, no payment_url, and a generic
    // "something went wrong" in the UI while the real reason sits in a warn
    // log nobody reads. That is exactly how the missing-`name` 422 above
    // survived: unreachable behind an earlier 400, then silent once reached.
    // 429 stays soft — it is rate limiting, not a bad request.
    isTransientDodoApiError(message)
  );
}

/**
 * A Dodo customer id that the CURRENT environment has never heard of.
 *
 * Customer ids are per-environment; our `dodo_customer_id` column is not. So
 * switching DODO_ENVIRONMENT makes every stored id invalid, and Dodo reports
 * that as `404 Customer cus_... not found`. Callers treat this as "mint a new
 * one and retry" rather than a failure.
 */
function isDodoCustomerNotFound(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /dodo_api_error:\s*404/.test(message) && /customer/i.test(message);
}

/**
 * `dodo.client.ts` throws `dodo_api_error: <status> <body>`. Transient = no
 * status parsed (network/shape), 429, or any 5xx. Everything else is ours to fix.
 */
function isTransientDodoApiError(message: string): boolean {
  if (!message.startsWith('dodo_api_error')) return false;
  const status = /dodo_api_error:\s*(\d{3})/.exec(message)?.[1];
  if (!status) return true;
  return status === '429' || status.startsWith('5');
}

/** Compute a fallback period when the provider payload omits dates. */
/**
 * The customer's chosen currency IS the payment-method choice, and it selects
 * the gateway: INR -> Razorpay (UPI/RuPay/Indian cards), USD -> Dodo.
 *
 * This replaced country-derived routing. The frontend no longer collects a
 * country, so an Indian customer choosing USD still had `country_code: 'IN'`
 * derived for them and was routed to Razorpay, failing with "Razorpay plan ID
 * not configured".
 *
 * Arbitrage note: INR is freely selectable, but Razorpay only settles Indian
 * instruments, so a foreign card simply fails at the gateway. The real gate is
 * the payment instrument, not a country string the client supplies.
 */
function gatewayForCurrency(currency: 'USD' | 'INR'): PaymentGateway {
  return currency === 'INR' ? 'razorpay' : 'dodo';
}

/**
 * Absolute URL of a **frontend** page, for gateway redirect/callback params.
 *
 * `APP_BASE_URL` is the API origin (`https://testing.microdolphin.com`), not
 * the app the customer is looking at (`https://app.microdolphin.com`), so
 * interpolating it into a return URL sent the payer to a 404 after a
 * successful charge. `APP_FRONTEND_URL` is the right var; `APP_BASE_URL`
 * remains the fallback for deployments that only set that one. Throwing on
 * neither beats the previous template-literal, which happily produced the
 * string `"undefined/billing/topup/return?..."` and handed it to Razorpay.
 *
 * Mirrors `resolveRedirectUrl` in gateway/dodo.client.ts — kept as two small
 * copies rather than a shared import because the gateway client is
 * deliberately free of service-layer imports.
 */
function frontendUrl(path: string): string {
  const base = (process.env.APP_FRONTEND_URL || process.env.APP_BASE_URL)?.replace(/\/+$/, '');
  if (!base) {
    throw new Error(
      'APP_FRONTEND_URL is not configured — set APP_FRONTEND_URL (or APP_BASE_URL)',
    );
  }
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * Does this row correspond to a subscription the gateway actually knows about?
 *
 * The `free` plan is bookkeeping only — it is inserted with a `provider` (so
 * the column is never null) but no gateway call is ever made for it, so its
 * `*_subscription_id` stays NULL. A `pending` row from an abandoned checkout
 * is the same shape. Neither can be "changed" at the gateway; both must go
 * through a fresh checkout instead. See the call site in `changePlan`.
 */
function hasGatewaySubscription(
  existing: SubscriptionRecord,
  gateway: PaymentGateway,
): boolean {
  return getProviderSubscriptionId(existing, gateway) !== null;
}

/** The provider-side subscription id stored on a row, or null if never attached. */
function getProviderSubscriptionId(
  sub: SubscriptionRecord,
  provider: PaymentGateway,
): string | null {
  return provider === 'razorpay' ? sub.rzp_subscription_id : sub.dodo_subscription_id;
}

/**
 * §7.7 proration rule, shared by the real plan change and its preview.
 *
 * A genuine tier upgrade/downgrade charges/credits only the difference now; a
 * cadence switch (monthly↔annual) on the SAME plan is a normal proration
 * against remaining cycle time.
 *
 * This lives in one place deliberately: Dodo's preview endpoint quotes an
 * amount FOR A GIVEN proration mode, so if the preview and the change ever
 * disagree the user is shown a number they will not be charged.
 */
function dodoProrationMode(samePlan: boolean): DodoProrationMode {
  return samePlan ? 'prorated_immediately' : 'difference_immediately';
}

function fallbackPeriod(now: Date): { start: Date; end: Date } {
  const end = new Date(now);
  end.setMonth(end.getMonth() + SUBSCRIPTION_PERIOD_FALLBACK_MONTHS);
  return { start: now, end };
}

/**
 * How many monthly credits a subscription actually grants.
 *
 * `plans.monthly_credits` is only the BASE rung of the credit ladder. A
 * subscriber who bought a higher rung (Pro 400/800/1500/3000, Business
 * 600/1200/…) has that rung recorded on `subscriptions.credit_tier_credits`,
 * and it is what they paid for.
 *
 * Reading the plan column directly is the T33 bug: a customer on the 3000-credit
 * rung paying $690/mo would be granted 100. Every credit-grant site — first
 * activation, renewal, and plan change — must go through here.
 */
function grantedMonthlyCredits(
  sub: { credit_tier_credits?: number | null },
  plan: { monthly_credits: number },
): number {
  const rung = sub.credit_tier_credits;
  return typeof rung === 'number' && rung > 0 ? rung : plan.monthly_credits;
}

/**
 * Estimate-source weights based on how many cost-captured generations a
 * project has. The classifier path runs only when its weight > 0, so the
 * 5+ branch saves us the OpenRouter call entirely once history is reliable.
 */
function getEstimateWeights(sampleSize: number): { classifier: number; historical: number } {
  if (sampleSize <= 0) return { classifier: 1.0, historical: 0.0 };
  if (sampleSize < 5)  return { classifier: 0.5, historical: 0.5 };
  return                       { classifier: 0.0, historical: 1.0 };
}

// Outlier-detection knobs. Hardcoded for now — easy to lift to env vars later
// if production needs tuning.
const OUTLIER_RECENT_WINDOW = 5;
const OUTLIER_HIGH_RATIO = 2.0;
const OUTLIER_LOW_RATIO = 0.5;
/** When this many of the last OUTLIER_RECENT_WINDOW are outliers, force re-classify. */
const OUTLIER_TRIGGER_COUNT = 2;

export class BillingService {
  private readonly repo: BillingRepository;
  private readonly walletSvc: WalletService;
  private readonly gatewaySvc: GatewayService;
  private readonly razorpayClient: RazorpayClient | null;


  constructor(
    private readonly db: Pool,
    private readonly log: FastifyBaseLogger,
    // Optional — BACKEND.md entry 20 (classifier caching/rate-limit). Absent
    // in most unit tests and a couple of call sites that predate this entry;
    // both wallet-classifier-cache.util helpers no-op without it, so the
    // classifier behaves exactly as it did before this entry when redis is
    // not supplied.
    private readonly redis?: Redis,
  ) {
    this.repo = new BillingRepository(db);
    this.walletSvc = new WalletService(db, log);
    this.gatewaySvc = new GatewayService(db);
    // Which Razorpay credential set is active is decided in ONE place
    // (resolveRazorpayCredentials) so test and live can never drift apart —
    // Razorpay serves both from the same API host, so the key pair is the only
    // thing standing between a test checkout and a real charge.
    const rzp = resolveRazorpayCredentials();
    this.razorpayClient = rzp.keyId && rzp.keySecret
      ? new RazorpayClient({ keyId: rzp.keyId, keySecret: rzp.keySecret })
      : null;
  }

  // ─── Dodo helpers ────────────────────────────────────────────────────────

  /**
   * §7.6 step 4 / §7.9: ensure a durable Dodo customer id exists for this
   * user BEFORE any checkout/mandate call — this is the durable correlation
   * key and must not depend on webhook metadata surviving (plan §3 V1 is
   * unconfirmed). Reused by createSubscription, initiateTopup,
   * enablePaygMandate and updatePaygCap so a customer is created at most
   * once per user, never re-created on a later purchase.
   *
   * Returns undefined only when the user has no email on file — callers
   * either fall back to passing `customerEmail` straight to the checkout
   * call (Dodo creates the customer itself at checkout time — see
   * dodo.client.ts's `buildCustomerRef`) or reject outright when an email is
   * mandatory (mandate creation has no such fallback on the Dodo API).
   */
  private async ensureDodoCustomerId(
    userId: string,
    opts: { forceNew?: boolean } = {},
  ): Promise<string | undefined> {
    if (!opts.forceNew) {
      const prefs = await this.repo.findPaymentPreferencesByUserId(userId);
      if (prefs?.dodo_customer_id) return prefs.dodo_customer_id;
    }

    const identity = await this.repo.findUserIdentityById(userId);
    if (!identity?.email) return undefined;

    // `name` is REQUIRED by Dodo's POST /customers — omitting it returns
    // 422 "missing field `name`", which is how every first-time checkout
    // failed once the free→paid path started actually reaching this call.
    // Fall back to the email's local part: a customer record with a
    // placeholder name is worth infinitely more than no customer at all,
    // and Dodo's own hosted checkout collects the real name at payment time.
    const customer = await dodoGateway.createCustomer({
      email: identity.email,
      name: identity.name?.trim() || identity.email.split('@')[0] || 'Customer',
    });
    await this.repo.setDodoCustomerId(userId, customer.customer_id);
    return customer.customer_id;
  }

  // ─── Plans ─────────────────────────────────────────────────────────────────

  async listPlans(): Promise<PlanDto[]> {
    const records = await this.repo.findAllActivePlans();
    return records.map((r) => Plan.fromRecord(r).toDto());
  }

  /**
   * The caller's plan flags + tier — the primitive `fastify.requirePlanFeature`
   * and any entitlement endpoint resolve against. Cached in Redis for ~60s when a
   * client was supplied; never throws (a lookup failure degrades to free, so a
   * billing hiccup denies a premium feature instead of 500ing the request).
   */
  async getPlanFeaturesForUser(userId: string): Promise<PlanFeatures> {
    return new PlanFeatureService(this.repo, this.log, this.redis).forUser(userId);
  }

  // ─── Wallet ────────────────────────────────────────────────────────────────

  /**
   * I5+I9: bootstrap wallet inside a single transaction that also writes the
   * `subscription_credit_reset` ledger entry for the initial monthly grant.
   * Without the ledger entry, SUM(direction-signed amount_credits) drifts from
   * `monthly_credits_remaining` — making the ledger unauditable.
   */
  async getWallet(userId: string): Promise<WalletDto> {
    const existing = await this.repo.findWalletByUserId(userId);
    if (existing) return Wallet.fromRecord(existing).toDto();

    let initialMonthlyCredits = 0;
    let activeSubId: string | null = null;
    const activeSub = await this.repo.findActiveSubscriptionByUserId(userId);
    if (activeSub) {
      activeSubId = activeSub.id;
      const plan = await this.repo.findPlanById(activeSub.plan_id);
      if (plan) initialMonthlyCredits = plan.monthly_credits;
    }

    const client = await this.repo.beginTransaction();
    try {
      const created = await this.repo.createWallet(userId, initialMonthlyCredits, client);
      if (initialMonthlyCredits > 0 && activeSubId) {
        await this.repo.insertLedgerTransaction({
          userId,
          walletId: created.id,
          subscriptionId: activeSubId,
          amountCredits: initialMonthlyCredits,
          direction: 'credit',
          transactionType: 'subscription_credit_reset',
          creditSource: 'monthly',
          paygMultiplier: 1.0,
          client,
        });
      }
      await this.repo.commitTransaction(client);
      return Wallet.fromRecord(created).toDto();
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }
  }

  // ─── Subscription ──────────────────────────────────────────────────────────

  /**
   * Create a pending subscription and assign payment gateway. For paid plans we
   * also call the gateway client (Stripe checkout / Cashfree order) so the
   * frontend can redirect into the hosted checkout. Free plans are activated
   * synchronously since there's no payment to wait for.
   */
  async createSubscription(userId: string, body: CreateSubscriptionBodyExt): Promise<SubscriptionRecord & {
    payment_url?: string;
  }> {
    const plan = await this.repo.findPlanByCode(body.plan_code);
    if (!plan) throw new Error(`Plan '${body.plan_code}' not found`);

    if (body.billing_mode === 'postpaid' && !plan.supports_payg) {
      throw new Error('Postpaid / PAYG is not available on this plan');
    }

    const isFree = plan.monthly_price_usd === 0;

    // Audit-2026-05-06 CRITICAL: reject if the user already has a non-terminal
    // subscription (active / past_due / pending). Without this guard, a user
    // could replay POST /billing/subscription with plan_code=free to refill
    // their monthly credits — the free branch's createWallet upserts and
    // overwrites monthly_credits_remaining unconditionally.
    //
    // Exception: a 'pending' row from an abandoned paid-plan checkout (no
    // payment ever taken) is displaced when the user selects the free plan.
    const existing = await this.repo.findExistingSubscriptionByUserId(userId);
    if (existing) {
      if (isFree && existing.status === 'pending') {
        // Cancel the stuck pending row so the INSERT below succeeds against
        // the partial unique index on (user_id) WHERE status IN ('active',
        // 'past_due', 'pending').
        await this.repo.updateSubscriptionStatus(existing.id, 'canceled');
      } else {
        // Audit-Pass2-2026-05-06 LOW: do not leak the existing subscription's
        // UUID in the error response (it ends up both in the API body and in
        // centralised logs). `status` is enough for the frontend to guide the
        // user; the frontend can refetch GET /billing/subscription if it needs
        // the ID.
        throw new AppError('Active subscription already exists', {
          code: 'SUBSCRIPTION_EXISTS',
          statusCode: 409,
          details: { status: existing.status },
        });
      }
    }

    const countryCode = body.country_code.toUpperCase();
    if (!(await this.repo.countryCodeExists(countryCode))) {
      throw new AppError(`Country '${body.country_code}' is not supported`, {
        code: 'INVALID_COUNTRY_CODE',
        statusCode: 400,
      });
    }

    // §9.6 anti-arbitrage currency guard. Currency is DERIVED from billing
    // country, never accepted as a free client choice: INR list prices are
    // PPP-set (deliberately below the USD price for purchasing-power
    // reasons), so a free currency toggle would let any non-Indian buyer
    // check out at Indian pricing. The frontend may show both prices for
    // comparison (§9.6), but the CHARGE currency is bound to `country_code`
    // and enforced here, server-side, where the client can't bypass it.
    // The old guard derived currency FROM country and rejected any mismatch.
    // That is now backwards: the customer picks a currency (which picks the
    // gateway) and the country is derived from it, so an Indian customer paying
    // in USD via Dodo is the normal case, not an error. Razorpay refusing
    // foreign instruments is the real arbitrage gate — see gatewayForCurrency.

    const gateway = await this.gatewaySvc.assignGatewayForUser({
      userId,
      countryCode,
      ...(body.billing_currency
        ? { gatewayOverride: gatewayForCurrency(body.billing_currency) }
        : {}),
    });

    // §6.2 + §7.6: resolve the ladder rung and the Dodo catalogue product
    // BEFORE inserting anything.
    //
    // Doing this after the INSERT is exactly how the row gets orphaned:
    // findDodoProduct throws DODO_PRODUCT_NOT_CONFIGURED (503), the catch
    // around the gateway call only swallows *soft* errors and rethrows this
    // one, and nothing cancels the `pending` row that was just written. That
    // row then blocks every subsequent attempt through the
    // `idx_subscriptions_user_id_active_unique` partial index — the user is
    // wedged until someone clears it by hand. Validate first, write second.
    const billingPeriod = body.billing_period ?? 'monthly';
    let creditTierCredits = plan.monthly_credits;
    let dodoProductId: string | undefined;

    if (!isFree && gateway === 'dodo') {
      // An explicitly requested non-base rung must exist in `plan_credit_tiers`
      // — never silently fall back to the base rung for a rung the caller asked
      // for and that doesn't exist.
      if (body.credits !== undefined && body.credits !== plan.monthly_credits) {
        const tiers = await this.repo.findCreditTiersByPlanCode(plan.code);
        const tier = tiers.find((t) => t.credits === body.credits);
        if (!tier) {
          throw new AppError(
            `Credit tier ${body.credits} is not available for plan '${plan.code}'`,
            { code: 'INVALID_CREDIT_TIER', statusCode: 400 },
          );
        }
        creditTierCredits = body.credits;
      }

      if (dodoGateway.isConfigured()) {
        const product = await this.repo.findDodoProduct({
          environment: resolveDodoEnvironment(),
          kind: 'subscription',
          planCode: plan.code,
          billingPeriod,
          credits: creditTierCredits,
        });
        dodoProductId = product.dodo_product_id;
      }
    }

    const now = new Date();
    const { end: periodEnd } = fallbackPeriod(now);
    let sub: SubscriptionRecord;
    try {
      sub = await this.repo.createSubscription({
        userId,
        planId: plan.id,
        billingMode: body.billing_mode,
        provider: gateway,
        periodStart: now,
        periodEnd,
        paygMonthlyCap: body.payg_monthly_cap_cents ?? 0,
        initialStatus: isFree ? 'active' : 'pending',
      });
    } catch (err) {
      // Audit-Pass2-2026-05-06 HIGH: race-condition backstop. Migration 009 adds
      // a unique partial index `idx_subscriptions_user_id_active_unique` so two
      // concurrent POSTs from the same user can't both pass the
      // `findExistingSubscriptionByUserId` guard. The losing INSERT raises
      // Postgres `23505` (`unique_violation`) on that constraint — translate it
      // into the same SUBSCRIPTION_EXISTS error the application-level guard
      // emits, so the API contract is identical for the sequential and
      // race-window cases.
      if (isUniqueViolation(err, 'idx_subscriptions_user_id_active_unique')) {
        throw new AppError('Active subscription already exists', {
          code: 'SUBSCRIPTION_EXISTS',
          statusCode: 409,
        });
      }
      throw err;
    }

    if (isFree) {
      const client = await this.repo.beginTransaction();
      try {
        const wallet = await this.repo.createWallet(userId, plan.monthly_credits, client);
        await this.repo.insertLedgerTransaction({
          userId,
          walletId: wallet.id,
          subscriptionId: sub.id,
          amountCredits: plan.monthly_credits,
          direction: 'credit',
          transactionType: 'subscription_credit_reset',
          creditSource: 'monthly',
          paygMultiplier: 1.0,
          client,
        });
        await this.repo.commitTransaction(client);
      } catch (err) {
        await this.repo.rollbackTransaction(client).catch(() => undefined);
        throw err;
      }
      this.log.info({ user_id: userId, plan: plan.code, gateway, status: sub.status }, 'subscription_created');
      return sub;
    }

    // B1: call the gateway when keys are configured. If they aren't (dev
    // without secrets, or the SDK isn't installed yet), we leave the row in
    // 'pending' and the frontend can show "checkout not configured" instead of
    // crashing the request — matching the existing dev-friendly behaviour.
    let paymentUrl: string | undefined;
    let subscriptionSessionId: string | undefined;
    try {
      if (gateway === 'razorpay' && this.razorpayClient) {
        const billingPeriod = body.billing_period ?? 'monthly';
        const razorpayPlanId = billingPeriod === 'annual'
          ? plan.razorpay_plan_annual_id
          : plan.razorpay_plan_monthly_id;

        if (!razorpayPlanId) {
          throw new Error(
            `Razorpay plan ID not configured for plan ${plan.code} (${billingPeriod}). Run the seed script first.`,
          );
        }

        const rzpResult = await this.razorpayClient.createSubscriptionCheckoutSession({
          userId,
          subscriptionId: sub.id,
          razorpayPlanId,
          totalCount: 120,
        });

        paymentUrl = rzpResult.payment_url;
        await this.repo.attachGatewayIdsToSubscription(sub.id, {
          rzpSubscriptionId: rzpResult.rzp_subscription_id,
        });
      } else if (gateway === 'dodo' && dodoGateway.isConfigured() && dodoProductId) {
        // Rung validation and catalogue lookup already happened above, before
        // the subscription row was written — see the comment there.

        // §7.6 step 4: ensure a durable Dodo customer id BEFORE checkout.
        //
        // Dodo customer ids are scoped to an ENVIRONMENT, but
        // `user_payment_preferences.dodo_customer_id` is not — so a deployment
        // that switches DODO_ENVIRONMENT hands a test-mode `cus_...` to the
        // live API and every checkout 404s with "Customer not found". Rather
        // than pay for a verification GET on every checkout, treat that one
        // error as "this id belongs to the other environment", mint a fresh
        // customer, and retry exactly once.
        const openCheckout = async (
          customerId: string | undefined,
        ): Promise<DodoCheckoutSession> => {
          const customerEmail = customerId ? undefined : await this.repo.findUserEmailById(userId);
          return dodoGateway.createSubscriptionCheckout({
            userId,
            subscriptionId: sub.id,
            productId: dodoProductId,
            ...(customerId ? { customerId } : {}),
            ...(customerEmail ? { customerEmail } : {}),
            countryCode,
          });
        };

        let session;
        try {
          session = await openCheckout(await this.ensureDodoCustomerId(userId));
        } catch (err) {
          if (!isDodoCustomerNotFound(err)) throw err;
          this.log.warn(
            { user_id: userId },
            'dodo_customer_from_other_environment — minting a fresh one',
          );
          session = await openCheckout(await this.ensureDodoCustomerId(userId, { forceNew: true }));
        }

        paymentUrl = session.checkout_url;
        await this.repo.attachDodoIdsToSubscription(sub.id, {
          dodoCheckoutSessionId: session.session_id,
          creditTierCredits,
        });
      } else {
        this.log.warn({ gateway }, 'gateway_not_configured — subscription left in pending state');
      }
    } catch (err) {
      // Audit-Pass2-2026-05-06 LOW: only swallow recognised soft gateway
      // errors (transient 5xx, missing keys). A misconfig like
      // `APP_BASE_URL is not configured` must propagate so deployers see a
      // clear 500 instead of a silently broken checkout flow.
      if (!isSoftGatewayError(err)) {
        // ...but do not leave the row we just INSERTED behind on the way out.
        // `idx_subscriptions_user_id_active_unique` allows one non-terminal
        // subscription per user, so a stranded `pending` row locks the user
        // out of every future checkout — and it also made changePlan's
        // rollback collide with it (23505) while trying to restore the plan
        // the user actually had. Retire it first, then rethrow.
        await this.repo.updateSubscriptionStatus(sub.id, 'canceled').catch((cleanupErr: unknown) => {
          this.log.error(
            { err: cleanupErr, sub_id: sub.id },
            'gateway_failure_cleanup_failed — subscription row may be stranded',
          );
        });
        throw err;
      }
      this.log.error({ err, gateway, sub_id: sub.id }, 'gateway_subscription_create_failed');
    }

    this.log.info({ user_id: userId, plan: plan.code, gateway, status: sub.status }, 'subscription_created');
    // Refetch to pick up any provider IDs we just attached.
    const refreshed = await this.repo.findSubscriptionById(sub.id);
    const finalSub = refreshed ?? sub;
    return {
      ...finalSub,
      ...(paymentUrl ? { payment_url: paymentUrl } : {}),
      ...(subscriptionSessionId ? { subscription_session_id: subscriptionSessionId } : {}),
    };
  }

  async changePlan(userId: string, body: CreateSubscriptionBodyExt): Promise<SubscriptionRecord & {
    payment_url?: string;
  }> {
    const existing = await this.repo.findExistingSubscriptionByUserId(userId);
    if (!existing) {
      throw new AppError('No active subscription found', {
        code: 'NO_SUBSCRIPTION',
        statusCode: 404,
      });
    }

    const plan = await this.repo.findPlanByCode(body.plan_code);
    if (!plan) {
      throw new AppError(`Plan '${body.plan_code}' not found`, {
        code: 'PLAN_NOT_FOUND',
        statusCode: 400,
      });
    }

    if (existing.plan_id === plan.id && existing.billing_mode === body.billing_mode && existing.status !== 'pending') {
      throw new AppError('Already on this plan', {
        code: 'ALREADY_ON_PLAN',
        statusCode: 400,
      });
    }

    if (body.billing_mode === 'postpaid' && !plan.supports_payg) {
      throw new AppError('Postpaid / PAYG is not available on this plan', {
        code: 'PAYG_NOT_AVAILABLE',
        statusCode: 400,
      });
    }

    const countryCode = body.country_code.toUpperCase();
    if (!(await this.repo.countryCodeExists(countryCode))) {
      throw new AppError(`Country '${body.country_code}' is not supported`, {
        code: 'INVALID_COUNTRY_CODE',
        statusCode: 400,
      });
    }
    const gateway = await this.gatewaySvc.assignGatewayForUser({
      userId,
      countryCode,
      ...(body.billing_currency
        ? { gatewayOverride: gatewayForCurrency(body.billing_currency) }
        : {}),
    });

    const now = new Date();
    const { end: periodEnd } = fallbackPeriod(now);
    const isFree = plan.monthly_price_usd === 0;

    // A subscription row the gateway has never heard of has nothing to
    // "change": the `free` row every account is created with, and a `pending`
    // row from an abandoned checkout, both carry no provider subscription id.
    // handleDodoPlanChange threw DODO_SUBSCRIPTION_NOT_FOUND (400) on exactly
    // that, and handleRazorpayPlanChange would have cancel-then-created a
    // shadow of nothing — so upgrading off the free plan was impossible
    // through the UI, because the frontend sends PATCH for anyone who already
    // has a subscription row and every account has one. Route it to a fresh
    // checkout, which is what the user is actually asking for.
    if (!isFree && !hasGatewaySubscription(existing, gateway)) {
      return await this.upgradeViaFreshCheckout(userId, existing, body);
    }

    // Razorpay paid plan changes use a create-then-cancel flow so the old
    // subscription stays active until payment is confirmed on the new plan.
    if (gateway === 'razorpay' && !isFree) {
      try {
        return await this.handleRazorpayPlanChange(existing, plan, body);
      } catch (err) {
        if (!isSoftGatewayError(err)) throw err;
        this.log.warn({ err, gateway }, 'gateway_not_configured — plan change pending without payment URL');
        return { ...existing };
      }
    }

    // §7.7: Dodo plan changes patch the SAME subscription in place via
    // `PATCH /subscriptions/{id}/change-plan` — no shadow subscription, no
    // payment_url. The frontend must show an in-place success/pending state
    // instead of expecting a redirect (plan §9.3 — a frontend-visible
    // contract change).
    if (gateway === 'dodo' && !isFree) {
      try {
        return await this.handleDodoPlanChange(existing, plan, body);
      } catch (err) {
        if (!isSoftGatewayError(err)) throw err;
        this.log.warn({ err, gateway }, 'gateway_not_configured — plan change pending');
        return { ...existing };
      }
    }

    // Cancel old + insert new atomically. If the INSERT fails the transaction
    // rolls back and the user's existing subscription is restored.
    const client = await this.repo.beginTransaction();
    let sub: SubscriptionRecord;
    try {
      await this.repo.updateSubscriptionStatus(existing.id, 'canceled', client);
      sub = await this.repo.createSubscription({
        userId,
        planId: plan.id,
        billingMode: body.billing_mode,
        provider: gateway,
        periodStart: now,
        periodEnd,
        paygMonthlyCap: body.payg_monthly_cap_cents ?? 0,
        initialStatus: isFree ? 'active' : 'pending',
        client,
      });

      if (isFree) {
        const wallet = await this.repo.createWallet(userId, plan.monthly_credits, client);
        await this.repo.insertLedgerTransaction({
          userId,
          walletId: wallet.id,
          subscriptionId: sub.id,
          amountCredits: plan.monthly_credits,
          direction: 'credit',
          transactionType: 'subscription_credit_reset',
          creditSource: 'monthly',
          paygMultiplier: 1.0,
          client,
        });
      }

      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      if (isUniqueViolation(err, 'idx_subscriptions_user_id_active_unique')) {
        throw new AppError('Active subscription already exists', {
          code: 'SUBSCRIPTION_EXISTS',
          statusCode: 409,
        });
      }
      throw err;
    }

    this.log.info(
      { user_id: userId, old_plan: existing.plan_id, new_plan: plan.code, gateway },
      'plan_changed',
    );

    if (isFree) {
      return sub;
    }

    // DODO_PAYMENTS_INTEGRATION_PLAN.md D1: this tail is only reachable when
    // `isFree` is true (both paid gateways — razorpay/dodo — return early
    // above), and `isFree` already returned just above. It was equally
    // unreachable before Stripe's removal (Stripe's paid branch also
    // returned early via handleStripePlanChange). Left in place rather than
    // deleted — untangling genuinely dead control flow is out of scope for
    // a Stripe-removal change.
    let paymentUrl: string | undefined;
    let subscriptionSessionId: string | undefined;
    try {
      this.log.warn({ gateway }, 'gateway_not_configured — subscription left in pending state');
    } catch (err) {
      if (!isSoftGatewayError(err)) throw err;
      this.log.error({ err, gateway, sub_id: sub.id }, 'gateway_plan_change_failed');
    }

    const refreshed = await this.repo.findSubscriptionById(sub.id);
    const finalSub = refreshed ?? sub;
    return {
      ...finalSub,
      ...(paymentUrl ? { payment_url: paymentUrl } : {}),
      ...(subscriptionSessionId ? { subscription_session_id: subscriptionSessionId } : {}),
    };
  }

  /**
   * Settle a `pending` subscription by asking Dodo what happened, instead of
   * waiting for a webhook that may never arrive.
   *
   * The webhook is the primary path and stays authoritative — this is the
   * safety net under it. It matters because a missed webhook is not a cosmetic
   * delay: the row stays `pending` forever, the partial unique index means the
   * user cannot start another checkout, and they are wedged until someone
   * clears the row by hand. (There is exactly such a row on the box, `pending`
   * since 2026-08-06, and `billing_webhook_events` is empty — the webhook path
   * has never once delivered in production.)
   *
   * Reconciliation reuses `processBillingEvent` rather than re-implementing
   * activation, so the ledger writes, credit grant and period dates are
   * produced by the same code the webhook uses. Double-granting when the real
   * webhook lands afterwards is prevented by the already-active guard in
   * `handleSubscriptionActivated`, not by event-id dedup (the ids differ).
   *
   * Read-only and safe to call repeatedly: every branch that can't prove
   * payment leaves the row untouched.
   */
  async reconcilePendingSubscription(userId: string): Promise<{
    status: string;
    reconciled: boolean;
    payment_status: string | null;
  }> {
    const existing = await this.repo.findExistingSubscriptionByUserId(userId);
    if (!existing) {
      return { status: 'none', reconciled: false, payment_status: null };
    }
    if (existing.status !== 'pending') {
      return { status: existing.status, reconciled: false, payment_status: null };
    }
    if (
      existing.provider !== 'dodo' ||
      !existing.dodo_checkout_session_id ||
      !dodoGateway.isConfigured()
    ) {
      // Razorpay's equivalent (payment-link status) is deliberately not built
      // here — its keys are live-mode on the testing box, so the lane is
      // unverified. Falls through as "nothing to reconcile" rather than
      // guessing.
      return { status: existing.status, reconciled: false, payment_status: null };
    }

    const sessionId = existing.dodo_checkout_session_id;

    let session;
    try {
      session = await dodoGateway.getCheckoutSession(sessionId);
    } catch (err) {
      this.log.warn({ err, sub_id: existing.id }, 'reconcile_checkout_lookup_failed');
      return { status: existing.status, reconciled: false, payment_status: null };
    }

    const paymentStatus = session.payment_status ?? null;

    // Unpaid session: the customer is still on the hosted page, or abandoned
    // it. Either way there is nothing to settle — the stale-pending sweeper
    // (`releaseAbandonedCheckouts`) handles abandonment on its own clock.
    if (!session.payment_id || paymentStatus !== 'succeeded') {
      return { status: existing.status, reconciled: false, payment_status: paymentStatus };
    }

    let dodoSubscriptionId: string | null = null;
    try {
      const payment = await dodoGateway.getPayment(session.payment_id);
      dodoSubscriptionId = payment.subscription_id ?? null;
    } catch (err) {
      this.log.warn({ err, sub_id: existing.id }, 'reconcile_payment_lookup_failed');
      return { status: existing.status, reconciled: false, payment_status: paymentStatus };
    }

    // Paid, but Dodo hasn't linked a subscription to the payment yet. Treat as
    // "not settled": returning here leaves the row pending and the caller
    // polls again.
    if (!dodoSubscriptionId) {
      return { status: existing.status, reconciled: false, payment_status: paymentStatus };
    }

    let dodoSub;
    try {
      dodoSub = await dodoGateway.getSubscription(dodoSubscriptionId);
    } catch (err) {
      this.log.warn({ err, sub_id: existing.id }, 'reconcile_subscription_lookup_failed');
      return { status: existing.status, reconciled: false, payment_status: paymentStatus };
    }

    await this.processBillingEvent({
      provider: 'dodo',
      // Stable and derived from the session, so repeated reconcile calls for
      // the same checkout dedupe against each other at the event layer.
      providerEventId: `reconcile:${sessionId}`,
      eventType: 'subscription.active',
      payload: {
        ...dodoSub,
        // `handleSubscriptionActivated` resolves an unknown Dodo subscription
        // id back to our row through checkout metadata — carry our id
        // explicitly so it never depends on what Dodo echoed back.
        metadata: { ...(dodoSub.metadata ?? {}), subscription_id: existing.id },
      },
    });

    const refreshed = await this.repo.findSubscriptionById(existing.id);
    this.log.info(
      {
        user_id: userId,
        sub_id: existing.id,
        dodo_subscription_id: dodoSubscriptionId,
        status: refreshed?.status,
      },
      'subscription_reconciled_from_checkout',
    );

    return {
      status: refreshed?.status ?? existing.status,
      reconciled: true,
      payment_status: paymentStatus,
    };
  }

  /**
   * Upgrade off a row the gateway has never seen (free plan, or an abandoned
   * `pending` checkout) by running a brand-new checkout.
   *
   * The partial unique index `idx_subscriptions_user_id_active_unique` permits
   * exactly one row per user in ('active','past_due','pending'), so the
   * placeholder has to be canceled before `createSubscription` can INSERT.
   * That ordering is the risk: if the gateway call then fails, the user would
   * be left with no subscription at all — so a failure restores the previous
   * row's status before rethrowing. The user must never lose their free plan
   * because a checkout errored.
   */
  private async upgradeViaFreshCheckout(
    userId: string,
    existing: SubscriptionRecord,
    body: CreateSubscriptionBodyExt,
  ): Promise<SubscriptionRecord & { payment_url?: string }> {
    await this.repo.updateSubscriptionStatus(existing.id, 'canceled');

    try {
      const created = await this.createSubscription(userId, body);
      this.log.info(
        {
          user_id: userId,
          previous_sub_id: existing.id,
          previous_status: existing.status,
          new_sub_id: created.id,
          new_plan: body.plan_code,
        },
        'upgrade_via_fresh_checkout',
      );
      return created;
    } catch (err) {
      await this.repo
        .updateSubscriptionStatus(existing.id, existing.status)
        .catch((restoreErr: unknown) => {
          // Loud: the user is now subscription-less and only a human can tell.
          this.log.error(
            { err: restoreErr, sub_id: existing.id, user_id: userId },
            'upgrade_rollback_failed',
          );
        });
      throw err;
    }
  }

  private async handleRazorpayPlanChange(
    existing: SubscriptionRecord,
    plan: PlanRecord,
    body: CreateSubscriptionBody,
  ): Promise<SubscriptionRecord & { payment_url?: string }> {
    if (!this.razorpayClient) {
      throw new Error('razorpay_not_configured: Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.');
    }

    // Clean up any previous pending plan change attempt
    if (existing.plan_change_rzp_sub_id) {
      await this.razorpayClient.cancelSubscription(existing.plan_change_rzp_sub_id).catch((err: unknown) => {
        this.log.warn({ err, sub_id: existing.id }, 'Failed to cancel previous plan-change Razorpay sub — continuing');
      });
      await this.repo.clearPlanChange(existing.id);
    }

    const billingPeriod = body.billing_period ?? 'monthly';
    const razorpayPlanId = billingPeriod === 'annual'
      ? plan.razorpay_plan_annual_id
      : plan.razorpay_plan_monthly_id;

    if (!razorpayPlanId) {
      throw new Error(
        `Razorpay plan ID not configured for plan ${plan.code} (${billingPeriod}). Run the seed script first.`,
      );
    }

    const rzpResult = await this.razorpayClient.createSubscriptionCheckoutSession({
      userId: existing.user_id,
      subscriptionId: existing.id,
      razorpayPlanId,
      totalCount: 120,
    });

    await this.repo.savePlanChange(existing.id, {
      rzpSubId: rzpResult.rzp_subscription_id,
      planCode: plan.code,
      billingPeriod,
    });

    this.log.info(
      { sub_id: existing.id, user_id: existing.user_id, new_plan: plan.code },
      'razorpay_plan_change_initiated',
    );

    return { ...existing, payment_url: rzpResult.payment_url };
  }

  /**
   * §7.7: Dodo plan change — `PATCH /subscriptions/{id}/change-plan` mutates
   * the SAME subscription in place (no shadow subscription, unlike
   * Razorpay above). Returns no `payment_url`; Dodo charges the
   * already-saved payment mandate directly.
   */
  private async handleDodoPlanChange(
    existing: SubscriptionRecord,
    plan: PlanRecord,
    body: CreateSubscriptionBodyExt,
  ): Promise<SubscriptionRecord & { payment_url?: string }> {
    if (!dodoGateway.isConfigured()) {
      throw new Error('dodo_not_configured');
    }
    if (!existing.dodo_subscription_id) {
      throw new AppError('No active Dodo subscription to change', {
        code: 'DODO_SUBSCRIPTION_NOT_FOUND',
        statusCode: 400,
      });
    }

    const billingPeriod = body.billing_period ?? 'monthly';

    // §6.2 credit ladder — same validation as the createSubscription branch.
    let creditTierCredits = plan.monthly_credits;
    if (body.credits !== undefined && body.credits !== plan.monthly_credits) {
      const tiers = await this.repo.findCreditTiersByPlanCode(plan.code);
      const tier = tiers.find((t) => t.credits === body.credits);
      if (!tier) {
        throw new AppError(
          `Credit tier ${body.credits} is not available for plan '${plan.code}'`,
          { code: 'INVALID_CREDIT_TIER', statusCode: 400 },
        );
      }
      creditTierCredits = body.credits;
    }

    const product = await this.repo.findDodoProduct({
      environment: resolveDodoEnvironment(),
      kind: 'subscription',
      planCode: plan.code,
      billingPeriod,
      credits: creditTierCredits,
    });

    // §7.7 proration table — see dodoProrationMode(). NOTE: the subscriptions
    // table has no first-class "current billing_period" column (only
    // `plan_change_billing_period`, which belongs to the retired
    // Razorpay/Stripe shadow-subscription mechanism) — `plan_id` being
    // unchanged is the best available signal for "this must be a cadence-only
    // request", since an unchanged (plan_id, billing_mode) pair with a
    // *different* billing_period is the only way to reach this method without
    // tripping the earlier ALREADY_ON_PLAN guard.
    const prorationMode = dodoProrationMode(existing.plan_id === plan.id);

    await dodoGateway.changePlan({
      subscriptionId: existing.dodo_subscription_id,
      productId: product.dodo_product_id,
      quantity: 1,
      prorationMode,
    });

    await this.repo.attachDodoIdsToSubscription(existing.id, { creditTierCredits });

    this.log.info(
      { sub_id: existing.id, user_id: existing.user_id, new_plan: plan.code, proration_mode: prorationMode },
      'dodo_plan_change_initiated',
    );

    // No payment_url — Dodo charges the saved mandate directly (plan §7.7 /
    // §9.3: this is a frontend-visible contract change from the
    // Stripe/Razorpay redirect flow).
    return { ...existing };
  }

  /**
   * §7.7: preview a plan change's proration before the user commits — genuinely
   * new capability (Stripe/Razorpay never offered this; their plan changes are
   * an opaque create-then-cancel). Dodo-only: Razorpay/Stripe plan changes
   * don't have a preview endpoint to call.
   */
  async previewPlanChange(userId: string, body: PreviewPlanChangeBody): Promise<DodoChangePreview> {
    const existing = await this.repo.findExistingSubscriptionByUserId(userId);
    if (!existing) {
      throw new AppError('No active subscription found', {
        code: 'NO_SUBSCRIPTION',
        statusCode: 404,
      });
    }
    if (existing.provider !== 'dodo' || !existing.dodo_subscription_id) {
      throw new AppError('Plan-change preview is only available for Dodo subscriptions', {
        code: 'PREVIEW_NOT_AVAILABLE',
        statusCode: 400,
      });
    }

    const plan = await this.repo.findPlanByCode(body.plan_code);
    if (!plan) {
      throw new AppError(`Plan '${body.plan_code}' not found`, {
        code: 'PLAN_NOT_FOUND',
        statusCode: 400,
      });
    }

    const billingPeriod = body.billing_period ?? 'monthly';

    // The requested credit-ladder rung, not the plan's base rung. Quoting
    // `plan.monthly_credits` here priced every preview at the cheapest rung —
    // a user upgrading to Pro 3000 was shown the Pro 100 proration and then
    // charged the Pro 3000 one. Validated against the ladder the same way
    // handleDodoPlanChange does, so an invalid rung 400s instead of silently
    // falling back to the base price.
    let creditTierCredits = plan.monthly_credits;
    if (body.credits !== undefined && body.credits !== plan.monthly_credits) {
      const tiers = await this.repo.findCreditTiersByPlanCode(plan.code);
      if (!tiers.some((t) => t.credits === body.credits)) {
        throw new AppError(
          `Credit tier ${body.credits} is not available for plan '${plan.code}'`,
          { code: 'INVALID_CREDIT_TIER', statusCode: 400 },
        );
      }
      creditTierCredits = body.credits;
    }

    const product = await this.repo.findDodoProduct({
      environment: resolveDodoEnvironment(),
      kind: 'subscription',
      planCode: plan.code,
      billingPeriod,
      credits: creditTierCredits,
    });

    // Same quantity (1) and same proration mode the real change will use —
    // Dodo quotes an amount FOR a proration mode, so a preview computed with
    // a different one is a number the user will never actually be charged.
    return dodoGateway.previewChangePlan({
      subscriptionId: existing.dodo_subscription_id,
      productId: product.dodo_product_id,
      quantity: 1,
      prorationMode: dodoProrationMode(existing.plan_id === plan.id),
    });
  }

  async getActiveSubscription(userId: string): Promise<{
    id: string;
    plan_code: string;
    plan_name: string;
    billing_mode: string;
    provider: string;
    status: string;
    current_period_start: string;
    current_period_end: string;
    payg_enabled: boolean;
    payg_monthly_cap_cents: number;
    monthly_credits: number;
    topup_rate_cents_per_credit: number;
    pending_plan_change: { target_plan_code: string | null } | null;
    /**
     * Does the gateway actually hold a subscription for this row?
     *
     * The frontend needs this to decide between "change the existing plan"
     * (PATCH, applied in place against a saved mandate) and "start a
     * checkout" (POST, redirect to pay). It used to infer that from the mere
     * existence of a subscription row — but every account carries a `free`
     * row, which no gateway has ever heard of, so every upgrade off Free was
     * sent down the plan-change path and 400ed.
     */
    has_gateway_subscription: boolean;
    tier: string;
    has_admin_panel: boolean;
    has_advanced_admin_panel: boolean;
    has_rbac: boolean;
    has_advanced_analytics: boolean;
    supports_mobile: boolean;
    supports_private_projects: boolean;
  } | null> {
    const sub = await this.repo.findExistingSubscriptionByUserId(userId);
    if (!sub) return null;

    const plan = await this.repo.findPlanById(sub.plan_id);
    if (!plan) return null;

    // Stripe is removed (D1) — `plan_change_stripe_session_id` is no longer
    // written by anything, so it is no longer read here either.
    const hasPendingChange = Boolean(sub.plan_change_rzp_sub_id);
    // The client cannot reason about entitlements without these (plan R5).
    const entitlements = planFeaturesFromRecord(plan);

    return {
      tier: entitlements.tier,
      has_admin_panel: entitlements.features.has_admin_panel,
      has_advanced_admin_panel: entitlements.features.has_advanced_admin_panel,
      has_rbac: entitlements.features.has_rbac,
      has_advanced_analytics: entitlements.features.has_advanced_analytics,
      supports_mobile: entitlements.features.supports_mobile,
      supports_private_projects: entitlements.features.supports_private_projects,
      id: sub.id,
      has_gateway_subscription: hasGatewaySubscription(sub, sub.provider),
      plan_code: plan.code,
      plan_name: plan.name,
      billing_mode: sub.billing_mode,
      provider: sub.provider,
      status: sub.status,
      current_period_start: sub.current_period_start.toISOString(),
      current_period_end: sub.current_period_end.toISOString(),
      payg_enabled: sub.payg_enabled,
      payg_monthly_cap_cents: sub.payg_monthly_cap_cents,
      monthly_credits: plan.monthly_credits,
      topup_rate_cents_per_credit: Plan.fromRecord(plan).topupRateCentsPerCredit(),
      pending_plan_change: hasPendingChange
        ? { target_plan_code: sub.plan_change_plan_code }
        : null,
    };
  }

  /**
   * Abandon a pending gateway-paid plan change (e.g. the user closed the
   * checkout tab). BEFORE cancelling anything, checks the gateway's actual
   * payment state — the webhook may simply not have landed yet, and cancelling
   * a subscription/session the user already paid for would silently eat their
   * money. See BACKEND.md entry 6 / UX-AUDIT P0-9.
   */
  async cancelPendingPlanChange(userId: string): Promise<{ cancelled: boolean; reason?: string }> {
    const sub = await this.repo.findActiveSubscriptionByUserId(userId);
    // Stripe is removed (D1) — `plan_change_stripe_session_id` is no longer
    // written by anything, so it is no longer read here either.
    const hasPendingChange = sub?.plan_change_rzp_sub_id;
    if (!sub || !hasPendingChange) {
      throw Object.assign(new Error('No pending plan change found'), {
        statusCode: 404,
        code: 'NO_PENDING_PLAN_CHANGE',
      });
    }

    if (sub.plan_change_rzp_sub_id && this.razorpayClient) {
      const alreadyPaid = await this.razorpayClient.fetchSubscription(sub.plan_change_rzp_sub_id)
        .then((rzpSub) => rzpSub.status === 'active' || rzpSub.status === 'authenticated' || rzpSub.paid_count > 0)
        .catch((err: unknown) => {
          // Can't confirm payment state — fail safe and do NOT cancel, since
          // cancelling on top of an unconfirmed check risks eating a real payment.
          this.log.warn({ err, rzp_sub_id: sub.plan_change_rzp_sub_id }, 'Failed to fetch plan-change Razorpay sub state; not cancelling');
          return true;
        });
      if (alreadyPaid) {
        this.log.info({ sub_id: sub.id, user_id: userId }, 'plan_change_cancel_skipped_already_paid');
        return { cancelled: false, reason: 'already_paid' };
      }

      await this.razorpayClient.cancelSubscription(sub.plan_change_rzp_sub_id).catch((err: unknown) => {
        this.log.warn({ err, rzp_sub_id: sub.plan_change_rzp_sub_id }, 'Failed to cancel plan-change Razorpay sub on abandon');
      });
    }

    await this.repo.clearPlanChange(sub.id);
    this.log.info({ sub_id: sub.id, user_id: userId }, 'plan_change_abandoned');
    return { cancelled: true };
  }

  /**
   * §7.9: create the Dodo on-demand mandate ("mandate_only: true") backing
   * this subscription's PAYG overflow charges. Uses the subscription's
   * already-configured `payg_monthly_cap_cents` as the mandate ceiling (or a
   * conservative placeholder when no cap has ever been set — a mandate can't
   * be authorised at a $0 ceiling). The month-end cron
   * (monthly-payg-billing.job.ts) charges against `dodo_payg_subscription_id`
   * once this has run; wiring that call is left to a later pass per the
   * task's own instruction.
   */
  async enablePaygMandate(userId: string): Promise<{
    payg_subscription_id: string;
    cap_cents: number;
    payment_link?: string;
  }> {
    const sub = await this.repo.findActiveSubscriptionByUserId(userId);
    if (!sub) {
      throw new AppError('No active subscription found', { code: 'NO_SUBSCRIPTION', statusCode: 404 });
    }
    if (sub.provider !== 'dodo') {
      throw new AppError('PAYG mandates are only available for Dodo subscriptions', {
        code: 'PAYG_MANDATE_NOT_AVAILABLE',
        statusCode: 400,
      });
    }
    if (!dodoGateway.isConfigured()) {
      throw new Error('dodo_not_configured');
    }

    const capCents = sub.payg_monthly_cap_cents > 0
      ? sub.payg_monthly_cap_cents
      : DEFAULT_PAYG_MANDATE_CAP_CENTS;

    const product = await this.repo.findDodoProduct({
      environment: resolveDodoEnvironment(),
      kind: 'payg_mandate',
    });

    const dodoCustomerId = await this.ensureDodoCustomerId(userId);
    if (!dodoCustomerId) {
      throw new AppError('Cannot create a PAYG mandate without a billing email on file', {
        code: 'DODO_CUSTOMER_EMAIL_MISSING',
        statusCode: 400,
      });
    }

    const prefs = await this.repo.findPaymentPreferencesByUserId(userId);
    const countryCode = prefs?.country_code ?? 'US';

    const mandate = await dodoGateway.createOnDemandMandate({
      userId,
      productId: product.dodo_product_id,
      customerId: dodoCustomerId,
      countryCode,
      capCents,
    });

    await this.repo.setDodoPaygMandate(sub.id, {
      subscriptionId: mandate.subscription_id,
      capCents,
    });

    this.log.info(
      { sub_id: sub.id, user_id: userId, cap_cents: capCents },
      'dodo_payg_mandate_created',
    );

    return {
      payg_subscription_id: mandate.subscription_id,
      cap_cents: capCents,
      ...(mandate.payment_link ? { payment_link: mandate.payment_link } : {}),
    };
  }

  /**
   * §7.9: raising the enforced PAYG cap above the Dodo mandate's authorised
   * ceiling would let our own code approve spend the BANK never approved —
   * the month-end charge would then be silently declined weeks later, which
   * is exactly the invisible failure mode the plan calls out. So:
   *
   *   - Lowering (or raising only up to the already-authorised ceiling) is
   *     always safe and applies immediately.
   *   - Raising ABOVE the authorised ceiling requires a NEW mandate at the
   *     higher amount. The new ceiling is recorded on
   *     `dodo_payg_mandate_cap_cents` immediately (so we know what we most
   *     recently asked the bank to approve), but the ENFORCED cap
   *     (`payg_monthly_cap_cents`) is deliberately left at its old value —
   *     `handlePaygMandateActive` promotes it once Dodo confirms the new
   *     mandate is `active`.
   */
  async updatePaygCap(userId: string, capCents: number): Promise<{
    cap_cents: number;
    mandate_required?: boolean;
    payg_subscription_id?: string;
    payment_link?: string;
  }> {
    const sub = await this.repo.findActiveSubscriptionByUserId(userId);
    if (!sub) throw new Error('No active subscription found');
    if (sub.provider === 'razorpay') {
      throw Object.assign(new Error('PAYG billing is not available for Indian accounts yet'), {
        statusCode: 400,
        code: 'payg_not_available_india',
      });
    }
    if (!sub.payg_enabled) throw new Error('PAYG is not enabled on this subscription');

    if (sub.provider !== 'dodo') {
      await this.repo.updatePaygCap(sub.id, capCents);
      return { cap_cents: capCents };
    }

    const mandateCeiling = sub.dodo_payg_mandate_cap_cents ?? 0;
    if (capCents <= mandateCeiling) {
      // Lowering, or raising only within what the bank already approved.
      await this.repo.updatePaygCap(sub.id, capCents);
      return { cap_cents: capCents };
    }

    if (!dodoGateway.isConfigured()) {
      throw new Error('dodo_not_configured');
    }

    const product = await this.repo.findDodoProduct({
      environment: resolveDodoEnvironment(),
      kind: 'payg_mandate',
    });

    const dodoCustomerId = await this.ensureDodoCustomerId(userId);
    if (!dodoCustomerId) {
      throw new AppError('Cannot raise the PAYG cap without a billing email on file', {
        code: 'DODO_CUSTOMER_EMAIL_MISSING',
        statusCode: 400,
      });
    }

    const prefs = await this.repo.findPaymentPreferencesByUserId(userId);
    const countryCode = prefs?.country_code ?? 'US';

    const mandate = await dodoGateway.createOnDemandMandate({
      userId,
      productId: product.dodo_product_id,
      customerId: dodoCustomerId,
      countryCode,
      capCents,
    });

    // Deliberately NOT calling repo.updatePaygCap here — see the method
    // doc-comment on why the enforced cap stays at its old value until the
    // new mandate is confirmed active.
    await this.repo.setDodoPaygMandate(sub.id, {
      subscriptionId: mandate.subscription_id,
      capCents,
    });

    this.log.info(
      {
        sub_id: sub.id,
        user_id: userId,
        requested_cap_cents: capCents,
        cap_in_force_cents: sub.payg_monthly_cap_cents,
      },
      'dodo_payg_cap_raise_requires_new_mandate',
    );

    return {
      cap_cents: sub.payg_monthly_cap_cents,
      mandate_required: true,
      payg_subscription_id: mandate.subscription_id,
      ...(mandate.payment_link ? { payment_link: mandate.payment_link } : {}),
    };
  }

  /**
   * §7.11: Dodo hosted customer portal — self-serve payment-method updates,
   * invoice history and cancellation, none of which the current UI builds
   * itself. Razorpay has no equivalent portal; a Razorpay user gets a clear
   * named error rather than a confusing 404 or an attempt to call Dodo with
   * an id that was never created.
   */
  async getCustomerPortalUrl(userId: string): Promise<{ url: string }> {
    const prefs = await this.repo.findPaymentPreferencesByUserId(userId);

    if (prefs?.payment_gateway === 'razorpay') {
      throw new AppError('Razorpay accounts do not have a self-serve billing portal', {
        code: 'NO_RAZORPAY_PORTAL',
        statusCode: 400,
      });
    }

    const dodoCustomerId = prefs?.dodo_customer_id;
    if (!dodoCustomerId) {
      throw new AppError('No Dodo customer on file for this user', {
        code: 'NO_DODO_CUSTOMER',
        statusCode: 404,
      });
    }

    const session = await dodoGateway.createPortalSession({ customerId: dodoCustomerId });
    return { url: session.link };
  }

  // ─── Credit Deduction ──────────────────────────────────────────────────────

  /**
   * Deduct credits for a generation action.
   * Returns error codes instead of throwing to allow the caller to respond with 402.
   *
   * I6: revision_number lookup is now done inside the wallet transaction (see
   * WalletService.deductCredits) using a per-app advisory lock, so two parallel
   * revisions on the same app receive distinct numbers and correct costs.
   *
   * A MISSING SUBSCRIPTION IS NOT A MISSING ALLOWANCE. This method used to
   * return NOT_ENOUGH_CREDITS here, before reading the wallet at all — which is
   * exactly how the first real generation's post-run deduction failed against a
   * wallet holding 100,000 credits, and wrote neither a ledger row nor a usage
   * event. A subscription is what refills a wallet; the wallet is what pays.
   * A user who has credits and no subscription spends the buckets they hold.
   * The one thing they do not get is PAYG overflow — it needs a plan, a period
   * and a cap — and `WalletService.deductCredits` rejects that on its own.
   */
  async deductCreditsForAction(
    userId: string,
    body: DeductCreditsBody,
    /**
     * Trusted, in-process extras. NOT part of `DeductCreditsBody` and therefore
     * NOT reachable from `POST /billing/deduct`, deliberately: a client that
     * could choose the idempotency key could name one already settled and have
     * its own charge replayed for free. Only the meters that own a key pass it.
     */
    internal?: {
      /** Uniqueness for a charge with no run — `compute:{workspaceId}:{intervalStart}`. */
      idempotencyKey?: string;
      /** What the ledger row points at when it is neither a run nor an app. */
      reference?: { type: string; id: string };
      /** Extra ledger metadata, merged under the fields the wallet owns. */
      metadata?: Record<string, unknown>;
    },
  ): Promise<DeductionResult> {
    const internalOpts = {
      ...(internal?.idempotencyKey !== undefined
        ? { idempotencyKey: internal.idempotencyKey }
        : {}),
      ...(internal?.reference !== undefined ? { reference: internal.reference } : {}),
      ...(internal?.metadata !== undefined ? { metadata: internal.metadata } : {}),
    };
    const subRecord = await this.repo.findActiveSubscriptionByUserId(userId);

    let plan: Plan | null = null;
    let subscription: Subscription | null = null;
    if (subRecord) {
      const planRecord = await this.repo.findPlanById(subRecord.plan_id);
      if (!planRecord) throw new Error('Plan not found for subscription');
      plan = Plan.fromRecord(planRecord);
      subscription = Subscription.fromRecord(subRecord);
    }
    const actionType = parseActionType(body.action_type);

    // Cost-based path: when the caller passes real LLM cost, drive credit
    // pricing from the formula instead of the action-type table. Revision
    // counting / advisory lock is skipped because actual cost is what bills,
    // not the revision number.
    if (body.cost_inputs) {
      const pricing = computeCreditsFromCost(
        {
          mainGenCostCents: body.cost_inputs.main_gen_cost_cents,
          summaryCostCents: body.cost_inputs.summary_cost_cents,
          classifierCostCents: body.cost_inputs.classifier_cost_cents,
        },
        loadPricingConfigFromEnv(),
      );

      if (pricing.reasons.length > 0) {
        this.log.info(
          { user_id: userId, reasons: pricing.reasons, total_cents: pricing.totalChargeCents },
          'cost_pricing_flagged',
        );
      }

      return this.walletSvc.deductCredits({
        userId,
        subscription,
        plan,
        actionType,
        baseCreditCost: pricing.finalCredits,
        ...(body.project_id !== undefined ? { projectId: body.project_id } : {}),
        ...(body.generation_id !== undefined ? { generationId: body.generation_id } : {}),
        ...(body.revision_number !== undefined ? { revisionNumber: body.revision_number } : {}),
        isRevision: false,
        llmMainCostCents: body.cost_inputs.main_gen_cost_cents,
        llmSummaryCostCents: body.cost_inputs.summary_cost_cents,
        llmClassifierCostCents: body.cost_inputs.classifier_cost_cents,
        tokensIn: body.tokens_in ?? null,
        tokensOut: body.tokens_out ?? null,
        estimateCents: body.estimate_cents ?? null,
        estimateSource: body.estimate_source ?? null,
        ...internalOpts,
      });
    }

    // Action-type fallback: callers without cost data (legacy frontend, or
    // when cost capture failed upstream). isRevision used to gate on body.app_id
    // but that field was removed for v2 — see DeductCreditsBodySchema.
    return this.walletSvc.deductCredits({
      userId,
      subscription,
      plan,
      actionType,
      baseCreditCost: getBaseCreditCost(actionType, body.revision_number),
      ...(body.project_id !== undefined ? { projectId: body.project_id } : {}),
      // Forwarded on this path too. Without it an action-table charge wrote a
      // ledger row referencing nothing, and had no key to be idempotent on —
      // only the cost-inputs path ever passed it.
      ...(body.generation_id !== undefined ? { generationId: body.generation_id } : {}),
      ...(body.revision_number !== undefined ? { revisionNumber: body.revision_number } : {}),
      isRevision: false,
      ...internalOpts,
    });
  }

  /**
   * Pre-generation wallet check. Estimates the next generation's cost from
   * the project's recent history (and/or a prompt classifier for new
   * projects), runs the same pricing formula used for deduction, and checks
   * whether the wallet covers it. Lets the frontend (and eventually the
   * generation orchestrator) reject the request before paying any LLM
   * provider for a user who can't afford it.
   *
   * No locks are held — multiple teammates on the same Business account can
   * still run generations in parallel. The check is a courtesy gate; the
   * authoritative balance enforcement still happens at deduction time under
   * the wallet row's FOR UPDATE lock.
   *
   * Estimate-source weights by sample size:
   *   - 0 history:      100% classifier (when prompt provided), else fallback
   *   - 1-4 history:    50% classifier + 50% historical (when prompt provided)
   *   - 5+ history:     100% historical
   *
   * The classifier costs ~$0.0001/call (Gemini Flash). Its cost is returned
   * as `classifier_cost_cents` so the eventual deduction can include it in
   * the user's bill via cost_inputs.classifier_cost_cents.
   */
  async estimateAndCheckWallet(params: {
    userId: string;
    projectId: string | null;
    /** When provided, enables the classifier path for new/low-history projects. */
    prompt?: string;
  }): Promise<{
    has_enough_balance: boolean;
    estimated_credits: number;
    estimated_cost_cents: number;
    /** 'historical' | 'fallback' | 'classifier' | 'blended' */
    estimate_source: string;
    sample_size: number;
    wallet_total_credits: number;
    payg_enabled: boolean;
    /** Classifier cost (cents) — caller forwards this to deduction so it gets billed. */
    classifier_cost_cents: number;
  }> {
    const wallet = await this.repo.findWalletByUserId(params.userId);
    const subRecord = await this.repo.findActiveSubscriptionByUserId(params.userId);

    // Go through the Wallet model (not a manual monthly+topup sum) so this
    // stays in sync with what totalCredits means — rollover included. A
    // manual re-sum here previously excluded rollover, which meant this
    // pre-generation check could refuse a generation the deduction cascade
    // (wallet.service.ts) would have happily paid for out of rollover.
    const walletTotal = wallet ? Wallet.fromRecord(wallet).totalCredits : 0;
    const paygEnabled = subRecord?.payg_enabled ?? false;

    // Step 1: try to load history for the project.
    let historicalAvg: number | null = null;
    let sampleSize = 0;
    if (params.projectId) {
      const history = await this.repo.getProjectHistoricalAvgCostCents(params.projectId);
      if (history.avgCostCents != null && history.sampleSize > 0) {
        historicalAvg = history.avgCostCents;
        sampleSize = history.sampleSize;
      }
    }

    // Step 1.5: outlier detection. If the project's recent generations have
    // been wildly off the historical average, the average has stopped being
    // a reliable predictor (e.g., user pivoted to a much more complex stack,
    // or the underlying model rates changed). Force one round of classifier
    // to re-anchor the estimate.
    let outlierTriggered = false;
    if (params.projectId && historicalAvg != null && historicalAvg > 0) {
      const outlierCount = await this.repo.getProjectRecentOutlierCount(
        params.projectId,
        OUTLIER_RECENT_WINDOW,
        Math.floor(historicalAvg * OUTLIER_LOW_RATIO),
        Math.ceil(historicalAvg * OUTLIER_HIGH_RATIO),
      );
      if (outlierCount >= OUTLIER_TRIGGER_COUNT) {
        outlierTriggered = true;
        this.log.info(
          {
            project_id: params.projectId,
            outlier_count: outlierCount,
            window: OUTLIER_RECENT_WINDOW,
            historical_avg_cents: historicalAvg,
          },
          'project_outlier_detected_forcing_classifier',
        );
      }
    }

    // Step 2: decide whether to run the classifier based on sample size,
    // overridden by outlier detection.
    const weights = outlierTriggered
      ? { classifier: 1.0, historical: 0.0 }
      : getEstimateWeights(sampleSize);
    let classifierResult: ClassifierResult | null = null;
    if (weights.classifier > 0 && params.prompt) {
      // BACKEND.md entry 20 — a ~10min cache keyed on (userId, normalized
      // prompt) so a user debounced-retyping the same prompt (or a retried
      // request) doesn't re-pay for a fresh Gemini Flash call every time.
      classifierResult = await getCachedClassifierResult(this.redis, params.userId, params.prompt);
      if (classifierResult) {
        this.log.info({ user_id: params.userId }, 'wallet_check_classifier_cache_hit');
      }
    }
    if (weights.classifier > 0 && params.prompt && !classifierResult) {
      // Per-user rate limit (defense-in-depth beyond the FE debounce) — beyond
      // it, skip the classifier this tick and fall back to historical/constant
      // rather than erroring or blocking the estimate.
      const allowed = await allowClassifierCall(this.redis, params.userId);
      if (!allowed) {
        this.log.warn({ user_id: params.userId }, 'wallet_check_classifier_rate_limited');
      }
      try {
        if (allowed) {
          classifierResult = await classifyPromptCost(params.prompt);
          await setCachedClassifierResult(this.redis, params.userId, params.prompt, classifierResult);
        }
      } catch (err) {
        // Classifier failure is non-fatal — fall through to historical-only
        // (or pure fallback when there's no history). Log so ops can see
        // patterns of provider trouble.
        if (err instanceof ClassifierError) {
          this.log.warn(
            { code: err.code, status: err.status },
            'classifier_failed_falling_back_to_history_or_constant',
          );
        } else {
          this.log.error({ err }, 'classifier_unexpected_error');
        }
      }
    }

    // Step 3: blend the available estimate sources into a single $-cost.
    // The source label reflects WHICH inputs actually contributed (i.e.,
    // were available AND had non-zero weight). When outlier detection
    // forces historical weight to 0, the source is 'classifier' even
    // though historicalAvg is loaded — it didn't contribute.
    const usingClassifier = classifierResult != null && weights.classifier > 0;
    const usingHistorical = historicalAvg != null && weights.historical > 0;

    let mainCostCents: number | null = null;
    let estimateSource: string;

    if (usingClassifier && usingHistorical) {
      mainCostCents = Math.round(
        weights.classifier * classifierResult!.estimatedCostCents
          + weights.historical * historicalAvg!,
      );
      estimateSource = 'blended';
    } else if (usingClassifier) {
      mainCostCents = classifierResult!.estimatedCostCents;
      estimateSource = 'classifier';
    } else if (usingHistorical) {
      mainCostCents = historicalAvg!;
      estimateSource = 'historical';
    } else if (historicalAvg != null) {
      // Classifier weight was non-zero but the call failed / no prompt;
      // historical weight may be 0 (outlier override) but it's all we have.
      mainCostCents = historicalAvg;
      estimateSource = 'historical';
    } else {
      estimateSource = 'fallback';
    }

    // Step 4: run the same formula used at deduction time so estimates and
    // actuals can be directly compared. Classifier cost (when present) is
    // forwarded as a real cost — it's already been spent.
    const pricing = computeCreditsFromCost(
      {
        mainGenCostCents: mainCostCents,
        summaryCostCents: null,
        classifierCostCents: classifierResult?.classifierCostCents ?? null,
      },
      loadPricingConfigFromEnv(),
    );

    // Wallet covers the estimate, OR PAYG is enabled (overflow goes to cap —
    // we don't try to predict the cap remaining here; if they hit it the
    // deduction will fail naturally with PAYG_CAP_EXCEEDED).
    const hasEnoughBalance = walletTotal >= pricing.finalCredits || paygEnabled;

    return {
      has_enough_balance: hasEnoughBalance,
      estimated_credits: pricing.finalCredits,
      estimated_cost_cents: pricing.totalChargeCents,
      estimate_source: estimateSource,
      sample_size: sampleSize,
      wallet_total_credits: walletTotal,
      payg_enabled: paygEnabled,
      classifier_cost_cents: classifierResult?.classifierCostCents ?? 0,
    };
  }

  // ─── Topup ─────────────────────────────────────────────────────────────────

  /**
   * Initiate a top-up purchase. Returns payment details for frontend checkout.
   * Actual credit grant happens via webhook.
   */
  async initiateTopup(userId: string, body: InitiateTopupBody): Promise<{
    topup_id: string;
    credits: number;
    amount_cents: number;
    provider: string;
    payment_url?: string;
  }> {
    const sub = await this.repo.findActiveSubscriptionByUserId(userId);
    if (!sub) throw new Error('Active subscription required to purchase a top-up');

    const plan = await this.repo.findPlanById(sub.plan_id);
    if (!plan) throw new Error('Plan not found');

    const planModel = Plan.fromRecord(plan);
    const ratePerCreditCents = planModel.topupRateCentsPerCredit();
    const gateway = sub.provider;

    // 💰 Razorpay (India) top-ups need a real INR-paise-per-credit rate, not
    // the USD-cents rate above — see razorpay-topup.util.ts. Fail closed
    // (reject before creating any DB row) rather than silently under-charging
    // by ~85-90x, which is what this code used to do.
    let amountCents: number;
    if (gateway === 'razorpay') {
      const paisePerCredit = resolveRazorpayTopupPaisePerCredit(planModel.topupRateTier);
      if (paisePerCredit == null) {
        throw new AppError(
          'Razorpay top-ups are temporarily unavailable: INR pricing has not been configured. Please contact support.',
          { code: 'RAZORPAY_TOPUP_PRICING_NOT_CONFIGURED', statusCode: 503 },
        );
      }
      // Stored as paise for Razorpay rows — matches the existing refund-matching
      // convention in handlePaymentRefunded, which already treats this column
      // as paise (not cents) for razorpay-provider topup_purchases rows.
      amountCents = body.credits * paisePerCredit;
    } else {
      amountCents = body.credits * ratePerCreditCents;
    }

    const topup = await this.repo.createTopupPurchase({
      userId,
      creditsPurchased: body.credits,
      amountPaidCents: amountCents,
      ratePerCreditCents,
      provider: gateway,
    });

    let paymentUrl: string | undefined;
    try {
      if (gateway === 'razorpay') {
        if (!this.razorpayClient) {
          throw new Error('razorpay_not_configured: Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.');
        }
        const rzpResult = await this.razorpayClient.createTopupPaymentLink({
          userId,
          topupId: topup.id,
          amountPaise: amountCents,
          // topup_id is carried through so the FE return page can poll
          // GET /billing/topup/:topupId instead of guessing on a timer.
          // Razorpay appends its own razorpay_* params to this URL with '&'.
          callbackUrl: frontendUrl(`/billing/topup/return?topup_id=${topup.id}`),
        });

        await this.repo.attachGatewayIdsToTopup(topup.id, {
          rzpPaymentLinkId: rzpResult.rzp_payment_link_id,
          paymentUrl: rzpResult.payment_url,
        });

        paymentUrl = rzpResult.payment_url;
      } else if (gateway === 'dodo' && dodoGateway.isConfigured()) {
        // §7.8: missing catalog row → DODO_PRODUCT_NOT_CONFIGURED (503) from
        // the repository, same fail-loud discipline as the subscription path.
        const product = await this.repo.findDodoProduct({
          environment: resolveDodoEnvironment(),
          kind: 'topup',
          credits: body.credits,
          rateTier: planModel.topupRateTier,
        });

        // The subscription checkout already captured a billing country for
        // this user (user_payment_preferences); topups don't take their own
        // country input, so reuse it. 'US' is a safe fallback — Dodo topups
        // only ever happen for non-IN countries (IN stays on Razorpay).
        const prefs = await this.repo.findPaymentPreferencesByUserId(userId);
        const countryCode = prefs?.country_code ?? 'US';

        // Same environment-scoped customer-id retry as the subscription
        // checkout — see the note there. Without it, a topup after an
        // environment switch 404s exactly the same way.
        const openTopup = async (
          customerId: string | undefined,
        ): Promise<DodoCheckoutSession> => {
          const customerEmail = customerId ? undefined : await this.repo.findUserEmailById(userId);
          return dodoGateway.createTopupCheckout({
            userId,
            topupId: topup.id,
            productId: product.dodo_product_id,
            ...(customerId ? { customerId } : {}),
            ...(customerEmail ? { customerEmail } : {}),
            countryCode,
            credits: body.credits,
          });
        };

        let session;
        try {
          session = await openTopup(await this.ensureDodoCustomerId(userId));
        } catch (err) {
          if (!isDodoCustomerNotFound(err)) throw err;
          this.log.warn(
            { user_id: userId },
            'dodo_customer_from_other_environment — minting a fresh one',
          );
          session = await openTopup(await this.ensureDodoCustomerId(userId, { forceNew: true }));
        }

        paymentUrl = session.checkout_url;
        await this.repo.attachDodoIdsToTopup(topup.id, {
          dodoCheckoutSessionId: session.session_id,
          paymentUrl,
        });
      } else {
        this.log.warn({ gateway, topup_id: topup.id }, 'gateway_not_configured — topup left in pending state');
      }
    } catch (err) {
      // Audit-Pass2-2026-05-06 LOW: same classification as createSubscription —
      // soft gateway errors return a pending topup; everything else propagates.
      if (!isSoftGatewayError(err)) throw err;
      this.log.error({ err, gateway, topup_id: topup.id }, 'gateway_topup_create_failed');
    }

    this.log.info({ user_id: userId, credits: body.credits, amount_cents: amountCents, gateway }, 'topup_initiated');

    return {
      topup_id: topup.id,
      credits: body.credits,
      amount_cents: amountCents,
      provider: gateway,
      ...(paymentUrl ? { payment_url: paymentUrl } : {}),
    };
  }

  /**
   * Pollable top-up status for the FE return page. 404s for a missing topup
   * AND for a topup owned by another user — same shape either way so the
   * response can't be used to enumerate other users' topup ids.
   */
  async getTopupStatus(userId: string, topupId: string): Promise<{
    topup_id: string;
    status: 'pending' | 'paid' | 'failed';
    credits: number;
    amount_cents: number;
    provider: string;
    created_at: string;
  }> {
    const topup = await this.repo.findTopupPurchaseById(topupId);
    if (!topup || topup.user_id !== userId) {
      throw new AppError('Topup not found', {
        code: 'TOPUP_NOT_FOUND',
        statusCode: 404,
      });
    }

    return {
      topup_id: topup.id,
      status: topup.status,
      credits: topup.credits_purchased,
      amount_cents: topup.amount_paid_cents,
      provider: topup.provider,
      created_at: topup.created_at.toISOString(),
    };
  }

  // ─── Ledger ────────────────────────────────────────────────────────────────

  async getLedger(userId: string, limit = 50, offset = 0): Promise<{
    entries: { id: string; amount_credits: number; direction: string; transaction_type: string; credit_source: string; created_at: string }[];
    total: number;
  }> {
    const { records, total } = await this.repo.findLedgerByUserId(userId, limit, offset);
    return {
      entries: records.map((r) => ({
        id: r.id,
        amount_credits: r.amount_credits,
        direction: r.direction,
        transaction_type: r.transaction_type,
        credit_source: r.credit_source,
        created_at: r.created_at.toISOString(),
      })),
      total,
    };
  }

  // ─── Month-End PAYG Billing ────────────────────────────────────────────────

  /**
   * Calculate and create an overflow charge record for month-end billing.
   * Actual charge is initiated by the billing job against the payment provider.
   */
  async createMonthEndOverflowCharge(userId: string): Promise<MonthlyOverflowChargeRecord | null> {
    const sub = await this.repo.findActiveSubscriptionByUserId(userId);
    if (!sub || sub.billing_mode !== 'postpaid') return null;

    const plan = await this.repo.findPlanById(sub.plan_id);
    if (!plan) return null;

    const totalPaygCredits = await this.repo.sumPaygCreditsInPeriod(
      userId,
      sub.current_period_start,
      sub.current_period_end,
    );

    if (totalPaygCredits === 0) return null;

    const totalAmountCents = paygCreditsToCents(totalPaygCredits, plan.payg_dollar_rate_cents);

    const charge = await this.repo.createOverflowCharge({
      userId,
      subscriptionId: sub.id,
      periodStart: sub.current_period_start,
      periodEnd: sub.current_period_end,
      totalPaygCredits,
      paygDollarRateCents: plan.payg_dollar_rate_cents,
      totalAmountCents,
      provider: sub.provider,
    });

    this.log.info(
      { user_id: userId, total_credits: totalPaygCredits, amount_cents: totalAmountCents },
      'month_end_overflow_charge_created',
    );

    return charge;
  }

  // ─── Webhook Event Processing ──────────────────────────────────────────────

  /**
   * Process a verified billing event (called from the webhook route).
   * Idempotent — safe to call multiple times for same event.
   */
  async processBillingEvent(params: {
    provider: PaymentGateway;
    providerEventId: string;
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    const { alreadyProcessed, id: webhookId } = await this.repo.upsertWebhookEvent({
      provider: params.provider,
      providerEventId: params.providerEventId,
      eventType: params.eventType,
      payload: params.payload,
    });

    if (alreadyProcessed) {
      this.log.info({ provider_event_id: params.providerEventId }, 'billing_event_already_processed_skipping');
      return;
    }

    try {
      await this.dispatchBillingEvent(params);
      await this.repo.markWebhookEventProcessed(webhookId);
    } catch (err) {
      await this.repo.markWebhookEventFailed(
        webhookId,
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    }
  }

  // ─── Private event dispatch ────────────────────────────────────────────────

  private async dispatchBillingEvent(params: {
    provider: PaymentGateway;
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    const { eventType, payload, provider } = params;

    // B3+B4: pass the payload to normalizeEventType so PAYG vs topup routing
    // can be done by inspecting metadata.overflow_charge_id (Stripe) or
    // order_tags.overflow_charge_id (Cashfree).
    const action = this.normalizeEventType(provider, eventType, payload);

    this.log.info({ action, provider, event_type: eventType }, 'dispatching_billing_event');

    switch (action) {
      case 'subscription_activated':
        await this.handleSubscriptionActivated(payload, provider);
        break;
      case 'subscription_renewed':
        await this.handleSubscriptionRenewed(payload, provider);
        break;
      case 'subscription_payment_failed':
        await this.handleSubscriptionPaymentFailed(payload, provider);
        break;
      case 'subscription_cancelled':
        await this.handleSubscriptionCancelled(payload, provider);
        break;
      case 'subscription_paused':
        await this.handleSubscriptionPaused(payload, provider);
        break;
      case 'subscription_resumed':
        await this.handleSubscriptionResumed(payload, provider);
        break;
      case 'subscription_updated':
        await this.handleSubscriptionUpdated(payload, provider);
        break;
      case 'topup_payment_success':
        await this.handleTopupPaymentSuccess(payload, provider);
        break;
      case 'payg_payment_success':
        await this.handlePaygPaymentSuccess(payload, provider);
        break;
      case 'payment_refunded':
        await this.handlePaymentRefunded(payload, provider);
        break;
      case 'payment_disputed':
        await this.handlePaymentDisputed(payload, provider);
        break;
      case 'payg_mandate_active':
        await this.handlePaygMandateActive(payload, provider);
        break;
      case 'subscription_plan_changed':
        await this.handleDodoPlanChanged(payload, provider);
        break;
      // (T015) The app-maintenance product was removed from v1 scope. Its events
      // still arrive on the shared webhook endpoint if the provider has any live
      // maintenance subscriptions, so they are acknowledged and ignored rather
      // than falling through to the unhandled branch and being retried forever.
      case 'maintenance_subscription_activated':
      case 'maintenance_subscription_renewed':
      case 'maintenance_subscription_updated':
      case 'maintenance_subscription_cancelled':
      case 'maintenance_payment_failed':
        this.log.info({ action, event_type: eventType }, 'maintenance_event_ignored_out_of_scope');
        break;
      default:
        this.log.info({ action, event_type: eventType }, 'unhandled_billing_event_type');
    }
  }

  /**
   * §7.0 refactor: this used to be a giant "is it Razorpay? no, assume
   * Stripe" if/else (B3 PAYG-vs-topup routing, B4 Razorpay event-type
   * strings) — now a thin public delegate to the per-provider adapter.
   * Kept public and under this exact name specifically because existing
   * unit tests call `svc.normalizeEventType(...)` directly.
   */
  normalizeEventType(
    provider: PaymentGateway,
    eventType: string,
    payload: Record<string, unknown>,
  ): string | null {
    return adapters[provider].normalizeEventType(eventType, payload);
  }

  private async handleSubscriptionActivated(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    const subId = adapters[provider].extractSubscriptionId(payload);
    if (!subId) {
      // Audit-2026-05-06 LOW: never dump the full webhook payload into warn
      // logs — log only an explicit allowlist of identifiers.
      this.log.warn({ provider }, 'subscription_id missing in activation event');
      return;
    }

    let sub = await this.repo.findSubscriptionByProviderId(provider, subId);

    // Check if this activation is for a plan change (new sub created for a plan switch)
    if (!sub && provider === 'razorpay') {
      const subViaPlanChange = await this.repo.findSubscriptionByPlanChangeRzpSubId(subId);
      if (subViaPlanChange?.plan_change_plan_code) {
        await this.handlePlanChangeActivated(subViaPlanChange, subId, provider, payload);
        return;
      }
    }

    if (!sub && provider === 'dodo') {
      // Dodo's checkout-created subscription id (subId) is brand new here —
      // fall back to the internal subscription_id embedded in checkout
      // metadata (plan §7.6 step 5). Dodo has no shadow-subscription plan-change
      // mechanism (§7.7 patches the subscription in place), so there is no
      // plan-change fallback branch to mirror here.
      const dodoPayload = payload as { metadata?: { subscription_id?: string } };
      const internalSubId = dodoPayload.metadata?.subscription_id;
      if (internalSubId) {
        const foundSub = await this.repo.findSubscriptionById(internalSubId);
        if (foundSub) {
          this.log.info(
            { internal_sub_id: internalSubId, dodo_sub_id: subId },
            'found subscription via metadata on dodo subscription.active',
          );
          sub = foundSub;
        }
      }
    }

    if (!sub) { this.log.warn({ sub_id: subId }, 'subscription not found for activation'); return; }

    // Activation is idempotent at the SUBSCRIPTION level, not just at the
    // event level. `processBillingEvent` dedupes on `provider_event_id`, which
    // stops the same webhook being replayed — but not two *different* events
    // describing the same activation. That is now a routine case: checkout
    // reconciliation (`reconcilePendingSubscription`) synthesises an
    // activation when the webhook is slow or misconfigured, and Dodo's real
    // `subscription.active` can still land afterwards with its own webhook-id.
    // Without this guard the second one re-runs `resetMonthlyCredits` and
    // grants the plan's monthly credits a second time.
    //
    // Scoped deliberately tight — same provider subscription id AND already
    // active. A different provider id on an active row is a genuine
    // re-subscribe and must fall through; renewals have their own handler.
    if (sub.status === 'active' && getProviderSubscriptionId(sub, provider) === subId) {
      this.log.info(
        { sub_id: sub.id, provider, provider_sub_id: subId },
        'subscription_already_active_skipping_activation',
      );
      return;
    }

    // I2: prefer provider-supplied period dates so the user's billing window
    // doesn't drift on every renewal.
    const providerPeriod = adapters[provider].extractPeriod(payload);
    const { start: periodStart, end: periodEnd } = providerPeriod ?? fallbackPeriod(new Date());

    const client = await this.repo.beginTransaction();
    try {
      // §7.0: replaces the spread-ternary that only ever attached a Razorpay
      // subscription id — a Dodo id was never persisted. The two
      // updates below still commit atomically as one transaction.
      await this.repo.attachProviderIdsToSubscription(provider, sub.id, { subscriptionId: subId }, client);
      await this.repo.activateSubscription({
        subscriptionId: sub.id,
        periodStart,
        periodEnd,
        client,
      });

      const plan = await this.repo.findPlanById(sub.plan_id);
      if (!plan) {
        this.log.error(
          { sub_id: sub.id, plan_id: sub.plan_id },
          'plan_not_found_on_activation — subscription activated but credits NOT granted. Check plans table.',
        );
      }
      if (plan) {
        // Audit-2026-05-06 HIGH: when a wallet already exists, route through
        // WalletService.resetMonthlyCredits so the I5 monthly_credit_reset_discard
        // debit is written for any leftover monthly balance. The previous code
        // path called createWallet (UPSERT) and silently overwrote
        // monthly_credits_remaining, breaking the auditable-ledger invariant.
        // Ladder-aware: grant the rung the subscriber actually bought, not the
        // plan's base rung. See grantedMonthlyCredits().
        const grantCredits = grantedMonthlyCredits(sub, plan);
        const existingWallet = await this.repo.findWalletByUserId(sub.user_id);
        if (existingWallet) {
          await this.walletSvc.resetMonthlyCredits({
            userId: sub.user_id,
            subscriptionId: sub.id,
            credits: grantCredits,
            walletId: existingWallet.id,
            previousMonthlyRemaining: existingWallet.monthly_credits_remaining,
            creditRolloverMonths: plan.credit_rollover_months,
            client,
          });
        } else {
          const walletRecord = await this.repo.createWallet(sub.user_id, grantCredits, client);
          await this.repo.insertLedgerTransaction({
            userId: sub.user_id,
            walletId: walletRecord.id,
            subscriptionId: sub.id,
            amountCredits: grantCredits,
            direction: 'credit',
            transactionType: 'subscription_credit_reset',
            creditSource: 'monthly',
            paygMultiplier: 1.0,
            client,
          });
        }
      }
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }

    this.log.info({ sub_id: sub.id, user_id: sub.user_id }, 'subscription_activated');
  }

  private async handlePlanChangeActivated(
    sub: SubscriptionRecord,
    newGatewaySubId: string,
    provider: PaymentGateway,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const newPlan = await this.repo.findPlanByCode(sub.plan_change_plan_code!);
    if (!newPlan) {
      this.log.error({ plan_code: sub.plan_change_plan_code, sub_id: sub.id }, 'plan_change: new plan not found');
      return;
    }

    // Extract period dates from provider payload. §7.0: this is only ever
    // reached via the Razorpay "shadow subscription" plan-change mechanism
    // (see handleSubscriptionActivated above) — Dodo's plan-change (§7.7)
    // patches the subscription in place and never creates a shadow row, so
    // `provider` is 'razorpay' here in practice today. Routed through the
    // adapter anyway so this stays correct if that ever changes, instead of
    // hardcoding Razorpay's payload shape.
    const providerPeriod = adapters[provider].extractPeriod(payload);
    const { start, end } = providerPeriod ?? fallbackPeriod(new Date());

    await this.repo.completePlanChange(sub.id, {
      provider,
      newPlanId: newPlan.id,
      currentPeriodStart: start,
      currentPeriodEnd: end,
      newProviderSubscriptionId: newGatewaySubId,
    });

    // Cancel the OLD gateway subscription (best-effort)
    if (provider === 'razorpay' && this.razorpayClient && sub.rzp_subscription_id) {
      await this.razorpayClient.cancelSubscription(sub.rzp_subscription_id).catch((err: unknown) => {
        this.log.warn({ err, old_rzp_sub_id: sub.rzp_subscription_id }, 'plan_change: failed to cancel old Razorpay sub');
      });
    }

    // Reset wallet credits to new plan
    const walletRecord = await this.repo.findWalletByUserId(sub.user_id);
    if (walletRecord) {
      const client = await this.repo.beginTransaction();
      try {
        // Ladder-aware. changePlan persists the newly-chosen rung on the
        // subscription before the gateway confirms, so the stored value is
        // already validated against the TARGET plan by the time we get here.
        await this.walletSvc.resetMonthlyCredits({
          userId: sub.user_id,
          subscriptionId: sub.id,
          credits: grantedMonthlyCredits(sub, newPlan),
          walletId: walletRecord.id,
          previousMonthlyRemaining: walletRecord.monthly_credits_remaining,
          creditRolloverMonths: newPlan.credit_rollover_months,
          client,
        });
        await this.repo.commitTransaction(client);
      } catch (err) {
        await this.repo.rollbackTransaction(client).catch(() => undefined);
        this.log.error({ err, sub_id: sub.id }, 'plan_change: failed to reset wallet credits');
      }
    }

    this.log.info(
      { sub_id: sub.id, user_id: sub.user_id, new_plan: newPlan.code, provider, new_sub_id: newGatewaySubId },
      'plan_change_completed',
    );
  }

  private async handleSubscriptionRenewed(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    const subId = adapters[provider].extractSubscriptionId(payload);
    if (!subId) return;

    const sub = await this.repo.findSubscriptionByProviderId(provider, subId);

    if (!sub) { this.log.warn({ sub_id: subId }, 'subscription not found for renewal'); return; }

    const plan = await this.repo.findPlanById(sub.plan_id);
    if (!plan) return;

    const walletRecord = await this.repo.findWalletByUserId(sub.user_id);
    if (!walletRecord) return;

    // I2: provider-supplied period dates instead of now/now+1mo.
    const providerPeriod = adapters[provider].extractPeriod(payload);
    const { start: periodStart, end: periodEnd } = providerPeriod ?? fallbackPeriod(new Date());

    // Ladder-aware: a subscriber on a higher rung renews at that rung, not the
    // plan's base. Reading plan.monthly_credits here is the T33 bug.
    const renewCredits = grantedMonthlyCredits(sub, plan);

    const client = await this.repo.beginTransaction();
    try {
      await this.walletSvc.resetMonthlyCredits({
        userId: sub.user_id,
        subscriptionId: sub.id,
        credits: renewCredits,
        walletId: walletRecord.id,
        previousMonthlyRemaining: walletRecord.monthly_credits_remaining,
        creditRolloverMonths: plan.credit_rollover_months,
        client,
      });
      await this.repo.activateSubscription({
        subscriptionId: sub.id,
        periodStart,
        periodEnd,
        client,
      });
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }

    this.log.info({ sub_id: sub.id, user_id: sub.user_id, credits: renewCredits }, 'subscription_renewed_credits_reset');
  }

  /**
   * I8: wrap the status update in a transaction. Currently a single statement
   * but matches the pattern used by activated/renewed and prevents future
   * additions (like a "payment failed" ledger note) from creating half-writes.
   */
  private async handleSubscriptionPaymentFailed(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    const subId = adapters[provider].extractSubscriptionId(payload);
    if (!subId) return;

    const sub = await this.repo.findSubscriptionByProviderId(provider, subId);

    if (!sub) return;

    const client = await this.repo.beginTransaction();
    try {
      await this.repo.updateSubscriptionStatus(sub.id, 'past_due', client);
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }
    this.log.warn({ sub_id: sub.id, user_id: sub.user_id }, 'subscription_payment_failed_marked_past_due');
  }

  private async handleSubscriptionCancelled(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    const subId = adapters[provider].extractSubscriptionId(payload);
    if (!subId) return;

    const sub = await this.repo.findSubscriptionByProviderId(provider, subId);

    if (!sub) return;

    const client = await this.repo.beginTransaction();
    try {
      await this.repo.updateSubscriptionStatus(sub.id, 'canceled', client);
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }
    this.log.info({ sub_id: sub.id, user_id: sub.user_id }, 'subscription_cancelled');
  }

  /**
   * I3: Razorpay `subscription.paused`. Dodo has no equivalent event
   * (plan §8) — Dodo never emits a `subscription.paused`/`.resumed`
   * webhook, so this handler is simply never reached for Dodo traffic.
   * Do not "fix" the gap by inventing a Dodo mapping.
   */
  private async handleSubscriptionPaused(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    const subId = adapters[provider].extractSubscriptionId(payload);
    if (!subId) return;
    const sub = await this.repo.findSubscriptionByProviderId(provider, subId);
    if (!sub) return;
    // v2 schema dropped the 'paused' enum value; map to past_due (closest semantic match).
    await this.repo.updateSubscriptionStatus(sub.id, 'past_due');
    this.log.info({ sub_id: sub.id, user_id: sub.user_id }, 'subscription_paused');
  }

  /** I3: Razorpay `subscription.resumed`. See handleSubscriptionPaused re: Dodo. */
  private async handleSubscriptionResumed(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    const subId = adapters[provider].extractSubscriptionId(payload);
    if (!subId) return;
    const sub = await this.repo.findSubscriptionByProviderId(provider, subId);
    if (!sub) return;
    await this.repo.updateSubscriptionStatus(sub.id, 'active');
    this.log.info({ sub_id: sub.id, user_id: sub.user_id }, 'subscription_resumed');
  }

  /**
   * §7.0 refactor / DODO_PAYMENTS_INTEGRATION_PLAN.md D1 (Stripe removed,
   * 2026-07-27): this handler used to diff the inbound Stripe Price ID
   * against the plan on file to detect an out-of-band plan change (Stripe
   * Dashboard / customer portal) and swap `plan_id` + reset the wallet.
   * Stripe is deleted outright (no live customers), so that detection logic
   * — and the `findSubscriptionByStripeId` / `findPlanByStripePriceId`
   * repository lookups it depended on — is gone with it.
   *
   * The DISPATCH case is NOT dead, though: `dodoAdapter.normalizeEventType`
   * (§8) still maps Dodo's `subscription.updated` webhook to the
   * `subscription_updated` action, which reaches this handler. Generalising
   * plan-change detection to Dodo would mean product-id diffing against
   * `dodo_products` — real business logic, not a mechanical Stripe-removal
   * edit — so this stays a named, logged no-op (matching the pre-removal
   * behaviour for every non-Stripe provider) rather than vanishing
   * silently or guessing at unverified Dodo semantics. Razorpay's
   * `normalizeEventType` has no `subscription_updated` mapping, so it never
   * reaches here.
   */
  private async handleSubscriptionUpdated(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    this.log.info({ provider, event: 'subscription_updated' }, 'subscription_updated_unsupported_for_provider');
  }

  private async handleTopupPaymentSuccess(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    let topup;

    if (provider === 'razorpay') {
      // Razorpay payment.captured: look up by payment_link_id in the payment payload,
      // or fall back to notes.topup_id set when the payment link was created.
      const rzpData = payload as unknown as { payment_link_id?: string; notes?: { topup_id?: string } };
      const paymentLinkId = rzpData.payment_link_id;
      if (paymentLinkId) {
        topup = await this.repo.findTopupPurchaseByRzpPaymentLinkId(paymentLinkId);
      }
      if (!topup) {
        const topupId = rzpData.notes?.topup_id;
        if (topupId) topup = await this.repo.findTopupPurchaseById(topupId);
      }
    } else {
      // §7.0: Stripe + Dodo share this shape — a generic provider payment id
      // resolved through the adapter, matched against a generic column via
      // findTopupPurchaseByProviderPaymentId. Previously this branch assumed
      // Stripe unconditionally, so a Dodo `payment.succeeded` would have read
      // Stripe-shaped payload fields.
      const paymentId = adapters[provider].extractPaymentId(payload);
      if (!paymentId) return;
      topup = await this.repo.findTopupPurchaseByProviderPaymentId(provider, paymentId);
    }

    if (!topup) {
      // Audit-2026-05-06 LOW: redact full payload from warn logs.
      this.log.warn({ provider }, 'topup_purchase not found for payment success event');
      return;
    }

    const walletRecord = await this.repo.findWalletByUserId(topup.user_id);
    if (!walletRecord) { this.log.warn({ user_id: topup.user_id }, 'wallet not found for topup credit grant'); return; }

    const sub = await this.repo.findActiveSubscriptionByUserId(topup.user_id);

    const client = await this.repo.beginTransaction();
    try {
      const credited = await this.repo.updateTopupStatus(topup.id, 'paid', undefined, client);
      if (!credited) {
        await this.repo.commitTransaction(client);
        this.log.info({ topup_id: topup.id }, 'topup_already_credited_skipping');
        return;
      }
      await this.walletSvc.addTopupCredits({
        userId: topup.user_id,
        walletId: walletRecord.id,
        // Audit-Pass2-2026-05-06 MEDIUM: pass null when the user has no active
        // subscription. The previous fallback `sub?.id ?? topup.id` violated
        // the FK on ledger_transactions.subscription_id (topup UUID is not a
        // valid subscriptions.id), causing the webhook to retry forever.
        subscriptionId: sub?.id ?? null,
        credits: topup.credits_purchased,
        client,
      });
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }

    this.log.info({ user_id: topup.user_id, credits: topup.credits_purchased }, 'topup_credits_granted');
  }

  private async handlePaygPaymentSuccess(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    // Razorpay PAYG is not supported — this event should never arrive.
    if (provider === 'razorpay') {
      this.log.warn({ provider }, 'payg_payment_success received for Razorpay — PAYG not supported, skipping');
      return;
    }

    // §7.0: `metadata.overflow_charge_id` is set in the charge-creation
    // metadata regardless of provider, so this read is provider-agnostic —
    // no adapter method needed for a plain dict lookup.
    const data = payload as { metadata?: { overflow_charge_id?: string } };
    const overflowId = data.metadata?.overflow_charge_id;

    if (!overflowId) {
      // Audit-2026-05-06 LOW: redact full payload from warn logs.
      this.log.warn({ provider }, 'overflow_charge_id missing in payg payment event');
      return;
    }

    // Stripe removed (D1) — only Dodo reaches here now (Razorpay excluded
    // above). Dodo gets its own payment id column.
    const paymentId = adapters[provider].extractPaymentId(payload);
    const paymentRef = { ...(paymentId ? { dodoPaymentId: paymentId } : {}) };

    await this.repo.updateOverflowChargeStatus(overflowId, 'paid', paymentRef);
    this.log.info({ overflow_id: overflowId }, 'payg_overflow_charge_marked_paid');
  }

  /**
   * I3: refund handler — debit the user's topup credits down to zero (never
   * below) and write a `payment_refunded` reversal entry to the ledger.
   * Stripe `charge.refunded` and Cashfree `REFUND_STATUS_WEBHOOK` both route
   * here.
   */
  private async handlePaymentRefunded(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    let topupId: string | null = null;
    let userId: string | null = null;
    let refundCredits = 0;
    /**
     * Audit-2026-05-06 MEDIUM: Stripe `amount_refunded` is *cumulative* per
     * charge — two partial refunds fire two events with cumulative totals,
     * not per-event deltas. We carry an `isCumulative` flag so the
     * transactional block below can subtract `topup.refunded_credits` and
     * debit only the delta. Razorpay sends per-event refund amounts, so we
     * do not apply the delta math there.
     */
    let isCumulative = false;

    if (provider === 'razorpay') {
      // Razorpay refund.created: payload has payment_id and amount (in paise)
      const rzpData = payload as unknown as { payment_id?: string; amount?: number; payment_link_id?: string };
      const paymentLinkId = rzpData.payment_link_id;
      const topup = paymentLinkId
        ? await this.repo.findTopupPurchaseByRzpPaymentLinkId(paymentLinkId)
        : null;
      if (!topup && rzpData.payment_id) {
        this.log.warn({ provider, payment_id: rzpData.payment_id }, 'refund_event_no_matching_topup_by_payment_link');
        return;
      }
      if (!topup) {
        this.log.warn({ provider }, 'refund_event_missing_payment_link_id');
        return;
      }
      topupId = topup.id;
      userId = topup.user_id;
      // Razorpay amount is in paise (INR base unit = 1/100 rupee). Convert to cents-equivalent.
      const refundedAmountPaise = rzpData.amount ?? 0;
      const totalAmountPaise = topup.amount_paid_cents > 0 ? topup.amount_paid_cents : 1;
      refundCredits = refundedAmountPaise > 0
        ? Math.floor((refundedAmountPaise / totalAmountPaise) * topup.credits_purchased)
        : topup.credits_purchased; // fall back to full refund of all credits
    } else {
      // §7.0: Stripe + Dodo share this shape — a generic provider payment id
      // via the adapter, matched against a generic column. Previously this
      // branch was `if (provider === 'stripe')` with Razorpay in the `else`;
      // a Dodo refund fell into the Razorpay branch and read Razorpay-shaped
      // fields (plan §7.0 line ~1988). GUESS (flagged for sandbox
      // verification, plan §3 V5 is open on this): Dodo's refund.succeeded
      // amount field names are assumed to match Stripe's
      // (`amount_refunded`/`amount`, in cents, cumulative-per-charge) since
      // nothing in the plan documents them yet — confirm against a real
      // captured Dodo refund.succeeded webhook before relying on this.
      const data = payload as unknown as ChargeRefundEventData;
      const paymentId = adapters[provider].extractPaymentId(payload);
      if (!paymentId) {
        // Audit-2026-05-06 LOW: redact full payload from warn logs.
        this.log.warn({ provider }, 'refund_event_missing_payment_intent');
        return;
      }
      const topup = await this.repo.findTopupPurchaseByProviderPaymentId(provider, paymentId);
      if (!topup) {
        this.log.warn({ provider, payment_id: paymentId }, 'refund_event_topup_not_found');
        return;
      }
      topupId = topup.id;
      userId = topup.user_id;
      const refundedAmountCents = data.amount_refunded ?? data.amount ?? 0;
      const totalAmountCents = topup.amount_paid_cents > 0 ? topup.amount_paid_cents : 1;
      refundCredits = Math.floor((refundedAmountCents / totalAmountCents) * topup.credits_purchased);
      isCumulative = true;
    }

    if (!userId || !topupId) {
      this.log.info({ user_id: userId, topup_id: topupId, refund_credits: refundCredits }, 'refund_event_no_op');
      return;
    }
    // Audit-Pass2-2026-05-06 MEDIUM: do NOT early-return on `refundCredits === 0`
    // for cumulative-amount providers (Stripe). A full refund reversal arrives
    // as `amount_refunded: 0` after a prior cumulative > 0 — that's a real
    // event we must process (re-credit the wallet). The cumulative branch
    // below detects the negative signedDelta and re-credits.
    if (!isCumulative && refundCredits <= 0) {
      this.log.info({ user_id: userId, topup_id: topupId, refund_credits: refundCredits }, 'refund_event_no_op');
      return;
    }

    const wallet = await this.repo.findWalletByUserId(userId);
    if (!wallet) {
      this.log.warn({ user_id: userId }, 'refund_wallet_missing');
      return;
    }

    const client = await this.repo.beginTransaction();
    try {
      // Lock wallet so no concurrent deduction sees a stale balance.
      await this.repo.findWalletByUserIdForUpdate(userId, client);

      // Audit-2026-05-06 MEDIUM (cumulative): when the provider amount is
      // cumulative (Stripe), subtract what's already been recorded so two
      // partial refunds don't double-debit. The FOR UPDATE select on the
      // topup row serialises this against any concurrent refund event on
      // the same charge.
      //
      // Audit-Pass2-2026-05-06 MEDIUM (reversal): a *signed* delta also
      // catches the symmetric case where Stripe fires `charge.refunded`
      // because a prior refund was REVERSED (refund canceled, dispute lost,
      // merchant void). `amount_refunded` then DECREASES between events;
      // we re-credit the wallet for the absolute delta and write a
      // payment_refunded ledger entry with `direction: 'credit'`.
      if (isCumulative) {
        const priorRefundedCredits = await this.repo.getTopupRefundedCreditsForUpdate(topupId, client);
        const signedDelta = refundCredits - priorRefundedCredits;

        if (signedDelta === 0) {
          await this.repo.commitTransaction(client);
          this.log.info(
            { user_id: userId, topup_id: topupId, prior_refunded_credits: priorRefundedCredits, cumulative_refund_credits: refundCredits },
            'payment_refunded_no_op_cumulative_already_recorded',
          );
          return;
        }

        if (signedDelta < 0) {
          // Refund reversal: cumulative went down → return |signedDelta|
          // credits to the wallet and record a -|signedDelta| adjustment on
          // the topup row so refunded_credits reflects the new cumulative.
          const credits = -signedDelta;
          await this.repo.addTopupCredits(userId, credits, client);
          await this.repo.recordTopupRefund(topupId, -credits, client);
          await this.repo.insertLedgerTransaction({
            userId,
            walletId: wallet.id,
            subscriptionId: null,
            amountCredits: credits,
            direction: 'credit',
            transactionType: 'payment_refunded',
            creditSource: 'topup',
            paygMultiplier: 1.0,
            referenceType: 'topup_purchase',
            referenceId: topupId,
            metadata: { provider, refund_reversal: true, prior_refunded_credits: priorRefundedCredits, cumulative_refund_credits: refundCredits },
            client,
          });
          await this.repo.commitTransaction(client);
          this.log.warn(
            { user_id: userId, topup_id: topupId, credits_returned: credits, prior_refunded_credits: priorRefundedCredits, cumulative_refund_credits: refundCredits },
            'payment_refunded_reversal_processed',
          );
          return;
        }

        // signedDelta > 0 — fall through into the debit path below.
        refundCredits = signedDelta;
      }

      const debited = await this.repo.debitTopupCreditsCapped(userId, refundCredits, client);
      await this.repo.recordTopupRefund(topupId, debited, client);
      await this.repo.insertLedgerTransaction({
        userId,
        walletId: wallet.id,
        subscriptionId: null,
        amountCredits: debited,
        direction: 'debit',
        transactionType: 'payment_refunded',
        creditSource: 'topup',
        paygMultiplier: 1.0,
        referenceType: 'topup_purchase',
        referenceId: topupId,
        metadata: { provider, refund_requested_credits: refundCredits },
        client,
      });
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }

    this.log.info(
      { user_id: userId, topup_id: topupId, refund_requested: refundCredits },
      'payment_refunded_processed',
    );
  }

  /**
   * I3: dispute handler — Stripe `charge.dispute.created` / Dodo
   * `dispute.opened`. Freezes the wallet so no further deductions succeed
   * until ops resolves the chargeback. We do not auto-debit credits here —
   * disputed funds are handled manually through the gateway's dispute flow.
   *
   * §7.0: previously hard-returned on `provider !== 'stripe'`, so a Dodo
   * chargeback would never freeze the wallet (plan §7.10 calls this
   * "mandatory, not optional" to fix). Generalised via the adapter +
   * `findTopupPurchaseByProviderPaymentId` — Razorpay is excluded from the
   * allow-list as a defensive measure, not a behaviour change: Razorpay's
   * `normalizeEventType` map has no dispute mapping today, so this handler
   * was already unreachable for Razorpay and still is.
   */
  private async handlePaymentDisputed(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    if (!DISPUTE_SUPPORTED_PROVIDERS.has(provider)) {
      this.log.info({ provider, event: 'payment_disputed' }, 'dispute_unsupported_for_provider');
      return;
    }
    const data = payload as unknown as { charge?: string; payment_intent?: string };
    const paymentId = adapters[provider].extractPaymentId(payload);
    if (!paymentId) {
      // Audit-2026-05-06 LOW: redact full payload from warn logs.
      this.log.warn({ provider }, 'dispute_event_missing_payment_intent');
      return;
    }
    const topup = await this.repo.findTopupPurchaseByProviderPaymentId(provider, paymentId);
    if (!topup) {
      this.log.warn({ provider, payment_id: paymentId }, 'dispute_event_topup_not_found');
      return;
    }
    const wallet = await this.repo.findWalletByUserId(topup.user_id);
    if (!wallet) return;

    const client = await this.repo.beginTransaction();
    try {
      await this.repo.setWalletFrozen(topup.user_id, true, client);
      await this.repo.insertLedgerTransaction({
        userId: topup.user_id,
        walletId: wallet.id,
        subscriptionId: null,
        amountCredits: 0,
        direction: 'debit',
        transactionType: 'payment_disputed',
        creditSource: 'topup',
        paygMultiplier: 1.0,
        referenceType: 'topup_purchase',
        referenceId: topup.id,
        metadata: { provider, charge: data.charge ?? null },
        client,
      });
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }

    this.log.error(
      { user_id: topup.user_id, topup_id: topup.id, payment_id: paymentId },
      'payment_disputed_wallet_frozen',
    );
  }

  /**
   * §7.9: Dodo `subscription.active` with `metadata.kind === 'payg'` — the
   * mandate the user just authorised (either `enablePaygMandate`'s first
   * call, or `updatePaygCap`'s replacement mandate for a cap raise) is now
   * confirmed active. This is the point at which it becomes safe to promote
   * the enforced cap (`payg_monthly_cap_cents`) to match the ceiling already
   * recorded on `dodo_payg_mandate_cap_cents` — before this webhook, the
   * bank had not actually approved that ceiling, so enforcing it early would
   * risk exactly the invisible month-end decline §7.9 warns about.
   */
  private async handlePaygMandateActive(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    if (provider !== 'dodo') return;

    const data = payload as { subscription_id?: string; metadata?: { user_id?: string } };
    const paygSubId = data.subscription_id;
    const userId = data.metadata?.user_id;
    if (!paygSubId || !userId) {
      this.log.warn({ provider }, 'payg_mandate_active_missing_ids');
      return;
    }

    const sub = await this.repo.findActiveSubscriptionByUserId(userId);
    if (!sub) {
      this.log.warn({ provider, user_id: userId }, 'payg_mandate_active_subscription_not_found');
      return;
    }
    if (sub.dodo_payg_subscription_id !== paygSubId) {
      // Stale/duplicate activation for a mandate we've since superseded with
      // a newer one (e.g. two cap raises in quick succession) — ignore
      // rather than regress the enforced cap to an older ceiling.
      this.log.info(
        { sub_id: sub.id, payg_sub_id: paygSubId },
        'payg_mandate_active_superseded_ignoring',
      );
      return;
    }

    await this.repo.updatePaygCap(sub.id, sub.dodo_payg_mandate_cap_cents ?? sub.payg_monthly_cap_cents);

    this.log.info(
      { sub_id: sub.id, user_id: userId, cap_cents: sub.dodo_payg_mandate_cap_cents },
      'dodo_payg_mandate_activated_cap_promoted',
    );
  }

  /**
   * Dodo `subscription.plan_changed` — confirms a `changePlan()` call (§7.7)
   * actually took effect at the gateway. Swaps `plan_id` and resets the
   * wallet to the new plan's credit grant, mirroring
   * `handleSubscriptionUpdated`'s Stripe-dashboard-initiated-change logic but
   * keyed on the Dodo product id (via `findPlanByDodoProductId`) instead of
   * a Stripe price id.
   */
  private async handleDodoPlanChanged(
    payload: Record<string, unknown>,
    provider: PaymentGateway,
  ): Promise<void> {
    if (provider !== 'dodo') return;

    const subId = adapters[provider].extractSubscriptionId(payload);
    if (!subId) return;

    const sub = await this.repo.findSubscriptionByProviderId(provider, subId);
    if (!sub) {
      this.log.warn({ provider }, 'subscription_plan_changed_subscription_not_found');
      return;
    }

    const data = payload as { product_id?: string };
    if (!data.product_id) {
      this.log.warn({ sub_id: sub.id }, 'subscription_plan_changed_missing_product_id');
      return;
    }

    const newPlan = await this.repo.findPlanByDodoProductId(data.product_id);
    if (!newPlan) {
      this.log.warn(
        { sub_id: sub.id, product_id: data.product_id },
        'subscription_plan_changed_unknown_product',
      );
      return;
    }

    const walletRecord = await this.repo.findWalletByUserId(sub.user_id);
    const client = await this.repo.beginTransaction();
    try {
      await this.repo.updateSubscriptionPlan(sub.id, newPlan.id, client);
      if (walletRecord) {
        // Ladder-aware. changePlan persists the newly-chosen rung on the
        // subscription before the gateway confirms, so the stored value is
        // already validated against the TARGET plan by the time we get here.
        await this.walletSvc.resetMonthlyCredits({
          userId: sub.user_id,
          subscriptionId: sub.id,
          credits: grantedMonthlyCredits(sub, newPlan),
          walletId: walletRecord.id,
          previousMonthlyRemaining: walletRecord.monthly_credits_remaining,
          creditRolloverMonths: newPlan.credit_rollover_months,
          client,
        });
      }
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }

    this.log.info(
      { sub_id: sub.id, user_id: sub.user_id, new_plan: newPlan.code },
      'dodo_subscription_plan_changed',
    );
  }

}
