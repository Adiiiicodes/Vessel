// Billing domain types — internal types matching DB records

export type BillingMode = 'prepaid' | 'postpaid';
/**
 * §7.0 provider-dispatch refactor (DODO_PAYMENTS_INTEGRATION_PLAN.md): widened
 * from `'razorpay' | 'stripe'` to add Dodo, then narrowed again when Stripe
 * was deleted outright (D1, 2026-07-27 — no live customers, clean cutover).
 * This union is what makes `gateway/adapters/index.ts`'s
 * `Record<PaymentGateway, ProviderEventAdapter>` a compile-time
 * exhaustiveness check — it will not build until every provider here has an
 * adapter.
 */
// ── A NOTE ON THE NAMES BELOW (ADR-0008) ────────────────────────────────────
//
// The payment gateway is gone: no client, no checkout, no webhook, no
// credential. What is left is the SCHEMA it wrote into, and every `stripe_*`,
// `razorpay_*` and `dodo_*` field in this file is a COLUMN of a 0001 baseline
// table (`plans`, `subscriptions`, `payments`), read by `SELECT`s that name it.
// They are deliberately NOT renamed: a migration to make dead columns read
// nicer is a schema change with a rollback, a deploy ordering and a chance of
// getting it wrong, bought for tidiness. They are inert — `plans` and
// `subscriptions` are empty on this deployment and nothing writes them — and a
// TypeScript field whose name differs from the column it maps is worse than a
// stale one, because then neither name is searchable.
//
// The rule this file follows: a name PINNED BY A COLUMN stays and is marked;
// a name that is only ours is either gone already or says what it means.
export type PaymentGateway = 'razorpay' | 'dodo';
export type SubscriptionStatus = 'pending' | 'active' | 'past_due' | 'canceled' | 'expired';
export type LedgerDirection = 'credit' | 'debit';
export type CreditSource = 'monthly' | 'topup' | 'payg' | 'admin';
export type BilledVia = 'monthly' | 'topup' | 'payg';
export type OverflowStatus = 'pending' | 'paid' | 'failed';
export type TopupStatus = 'pending' | 'paid' | 'failed';
export type WebhookStatus = 'pending' | 'processed' | 'failed';
export type PlanCode = 'free' | 'pro' | 'pro_max' | 'business';

export type TransactionType =
  | 'subscription_credit_reset'
  | 'monthly_expiry_reset'
  | 'monthly_credit_reset_discard'
  /**
   * Credit rollover (plan §14.5 / migration 042's `plans.credit_rollover_months`,
   * migration 045's `wallets.rollover_credits_remaining`). Written in PAIRS by
   * `WalletService.resetMonthlyCredits` when a plan grants rollover (Business,
   * 1 month): a debit taking the leftover OUT of the monthly bucket's ledger
   * total, and a credit moving it INTO the rollover bucket — the carry
   * equivalent of `monthly_credit_reset_discard`, which this replaces for
   * rollover-eligible plans instead of stacking with it.
   */
  | 'monthly_credit_rollover'
  | 'topup_purchase'
  /**
   * The starter grant (ADR-0008) — the credits a wallet is OPENED with, and in
   * this deployment the only way credit ever enters one, because nothing here
   * accepts payment. Written once per user, in the same transaction that
   * inserts the `wallets` row, and held to once by a partial unique index
   * (migration 0013) rather than by anybody remembering to check first.
   *
   * A DEDICATED TERM rather than reusing `subscription_credit_reset`: that one
   * means "a plan refilled this wallet" and carries a `subscription_id`, and a
   * grant has no plan, no subscription and no recurrence. Reusing it would make
   * every "what did subscriptions pay out" query count money nobody paid.
   */
  | 'starter_grant'
  | 'generation_charge'
  | 'revision_charge'
  | 'bugfix_charge'
  | 'mobile_generation_charge'
  | 'app_store_submission_charge'
  | 'play_store_submission_charge'
  | 'payg_overflow_charge'
  /**
   * Workspace compute time (T110) — a running container's rent, charged per
   * COMPUTE_METER_INTERVAL_MINUTES whether or not anything prompted it.
   *
   * A DEDICATED TERM, where `scroll_video_clip` deliberately reused
   * 'generation_charge'. The argument that settled that one — a new value in a
   * column every analytics query groups by, for a charge already identifiable
   * by `action_type` — points the other way here: a compute charge is not work
   * a run did, it has no run, no tokens and no provider call, and folding it
   * into 'generation_charge' would silently inflate every "what did generations
   * cost" answer with rent. The two numbers must never be conflated, which is
   * the same rule the usage summary is built on.
   */
  | 'compute_charge'
  | 'payment_refunded'
  | 'payment_disputed'
  | 'manual_admin_adjustment';

