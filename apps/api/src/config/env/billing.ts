// billing/ — This platform's OWN billing: credits, wallets, and the gateways that top them up. NOT payments by generated apps, which was removed in T015.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const billingEnvSchema = {
  // ─── Razorpay (India gateway) ──────────────────────────────────────────────
  //
  // Two credential sets, selected by RAZORPAY_ENVIRONMENT, mirroring the
  // DODO_ENVIRONMENT switch below. Razorpay has no separate API host for test
  // mode — the key pair itself decides, which is exactly why holding both sets
  // and flipping one variable is safer than hand-editing live keys in and out
  // of a production file every time someone needs to test a checkout.
  //
  // DEFAULT IS live_mode, deliberately the opposite of Dodo's. Dodo defaults to
  // test because an unset value there costs nothing (a loud "product not
  // found"). Here the base RAZORPAY_KEY_* vars are the ones already populated
  // on every existing deployment, so defaulting to test would silently
  // switch India checkout off on upgrade. Selecting test_mode with blank test
  // keys fails LOUDLY rather than falling back to live — see
  // resolveRazorpayCredentials() in gateway/razorpay.client.ts.
  RAZORPAY_ENVIRONMENT: Type.String({ default: 'live_mode' }),
  // Live set — used when RAZORPAY_ENVIRONMENT is anything but 'test_mode'.
  RAZORPAY_KEY_ID: Type.String({ default: '' }),
  RAZORPAY_KEY_SECRET: Type.String({ default: '' }),
  RAZORPAY_WEBHOOK_SECRET: Type.String({ default: '' }),
  // Test set — used when RAZORPAY_ENVIRONMENT=test_mode. A Razorpay test key id
  // starts with `rzp_test_`; a live one with `rzp_live_`.
  RAZORPAY_KEY_ID_TEST: Type.String({ default: '' }),
  RAZORPAY_KEY_SECRET_TEST: Type.String({ default: '' }),
  RAZORPAY_WEBHOOK_SECRET_TEST: Type.String({ default: '' }),
  // Real INR-paise-per-credit top-up rate, one per Plan.topupRateTier (best|mid|high).
  // Empty = not configured — Razorpay top-ups fail closed (503) rather than
  // charging the wrong amount. See razorpay-topup.util.ts and the "paise bug"
  // note in roadmap/PROGRESS.md; this must come from a real product/finance
  // exchange-rate decision, not a guessed constant.
  RAZORPAY_TOPUP_PAISE_PER_CREDIT_BEST: Type.String({ default: '' }),
  RAZORPAY_TOPUP_PAISE_PER_CREDIT_MID: Type.String({ default: '' }),
  RAZORPAY_TOPUP_PAISE_PER_CREDIT_HIGH: Type.String({ default: '' }),
  // Dodo Payments — Merchant-of-Record gateway (international), replacing Stripe.
  // API key authenticates server-to-server calls (checkout, subscriptions,
  // usage-events ingest); webhook key verifies inbound webhook signatures
  // (payment.succeeded, dispute.opened, etc — see handlePaymentDisputed). Both
  // empty = Dodo checkout/webhooks fail closed (503), same fail-closed posture
  // Stripe had. DODO_ENVIRONMENT selects Dodo's 'test_mode' vs 'live_mode' API
  // base; DODO_BRAND_ID scopes checkout sessions to the configured storefront
  // brand when Dodo's account has more than one.
  DODO_PAYMENTS_API_KEY: Type.String({ default: '' }),
  DODO_PAYMENTS_WEBHOOK_KEY: Type.String({ default: '' }),
  DODO_ENVIRONMENT: Type.String({ default: 'test_mode' }),
  DODO_BRAND_ID: Type.String({ default: '' }),
  BILLING_HEALTH_CHECK_INTERVAL_MS: Type.String({ default: '30000' }),
  // Cost-based credit pricing — applied per generation in cost-pricing.util.ts
  // MARGIN_BPS is basis points (3000 = 30%), applied only to main-gen LLM cost.
  // Summary + classifier costs are passed through to the user without margin.
  // COST_CENTS_PER_CREDIT is the marked-up LLM COST (not the customer sale
  // price) that equals one credit: 4 = 4 cents of cost per credit (≈3.08
  // cents of raw LLM spend before the 30% margin). See
  // CREDIT_COST_RATIO_AND_METERING_PLAN.md §3 for the derivation — the
  // published action-table (microdolphin-pricing.md, $0.158-$0.25/credit
  // SALE price) only reconciles with real measured generation costs at
  // this basis (verified against the ACTUAL integer-flooring formula in
  // cost-pricing.util.ts, not just the plan's continuous-math approximation
  // — an earlier draft of this basis, 5, was checked against real computed
  // output and found to mis-predict its own flagship number). Do NOT set
  // this to a sale-price-like value (e.g. 25) — that divides charged
  // credits by ~6x and silently guts margin.
  // BILLING_CREDIT_PRICE_CENTS is the DEPRECATED old name for the same
  // knob (was defaulted to 10, i.e. 2.5x the calibrated value). Kept as a
  // fallback alias for one release — read only when
  // BILLING_COST_CENTS_PER_CREDIT is unset — then remove it.
  // METERED_MODE selects the charging path: 'off' = action-table only
  // (credit-calculator.util.ts); 'shadow' = compute + persist metered
  // credits but still charge the table (for calibration/observation);
  // 'full' = charge the metered/cost-derived credits (pure metered — the
  // decided model, see plan §5). ANTON_FALLBACK_COST_CENTS is charged when
  // Anton's response omits cost data (also used as the action-table
  // fallback trigger).
  BILLING_MARGIN_BPS: Type.String({ default: '3000' }),
  BILLING_COST_CENTS_PER_CREDIT: Type.String({ default: '4' }),
  /** @deprecated removed next release — use BILLING_COST_CENTS_PER_CREDIT */
  BILLING_CREDIT_PRICE_CENTS: Type.String({ default: '10' }),
  BILLING_METERED_MODE: Type.String({ default: 'full' }),
  BILLING_MIN_CREDITS_PER_GENERATION: Type.String({ default: '1' }),
  BILLING_MAX_CREDITS_PER_GENERATION: Type.String({ default: '100' }),
  BILLING_ANTON_FALLBACK_COST_CENTS: Type.String({ default: '5' }),
  // ─── WHICH PRICE THE CREDIT FORMULA IS GIVEN ──────────────────────────────
  //
  // BILLING_PRICE_BASIS = measured | flat. This is the honest name for the
  // switch `CREDITS_METERED` was, and it selects one thing:
  //
  //   measured (the default) → the run's own MEASURED provider cost
  //   flat                   → BILLING_ANTON_FALLBACK_COST_CENTS, a constant
  //
  // IT IS NOT A METERING ON/OFF SWITCH. Either value charges, debits the
  // wallet, and writes both a `ledger_transactions` row and a `usage_events`
  // row. There is no setting here that records usage without billing it; a run
  // that should not bill is decided upstream — by the run's terminal status (a
  // FAILED or CANCELLED run is not charged), by the termination reason, or by
  // `skipBilling`. If you are here because a run produced no ledger row, this
  // variable is not the reason.
  //
  // WHAT THE CHOICE COSTS, in the only numbers anyone has measured. T106's
  // first real generation cost $0.886643. On `flat` that bills 2 credits
  // (5c + floor(5 x 0.30) = 6c, ceil(6/4) = 2); on `measured` it bills 29
  // (89c + floor(89 x 0.30) = 115c, ceil(115/4) = 29). The same call, ~15x
  // apart. The default is `measured` because charging a constant for work whose
  // cost varies by an order of magnitude is not pricing — and because the
  // measurement has been correct, logged and observed since the cost-buffer
  // listener was repaired.
  //
  // Unset (the default) DEFERS to CREDITS_METERED below, so an operator who
  // pinned the old variable keeps the basis they pinned.
  BILLING_PRICE_BASIS: Type.String({ default: '' }),
  // @deprecated removed next release — use BILLING_PRICE_BASIS. The old,
  // misnamed spelling of the same choice: 'false' = flat, anything else =
  // measured. ITS DEFAULT FLIPPED FROM 'false' TO 'true' IN T110 — that is a
  // pricing decision, not a bug fix, and it is recorded as one in
  // `.agent/logs.md`. BILLING_PRICE_BASIS wins whenever it is set.
  CREDITS_METERED: Type.String({ default: 'true' }),

  // ─── Workspace compute metering (T110) ────────────────────────────────────
  //
  // A RUNNING workspace container is real money whether or not anybody is
  // prompting it — it holds memory, a dev server and a preview for as long as
  // it is up — and until T110 the only thing that ever cost a user credits was
  // an LLM call. COMPUTE_METER_INTERVAL_MINUTES is both the tick and the
  // billing unit: every RUNNING container's owner is charged
  // COMPUTE_CREDITS_PER_INTERVAL once per interval, under the idempotency key
  // `compute:{workspaceId}:{intervalStart}`, so an API restart inside an
  // interval and two workers ticking at once both charge exactly once.
  //
  // Stopped containers are not charged. The inactivity reaper (default 15 idle
  // minutes, plugins/scheduler.ts) is what ends the bill — billing itself never
  // stops a container, not even for an empty wallet: an unpayable interval is
  // logged as `compute_charge_unpaid` and left as a debt.
  //
  // 0 in either variable switches the meter off.
  COMPUTE_METER_INTERVAL_MINUTES: Type.String({ default: '15' }),
  COMPUTE_CREDITS_PER_INTERVAL: Type.String({ default: '1' }),

  // Per-tier cost ceilings for the prompt classifier, in cents. The classifier
  // buckets a prompt by expected work and these cap what each bucket may spend.
  // Defaults match the values that were inline in prompt-classifier.util.ts.
  BILLING_CLASSIFIER_TIER_TRIVIAL_CENTS: Type.String({ default: '5' }),
  BILLING_CLASSIFIER_TIER_SMALL_CENTS: Type.String({ default: '25' }),
  BILLING_CLASSIFIER_TIER_MEDIUM_CENTS: Type.String({ default: '100' }),
  BILLING_CLASSIFIER_TIER_LARGE_CENTS: Type.String({ default: '400' }),
  BILLING_CLASSIFIER_TIER_HUGE_CENTS: Type.String({ default: '900' }),
};

