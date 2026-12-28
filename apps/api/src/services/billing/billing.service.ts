// Billing service — the METERING half, and now the only half.
//
// This file used to orchestrate subscription checkout, top-up purchase, plan
// changes, the customer portal and thirty-one payment-webhook handlers across
// two gateways. ADR-0008 removed all of it: this deployment takes no money, so
// every one of those paths could only ever fail, and the webhook routes were
// the only unauthenticated endpoints on the API verifying signatures against
// secrets that do not exist here.
//
// What is left is what actually runs: list the plans (empty), read and OPEN a
// wallet, estimate what a prompt will cost, deduct credits for a completed
// action, and read the ledger. Credit enters a wallet in exactly one way now —
// the starter grant in `WalletService.ensureWallet`.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import { BillingRepository } from './billing.repository.js';
import { WalletService } from './wallet.service.js';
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
import type {
  PaymentGateway,
  DeductionResult,
  SubscriptionRecord,
  MonthlyOverflowChargeRecord,
} from './types/billing.types.js';
import type {
  DeductCreditsBody,
  PlanDto,
  WalletDto,
} from './types/billing.dto.js';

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
   * The user's wallet, opening one if they have none.
   *
   * I5+I9: the bootstrap writes the wallet row and the ledger entry explaining
   * its balance in ONE transaction. Without the ledger entry,
   * SUM(direction-signed amount_credits) drifts from
   * `monthly_credits_remaining` — making the ledger unauditable.
   *
   * TWO WAYS A WALLET IS OPENED, and they are not the same event.
   *
   *   • With an active subscription, the plan's monthly allowance seeds it and
   *     the ledger says `subscription_credit_reset`, pointing at the
   *     subscription that paid for it. Unreachable on this deployment — `plans`
   *     is empty and nothing sells a subscription (ADR-0008) — and kept because
   *     it is the correct behaviour the day something does.
   *   • With no subscription, `WalletService.ensureWallet` opens it with the
   *     STARTER GRANT and the ledger says `starter_grant`. That is the ONLY way
   *     credit enters a wallet here, and it is the same call the charge path
   *     makes, so a user's wallet is identical whether the dashboard or their
   *     first run created it.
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

    if (!activeSubId) {
      await this.walletSvc.ensureWallet(userId);
      const opened = await this.repo.findWalletByUserId(userId);
      if (opened) return Wallet.fromRecord(opened).toDto();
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
      /**
       * Take what the wallet has when it cannot cover the charge. For work that
       * has ALREADY been done (a finished run): refusing there bills nothing
       * and leaves the balance intact to do it again.
       */
      allowPartial?: boolean;
    },
  ): Promise<DeductionResult> {
    const internalOpts = {
      ...(internal?.allowPartial ? { allowPartial: true } : {}),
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

}