export type ActionType =
  | 'small_edit'
  | 'bug_fix'
  | 'new_component'
  | 'new_page'
  | 'full_web_app'
  | 'major_redesign'
  | 'full_mobile_app'
  | 'app_store_submission'
  | 'play_store_submission'
  | 'revision'
  /**
   * ONE AI scroll-video clip (fal.ai image→video), charged as its own action
   * because it is real provider spend that happens INSIDE a generation and is
   * otherwise invisible: it has no tokens, so `llm_call_events` (a token
   * ledger) cannot carry it, and folding it into the generation's own charge
   * would hide it from every per-asset cost question. Priced flat from
   * SCROLL_VIDEO_CREDIT_COST — see `credit-calculator.util.ts`.
   *
   * Column-safe: `usage_events.action_type` / `ledger_transactions.metadata`
   * are VARCHAR(50)/JSONB with no enum or CHECK constraint (migration 002), so
   * this needs no migration.
   */
  | 'scroll_video_clip'
  /**
   * ONE agent turn of a chat thread (T097's `runs`), billed at run finish from
   * the run's own measured provider cost.
   *
   * Its own action rather than `small_edit` because that is what
   * `parseActionType` falls back to for anything it does not know, and a turn
   * recorded under the fallback is indistinguishable from a turn nobody
   * classified. The action table never prices it — a thread turn always bills
   * through `cost_inputs`, so `BASE_ACTION_CREDITS` only supplies the number
   * that would be used if the measured cost were ever unavailable.
   */
  | 'thread_turn'
  /**
   * ONE metering interval of ONE running workspace container (T110).
   *
   * Not LLM work at all: no tokens, no provider call, no run. It is the rent on
   * a container that is up. Priced flat from COMPUTE_CREDITS_PER_INTERVAL and
   * charged under an idempotency key rather than a run id, because there is no
   * run to key it on.
   *
   * Column-safe, the same way `scroll_video_clip` is:
   * `usage_events.action_type` is VARCHAR(50) with no enum and no CHECK.
   */
  | 'compute_minutes';

/** DB record types */
export interface PlanRecord {
  id: string;
  code: PlanCode;
  name: string;
  monthly_price_usd: number;
  annual_monthly_price_usd: number;
  monthly_credits: number;
  topup_rate_tier: string;
  payg_multiplier: number;
  payg_dollar_rate_cents: number;
  supports_mobile: boolean;
  supports_private_projects: boolean;
  supports_payg: boolean;
  max_domains: number;
  max_team_members: number;
  has_admin_panel: boolean;
  has_advanced_admin_panel: boolean;
  has_rbac: boolean;
  has_advanced_analytics: boolean;
  /** Migration 042: 3D generation capability (Pro Max, Business). */
  has_3d: boolean;
  /** Migration 051: publish a generated app to an app store (all paid tiers). */
  has_store_publishing: boolean;
  /** Migration 042: months of unused monthly credits carried forward. Business = 1. */
  credit_rollover_months: number;
  is_active: boolean;
  /** B1: maps an internal plan to a Stripe Price ID (monthly cadence) */
  stripe_price_monthly_id: string | null;
  /** B1: maps an internal plan to a Stripe Price ID (annual cadence) */
  stripe_price_annual_id: string | null;
  monthly_price_inr: number;
  annual_price_inr: number;
  razorpay_plan_monthly_id: string | null;
  razorpay_plan_annual_id: string | null;
  created_at: Date;
}