/**
 * Which price the credit formula is handed: the run's measured provider cost,
 * or the flat constant.
 */
export type PriceBasis = 'measured' | 'flat';

/**
 * Resolve the price basis from the two variables that can express it.
 *
 * BILLING_PRICE_BASIS wins when it names a basis. Otherwise the deprecated
 * CREDITS_METERED decides, and only the explicit negatives ('false', '0',
 * 'off', 'no') select `flat` — an unset or misspelled value bills the measured
 * cost rather than silently falling back to a constant, which is the failure
 * mode that made `mainCents = 0` invisible for every generation before the
 * cost-buffer listener was repaired.
 */
export function resolvePriceBasis(
  priceBasis: string | undefined,
  creditsMetered: string | undefined,
): PriceBasis {
  const explicit = (priceBasis ?? '').trim().toLowerCase();
  if (explicit === 'measured' || explicit === 'flat') return explicit;
  const legacy = (creditsMetered ?? '').trim().toLowerCase();
  return legacy === 'false' || legacy === '0' || legacy === 'off' || legacy === 'no'
    ? 'flat'
    : 'measured';
}

/**
 * The price basis in force right now, read from the environment.
 *
 * Lives here rather than at the call site because `config/env/` is the one
 * place allowed to touch `process.env` (the `no-restricted-syntax` rule, and
 * logs.md T023 on why an override entry is not the fix) — and because the
 * alternative, reading `config.billing.creditsMetered`, would pull
 * `app.config.ts` and its module-scope `parseEnv()` into the import graph of
 * every billing unit test, which is the reason `loadPricingConfigFromEnv()`
 * next door exists at all.
 */
