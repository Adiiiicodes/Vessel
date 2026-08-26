// Cost-based credit pricing — converts captured LLM cost (in cents) into credits.
//
// This is the PURE METERED charging path (CREDIT_COST_RATIO_AND_METERING_PLAN.md
// §5, decided 2026-07-27, Option B): credits charged equal what the generation
// actually cost, clamped to [minCredits, maxCredits]. Action-type pricing
// (credit-calculator.util.ts) is now only the FALLBACK used when the upstream
// provider doesn't return cost data at all — wallet.service.ts / billing.service.ts
// decide which path to use per generation, gated by `meteredMode`.
//
// Formula (point-by-point matches the design spec):
//   marginCents      = floor(mainGenCostCents × marginBps / 10000)
//   totalChargeCents = mainGenCostCents + marginCents + summaryCents + classifierCents
//   rawCredits       = totalChargeCents / costCentsPerCredit
//   finalCredits     = clamp(ceil(rawCredits), minCredits, maxCredits)
//
// Margin applies ONLY to the main generation cost. Summary and classifier
// costs are passed through to the user without margin — they exist to recover
// the operator's cost of running them, not to extract additional profit.
//
// All inputs and intermediates are integer cents. Floats only appear at the
// API boundary where providers return USD as floats; convert immediately
// with `usdToCents(value)` before passing in.
//
// CALIBRATION — see CREDIT_COST_RATIO_AND_METERING_PLAN.md §3.3, corrected
// 2026-07-27 after the plan's original continuous-math derivation (B=5) was
// checked against this formula's actual integer flooring and found to
// mis-predict its own flagship number. The verified basis is
// costCentsPerCredit=4, marginBps=3000 (raw LLM cost per credit ≈ 4/1.3 ≈
// 3.08 cents after the 30% margin). At this basis, `usdToCents(0.157)` = 16
// cents, and 16 cents of main-gen cost reproduces the published 5-credit
// full-web-app price exactly. The test file for this module pins the whole
// discrete band table against this basis — treat those tests as the
// regression guard on the credit/cost ratio; every boundary in them was
// verified against actual computed output, not derived by hand.

export interface CostInputs {
  /** Main generation cost (Anton) in cents. Null = not captured → fallback. */
  mainGenCostCents: number | null;
  /** Post-generation summary cost (OpenRouter) in cents. Null = no summary ran. */
  summaryCostCents: number | null;
  /** Pre-generation classifier cost (OpenRouter) in cents. Null = not used. */
  classifierCostCents: number | null;
}

/** off = action table only (credit-calculator.util.ts); shadow = compute +
 *  persist metered credits but still charge the table; full = charge the
 *  metered/cost-derived credits (the decided model — plan §5, Option B). */
export type MeteredMode = 'off' | 'shadow' | 'full';

export interface PricingConfig {
  /** Margin on main-gen cost, in basis points. 3000 = 30%. */
  marginBps: number;
  /**
   * Marked-up LLM cost that equals one credit, in cents. 4 = 4 cents of cost
   * per credit (≈3.08 cents of raw LLM spend before the 30% margin).
   *
   * THIS IS NOT THE CUSTOMER SALE PRICE. The sale price is $0.158-$0.25 per
   * credit (see microdolphin-pricing.md) — roughly 4-6x this number. This
   * field is purely an internal cost basis used to convert raw LLM spend
   * into a credit count; margin is layered on top of it separately via
   * `marginBps`.
   *
   * This is a known trap (CREDIT_COST_RATIO_AND_METERING_PLAN.md §6): someone
   * will eventually "fix" this to ~25 to match the published sale price. That
   * single edit divides every charged credit count by ~6x (25/4) and
   * silently destroys margin, with no test failure and no error log at the
   * time it happens — `validatePricingConfig` below rejects anything outside
   * 1-50 for exactly this reason, but 25 alone would still pass that bound,
   * so do not "fix" this without re-reading the plan first.
   */
  costCentsPerCredit: number;
  /** Floor charge per generation. */
  minCredits: number;
  /** Cap per generation — protects against runaway prompts. */
  maxCredits: number;
  /** Used in place of mainGenCostCents when the provider returned no cost data. */
  antonFallbackCostCents: number;
  /** Which charging path is live. See `MeteredMode`. */
  meteredMode: MeteredMode;
}