export interface SubscriptionRecord {
  id: string;
  user_id: string;
  plan_id: string;
  billing_mode: BillingMode;
  provider: PaymentGateway;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  /** B1: hosted-checkout session ID returned by Stripe on createSubscription */
  stripe_checkout_session_id: string | null;
  /** B2: saved payment method (Stripe) used by the month-end PAYG cron */
  stripe_default_payment_method_id: string | null;
  rzp_subscription_id: string | null;
  rzp_customer_id: string | null;
  rzp_payment_link_id: string | null;
  plan_change_rzp_sub_id: string | null;
  plan_change_stripe_session_id: string | null;
  plan_change_plan_code: string | null;
  plan_change_billing_period: string | null;
  /** Dodo Payments (§7.4/§7.9) — plan subscription id, e.g. `sub_...`. */
  dodo_subscription_id: string | null;
  /** Dodo Payments — denormalised customer id, used by the month-end PAYG job. */
  dodo_customer_id: string | null;
  /** Dodo Payments — hosted-checkout session id, for correlation + abandoned-checkout cleanup. */
  dodo_checkout_session_id: string | null;
  /** Dodo Payments PAYG (§7.9) — the SEPARATE on-demand mandate subscription id. */
  dodo_payg_subscription_id: string | null;
  /** Dodo Payments PAYG (§7.9) — ceiling authorised at mandate creation time. */
  dodo_payg_mandate_cap_cents: number | null;
  /** Pure metered charging / credit-tier catalog (plan §6). */
  credit_tier_credits: number | null;
  status: SubscriptionStatus;
  current_period_start: Date;
  current_period_end: Date;
  payg_enabled: boolean;
  payg_monthly_cap_cents: number;
  cancel_at_period_end: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface WalletRecord {
  id: string;
  user_id: string;
  monthly_credits_remaining: number;
  topup_credits_remaining: number;
  frozen: boolean;
  updated_at: Date;
}

export interface LedgerTransactionRecord {
  id: string;
  user_id: string;
  wallet_id: string | null;
  subscription_id: string | null;
  amount_credits: number;
  direction: LedgerDirection;
  transaction_type: TransactionType;
  credit_source: CreditSource;
  payg_multiplier_applied: number;
  reference_type: string | null;
  reference_id: string | null;
  metadata: Record<string, unknown> | null;
  created_at: Date;
}

export interface UsageEventRecord {
  id: string;
  user_id: string;
  app_id: string | null;
  workspace_id: string | null;
  /**
   * The generation this action billed (migration 058). NULL for rows written
   * before it existed, where the usage panel falls back to correlating by
   * project + call-time window.
   */
  run_id: string | null;
  action_type: ActionType;
  revision_number: number | null;
  base_credits: number;
  payg_multiplier_applied: number;
  credits_charged: number;
  billed_via: BilledVia;
  /** Actual LLM cost (USD cents) for the main generation. Null when not captured. */
  llm_main_cost_cents: number | null;
  /** Actual LLM cost (USD cents) for the post-generation summary. Null when none. */
  llm_summary_cost_cents: number | null;
  /** Actual LLM cost (USD cents) for the pre-generation classifier. Null when not used. */
  llm_classifier_cost_cents: number | null;
  /** Prompt tokens reported by the main generation provider. Analytics only. */
  tokens_in: number | null;
  /** Completion tokens reported by the main generation provider. Analytics only. */
  tokens_out: number | null;
  /** What the pre-generation estimator predicted, in cents. Null when no estimate ran. */
  estimate_cents: number | null;
  /** Which estimator was used: 'classifier' | 'historical' | 'blended' | 'fallback'. */
  estimate_source: string | null;
  /**
   * The caller-supplied key this charge is unique on (migration 0009), or NULL
   * for every charge keyed by run id instead.
   *
   * A UNIQUE index enforces it, which is what makes the compute meter's
   * `compute:{workspaceId}:{intervalStart}` a guarantee rather than a
   * convention: the wallet's FOR UPDATE lock serialises one user's deductions
   * and the probe reads under it, but the index is what refuses a duplicate
   * even if it did not.
   */
  idempotency_key: string | null;
  created_at: Date;
}

export interface MonthlyOverflowChargeRecord {
  id: string;
  user_id: string;
  subscription_id: string;
  billing_period_start: Date;
  billing_period_end: Date;
  total_payg_credits: number;
  payg_dollar_rate_cents: number;
  total_amount_cents: number;
  status: OverflowStatus;
  provider: PaymentGateway;
  stripe_invoice_id: string | null;
  stripe_payment_intent_id: string | null;
  /** Dodo Payments (§7.9) — the on-demand-mandate charge's payment id. */
  dodo_payment_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface TopupPurchaseRecord {
  id: string;
  user_id: string;
  credits_purchased: number;
  amount_paid_cents: number;
  rate_per_credit_cents: number;
  provider: PaymentGateway;
  stripe_payment_intent_id: string | null;
  stripe_checkout_session_id: string | null;
  rzp_payment_link_id: string | null;
  /** Dodo Payments (§7.8) — hosted-checkout session id. */
  dodo_checkout_session_id: string | null;
  /** Dodo Payments (§7.8) — the `payment.succeeded` payment id, for refund correlation. */
  dodo_payment_id: string | null;
  /** B1: hosted-checkout URL returned by gateway createOrder/createSession */
  payment_url: string | null;
  /** I3: amount of credits already debited for refunds against this topup */
  refunded_credits: number;
  refunded_at: Date | null;
  status: TopupStatus;
  created_at: Date;
}

export interface PaymentWebhookEventRecord {
  id: string;
  provider: PaymentGateway;
  provider_event_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  processing_status: WebhookStatus;
  processed_at: Date | null;
  retry_count: number;
  last_error: string | null;
  created_at: Date;
}

export interface BillingDeadLetterEventRecord {
  id: string;
  provider: PaymentGateway;
  provider_event_id: string | null;
  event_type: string;
  payload: Record<string, unknown>;
  failure_reason: string;
  retry_count: number;
  resolved: boolean;
  resolved_at: Date | null;
  resolved_by: string | null;
  created_at: Date;
}

export interface UserPaymentPreferencesRecord {
  id: string;
  user_id: string;
  country_code: string;
  payment_gateway: PaymentGateway;
  rzp_customer_id: string | null;
  stripe_customer_id: string | null;
  /** Dodo Payments (§7.6) — durable correlation key, independent of any V1 assumption. */
  dodo_customer_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface GatewayCountryRecord {
  id: string;
  country_code: string;
  country_name: string;
  gateway: PaymentGateway;
  is_active: boolean;
  created_at: Date;
}

/** Credit deduction result */
export interface DeductionResult {
  success: boolean;
  /**
   * True when this call moved NO money because the charge for this
   * `run_id` + `action_type` had already been written — see the
   * idempotency probe in `WalletService.deductCredits`. `credits_deducted`
   * then echoes the ORIGINAL charge, and the per-bucket fields are all zero
   * because this call drew nothing from any bucket. Success, not failure: the
   * generation is paid for.
   */
  already_deducted?: boolean;
  credits_deducted: number;
  billed_via: BilledVia;
  monthly_used: number;
  topup_used: number;
  payg_used: number;
  payg_multiplier: number;
  error_code?: 'NOT_ENOUGH_CREDITS' | 'PAYG_CAP_EXCEEDED' | 'PAYG_NOT_AVAILABLE' | 'WALLET_FROZEN' | 'SUBSCRIPTION_PAST_DUE';
}
