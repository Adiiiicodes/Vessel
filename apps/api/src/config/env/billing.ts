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
  // CREDITS_METERED — does the MEASURED main-generation cost actually bill?
  //
  // Default 'false', and that default is a deliberate decision rather than a
  // safe-looking placeholder. Until now nothing measured it at all: the
  // cost-buffer listener matched an event name and payload key the engine has
  // never emitted (`cost.update` / top-level `costUsd` vs the real `cost_update`
  // / `data.cost`), so `costBuffer.mainCents` was 0 for EVERY generation, every
  // charge fell through to BILLING_ANTON_FALLBACK_COST_CENTS, and every one of
  // them logged `fallback_used`.
  //
  // That listener is now fixed, so the real per-generation cost is available and
  // logged (`cost_metered_observed`). Flipping this to 'true' is what makes it
  // BILL — main_gen_cost_cents starts flowing into computeCreditsFromCost
  // instead of the constant, which changes what users are charged, in both
  // directions and by a lot for a heavy run. That is a pricing decision, not a
  // bug fix, so it is the operator's to make after reading the observed numbers.
  //
  // WHAT THIS FLAG IS NOT — the name reads like a metering on/off switch and it
  // is not one. It picks the PRICE BASIS and nothing else:
  //   false → charge BILLING_ANTON_FALLBACK_COST_CENTS (the constant)
  //   true  → charge the measured main-generation cost
  // Either way the charge happens, the wallet is debited, and a
  // `ledger_transactions` row and a `usage_events` row are written. There is no
  // setting here that records usage without billing it; a run that should not
  // bill is decided upstream, by the termination reason (`onStreamEnd` step 2)
  // or by `skipBilling`. If you are here because a generation produced no
  // ledger row, this flag is not the reason.
  CREDITS_METERED: Type.String({ default: 'false' }),

  // Per-tier cost ceilings for the prompt classifier, in cents. The classifier
  // buckets a prompt by expected work and these cap what each bucket may spend.
  // Defaults match the values that were inline in prompt-classifier.util.ts.
  BILLING_CLASSIFIER_TIER_TRIVIAL_CENTS: Type.String({ default: '5' }),
  BILLING_CLASSIFIER_TIER_SMALL_CENTS: Type.String({ default: '25' }),
  BILLING_CLASSIFIER_TIER_MEDIUM_CENTS: Type.String({ default: '100' }),
  BILLING_CLASSIFIER_TIER_LARGE_CENTS: Type.String({ default: '400' }),
  BILLING_CLASSIFIER_TIER_HUGE_CENTS: Type.String({ default: '900' }),
};
