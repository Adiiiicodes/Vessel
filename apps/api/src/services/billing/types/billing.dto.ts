// Billing DTOs — TypeBox schemas for request/response validation

import { Type, type Static } from '@sinclair/typebox';

// ─── Shared ───────────────────────────────────────────────────────────────────

export const MessageResponseSchema = Type.Object({
  message: Type.String(),
});
export type MessageResponse = Static<typeof MessageResponseSchema>;

// ─── Gateway ─────────────────────────────────────────────────────────────────

export const ResolveGatewayBodySchema = Type.Object({
  country_code: Type.String({ minLength: 2, maxLength: 2 }),
});
export type ResolveGatewayBody = Static<typeof ResolveGatewayBodySchema>;

export const ResolveGatewayResponseSchema = Type.Object({
  // §7.0/§7.12: widened alongside PaymentGateway in billing.types.ts, then
  // narrowed again when Stripe was deleted outright (D1, 2026-07-27). Left
  // as a literal union (not Type.String()) so a genuinely unexpected value
  // still fails validation instead of silently passing through.
  gateway: Type.Union([Type.Literal('razorpay'), Type.Literal('dodo')]),
  country_code: Type.String(),
  supported_methods: Type.Array(Type.String()),
});
export type ResolveGatewayResponse = Static<typeof ResolveGatewayResponseSchema>;

// ─── Plans ────────────────────────────────────────────────────────────────────

// One rung of a plan's per-tier credit ladder (`plan_credit_tiers`, migrations
// 043/047). INR fields are nullable, not just optional-on-the-wire — the USD→INR
// rate is an explicit finance decision (plan §6.4 "I will not invent them") and
// the columns stay NULL in the DB until `seed-razorpay-inr.ts` runs, so a rung
// can be real (has USD pricing) while genuinely having no INR price yet.
export const CreditTierDtoSchema = Type.Object({
  credits: Type.Integer(),
  monthly_cents: Type.Integer(),
  annual_cents: Type.Integer(),
  monthly_inr_paise: Type.Union([Type.Number(), Type.Null()]),
  annual_inr_paise: Type.Union([Type.Number(), Type.Null()]),
});
export type CreditTierDto = Static<typeof CreditTierDtoSchema>;

export const PlanDtoSchema = Type.Object({
  id: Type.String({ format: 'uuid' }),
  plan_code: Type.String(),
  name: Type.String(),
  monthly_price_usd: Type.Integer(),
  annual_monthly_price_usd: Type.Integer(),
  monthly_credits: Type.Integer(),
  supports_mobile: Type.Boolean(),
  supports_private_projects: Type.Boolean(),
  supports_payg: Type.Boolean(),
  payg_multiplier: Type.Number(),
  max_domains: Type.Integer(),
  max_team_members: Type.Integer(),
  has_admin_panel: Type.Boolean(),
  has_rbac: Type.Boolean(),
  has_advanced_analytics: Type.Boolean(),
  topup_rate_cents_per_credit: Type.Integer(),
  monthly_price_inr: Type.Integer(),
  annual_price_inr: Type.Integer(),
  // ─── Pricing-model v2 (DODO_PAYMENTS_INTEGRATION_PLAN.md §6.0/§6.2/§9.6) ──
  // Optional/nullable: `Plan.toDto()` (models/plan.model.ts) does not populate
  // these yet — that lands with the parallel billing.service.ts/repository
  // change. A TypeBox response-schema mismatch makes Fastify 500 the response
  // *after* the handler already succeeded (plan §7.12 CAREFUL note), so these
  // must stay optional until the model catches up rather than being marked
  // required ahead of the data actually being there.
  /** Pro Max gets the Full admin panel + 3D editor, not Advanced (Business-only). */
  has_3d: Type.Optional(Type.Boolean()),
  /** Months of unused monthly/PAYG credit carry-forward at renewal; 0 = discard (plan §14.5). */
  credit_rollover_months: Type.Optional(Type.Integer()),
  /** Per-tier credit ladder rung (migration 043/047) — volume options above the plan's base `monthly_credits`. */
  credit_tiers: Type.Optional(Type.Array(CreditTierDtoSchema)),
});
export type PlanDto = Static<typeof PlanDtoSchema>;