export type PricingReason =
  | 'fallback_used'        // Anton omitted cost; fell back to constant
  | 'negative_main_cost'   // main cost was < 0; treated as 0
  | 'zero_or_negative'     // total ≤ 0; charged minCredits
  | 'max_cap_hit'          // raw credits exceeded maxCredits; capped
  | 'min_floor_hit';       // raw credits below minCredits; floored

export interface PricingResult {
  /** Integer credits to deduct from the user's wallet. Always >= minCredits. */
  finalCredits: number;
  /** Final $ amount the user is charged, in cents (before clamping). For audit. */
  totalChargeCents: number;
  /** Margin amount in cents. For analytics. */
  marginCents: number;
  /** True when main cost was missing and the constant fallback was applied. */
  fallbackUsed: boolean;
  /** Tags ops should pay attention to (cap hits, floors, fallbacks). */
  reasons: PricingReason[];
}

/** Convert a USD float (e.g., 0.0875) to integer cents (9). */
export function usdToCents(usd: number | null | undefined): number | null {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return null;
  return Math.round(usd * 100);
}

/**
 * Read pricing config directly from process.env. Used by billing.service.ts
 * instead of `config.billing.pricing` so the service doesn't pull the full
 * `app.config.ts` (which calls `parseEnv()` at module load) into the unit-test
 * import graph. Defaults match `env.ts`.
 *
 * costCentsPerCredit reads BILLING_COST_CENTS_PER_CREDIT first; if unset,
 * falls back to the deprecated BILLING_CREDIT_PRICE_CENTS alias (one release
 * only — see env.ts); if neither is set, defaults to '4' (the verified
 * basis — see the CALIBRATION note at the top of this file).
 */
export function loadPricingConfigFromEnv(): PricingConfig {
  return {
    marginBps: parseInt(process.env.BILLING_MARGIN_BPS ?? '3000', 10),
    costCentsPerCredit: parseInt(
      process.env.BILLING_COST_CENTS_PER_CREDIT ?? process.env.BILLING_CREDIT_PRICE_CENTS ?? '4',
      10,
    ),
    minCredits: parseInt(process.env.BILLING_MIN_CREDITS_PER_GENERATION ?? '1', 10),
    maxCredits: parseInt(process.env.BILLING_MAX_CREDITS_PER_GENERATION ?? '100', 10),
    antonFallbackCostCents: parseInt(process.env.BILLING_ANTON_FALLBACK_COST_CENTS ?? '5', 10),
    meteredMode: (process.env.BILLING_METERED_MODE ?? 'full') as MeteredMode,
  };
}

/**
 * Validate pricing config at boot. Caller (e.g., server.ts startup) should
 * invoke this once — failing fast on misconfiguration is much better than
 * dividing by zero per request.
 *
 * Catches NaN / Infinity from corrupt env values (`parseInt('abc') === NaN`
 * would silently slip through `< 0` checks because NaN comparisons return
 * false, producing NaN credits at runtime). Each field is checked for
 * finiteness before its bounds.
 */
