// Billing repository — all database access for billing domain
// Uses pg Pool with parameterized queries; row-level locking for wallet ops

import type { Pool, PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { AppError } from '@vessel/shared';
import type {
  PlanRecord,
  SubscriptionRecord,
  WalletRecord,
  LedgerTransactionRecord,
  UsageEventRecord,
  MonthlyOverflowChargeRecord,
  TopupPurchaseRecord,
  UserPaymentPreferencesRecord,
  LedgerDirection,
  TransactionType,
  CreditSource,
  ActionType,
  BilledVia,
  PaymentGateway,
  BillingMode,
  SubscriptionStatus,
} from './types/billing.types.js';

export class InsufficientCreditsError extends Error {
  constructor(source: 'monthly' | 'topup' | 'rollover') {
    super(`Insufficient ${source} credits`);
    this.name = 'InsufficientCreditsError';
  }
}

/**
 * Credit rollover (plan §14.5, migration 045). `wallets.rollover_credits_remaining`
 * / `rollover_expires_at` aren't on `WalletRecord` (`types/billing.types.ts`) —
 * that file is out of scope for this change beyond the single `TransactionType`
 * addition it needed (see `monthly_credit_rollover`). Extending locally here,
 * the same way `DodoProductRecord`/`PlanCreditTierRecord` above are kept local
 * rather than widening a shared type two owners touch. `models/wallet.model.ts`
 * imports this for `Wallet.fromRecord`.
 */
export type WalletRecordWithRollover = WalletRecord & {
  rollover_credits_remaining: number;
  rollover_expires_at: Date | null;
};

/**
 * §7.0 provider-dispatch refactor (DODO_PAYMENTS_INTEGRATION_PLAN.md §7.0.1):
 * every subscription SELECT/RETURNING in this file used to enumerate this
 * column list separately — 10 call sites (not the 6 the plan's own table
 * counted; see the refactor's report for the discrepancy), each free to
 * drift independently. A new column added to some but not all of them would
 * silently read back `undefined` at the sites that were missed — which is
 * exactly how a Dodo-only column would have been lost. One shared constant
 * now backs every read of the `subscriptions` table.
 */
// DODO_PAYMENTS_INTEGRATION_PLAN.md D1 (2026-07-27): the four stripe_* columns
// (stripe_customer_id, stripe_subscription_id, stripe_checkout_session_id,
// stripe_default_payment_method_id) and plan_change_stripe_session_id are
// deliberately NOT selected here anymore — Stripe is deleted and nothing
// reads them. The columns themselves are kept in the DB (dropping columns is
// a separate migration decision), so this is the single point of truth that
// stops every one of this file's ~10 subscription reads from pulling them
// back into memory, same reasoning as this constant's own original purpose.
const SUBSCRIPTION_COLUMNS = `
  id, user_id, plan_id, billing_mode, provider,
  rzp_subscription_id, rzp_customer_id, rzp_payment_link_id,
  plan_change_rzp_sub_id,
  plan_change_plan_code, plan_change_billing_period,
  dodo_subscription_id, dodo_customer_id, dodo_checkout_session_id,
  dodo_payg_subscription_id, dodo_payg_mandate_cap_cents,
  credit_tier_credits,
  status, current_period_start, current_period_end,
  payg_enabled, payg_monthly_cap_cents, cancel_at_period_end,
  created_at, updated_at
`;

/** Which `subscriptions` column stores a given provider's subscription id. */
const PROVIDER_SUBSCRIPTION_ID_COLUMN: Record<PaymentGateway, string> = {
  razorpay: 'rzp_subscription_id',
  dodo: 'dodo_subscription_id',
};

/**
 * Dodo catalog record (DODO_PAYMENTS_INTEGRATION_PLAN.md §6.2, migration
 * 044_create_dodo_products.sql). Kept local to this file rather than in
 * `types/billing.types.ts` — only the repository (and its one caller in
 * billing.service.ts) needs the shape; nothing outside `services/billing/`
 * touches this table.
 */
export type DodoProductKind = 'subscription' | 'addon' | 'topup' | 'payg_mandate' | 'maintenance';

export interface DodoProductRecord {
  id: string;
  environment: string;
  kind: DodoProductKind;
  plan_code: string | null;
  billing_period: string | null;
  credits: number | null;
  rate_tier: string | null;
  dodo_product_id: string;
  price_cents: number;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

/**
 * Product-side credit ladder record (plan §6.2, migration
 * 043_create_plan_credit_tiers.sql / 047 for the INR paise columns).
 */
export interface PlanCreditTierRecord {
  id: string;
  plan_code: string;
  credits: number;
  monthly_cents: number;
  annual_cents: number;
  is_active: boolean;
  monthly_price_inr_paise: number | null;
  annual_price_inr_paise: number | null;
}

export class BillingRepository {
  constructor(private readonly db: Pool) {}

  // ─── Plans ─────────────────────────────────────────────────────────────────

  async findAllActivePlans(): Promise<PlanRecord[]> {
    const result = await this.db.query<PlanRecord>(
      `SELECT id, code, name, monthly_price_usd, annual_monthly_price_usd,
              monthly_credits, topup_rate_tier, payg_multiplier, payg_dollar_rate_cents,
              supports_mobile, supports_private_projects, supports_payg,
              max_domains, max_team_members, has_admin_panel, has_advanced_admin_panel,
              has_rbac, has_advanced_analytics, has_3d, has_store_publishing,
              credit_rollover_months, is_active,
              monthly_price_inr, annual_price_inr,
              razorpay_plan_monthly_id, razorpay_plan_annual_id,
              created_at
       FROM plans WHERE is_active = TRUE ORDER BY monthly_price_usd ASC`,
    );
    return result.rows;
  }

  async findPlanByCode(code: string): Promise<PlanRecord | null> {
    const result = await this.db.query<PlanRecord>(
      `SELECT id, code, name, monthly_price_usd, annual_monthly_price_usd,
              monthly_credits, topup_rate_tier, payg_multiplier, payg_dollar_rate_cents,
              supports_mobile, supports_private_projects, supports_payg,
              max_domains, max_team_members, has_admin_panel, has_advanced_admin_panel,
              has_rbac, has_advanced_analytics, has_3d, has_store_publishing,
              credit_rollover_months, is_active,
              monthly_price_inr, annual_price_inr,
              razorpay_plan_monthly_id, razorpay_plan_annual_id,
              created_at
       FROM plans WHERE code = $1 AND is_active = TRUE`,
      [code],
    );
    return result.rows[0] ?? null;
  }

  async findPlanById(id: string): Promise<PlanRecord | null> {
    const result = await this.db.query<PlanRecord>(
      `SELECT id, code, name, monthly_price_usd, annual_monthly_price_usd,
              monthly_credits, topup_rate_tier, payg_multiplier, payg_dollar_rate_cents,
              supports_mobile, supports_private_projects, supports_payg,
              max_domains, max_team_members, has_admin_panel, has_advanced_admin_panel,
              has_rbac, has_advanced_analytics, has_3d, has_store_publishing,
              credit_rollover_months, is_active,
              monthly_price_inr, annual_price_inr,
              razorpay_plan_monthly_id, razorpay_plan_annual_id,
              created_at
       FROM plans WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Dodo analogue of the old Stripe-price-id plan lookup (§7.0.1, removed
   * with Stripe — DODO_PAYMENTS_INTEGRATION_PLAN.md D1) — needed by the
   * `subscription.plan_changed` webhook handler to map the new Dodo product
   * id back to a plan. Joins through `dodo_products` rather than storing a
   * `dodo_product_id` column on `plans` directly, matching the catalog
   * design in §6.2 (product ids live in `dodo_products`, keyed by
   * environment, never as columns on `plans`).
   */
  async findPlanByDodoProductId(dodoProductId: string): Promise<PlanRecord | null> {
    const result = await this.db.query<PlanRecord>(
      `SELECT p.id, p.code, p.name, p.monthly_price_usd, p.annual_monthly_price_usd,
              p.monthly_credits, p.topup_rate_tier, p.payg_multiplier, p.payg_dollar_rate_cents,
              p.supports_mobile, p.supports_private_projects, p.supports_payg,
              p.max_domains, p.max_team_members, p.has_admin_panel, p.has_advanced_admin_panel,
              p.has_rbac, p.has_advanced_analytics, p.has_3d, p.has_store_publishing,
              p.credit_rollover_months, p.is_active,
              p.monthly_price_inr, p.annual_price_inr,
              p.razorpay_plan_monthly_id, p.razorpay_plan_annual_id,
              p.created_at
       FROM plans p
       JOIN dodo_products dp
         ON dp.plan_code = p.code AND dp.kind = 'subscription' AND dp.is_active = TRUE
       WHERE dp.dodo_product_id = $1 AND p.is_active = TRUE
       LIMIT 1`,
      [dodoProductId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Dodo catalog lookup (plan §6.2). A missing row throws
   * `BILLING_CATALOG_ROW_MISSING` (503) — never returns null for the caller
   * to silently ignore. This is the exact failure mode migration 013
   * documents for Razorpay (a gateway call skipped, leaving the frontend a
   * `pending` row with no `payment_url`), and the reason this table exists
   * instead of nullable `dodo_*_id` columns on `plans`.
   */
  async findDodoProduct(params: {
    environment: string;
    kind: DodoProductKind;
    planCode?: string;
    billingPeriod?: string;
    credits?: number;
    rateTier?: string;
  }): Promise<DodoProductRecord> {
    const result = await this.db.query<DodoProductRecord>(
      `SELECT id, environment, kind, plan_code, billing_period, credits, rate_tier,
              dodo_product_id, price_cents, is_active, created_at, updated_at
       FROM dodo_products
       WHERE environment = $1
         AND kind = $2
         AND is_active = TRUE
         AND ($3::VARCHAR IS NULL OR plan_code = $3)
         AND ($4::VARCHAR IS NULL OR billing_period = $4)
         AND ($5::INTEGER IS NULL OR credits = $5)
         AND ($6::VARCHAR IS NULL OR rate_tier = $6)
       LIMIT 1`,
      [
        params.environment,
        params.kind,
        params.planCode ?? null,
        params.billingPeriod ?? null,
        params.credits ?? null,
        params.rateTier ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      const descriptors = [
        `environment=${params.environment}`,
        params.planCode ? `plan=${params.planCode}` : null,
        params.billingPeriod ? `period=${params.billingPeriod}` : null,
        params.credits !== undefined ? `credits=${params.credits}` : null,
        params.rateTier ? `tier=${params.rateTier}` : null,
      ].filter(Boolean).join(', ');
      // NAMES THE CONDITION, NOT A VENDOR. This is a 503 because the row is
      // the operator's to create and there is nothing the caller can do about
      // it — but `DODO_PRODUCT_NOT_CONFIGURED` told a user about a payment
      // gateway that was deleted with ADR-0008, which is a sentence they cannot
      // act on and cannot verify. The catalog table is still called
      // `dodo_products` (a 0001 baseline name; renaming a column for cosmetics
      // is not worth a migration) and the query above says so in as many words,
      // which is where somebody debugging this should be looking anyway.
      throw new AppError(
        `No billing catalog entry for ${params.kind} (${descriptors}). ` +
          'This deployment has no priced product for that combination.',
        { code: 'BILLING_CATALOG_ROW_MISSING', statusCode: 503 },
      );
    }
    return row;
  }

  /**
   * Product-side credit ladder (plan §6.2). Returns every active rung for a
   * plan, ordered ascending — callers validate a requested rung against this
   * list rather than trusting a client-supplied `credits` value.
   */
  async findCreditTiersByPlanCode(planCode: string): Promise<PlanCreditTierRecord[]> {
    const result = await this.db.query<PlanCreditTierRecord>(
      `SELECT id, plan_code, credits, monthly_cents, annual_cents, is_active,
              monthly_price_inr_paise, annual_price_inr_paise
       FROM plan_credit_tiers
       WHERE plan_code = $1 AND is_active = TRUE
       ORDER BY credits ASC`,
      [planCode],
    );
    return result.rows;
  }

  // ─── Subscriptions ─────────────────────────────────────────────────────────

  async findActiveSubscriptionByUserId(userId: string): Promise<SubscriptionRecord | null> {
    const result = await this.db.query<SubscriptionRecord>(
      `SELECT ${SUBSCRIPTION_COLUMNS}
       FROM subscriptions
       WHERE user_id = $1 AND status IN ('active', 'past_due')
       ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Audit-2026-05-06: existing-subscription guard for createSubscription.
   * Returns the most recent subscription whose status would conflict with a
   * new one — `active`, `past_due`, or `pending`. A `canceled`/`expired` row
   * does NOT block, so users can re-subscribe after cancellation.
   */
  async findExistingSubscriptionByUserId(userId: string): Promise<SubscriptionRecord | null> {
    const result = await this.db.query<SubscriptionRecord>(
      `SELECT ${SUBSCRIPTION_COLUMNS}
       FROM subscriptions
       WHERE user_id = $1 AND status IN ('active', 'past_due', 'pending')
       ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * I4: Lock-aware variant of findActiveSubscriptionByUserId.
   * Used inside the wallet-deduction transaction so the PAYG cap check sees a
   * stable view of the subscription row (`payg_monthly_cap_cents`,
   * `current_period_*`) until the transaction commits.
   */
  async findActiveSubscriptionByUserIdForUpdate(
    userId: string,
    client: PoolClient,
  ): Promise<SubscriptionRecord | null> {
    const result = await client.query<SubscriptionRecord>(
      `SELECT ${SUBSCRIPTION_COLUMNS}
       FROM subscriptions
       WHERE user_id = $1 AND status IN ('active', 'past_due')
       ORDER BY created_at DESC LIMIT 1
       FOR UPDATE`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * B2: month-end PAYG cron candidate query — postpaid subscriptions whose
   * `current_period_end` has elapsed (so an overflow charge for the just-closed
   * period needs to be created).
   */
  async findActivePostpaidSubscriptionsDuePeriodEnd(
    now: Date = new Date(),
  ): Promise<SubscriptionRecord[]> {
    const result = await this.db.query<SubscriptionRecord>(
      `SELECT ${SUBSCRIPTION_COLUMNS}
       FROM subscriptions
       WHERE status = 'active'
         AND billing_mode = 'postpaid'
         AND current_period_end <= $1`,
      [now],
    );
    return result.rows;
  }

  async findSubscriptionById(id: string): Promise<SubscriptionRecord | null> {
    const result = await this.db.query<SubscriptionRecord>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async createSubscription(params: {
    userId: string;
    planId: string;
    billingMode: BillingMode;
    provider: PaymentGateway;
    periodStart: Date;
    periodEnd: Date;
    paygMonthlyCap: number;
    initialStatus?: 'pending' | 'active';
    client?: PoolClient;
  }): Promise<SubscriptionRecord> {
    const id = randomUUID();
    const status = params.initialStatus ?? 'pending';
    const exec = params.client ?? this.db;
    const result = await exec.query<SubscriptionRecord>(
      `INSERT INTO subscriptions (
         id, user_id, plan_id, billing_mode, provider,
         status, current_period_start, current_period_end,
         payg_enabled, payg_monthly_cap_cents, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
       RETURNING ${SUBSCRIPTION_COLUMNS}`,
      [
        id,
        params.userId,
        params.planId,
        params.billingMode,
        params.provider,
        status,
        params.periodStart,
        params.periodEnd,
        params.billingMode === 'postpaid',
        params.paygMonthlyCap,
      ],
    );
    return result.rows[0]!;
  }

  async updateSubscriptionStatus(
    id: string,
    status: SubscriptionStatus,
    client?: PoolClient,
  ): Promise<void> {
    const exec = client ?? this.db;
    await exec.query(
      `UPDATE subscriptions SET status = $1, updated_at = NOW() WHERE id = $2`,
      [status, id],
    );
  }

  /**
   * Rows stuck at `pending` past the checkout window — the customer opened a
   * hosted checkout and never came back, or the webhook confirming their
   * payment never arrived.
   *
   * These matter because the partial unique index
   * `idx_subscriptions_user_id_active_unique` allows one non-terminal row per
   * user: a stuck `pending` row silently blocks every later subscribe attempt
   * with SUBSCRIPTION_EXISTS. Swept by `runAbandonedCheckoutSweep`.
   */
  async findStalePendingSubscriptions(
    olderThan: Date,
    limit = 200,
  ): Promise<SubscriptionRecord[]> {
    const result = await this.db.query<SubscriptionRecord>(
      `SELECT ${SUBSCRIPTION_COLUMNS}
       FROM subscriptions
       WHERE status = 'pending' AND created_at < $1
       ORDER BY created_at ASC LIMIT $2`,
      [olderThan, limit],
    );
    return result.rows;
  }

  /**
   * Put an abandoned upgrade back where it started: the free plan, active,
   * with the dead checkout id cleared.
   *
   * Deliberately reuses the SAME row rather than cancel-and-insert. Inserting
   * a fresh free subscription would run the free-plan credit grant, turning
   * "start an upgrade, walk away" into a repeatable way to refill monthly
   * credits — exactly the replay the SUBSCRIPTION_EXISTS guard in
   * `createSubscription` exists to stop. This touches no wallet at all, so the
   * user's balance is whatever it was before they clicked upgrade.
   */
  async revertSubscriptionToFreePlan(
    id: string,
    freePlanId: string,
    periodStart: Date,
    periodEnd: Date,
    client?: PoolClient,
  ): Promise<void> {
    const exec = client ?? this.db;
    await exec.query(
      `UPDATE subscriptions
       SET plan_id                  = $1,
           status                   = 'active',
           billing_mode             = 'prepaid',
           payg_enabled             = FALSE,
           current_period_start     = $2,
           current_period_end       = $3,
           dodo_checkout_session_id = NULL,
           credit_tier_credits      = NULL,
           updated_at               = NOW()
       WHERE id = $4 AND status = 'pending'`,
      [freePlanId, periodStart, periodEnd, id] as unknown[],
    );
  }

  /**
   * I3: swap a subscription's plan in response to Stripe's
   * `customer.subscription.updated` (plan-change) webhook. Caller is responsible
   * for the wallet reset that should accompany the swap.
   */
  async updateSubscriptionPlan(
    id: string,
    newPlanId: string,
    client?: PoolClient,
  ): Promise<void> {
    const exec = client ?? this.db;
    await exec.query(
      `UPDATE subscriptions SET plan_id = $1, updated_at = NOW() WHERE id = $2`,
      [newPlanId, id],
    );
  }

  /**
   * B1: persist provider-side IDs returned by checkout-session creation.
   * Called from createSubscription after the gateway client returns.
   * Stripe is removed (D1) — this is Razorpay-only now; Dodo IDs go through
   * `attachDodoIdsToSubscription` below.
   */
  async attachGatewayIdsToSubscription(
    id: string,
    ids: {
      rzpSubscriptionId?: string;
      rzpCustomerId?: string;
    },
    client?: PoolClient,
  ): Promise<void> {
    const exec = client ?? this.db;
    await exec.query(
      `UPDATE subscriptions
       SET rzp_subscription_id        = COALESCE($1, rzp_subscription_id),
           rzp_customer_id            = COALESCE($2, rzp_customer_id),
           updated_at                 = NOW()
       WHERE id = $3`,
      [
        ids.rzpSubscriptionId ?? null,
        ids.rzpCustomerId ?? null,
        id,
      ] as unknown[],
    );
  }

  /**
   * §7.0 refactor: no longer takes provider-specific id params — persisting a
   * newly-learned provider subscription id is now `attachProviderIdsToSubscription`'s
   * job (called separately, in the same transaction). Splitting the two
   * UPDATEs is behaviour-preserving: both still commit atomically as part of
   * the same caller-managed transaction.
   */
  async activateSubscription(params: {
    subscriptionId: string;
    periodStart: Date;
    periodEnd: Date;
    client?: PoolClient;
  }): Promise<void> {
    const exec = params.client ?? this.db;
    await exec.query(
      `UPDATE subscriptions
       SET status = 'active',
           current_period_start = $2,
           current_period_end = $3,
           updated_at = NOW()
       WHERE id = $1`,
      [
        params.subscriptionId,
        params.periodStart,
        params.periodEnd,
      ] as unknown[],
    );
  }

  async findSubscriptionByRzpId(rzpSubscriptionId: string): Promise<SubscriptionRecord | null> {
    const result = await this.db.query<SubscriptionRecord>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions WHERE rzp_subscription_id = $1`,
      [rzpSubscriptionId],
    );
    return result.rows[0] ?? null;
  }

  async findSubscriptionByDodoId(dodoSubscriptionId: string): Promise<SubscriptionRecord | null> {
    const result = await this.db.query<SubscriptionRecord>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions WHERE dodo_subscription_id = $1`,
      [dodoSubscriptionId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * §7.0.1: replaces the ternaries in billing.service.ts that re-derived
   * "is it Razorpay? no, assume Stripe" at every call site — exactly the
   * shape that silently misrouted Dodo events before this refactor. Stripe's
   * `findSubscriptionByStripeId` case is removed (D1, 2026-07-27).
   */
  async findSubscriptionByProviderId(provider: PaymentGateway, id: string): Promise<SubscriptionRecord | null> {
    switch (provider) {
      case 'razorpay': return this.findSubscriptionByRzpId(id);
      case 'dodo':     return this.findSubscriptionByDodoId(id);
    }
  }

  /**
   * §7.0.1: replaces the spread-ternary `...(razorpay ? {rzpSubscriptionId} : {})`,
   * `...(stripe ? {stripeSubscriptionId} : {})` at the old ~1548-1549, which
   * meant a Dodo subscription id was never persisted (there was no third
   * spread). Switches on `provider` to pick the one column to COALESCE-update.
   */
  async attachProviderIdsToSubscription(
    provider: PaymentGateway,
    id: string,
    ids: { subscriptionId?: string },
    client?: PoolClient,
  ): Promise<void> {
    if (!ids.subscriptionId) return;
    const exec = client ?? this.db;
    const column = PROVIDER_SUBSCRIPTION_ID_COLUMN[provider];
    await exec.query(
      `UPDATE subscriptions
       SET ${column} = COALESCE($1, ${column}),
           updated_at = NOW()
       WHERE id = $2`,
      [ids.subscriptionId, id] as unknown[],
    );
  }

  async updatePaygCap(subscriptionId: string, capCents: number): Promise<void> {
    await this.db.query(
      `UPDATE subscriptions SET payg_monthly_cap_cents = $1, updated_at = NOW() WHERE id = $2`,
      [capCents, subscriptionId] as unknown[],
    );
  }

  /**
   * Dodo Payments (§7.6/§7.8): persist the hosted-checkout session id and
   * the credit-ladder rung the user actually bought. Mirrors
   * `attachGatewayIdsToSubscription` (Razorpay) but for the two Dodo-only
   * fields that method doesn't touch — kept as a separate method rather than
   * widening that one, since Razorpay subscriptions never have a credit
   * tier to record.
   */
  async attachDodoIdsToSubscription(
    id: string,
    ids: { dodoCheckoutSessionId?: string; creditTierCredits?: number },
    client?: PoolClient,
  ): Promise<void> {
    const exec = client ?? this.db;
    await exec.query(
      `UPDATE subscriptions
       SET dodo_checkout_session_id = COALESCE($1, dodo_checkout_session_id),
           credit_tier_credits      = COALESCE($2, credit_tier_credits),
           updated_at               = NOW()
       WHERE id = $3`,
      [ids.dodoCheckoutSessionId ?? null, ids.creditTierCredits ?? null, id] as unknown[],
    );
  }

  /**
   * Dodo Payments PAYG (§7.9) — persist the on-demand mandate's subscription
   * id and the ceiling it was authorised at. Called both on first enablement
   * (`enablePaygMandate`) and when a cap-raise needs a new mandate
   * (`updatePaygCap`) — in the latter case the caller deliberately does NOT
   * also call `updatePaygCap` (the enforced-cap column) in the same request;
   * see billing.service.ts's `updatePaygCap` for why.
   */
  async setDodoPaygMandate(
    subId: string,
    params: { subscriptionId: string; capCents: number },
  ): Promise<void> {
    await this.db.query(
      `UPDATE subscriptions
       SET dodo_payg_subscription_id   = $1,
           dodo_payg_mandate_cap_cents = $2,
           updated_at                  = NOW()
       WHERE id = $3`,
      [params.subscriptionId, params.capCents, subId] as unknown[],
    );
  }

  // ─── Wallets ───────────────────────────────────────────────────────────────

  async findWalletByUserId(userId: string): Promise<WalletRecordWithRollover | null> {
    const result = await this.db.query<WalletRecordWithRollover>(
      `SELECT id, user_id, monthly_credits_remaining, topup_credits_remaining, frozen, updated_at,
              rollover_credits_remaining, rollover_expires_at
       FROM wallets WHERE user_id = $1`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  async findWalletByUserIdForUpdate(userId: string, client: PoolClient): Promise<WalletRecordWithRollover | null> {
    const result = await client.query<WalletRecordWithRollover>(
      `SELECT id, user_id, monthly_credits_remaining, topup_credits_remaining, frozen, updated_at,
              rollover_credits_remaining, rollover_expires_at
       FROM wallets WHERE user_id = $1 FOR UPDATE`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  async createWallet(userId: string, monthlyCredits: number, client?: PoolClient): Promise<WalletRecordWithRollover> {
    const exec = client ?? this.db;
    const id = randomUUID();
    const result = await exec.query<WalletRecordWithRollover>(
      `INSERT INTO wallets (id, user_id, monthly_credits_remaining, topup_credits_remaining, frozen, updated_at)
       VALUES ($1, $2, $3, 0, FALSE, NOW())
       ON CONFLICT (user_id) DO UPDATE SET monthly_credits_remaining = $3, updated_at = NOW()
       RETURNING id, user_id, monthly_credits_remaining, topup_credits_remaining, frozen, updated_at,
                 rollover_credits_remaining, rollover_expires_at`,
      [id, userId, monthlyCredits],
    );
    return result.rows[0]!;
  }

  /**
   * Open a wallet ONLY if the user does not have one, and say which happened.
   *
   * Returns the inserted row, or `null` when a wallet was already there — and
   * that return value is the whole point. `createWallet` above uses
   * `ON CONFLICT DO UPDATE`, which is right for a subscription refill (it
   * OVERWRITES the monthly balance with the plan's) and catastrophic for a
   * grant: two concurrent first-charges would each reset the balance to the
   * grant, and a user who had spent 400 of 500 credits would be topped back up
   * by their own second request. `DO NOTHING` makes the insert the winner-take-
   * all gate, so exactly one caller sees a row back and exactly one grant is
   * written. The unique constraint it conflicts on is `wallets_user_id_key`,
   * from the 0001 baseline.
   */
  async createWalletIfAbsent(
    userId: string,
    monthlyCredits: number,
    client?: PoolClient,
  ): Promise<WalletRecordWithRollover | null> {
    const exec = client ?? this.db;
    const id = randomUUID();
    const result = await exec.query<WalletRecordWithRollover>(
      `INSERT INTO wallets (id, user_id, monthly_credits_remaining, topup_credits_remaining, frozen, updated_at)
       VALUES ($1, $2, $3, 0, FALSE, NOW())
       ON CONFLICT (user_id) DO NOTHING
       RETURNING id, user_id, monthly_credits_remaining, topup_credits_remaining, frozen, updated_at,
                 rollover_credits_remaining, rollover_expires_at`,
      [id, userId, monthlyCredits],
    );
    return result.rows[0] ?? null;
  }

  async resetMonthlyCredits(userId: string, credits: number, client: PoolClient): Promise<void> {
    await client.query(
      `UPDATE wallets SET monthly_credits_remaining = $1, updated_at = NOW() WHERE user_id = $2`,
      [credits, userId] as unknown[],
    );
  }

  /**
   * Credit rollover (plan §14.5): carry a leftover monthly balance into the
   * rollover bucket at renewal. ADDS to any existing rollover balance rather
   * than overwriting — a still-unexpired carry from a prior renewal (the
   * expiry sweep hasn't reclaimed it yet) accumulates instead of being lost.
   * `expiresAt` always overwrites, resetting the one-month window from *this*
   * renewal — the combined balance's clock restarts on every top-up of the
   * bucket rather than tracking each contribution's expiry separately (the
   * schema has one `rollover_expires_at` column per wallet, not a per-credit
   * queue), which is also why a single bucket can never carry more than one
   * renewal cycle's worth of "recently touched" credit past its window.
   */
  async addRolloverCredits(
    userId: string,
    amount: number,
    expiresAt: Date,
    client: PoolClient,
  ): Promise<void> {
    await client.query(
      `UPDATE wallets
       SET rollover_credits_remaining = rollover_credits_remaining + $1,
           rollover_expires_at        = $2,
           updated_at                 = NOW()
       WHERE user_id = $3`,
      [amount, expiresAt, userId] as unknown[],
    );
  }

  /**
   * Deduction order (plan §14.5): rollover is drawn second, after monthly and
   * before topup — see `WalletService.deductCredits`. Guarded the same way as
   * `deductMonthlyCredits`/`deductTopupCredits` (row already locked FOR UPDATE
   * by the caller, but the `>= $1` predicate is cheap insurance).
   */
  async deductRolloverCredits(userId: string, amount: number, client: PoolClient): Promise<void> {
    const result = await client.query(
      `UPDATE wallets
       SET rollover_credits_remaining = rollover_credits_remaining - $1, updated_at = NOW()
       WHERE user_id = $2 AND rollover_credits_remaining >= $1`,
      [amount, userId] as unknown[],
    );
    if ((result.rowCount ?? 0) === 0) throw new InsufficientCreditsError('rollover');
  }

  /**
   * I3: dispute → freeze the wallet so deductions are rejected until ops review.
   */
  async setWalletFrozen(
    userId: string,
    frozen: boolean,
    client?: PoolClient,
  ): Promise<void> {
    const exec = client ?? this.db;
    await exec.query(
      `UPDATE wallets SET frozen = $1, updated_at = NOW() WHERE user_id = $2`,
      [frozen, userId] as unknown[],
    );
  }

  /**
   * I3 refund: debit topup credits down to zero (never below). Returns the
   * actual amount that came out of the wallet so the ledger entry can record it.
   * The wallet row must already be locked (SELECT ... FOR UPDATE) by the caller.
   */
  async debitTopupCreditsCapped(
    userId: string,
    requested: number,
    client: PoolClient,
  ): Promise<number> {
    const sel = await client.query<{ topup_credits_remaining: number }>(
      `SELECT topup_credits_remaining FROM wallets WHERE user_id = $1`,
      [userId],
    );
    const current = sel.rows[0]?.topup_credits_remaining ?? 0;
    const debited = Math.min(current, requested);
    if (debited > 0) {
      await client.query(
        `UPDATE wallets
         SET topup_credits_remaining = topup_credits_remaining - $1,
             updated_at = NOW()
         WHERE user_id = $2`,
        [debited, userId] as unknown[],
      );
    }
    return debited;
  }

  /**
   * Audit-2026-05-06 MEDIUM: read `topup_purchases.refunded_credits` under
   * a FOR UPDATE row lock so the refund handler can compute the cumulative→delta
   * adjustment race-free against concurrent refund events on the same topup.
   */
  async getTopupRefundedCreditsForUpdate(
    topupId: string,
    client: PoolClient,
  ): Promise<number> {
    const result = await client.query<{ refunded_credits: number }>(
      `SELECT refunded_credits FROM topup_purchases WHERE id = $1 FOR UPDATE`,
      [topupId],
    );
    return result.rows[0]?.refunded_credits ?? 0;
  }

  /**
   * I3 refund (topup_purchases): record the refunded amount on the original
   * purchase row so admins can audit which topup was reversed.
   */
  async recordTopupRefund(
    topupId: string,
    refundedCredits: number,
    client?: PoolClient,
  ): Promise<void> {
    const exec = client ?? this.db;
    await exec.query(
      `UPDATE topup_purchases
       SET refunded_credits = refunded_credits + $1,
           refunded_at      = COALESCE(refunded_at, NOW())
       WHERE id = $2`,
      [refundedCredits, topupId] as unknown[],
    );
  }

  /**
   * B1: persist provider IDs returned by the gateway client when initiateTopup
   * creates a checkout session / order. Stripe is removed (D1) — this is
   * Razorpay-only now; Dodo IDs go through `attachDodoIdsToTopup` below.
   */
  async attachGatewayIdsToTopup(
    id: string,
    ids: {
      rzpPaymentLinkId?: string;
      paymentUrl?: string;
    },
    client?: PoolClient,
  ): Promise<void> {
    const exec = client ?? this.db;
    await exec.query(
      `UPDATE topup_purchases
       SET rzp_payment_link_id        = COALESCE($1, rzp_payment_link_id),
           payment_url                = COALESCE($2, payment_url)
       WHERE id = $3`,
      [
        ids.rzpPaymentLinkId ?? null,
        ids.paymentUrl ?? null,
        id,
      ] as unknown[],
    );
  }

  /**
   * Dodo Payments (§7.8): persist provider IDs returned by the gateway
   * client when `initiateTopup` creates a hosted-checkout session. Mirrors
   * `attachGatewayIdsToTopup` (Razorpay) but for the Dodo-only columns —
   * kept separate rather than widening that method, matching the same split
   * used for `attachDodoIdsToSubscription` above.
   */
  async attachDodoIdsToTopup(
    id: string,
    ids: { dodoCheckoutSessionId?: string; dodoPaymentId?: string; paymentUrl?: string },
    client?: PoolClient,
  ): Promise<void> {
    const exec = client ?? this.db;
    await exec.query(
      `UPDATE topup_purchases
       SET dodo_checkout_session_id = COALESCE($1, dodo_checkout_session_id),
           dodo_payment_id          = COALESCE($2, dodo_payment_id),
           payment_url              = COALESCE($3, payment_url)
       WHERE id = $4`,
      [
        ids.dodoCheckoutSessionId ?? null,
        ids.dodoPaymentId ?? null,
        ids.paymentUrl ?? null,
        id,
      ] as unknown[],
    );
  }

  /**
   * I6: per-app advisory lock keyed on hashtext(app_id). Held until the
   * surrounding transaction commits or rolls back. Two concurrent revisions
   * on the same app serialise so they get distinct revision numbers.
   */
  async acquireRevisionAdvisoryLock(appId: string, client: PoolClient): Promise<void> {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [appId]);
  }

  async countRevisionsForAppLocked(
    userId: string,
    appId: string,
    client: PoolClient,
  ): Promise<number> {
    const result = await client.query<{ count: string }>(
      `SELECT COUNT(*) as count FROM usage_events
       WHERE user_id = $1 AND app_id = $2 AND action_type = 'revision'`,
      [userId, appId],
    );
    return parseInt(result.rows[0]?.count ?? '0', 10);
  }

  async deductMonthlyCredits(userId: string, amount: number, client: PoolClient): Promise<void> {
    const result = await client.query(
      `UPDATE wallets
       SET monthly_credits_remaining = monthly_credits_remaining - $1, updated_at = NOW()
       WHERE user_id = $2 AND monthly_credits_remaining >= $1`,
      [amount, userId] as unknown[],
    );
    if ((result.rowCount ?? 0) === 0) throw new InsufficientCreditsError('monthly');
  }

  async deductTopupCredits(userId: string, amount: number, client: PoolClient): Promise<void> {
    const result = await client.query(
      `UPDATE wallets
       SET topup_credits_remaining = topup_credits_remaining - $1, updated_at = NOW()
       WHERE user_id = $2 AND topup_credits_remaining >= $1`,
      [amount, userId] as unknown[],
    );
    if ((result.rowCount ?? 0) === 0) throw new InsufficientCreditsError('topup');
  }

  async addTopupCredits(userId: string, amount: number, client: PoolClient): Promise<void> {
    await client.query(
      `UPDATE wallets
       SET topup_credits_remaining = topup_credits_remaining + $1, updated_at = NOW()
       WHERE user_id = $2`,
      [amount, userId] as unknown[],
    );
  }

  // ─── Ledger ────────────────────────────────────────────────────────────────

  async insertLedgerTransaction(params: {
    userId: string;
    walletId: string | null;
    subscriptionId: string | null;
    amountCredits: number;
    direction: LedgerDirection;
    transactionType: TransactionType;
    creditSource: CreditSource;
    paygMultiplier: number;
    referenceType?: string;
    referenceId?: string;
    metadata?: Record<string, unknown>;
    client?: PoolClient;
  }): Promise<LedgerTransactionRecord> {
    const exec = params.client ?? this.db;
    const id = randomUUID();
    const result = await exec.query<LedgerTransactionRecord>(
      `INSERT INTO ledger_transactions (
         id, user_id, wallet_id, subscription_id,
         amount_credits, direction, transaction_type, credit_source,
         payg_multiplier_applied, reference_type, reference_id, metadata, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
       RETURNING id, user_id, wallet_id, subscription_id,
                 amount_credits, direction, transaction_type, credit_source,
                 payg_multiplier_applied, reference_type, reference_id, metadata, created_at`,
      [
        id,
        params.userId,
        params.walletId,
        params.subscriptionId,
        params.amountCredits,
        params.direction,
        params.transactionType,
        params.creditSource,
        params.paygMultiplier,
        params.referenceType ?? null,
        params.referenceId ?? null,
        params.metadata ? JSON.stringify(params.metadata) : null,
      ],
    );
    return result.rows[0]!;
  }

  async findLedgerByUserId(
    userId: string,
    limit = 50,
    offset = 0,
  ): Promise<{ records: LedgerTransactionRecord[]; total: number }> {
    const result = await this.db.query<LedgerTransactionRecord & { total_count: string }>(
      `SELECT id, user_id, wallet_id, subscription_id,
              amount_credits, direction, transaction_type, credit_source,
              payg_multiplier_applied, reference_type, reference_id, metadata, created_at,
              COUNT(*) OVER () AS total_count
       FROM ledger_transactions
       WHERE user_id = $1
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    );
    const total = result.rows.length > 0 ? parseInt(result.rows[0]!.total_count, 10) : 0;
    return { records: result.rows, total };
  }

  // ─── Usage Events ──────────────────────────────────────────────────────────

  async insertUsageEvent(params: {
    userId: string;
    appId: string | null;
    projectId: string | null;
    /** The generation this action billed. NULL when the caller didn't state one. */
    generationId?: string | null;
    actionType: ActionType;
    revisionNumber: number | null;
    baseCredits: number;
    paygMultiplier: number;
    creditsCharged: number;
    billedVia: BilledVia;
    /** Actual main-generation LLM cost (USD cents). Default null = not captured. */
    llmMainCostCents?: number | null;
    /** Actual summary LLM cost (USD cents). Default null. */
    llmSummaryCostCents?: number | null;
    /** Actual classifier LLM cost (USD cents). Default null. */
    llmClassifierCostCents?: number | null;
    tokensIn?: number | null;
    tokensOut?: number | null;
    estimateCents?: number | null;
    estimateSource?: string | null;
    /**
     * What this charge is unique on when it is not unique on a run (T110).
     *
     * The compute meter has no run to key an interval's rent to, so it supplies
     * `compute:{workspaceId}:{intervalStart}`. A UNIQUE index over the non-null
     * values (migration 0009) is what turns the probe below from a convention
     * into a guarantee.
     */
    idempotencyKey?: string | null;
    client?: PoolClient;
  }): Promise<UsageEventRecord> {
    const exec = params.client ?? this.db;
    const id = randomUUID();
    const result = await exec.query<UsageEventRecord>(
      `INSERT INTO usage_events (
         id, user_id, app_id, workspace_id, run_id, action_type,
         revision_number, base_credits, payg_multiplier_applied,
         credits_charged, billed_via,
         llm_main_cost_cents, llm_summary_cost_cents, llm_classifier_cost_cents,
         tokens_in, tokens_out,
         estimate_cents, estimate_source, idempotency_key,
         created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
               $11, $12, $13, $14, $15, $16, $17, $18, $19, NOW())
       RETURNING id, user_id, app_id, workspace_id, run_id, action_type,
                 revision_number, base_credits, payg_multiplier_applied,
                 credits_charged, billed_via,
                 llm_main_cost_cents, llm_summary_cost_cents, llm_classifier_cost_cents,
                 tokens_in, tokens_out,
                 estimate_cents, estimate_source, idempotency_key,
                 created_at`,
      [
        id,
        params.userId,
        params.appId,
        params.projectId,
        params.generationId ?? null,
        params.actionType,
        params.revisionNumber,
        params.baseCredits,
        params.paygMultiplier,
        params.creditsCharged,
        params.billedVia,
        params.llmMainCostCents ?? null,
        params.llmSummaryCostCents ?? null,
        params.llmClassifierCostCents ?? null,
        params.tokensIn ?? null,
        params.tokensOut ?? null,
        params.estimateCents ?? null,
        params.estimateSource ?? null,
        params.idempotencyKey ?? null,
      ],
    );
    return result.rows[0]!;
  }

  /**
   * Idempotency probe for a charge that has no run to be keyed to (T110).
   *
   * The sibling of `findUsageEventForGenerationLocked`, with the same
   * read-under-the-wallet-lock contract and one difference that matters: the
   * key it reads is covered by a UNIQUE index, so a duplicate is refused by the
   * database even in the case the lock does not cover. That is what lets the
   * compute meter run on more than one worker without arithmetic about which
   * one ticked first.
   *
   * NOT keyed on action type, unlike the generation probe: the key already
   * names what it is (`compute:{workspaceId}:{intervalStart}`), and two
   * different actions sharing one key would be a bug, not a legitimate pair.
   */
  async findUsageEventByIdempotencyKeyLocked(
    idempotencyKey: string,
    client: PoolClient,
  ): Promise<UsageEventRecord | null> {
    const result = await client.query<UsageEventRecord>(
      `SELECT id, user_id, app_id, workspace_id, run_id, action_type,
              revision_number, base_credits, payg_multiplier_applied,
              credits_charged, billed_via,
              llm_main_cost_cents, llm_summary_cost_cents, llm_classifier_cost_cents,
              tokens_in, tokens_out,
              estimate_cents, estimate_source, idempotency_key,
              created_at
       FROM usage_events
       WHERE idempotency_key = $1
       LIMIT 1`,
      [idempotencyKey],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Idempotency probe for a generation-scoped charge — the settled-charge
   * lookup behind `WalletService.deductCredits`.
   *
   * Read with the caller's transaction client, AFTER the user's wallet row has
   * been locked FOR UPDATE. That lock is what makes this read-then-insert safe:
   * every deduction for a user serialises behind it, so two racing finalizes
   * cannot both find nothing and both insert. Without the lock this would be a
   * check-then-act with a hole in the middle.
   *
   * Keyed on action type as well as generation, because one generation can
   * legitimately carry more than one KIND of charge (a scroll-video clip is
   * billed during the run the generation is billed at the end of) — but never
   * two of the same kind.
   */
  async findUsageEventForGenerationLocked(
    userId: string,
    generationId: string,
    actionType: ActionType,
    client: PoolClient,
  ): Promise<UsageEventRecord | null> {
    const result = await client.query<UsageEventRecord>(
      `SELECT id, user_id, app_id, workspace_id, run_id, action_type,
              revision_number, base_credits, payg_multiplier_applied,
              credits_charged, billed_via,
              llm_main_cost_cents, llm_summary_cost_cents, llm_classifier_cost_cents,
              tokens_in, tokens_out,
              estimate_cents, estimate_source, idempotency_key,
              created_at
       FROM usage_events
       WHERE user_id = $1 AND run_id = $2 AND action_type = $3
       ORDER BY created_at ASC
       LIMIT 1`,
      [userId, generationId, actionType],
    );
    return result.rows[0] ?? null;
  }

  /** Count revision events for a given app to compute revision_number */
  async countRevisionsForApp(userId: string, appId: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      `SELECT COUNT(*) as count FROM usage_events
       WHERE user_id = $1 AND app_id = $2 AND action_type = 'revision'`,
      [userId, appId],
    );
    return parseInt(result.rows[0]?.count ?? '0', 10);
  }

  // ─── Monthly Overflow ──────────────────────────────────────────────────────

  async sumPaygCreditsInPeriod(
    userId: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<number> {
    const result = await this.db.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount_credits), 0) as total
       FROM ledger_transactions
       WHERE user_id = $1
         AND transaction_type = 'payg_overflow_charge'
         AND created_at BETWEEN $2 AND $3`,
      [userId, periodStart, periodEnd],
    );
    return parseInt(result.rows[0]?.total ?? '0', 10);
  }

  /**
   * Project-scoped historical average of main-generation LLM cost. Used by
   * the pre-generation wallet check to estimate cost without running a
   * classifier. Inner subquery picks the most recent N events with cost
   * captured; outer aggregate averages them.
   *
   * Returns null avgCostCents when no rows have llm_main_cost_cents (e.g.,
   * brand-new project, or project pre-dates cost capture). Caller should
   * fall back to the constant or the classifier in that case.
   */
  async getProjectHistoricalAvgCostCents(
    projectId: string,
    limit = 20,
  ): Promise<{ avgCostCents: number | null; sampleSize: number }> {
    const result = await this.db.query<{
      avg_cost_cents: string | null;
      sample_size: string;
    }>(
      `SELECT AVG(llm_main_cost_cents)::INTEGER AS avg_cost_cents,
              COUNT(*)::INTEGER                  AS sample_size
       FROM (
         SELECT llm_main_cost_cents
         FROM usage_events
         WHERE workspace_id = $1
           AND llm_main_cost_cents IS NOT NULL
         ORDER BY created_at DESC
         LIMIT $2
       ) recent`,
      [projectId, limit],
    );
    const row = result.rows[0];
    return {
      avgCostCents:
        row?.avg_cost_cents == null ? null : parseInt(String(row.avg_cost_cents), 10),
      sampleSize: row?.sample_size == null ? 0 : parseInt(String(row.sample_size), 10),
    };
  }

  /**
   * Count generations in a project's most-recent window whose cost falls
   * outside the threshold band [lowThresholdCents, highThresholdCents].
   *
   * Used by the pre-generation estimator: when the recent run has been
   * dominated by outliers (e.g., the project's prompts have shifted in
   * complexity), historical-average estimates are unreliable and we should
   * re-classify. The service decides the trigger count; this method just
   * returns the raw count.
   *
   * Caller passes pre-computed thresholds (typically 0.5× and 2× the
   * historical avg) so the SQL stays parameterised and free of float math.
   */
  async getProjectRecentOutlierCount(
    projectId: string,
    recentWindow: number,
    lowThresholdCents: number,
    highThresholdCents: number,
  ): Promise<number> {
    const result = await this.db.query<{ outlier_count: string }>(
      `SELECT COUNT(*)::INTEGER AS outlier_count
       FROM (
         SELECT llm_main_cost_cents
         FROM usage_events
         WHERE workspace_id = $1
           AND llm_main_cost_cents IS NOT NULL
         ORDER BY created_at DESC
         LIMIT $2
       ) recent
       WHERE recent.llm_main_cost_cents > $3
          OR recent.llm_main_cost_cents < $4`,
      [projectId, recentWindow, highThresholdCents, lowThresholdCents],
    );
    return result.rows[0]?.outlier_count == null
      ? 0
      : parseInt(String(result.rows[0].outlier_count), 10);
  }

  /**
   * B2 idempotency: ON CONFLICT (subscription_id, billing_period_end) DO NOTHING
   * — re-running the monthly PAYG cron for the same closed period (e.g. after
   * a partial failure or pod restart) must not create duplicate charge rows.
   * Returns the existing row when the insert is skipped.
   */
  async createOverflowCharge(params: {
    userId: string;
    subscriptionId: string;
    periodStart: Date;
    periodEnd: Date;
    totalPaygCredits: number;
    paygDollarRateCents: number;
    totalAmountCents: number;
    provider: PaymentGateway;
  }): Promise<MonthlyOverflowChargeRecord> {
    const id = randomUUID();
    const result = await this.db.query<MonthlyOverflowChargeRecord>(
      `INSERT INTO monthly_overflow_charges (
         id, user_id, subscription_id, billing_period_start, billing_period_end,
         total_payg_credits, payg_dollar_rate_cents, total_amount_cents,
         status, provider, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, NOW(), NOW())
       ON CONFLICT (subscription_id, billing_period_end) DO UPDATE
         SET updated_at = NOW()
       RETURNING *`,
      [
        id,
        params.userId,
        params.subscriptionId,
        params.periodStart,
        params.periodEnd,
        params.totalPaygCredits,
        params.paygDollarRateCents,
        params.totalAmountCents,
        params.provider,
      ],
    );
    return result.rows[0]!;
  }

  /** Stripe is removed (D1) — `paymentRef` only ever carries a Dodo payment id now. */
  async updateOverflowChargeStatus(
    id: string,
    status: 'paid' | 'failed',
    paymentRef?: { dodoPaymentId?: string },
  ): Promise<void> {
    await this.db.query(
      `UPDATE monthly_overflow_charges
       SET status = $1,
           dodo_payment_id = COALESCE($2, dodo_payment_id),
           updated_at = NOW()
       WHERE id = $3`,
      [
        status,
        paymentRef?.dodoPaymentId ?? null,
        id,
      ] as unknown[],
    );
  }

  // ─── Topup Purchases ───────────────────────────────────────────────────────

  /** Stripe is removed (D1) — provider IDs are attached separately post-insert (attachGatewayIdsToTopup / attachDodoIdsToTopup). */
  async createTopupPurchase(params: {
    userId: string;
    creditsPurchased: number;
    amountPaidCents: number;
    ratePerCreditCents: number;
    provider: PaymentGateway;
  }): Promise<TopupPurchaseRecord> {
    const id = randomUUID();
    const result = await this.db.query<TopupPurchaseRecord>(
      `INSERT INTO topup_purchases (
         id, user_id, credits_purchased, amount_paid_cents,
         rate_per_credit_cents, provider,
         status, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', NOW())
       RETURNING *`,
      [
        id,
        params.userId,
        params.creditsPurchased,
        params.amountPaidCents,
        params.ratePerCreditCents,
        params.provider,
      ],
    );
    return result.rows[0]!;
  }

  async findTopupPurchaseByRzpPaymentLinkId(rzpPaymentLinkId: string): Promise<TopupPurchaseRecord | null> {
    const result = await this.db.query<TopupPurchaseRecord>(
      `SELECT * FROM topup_purchases WHERE rzp_payment_link_id = $1`,
      [rzpPaymentLinkId],
    );
    return result.rows[0] ?? null;
  }

  async findTopupPurchaseByDodoPaymentId(dodoPaymentId: string): Promise<TopupPurchaseRecord | null> {
    const result = await this.db.query<TopupPurchaseRecord>(
      `SELECT * FROM topup_purchases WHERE dodo_payment_id = $1`,
      [dodoPaymentId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * §7.0.1 V1 fallback: correlate a Dodo topup by checkout-session id when
   * `metadata` doesn't survive to the webhook (unverified — plan §3 V1 is
   * open on whether `metadata` set on `POST /checkouts` round-trips onto the
   * resulting `payment.succeeded` payload). Not used by the primary
   * `payment.succeeded` → `metadata.topup_id` path; a defensive secondary
   * lookup only.
   */
  async findTopupPurchaseByDodoSessionId(sessionId: string): Promise<TopupPurchaseRecord | null> {
    const result = await this.db.query<TopupPurchaseRecord>(
      `SELECT * FROM topup_purchases WHERE dodo_checkout_session_id = $1`,
      [sessionId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * §7.0.1: generic provider-payment-id lookup (originally generalising a
   * since-removed Stripe equivalent — D1). Razorpay intentionally has no
   * case here — its topups are correlated via `rzp_payment_link_id` (see
   * `findTopupPurchaseByRzpPaymentLinkId`), a structurally different lookup
   * (payment LINK id, resolved before any payment id exists), not a
   * "provider payment id" in the same sense as Dodo. Razorpay call sites
   * must keep calling that method directly.
   */
  async findTopupPurchaseByProviderPaymentId(
    provider: PaymentGateway,
    id: string,
  ): Promise<TopupPurchaseRecord | null> {
    if (provider === 'dodo') return this.findTopupPurchaseByDodoPaymentId(id);
    return null;
  }

  async findTopupPurchaseById(id: string): Promise<TopupPurchaseRecord | null> {
    const result = await this.db.query<TopupPurchaseRecord>(
      `SELECT * FROM topup_purchases WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async updateTopupStatus(
    id: string,
    status: 'paid' | 'failed',
    paymentRef?: { rzpPaymentId?: string },
    client?: PoolClient,
  ): Promise<boolean> {
    const exec = client ?? this.db;
    const result = await exec.query(
      `UPDATE topup_purchases
       SET status = $1
       WHERE id = $2 AND status <> $1`,
      [status, id] as unknown[],
    );
    return (result.rowCount ?? 0) > 0;
  }

  // ─── Webhook Events ────────────────────────────────────────────────────────

  async upsertWebhookEvent(params: {
    provider: PaymentGateway;
    providerEventId: string;
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<{ id: string; alreadyProcessed: boolean }> {
    const id = randomUUID();
    const result = await this.db.query<{ id: string; processing_status: string }>(
      `INSERT INTO payment_webhook_events (id, provider, provider_event_id, event_type, payload, processing_status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', NOW())
       ON CONFLICT (provider, provider_event_id) DO UPDATE
         SET retry_count = payment_webhook_events.retry_count + 1
       RETURNING id, processing_status`,
      [id, params.provider, params.providerEventId, params.eventType, JSON.stringify(params.payload)],
    );
    const row = result.rows[0]!;
    return { id: row.id, alreadyProcessed: row.processing_status === 'processed' };
  }

  async markWebhookEventProcessed(id: string): Promise<void> {
    await this.db.query(
      `UPDATE payment_webhook_events
       SET processing_status = 'processed', processed_at = NOW()
       WHERE id = $1`,
      [id],
    );
  }

  async markWebhookEventFailed(id: string, error: string): Promise<void> {
    await this.db.query(
      `UPDATE payment_webhook_events
       SET processing_status = 'failed', last_error = $1, retry_count = retry_count + 1
       WHERE id = $2`,
      [error, id],
    );
  }

  // ─── Dead Letter ───────────────────────────────────────────────────────────

  async insertDeadLetterEvent(params: {
    provider: PaymentGateway;
    providerEventId: string | null;
    eventType: string;
    payload: Record<string, unknown>;
    failureReason: string;
    retryCount: number;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO billing_dead_letter_events (
         id, provider, provider_event_id, event_type, payload,
         failure_reason, retry_count, created_at
       )
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, NOW())`,
      [
        params.provider,
        params.providerEventId,
        params.eventType,
        JSON.stringify(params.payload),
        params.failureReason,
        params.retryCount,
      ] as unknown[],
    );
  }

  // ─── Payment Preferences ───────────────────────────────────────────────────

  async findPaymentPreferencesByUserId(userId: string): Promise<UserPaymentPreferencesRecord | null> {
    const result = await this.db.query<UserPaymentPreferencesRecord>(
      `SELECT id, user_id, country_code, payment_gateway,
              rzp_customer_id, dodo_customer_id, created_at, updated_at
       FROM user_payment_preferences WHERE user_id = $1`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  /** Stripe is removed (D1) — `stripeCustomerId` is no longer accepted; only Razorpay/Dodo correlation ids are written. */
  async upsertPaymentPreferences(params: {
    userId: string;
    countryCode: string;
    gateway: PaymentGateway;
    rzpCustomerId?: string;
    /** Dodo Payments (§7.6) — durable correlation key, COALESCEd like the other provider ids. */
    dodoCustomerId?: string;
  }): Promise<UserPaymentPreferencesRecord> {
    const id = randomUUID();
    const result = await this.db.query<UserPaymentPreferencesRecord>(
      `INSERT INTO user_payment_preferences (
         id, user_id, country_code, payment_gateway,
         rzp_customer_id, dodo_customer_id, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET country_code = EXCLUDED.country_code,
             payment_gateway = EXCLUDED.payment_gateway,
             rzp_customer_id = COALESCE(EXCLUDED.rzp_customer_id, user_payment_preferences.rzp_customer_id),
             dodo_customer_id = COALESCE(EXCLUDED.dodo_customer_id, user_payment_preferences.dodo_customer_id),
             updated_at = NOW()
       RETURNING id, user_id, country_code, payment_gateway,
                 rzp_customer_id, dodo_customer_id, created_at, updated_at`,
      [
        id,
        params.userId,
        params.countryCode,
        params.gateway,
        params.rzpCustomerId ?? null,
        params.dodoCustomerId ?? null,
      ],
    );
    return result.rows[0]!;
  }

  /**
   * Dodo Payments (§7.6) — persist the durable customer-id correlation key
   * once created. Deliberately a plain UPDATE (no upsert): by the time this
   * is called, `assignGatewayForUser`/`upsertPaymentPreferences` has already
   * run for this user during subscription creation, so the row exists.
   */
  async setDodoCustomerId(userId: string, dodoCustomerId: string): Promise<void> {
    await this.db.query(
      `UPDATE user_payment_preferences
       SET dodo_customer_id = $1, updated_at = NOW()
       WHERE user_id = $2`,
      [dodoCustomerId, userId],
    );
  }

  // ─── Gateway Countries ─────────────────────────────────────────────────────

  /**
   * Returns true when the (uppercased) ISO-3166 code is non-empty.
   * We accept any well-formed country code — gateway routing handles India vs rest-of-world.
   */
  async countryCodeExists(code: string): Promise<boolean> {
    return code.trim().length === 2;
  }

  /**
   * Email AND name. Dodo's `POST /customers` requires `name` — omitting it is a
   * 422 ("missing field `name`"), not a warning — so the two are fetched
   * together rather than leaving a caller to discover it at the gateway.
   */
  async findUserIdentityById(
    userId: string,
  ): Promise<{ email: string; name: string | null } | null> {
    const result = await this.db.query<{ email: string; name: string | null }>(
      `SELECT email, name FROM users WHERE id = $1 LIMIT 1`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  async findUserEmailById(userId: string): Promise<string | null> {
    const result = await this.db.query<{ email: string }>(
      `SELECT email FROM users WHERE id = $1 LIMIT 1`,
      [userId],
    );
    return result.rows[0]?.email ?? null;
  }

  async findGatewayForCountry(countryCode: string): Promise<PaymentGateway> {
    const result = await this.db.query<{ gateway: PaymentGateway }>(
      `SELECT gateway FROM gateway_supported_countries
       WHERE country_code = $1 AND is_active = TRUE LIMIT 1`,
      [countryCode.toUpperCase()],
    );
    // Stripe is removed (D1) — 'dodo' is the rest-of-world default now.
    return result.rows[0]?.gateway ?? 'dodo';
  }

  // ─── B7: Retry Queue ───────────────────────────────────────────────────────

  /**
   * B7: schedule a billing event for retry at `notBefore`. Replaces the in-line
   * sleep loop in BillingEventsConsumer, so a poisoned message no longer blocks
   * a slow upstream for 6+ minutes.
   */
  async insertRetryRow(params: {
    provider: PaymentGateway;
    providerEventId: string;
    eventType: string;
    payload: Record<string, unknown>;
    attempt: number;
    notBefore: Date;
    lastError: string;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO billing_event_retries (
         provider, provider_event_id, event_type, payload,
         attempt, not_before, last_error
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (provider, provider_event_id, attempt) DO UPDATE
         SET not_before = EXCLUDED.not_before,
             last_error = EXCLUDED.last_error,
             updated_at = NOW(),
             locked_at  = NULL,
             locked_by  = NULL`,
      [
        params.provider,
        params.providerEventId,
        params.eventType,
        JSON.stringify(params.payload),
        params.attempt,
        params.notBefore,
        params.lastError,
      ] as unknown[],
    );
  }

  /**
   * B7: claim up to `limit` rows that are due (not_before <= NOW()) and not
   * already claimed by another poller (locked_at IS NULL or stale). Uses
   * SELECT ... FOR UPDATE SKIP LOCKED so two poller instances don't claim the
   * same row.
   */
  async claimDueRetries(workerId: string, limit: number): Promise<Array<{
    id: string;
    provider: PaymentGateway;
    provider_event_id: string;
    event_type: string;
    payload: Record<string, unknown>;
    attempt: number;
  }>> {
    const result = await this.db.query<{
      id: string;
      provider: PaymentGateway;
      provider_event_id: string;
      event_type: string;
      payload: Record<string, unknown>;
      attempt: number;
    }>(
      // Audit-Pass2-2026-05-06 LOW: 15-minute stale-lock reclaim window
      // (was 5 minutes). 5 minutes was too tight against worst-case dispatch
      // latency — if a worker held a row's lock past 5min (e.g., behind a
      // long-running tx), a sibling worker could reclaim and double-process
      // the row before the first finished. 15 min is ~3x the prior window
      // and comfortably above any P99 dispatch we've measured, while still
      // recovering from a genuine worker crash within a reasonable SLO.
      `WITH due AS (
         SELECT id FROM billing_event_retries
         WHERE not_before <= NOW()
           AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '15 minutes')
         ORDER BY not_before ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $1
       )
       UPDATE billing_event_retries r
       SET locked_at = NOW(), locked_by = $2, updated_at = NOW()
       FROM due
       WHERE r.id = due.id
       RETURNING r.id, r.provider, r.provider_event_id, r.event_type, r.payload, r.attempt`,
      [limit, workerId] as unknown[],
    );
    return result.rows;
  }

  async deleteRetryRow(id: string): Promise<void> {
    await this.db.query(`DELETE FROM billing_event_retries WHERE id = $1`, [id]);
  }

  async releaseRetryRow(id: string): Promise<void> {
    await this.db.query(
      `UPDATE billing_event_retries SET locked_at = NULL, locked_by = NULL, updated_at = NOW() WHERE id = $1`,
      [id],
    );
  }

  // ─── Transaction helpers ───────────────────────────────────────────────────

  /** Acquire a pool client for manual transaction control */
  async beginTransaction(): Promise<PoolClient> {
    const client = await this.db.connect();
    await client.query('BEGIN');
    return client;
  }

  async commitTransaction(client: PoolClient): Promise<void> {
    await client.query('COMMIT');
    client.release();
  }

  async rollbackTransaction(client: PoolClient): Promise<void> {
    await client.query('ROLLBACK');
    client.release();
  }

  // ─── Plan Change ───────────────────────────────────────────────────────────
  // Stripe's shadow-subscription plan-change mechanism (D1) is removed —
  // `findSubscriptionByPlanChangeStripeSession` / `saveStripePlanChange` are
  // gone with it. `plan_change_stripe_session_id` is still cleared to NULL
  // in `clearPlanChange`/`completePlanChange` below as part of resetting
  // ALL plan-change columns together — nothing writes it a real value
  // anymore, so that NULL-out is inert housekeeping, not a Stripe write.

  async findSubscriptionByPlanChangeRzpSubId(rzpSubId: string): Promise<SubscriptionRecord | null> {
    const result = await this.db.query<SubscriptionRecord>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions WHERE plan_change_rzp_sub_id = $1 LIMIT 1`,
      [rzpSubId],
    );
    return result.rows[0] ?? null;
  }

  async savePlanChange(
    subId: string,
    change: { rzpSubId: string; planCode: string; billingPeriod: string },
  ): Promise<void> {
    await this.db.query(
      `UPDATE subscriptions
       SET plan_change_rzp_sub_id     = $1,
           plan_change_plan_code      = $2,
           plan_change_billing_period = $3,
           updated_at                 = NOW()
       WHERE id = $4`,
      [change.rzpSubId, change.planCode, change.billingPeriod, subId],
    );
  }

  async clearPlanChange(subId: string): Promise<void> {
    await this.db.query(
      `UPDATE subscriptions
       SET plan_change_rzp_sub_id      = NULL,
           plan_change_stripe_session_id = NULL,
           plan_change_plan_code       = NULL,
           plan_change_billing_period  = NULL,
           updated_at                  = NOW()
       WHERE id = $1`,
      [subId],
    );
  }

  /**
   * §7.0 refactor: `provider` + `newProviderSubscriptionId` replace the old
   * `newRzpSubscriptionId` / `newStripeSubscriptionId` pair (only one of
   * which was ever set by the caller, the other left `undefined` so its
   * COALESCE was a no-op). Switching on `provider` to pick the one column to
   * touch is, unlike the old two-field shape, ready for Dodo instead of
   * silently writing nothing. In practice this handler is reached only via
   * the Razorpay "shadow subscription" plan-change mechanism (Stripe's is
   * removed, D1) — Dodo's plan-change (§7.7) patches the subscription in
   * place and never creates a shadow row, so it never calls this method with
   * `provider: 'dodo'` today.
   */
  async completePlanChange(
    subId: string,
    params: {
      provider: PaymentGateway;
      newPlanId: string;
      currentPeriodStart: Date;
      currentPeriodEnd: Date;
      newProviderSubscriptionId?: string;
    },
  ): Promise<void> {
    const column = PROVIDER_SUBSCRIPTION_ID_COLUMN[params.provider];
    await this.db.query(
      `UPDATE subscriptions
       SET plan_id                       = $1,
           ${column}                     = COALESCE($2, ${column}),
           status                        = 'active',
           current_period_start          = $3,
           current_period_end            = $4,
           plan_change_rzp_sub_id        = NULL,
           plan_change_stripe_session_id = NULL,
           plan_change_plan_code         = NULL,
           plan_change_billing_period    = NULL,
           updated_at                    = NOW()
       WHERE id = $5`,
      [
        params.newPlanId,
        params.newProviderSubscriptionId ?? null,
        params.currentPeriodStart,
        params.currentPeriodEnd,
        subId,
      ] as unknown[],
    );
  }
}