export const PlansListResponseSchema = Type.Object({
  plans: Type.Array(PlanDtoSchema),
});

// ─── Wallet ───────────────────────────────────────────────────────────────────

export const WalletDtoSchema = Type.Object({
  monthly_credits_remaining: Type.Integer(),
  topup_credits_remaining: Type.Integer(),
  total_credits: Type.Integer(),
  /** Credit rollover (plan §14.5) — Business's one-month carry-forward bucket. 0 when nothing carried. */
  rollover_credits_remaining: Type.Integer(),
  /** When the current rollover balance expires; null when there's nothing carried. */
  rollover_expires_at: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
});
export type WalletDto = Static<typeof WalletDtoSchema>;

// ─── Subscription ─────────────────────────────────────────────────────────────

export const CreateSubscriptionBodySchema = Type.Object({
  plan_code: Type.Union([
    Type.Literal('free'),
    Type.Literal('pro'),
    // Pro Max ($35/mo, 3D generation) — migration 042 seeds the plan row and
    // plan_credit_tiers carries its own 6-rung ladder, so it is a first-class
    // plan code here, not a derived tier. Omitting it made every Pro Max
    // checkout fail schema validation before reaching the service.
    Type.Literal('pro_max'),
    Type.Literal('business'),
  ]),
  billing_mode: Type.Union([Type.Literal('prepaid'), Type.Literal('postpaid')]),
  country_code: Type.String({ minLength: 2, maxLength: 2 }),
  payg_monthly_cap_cents: Type.Optional(Type.Integer({ minimum: 0 })),
  // Razorpay (Indian UPI/wallet) requires both fields in customer_details
  // or the subscription POST returns 400 on KYC validation. Stripe ignores
  // them (it owns customer email via its own session flow).
  customer_email: Type.Optional(Type.String({ format: 'email' })),
  customer_phone: Type.Optional(Type.String({ maxLength: 20 })),
  billing_period: Type.Optional(Type.Union([Type.Literal('monthly'), Type.Literal('annual')])),
  /** Credit-ladder rung (plan_credit_tiers, plan §6.2) — omitted selects the plan's base `monthly_credits` rung. */
  credits: Type.Optional(Type.Integer({ minimum: 1 })),
  /**
   * Display-only hint from the frontend's INR/USD toggle (plan §9.6). NEVER
   * the source of truth for the charge currency — the server derives that
   * from `country_code` and rejects with CURRENCY_NOT_AVAILABLE when this
   * disagrees for a non-IN country, so a client can't arbitrage into INR
   * pricing by lying about billing_currency.
   */
  billing_currency: Type.Optional(Type.Union([Type.Literal('USD'), Type.Literal('INR')])),
});
export type CreateSubscriptionBody = Static<typeof CreateSubscriptionBodySchema>;

export const PendingPlanChangeDtoSchema = Type.Object({
  target_plan_code: Type.Union([Type.String(), Type.Null()]),
});
export type PendingPlanChangeDto = Static<typeof PendingPlanChangeDtoSchema>;