export function currentPriceBasis(): PriceBasis {
  return resolvePriceBasis(process.env.BILLING_PRICE_BASIS, process.env.CREDITS_METERED);
}

/** The compute meter's two knobs, read straight from `process.env`. */
export interface ComputeMeterConfig {
  /** Minutes per billing interval. 0 disables the meter. */
  intervalMinutes: number;
  /** Credits charged per running workspace per interval. 0 disables the meter. */
  creditsPerInterval: number;
}

/**
 * Read the compute meter's configuration from `process.env`.
 *
 * Reads the environment directly rather than `config.billing` for the reason
 * `loadPricingConfigFromEnv()` gives next door: the job and its unit tests must
 * not pull `app.config.ts` — and its module-scope `parseEnv()` — into the
 * import graph. Non-finite or negative values resolve to 0, which switches the
 * meter off rather than charging NaN credits forever.
 */
export function loadComputeMeterConfigFromEnv(): ComputeMeterConfig {
  const positive = (raw: string | undefined, fallback: number): number => {
    const parsed = parseInt(raw ?? '', 10);
    if (!Number.isFinite(parsed)) return fallback;
    return parsed < 0 ? 0 : parsed;
  };
  return {
    intervalMinutes: positive(process.env.COMPUTE_METER_INTERVAL_MINUTES, 15),
    creditsPerInterval: positive(process.env.COMPUTE_CREDITS_PER_INTERVAL, 1),
  };
}