export function validatePricingConfig(cfg: PricingConfig): void {
  const finite = (v: number, name: string): void => {
    if (!Number.isFinite(v)) {
      throw new Error(
        `${name} must be a finite number (got ${v}). Check the env var is set to a valid integer.`,
      );
    }
  };

  finite(cfg.costCentsPerCredit, 'BILLING_COST_CENTS_PER_CREDIT');
  finite(cfg.marginBps, 'BILLING_MARGIN_BPS');
  finite(cfg.minCredits, 'BILLING_MIN_CREDITS_PER_GENERATION');
  finite(cfg.maxCredits, 'BILLING_MAX_CREDITS_PER_GENERATION');
  finite(cfg.antonFallbackCostCents, 'BILLING_ANTON_FALLBACK_COST_CENTS');

  if (cfg.costCentsPerCredit <= 0) {
    throw new Error(
      `BILLING_COST_CENTS_PER_CREDIT must be > 0 (got ${cfg.costCentsPerCredit})`,
    );
  }
  // Sanity bound: 1-50 cents. This is a COST basis, not the customer sale
  // price ($0.158-$0.25/credit = 15.8-25 cents — see microdolphin-pricing.md).
  // A value like 250 (someone pasting the sale price in dollars-as-cents, or
  // otherwise misconfiguring this as a price rather than a cost basis) passes
  // the `> 0` check above but silently multiplies every charged credit count
  // by ~50x, which is catastrophic (users massively overcharged). Note this
  // bound alone does NOT catch every misconfiguration — 25 (the sale price in
  // cents) is inside 1-50 and would still pass, silently dividing charged
  // credits by ~5x. See the PricingConfig.costCentsPerCredit docstring.
  if (cfg.costCentsPerCredit < 1 || cfg.costCentsPerCredit > 50) {
    throw new Error(
      `BILLING_COST_CENTS_PER_CREDIT must be between 1 and 50 cents inclusive ` +
      `(got ${cfg.costCentsPerCredit}). This is the marked-up LLM COST basis per ` +
      `credit, NOT the customer sale price ($0.158-$0.25/credit). A value ` +
      `like 250 would be catastrophic — it would massively overcharge users.`,
    );
  }
  if (
    cfg.meteredMode !== 'off' &&
    cfg.meteredMode !== 'shadow' &&
    cfg.meteredMode !== 'full'
  ) {
    throw new Error(
      `BILLING_METERED_MODE must be one of 'off' | 'shadow' | 'full' (got ${String(cfg.meteredMode)})`,
    );
  }
  if (cfg.marginBps < 0) {
    throw new Error(
      `BILLING_MARGIN_BPS must be >= 0 (got ${cfg.marginBps})`,
    );
  }
  if (cfg.minCredits < 1) {
    throw new Error(
      `BILLING_MIN_CREDITS_PER_GENERATION must be >= 1 (got ${cfg.minCredits})`,
    );
  }
  if (cfg.maxCredits < cfg.minCredits) {
    throw new Error(
      `BILLING_MAX_CREDITS_PER_GENERATION (${cfg.maxCredits}) must be >= ` +
      `BILLING_MIN_CREDITS_PER_GENERATION (${cfg.minCredits})`,
    );
  }
  if (cfg.antonFallbackCostCents < 0) {
    throw new Error(
      `BILLING_ANTON_FALLBACK_COST_CENTS must be >= 0 (got ${cfg.antonFallbackCostCents})`,
    );
  }
}

/**
 * Compute final credits from captured LLM cost. Pure function — no side effects,
 * no logging. Caller is responsible for logging `result.reasons` and persisting
 * the breakdown alongside the usage event.
 */
export function computeCreditsFromCost(
  inputs: CostInputs,
  cfg: PricingConfig,
): PricingResult {
  const reasons: PricingReason[] = [];

  // Resolve main-gen cost — fallback when provider gave us nothing.
  let mainCents: number;
  let fallbackUsed = false;
  if (inputs.mainGenCostCents == null) {
    mainCents = cfg.antonFallbackCostCents;
    fallbackUsed = true;
    reasons.push('fallback_used');
  } else if (inputs.mainGenCostCents < 0) {
    mainCents = 0;
    reasons.push('negative_main_cost');
  } else {
    mainCents = inputs.mainGenCostCents;
  }

  // Margin only on main gen. Integer math: floor avoids over-charging by a
  // sub-cent at small costs.
  const marginCents = Math.floor((mainCents * cfg.marginBps) / 10000);

  // Pass-through summary + classifier (treat null/negative as 0).
  const summaryCents = Math.max(0, inputs.summaryCostCents ?? 0);
  const classifierCents = Math.max(0, inputs.classifierCostCents ?? 0);

  const totalChargeCents = mainCents + marginCents + summaryCents + classifierCents;

  // Floor: if total ≤ 0, charge the minimum credits. Catches zero-cost
  // generations and provider errors.
  if (totalChargeCents <= 0) {
    reasons.push('zero_or_negative');
    return {
      finalCredits: cfg.minCredits,
      totalChargeCents,
      marginCents,
      fallbackUsed,
      reasons,
    };
  }

  // Convert to credits, ceil so we don't undercharge fractions, then clamp.
  const rawCredits = totalChargeCents / cfg.costCentsPerCredit;
  const ceiledCredits = Math.ceil(rawCredits);

  let finalCredits = ceiledCredits;
  if (finalCredits > cfg.maxCredits) {
    finalCredits = cfg.maxCredits;
    reasons.push('max_cap_hit');
  } else if (finalCredits < cfg.minCredits) {
    finalCredits = cfg.minCredits;
    reasons.push('min_floor_hit');
  }

  return {
    finalCredits,
    totalChargeCents,
    marginCents,
    fallbackUsed,
    reasons,
  };
}