export const SubscriptionDtoSchema = Type.Object({
  id: Type.String({ format: 'uuid' }),
  plan_code: Type.String(),
  plan_name: Type.String(),
  billing_mode: Type.String(),
  provider: Type.String(),
  status: Type.String(),
  current_period_start: Type.String({ format: 'date-time' }),
  current_period_end: Type.String({ format: 'date-time' }),
  payg_enabled: Type.Boolean(),
  payg_monthly_cap_cents: Type.Integer(),
  monthly_credits: Type.Integer(),
  topup_rate_cents_per_credit: Type.Integer(),
  pending_plan_change: Type.Union([PendingPlanChangeDtoSchema, Type.Null()]),
  // True only when the gateway actually holds a subscription for this row.
  // Every account carries a `free` row no gateway has heard of, so "a
  // subscription row exists" is NOT the same question as "this can be
  // plan-changed" — conflating the two sent every free→paid upgrade down the
  // PATCH path, where it 400ed with DODO_SUBSCRIPTION_NOT_FOUND.
  has_gateway_subscription: Type.Boolean(),
  // Entitlements. Until these shipped, no authenticated endpoint told the client
  // what its plan allows — `/billing/plans` carries the flags but the frontend
  // throws them away, so it was flying blind and every gate was a hidden button.
  // `tier` is the name the product speaks ('free' | 'pro' | 'pro_max' |
  // 'business'); it is derived, not a column — `pro_max` has its own `plans`
  // row since migration 042, but `tier` is still computed by
  // `plan-features.ts`'s `tierFromPlan` from the plan's flag combination
  // (Pro Max = the Pro shape plus `has_3d`), not read off a single column.
  tier: Type.String(),
  has_admin_panel: Type.Boolean(),
  has_advanced_admin_panel: Type.Boolean(),
  has_rbac: Type.Boolean(),
  has_advanced_analytics: Type.Boolean(),
  supports_mobile: Type.Boolean(),
  supports_private_projects: Type.Boolean(),
  // Pricing-model v2: which `plan_credit_tiers` rung this subscription is on;
  // null on the base rung. Optional for the same reason as PlanDtoSchema's new
  // fields above — `getActiveSubscription` (billing.service.ts) does not
  // populate it yet.
  credit_tier_credits: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
});
export type SubscriptionDto = Static<typeof SubscriptionDtoSchema>;

export const CancelPlanChangeResponseSchema = Type.Object({
  cancelled: Type.Boolean(),
  reason: Type.Optional(Type.String()),
});
export type CancelPlanChangeResponse = Static<typeof CancelPlanChangeResponseSchema>;

// ─── Checkout reconciliation ──────────────────────────────────────────────────
// The return page polls this while a subscription is still `pending`, so a
// payment whose webhook is late (or misconfigured) still resolves on screen
// instead of timing out into "we're not sure what happened".

export const ReconcileSubscriptionResponseSchema = Type.Object({
  /** Subscription status after the check — `none` when the user has no subscription. */
  status: Type.String(),
  /** True only when this call moved the row out of `pending`. */
  reconciled: Type.Boolean(),
  /** The gateway's view of the checkout: null while unpaid, `succeeded`/`failed` once decided. */
  payment_status: Type.Union([Type.String(), Type.Null()]),
});
export type ReconcileSubscriptionResponse = Static<typeof ReconcileSubscriptionResponseSchema>;

// ─── Plan-change preview (plan §7.7) ──────────────────────────────────────────
// Dodo mutates a subscription in place via PATCH .../change-plan rather than
// creating a second gateway subscription (the Razorpay/Stripe shadow-sub
// mechanism), so there is no separate checkout redirect to eyeball the
// proration against — the frontend calls this first and shows the amount
// before the user confirms an upgrade/downgrade/cadence switch.

export const PlanChangePreviewQuerySchema = Type.Object({
  plan_code: Type.String({ minLength: 1 }),
  billing_period: Type.Union([Type.Literal('monthly'), Type.Literal('annual')]),
  /** Target credit-ladder rung; omitted keeps the plan's base rung. */
  credits: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type PlanChangePreviewQuery = Static<typeof PlanChangePreviewQuerySchema>;

// This is OUR flat shape, deliberately not Dodo's. Dodo answers
// `{ immediate_charge: { line_items, summary, effective_at }, new_plan }`;
// billing.service.ts's `mapDodoPreviewCharge` flattens it into these fields.
//
// That mapping step is load-bearing: Fastify's serializer strips properties
// not declared here, so returning Dodo's raw body against this schema
// serialized to `{}` and the frontend showed no proration amount at all.
//
// Every field stays Optional so a summary that omits or renames a key degrades
// to a partial response rather than the response-schema-mismatch 500 the plan's
// §7.12 CAREFUL note warns about.
export const PlanChangePreviewResponseSchema = Type.Object({
  plan_code: Type.Optional(Type.String()),
  billing_period: Type.Optional(Type.String()),
  proration_mode: Type.Optional(Type.String()),
  amount_due_cents: Type.Optional(Type.Integer()),
  currency: Type.Optional(Type.String()),
  next_billing_date: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
export type PlanChangePreviewResponse = Static<typeof PlanChangePreviewResponseSchema>;

// ─── Billing portal (plan §7.11) ──────────────────────────────────────────────

export const PortalUrlResponseSchema = Type.Object({
  url: Type.String(),
});
export type PortalUrlResponse = Static<typeof PortalUrlResponseSchema>;

// ─── Deduct Credits ───────────────────────────────────────────────────────────

// cost_inputs lets trusted callers (the backend after a generation completes)
// drive credit pricing from real LLM cost via cost-pricing.util.ts. When
// omitted, the existing action-type table is used as the fallback. Each cost
// field is independently nullable so providers that didn't report cost don't
// break the request.
export const CostInputsSchema = Type.Object({
  main_gen_cost_cents: Type.Union([Type.Integer(), Type.Null()]),
  summary_cost_cents: Type.Union([Type.Integer(), Type.Null()]),
  classifier_cost_cents: Type.Union([Type.Integer(), Type.Null()]),
});
export type CostInputs = Static<typeof CostInputsSchema>;

export const DeductCreditsBodySchema = Type.Object({
  action_type: Type.String({ minLength: 1 }),
  // app_id intentionally omitted — apps table is new in v2 and the only caller
  // (generation.routes.ts) never sets it. Re-add with FK validation when apps ships.
  project_id: Type.Optional(Type.String()),
  /**
   * The generation this charge pays for.
   *
   * Recorded on `ledger_transactions.reference_type`/`reference_id` and on
   * `usage_events.generation_id`. Before it existed, EVERY ledger row for a
   * generation charge was written with both reference columns NULL (verified in
   * production: 122/122 rows), so nothing could join a charge back to the work
   * it paid for, and the usage panel's credits figure had to be GUESSED from a
   * project + time-window correlation — which reported "not matched" the moment
   * anything else about the generation was mislabelled.
   *
   * Optional so the legacy frontend caller and the action-type fallback path
   * keep working unchanged; absent ⇒ exactly the previous behaviour.
   */
  generation_id: Type.Optional(Type.String()),
  revision_number: Type.Optional(Type.Integer({ minimum: 1 })),
  /** When provided, switches credit pricing from action-type table to cost-based formula. */
  cost_inputs: Type.Optional(CostInputsSchema),
  /** Token counts from the main generation provider — analytics only. */
  tokens_in: Type.Optional(Type.Integer()),
  tokens_out: Type.Optional(Type.Integer()),
  /** Pre-generation estimate (cents) the caller computed, for retro-comparison. */
  estimate_cents: Type.Optional(Type.Integer()),
  estimate_source: Type.Optional(Type.String()),
});
export type DeductCreditsBody = Static<typeof DeductCreditsBodySchema>;

export const DeductCreditsResponseSchema = Type.Object({
  credits_charged: Type.Integer(),
  billed_via: Type.String(),
  monthly_credits_remaining: Type.Integer(),
  topup_credits_remaining: Type.Integer(),
});

// ─── Wallet Check ─────────────────────────────────────────────────────────────
// Pre-generation balance check — frontend hits this before triggering a
// generation so a user who can't afford it gets a clear "top up first" UX
// instead of failing mid-flight.

export const WalletCheckQuerySchema = Type.Object({
  project_id: Type.Optional(Type.String()),
  /** Optional prompt — when present, enables the classifier path for new/low-history projects. */
  prompt: Type.Optional(Type.String()),
});
export type WalletCheckQuery = Static<typeof WalletCheckQuerySchema>;

export const WalletCheckResponseSchema = Type.Object({
  has_enough_balance: Type.Boolean(),
  estimated_credits: Type.Integer(),
  estimated_cost_cents: Type.Integer(),
  /** 'historical' | 'fallback' | 'classifier' | 'blended' */
  estimate_source: Type.String(),
  /** Number of past generations the historical estimate is based on. 0 means no history. */
  sample_size: Type.Integer(),
  wallet_total_credits: Type.Integer(),
  payg_enabled: Type.Boolean(),
  /** Cost the classifier itself incurred (cents). Caller forwards to deduction. 0 if classifier didn't run. */
  classifier_cost_cents: Type.Integer(),
});
export type WalletCheckResponse = Static<typeof WalletCheckResponseSchema>;
export type DeductCreditsResponse = Static<typeof DeductCreditsResponseSchema>;

// ─── Top-up ───────────────────────────────────────────────────────────────────

export const InitiateTopupBodySchema = Type.Object({
  credits: Type.Union([
    Type.Literal(50),
    Type.Literal(100),
    Type.Literal(250),
    Type.Literal(500),
  ]),
});
export type InitiateTopupBody = Static<typeof InitiateTopupBodySchema>;

export const TopupResponseSchema = Type.Object({
  topup_id: Type.String({ format: 'uuid' }),
  credits: Type.Integer(),
  amount_cents: Type.Integer(),
  provider: Type.String(),
  payment_url: Type.Optional(Type.String()),
  client_secret: Type.Optional(Type.String()),
});
export type TopupResponse = Static<typeof TopupResponseSchema>;

export const TopupStatusResponseSchema = Type.Object({
  topup_id: Type.String({ format: 'uuid' }),
  status: Type.Union([Type.Literal('pending'), Type.Literal('paid'), Type.Literal('failed')]),
  credits: Type.Integer(),
  amount_cents: Type.Integer(),
  provider: Type.String(),
  created_at: Type.String({ format: 'date-time' }),
});
export type TopupStatusResponse = Static<typeof TopupStatusResponseSchema>;

// ─── PAYG Cap ─────────────────────────────────────────────────────────────────

export const UpdatePaygCapBodySchema = Type.Object({
  payg_monthly_cap_cents: Type.Integer({ minimum: 0 }),
});
export type UpdatePaygCapBody = Static<typeof UpdatePaygCapBodySchema>;

// ─── Ledger ───────────────────────────────────────────────────────────────────

export const LedgerEntryDtoSchema = Type.Object({
  id: Type.String({ format: 'uuid' }),
  amount_credits: Type.Integer(),
  direction: Type.String(),
  transaction_type: Type.String(),
  credit_source: Type.String(),
  created_at: Type.String({ format: 'date-time' }),
});
export type LedgerEntryDto = Static<typeof LedgerEntryDtoSchema>;

export const LedgerListResponseSchema = Type.Object({
  entries: Type.Array(LedgerEntryDtoSchema),
  total: Type.Integer(),
});

/**
 * Audit-2026-05-06 MEDIUM: strict querystring validation. Without this,
 * `parseInt('foo')` produced NaN which reached the SQL parameter list and
 * 500'd the request, and unbounded values let a caller request arbitrarily
 * large pages.
 */
export const LedgerQuerySchema = Type.Object({
  limit:  Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type LedgerQuery = Static<typeof LedgerQuerySchema>;

// ─── Insufficient Credits Error ───────────────────────────────────────────────

export const InsufficientCreditsErrorSchema = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
  }),
});
