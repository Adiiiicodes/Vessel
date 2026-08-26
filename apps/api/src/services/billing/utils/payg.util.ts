// PAYG utility — multiplier application and overflow billing calculations

import type { PlanCode } from '../types/billing.types.js';

/** Default PAYG multipliers by plan */
// Pro Max mirrors Pro exactly: per microdolphin-pricing.md it is "Pro plus 3D"
// with identical credit economics — same credits, same rates, same multiplier.
// The only difference is what you are allowed to build.
const PAYG_MULTIPLIERS: Record<PlanCode, number> = {
  free:     2.0,
  pro:      1.5,
  pro_max:  1.5,
  business: 1.3,
};

/** PAYG dollar rates in cents per credit */
const PAYG_DOLLAR_RATES_CENTS: Record<PlanCode, number> = {
  free:     50,
  pro:      38,
  pro_max:  38,
  business: 26,
};

/**
 * Apply PAYG multiplier to base credit cost, rounding up.
 */
export function applyPaygMultiplier(baseCredits: number, multiplier: number): number {
  return Math.ceil(baseCredits * multiplier);
}

/**
 * Get PAYG multiplier for a given plan code.
 * Falls back to config value or default if plan not recognized.
 */
export function getPaygMultiplier(
  planCode: PlanCode,
  overrideFromDb?: number,
): number {
  if (overrideFromDb !== undefined && overrideFromDb > 0) {
    return overrideFromDb;
  }
  return PAYG_MULTIPLIERS[planCode] ?? 2.0;
}

/**
 * Convert PAYG credits consumed to dollar amount in cents.
 * total_amount_cents = total_payg_credits * payg_dollar_rate_cents
 */
export function paygCreditsToCents(
  totalPaygCredits: number,
  ratePerCreditCents: number,
): number {
  return totalPaygCredits * ratePerCreditCents;
}

/**
 * Get PAYG dollar rate in cents per credit for a plan.
 */
export function getPaygDollarRateCents(
  planCode: PlanCode,
  overrideFromDb?: number,
): number {
  if (overrideFromDb !== undefined && overrideFromDb > 0) {
    return overrideFromDb;
  }
  return PAYG_DOLLAR_RATES_CENTS[planCode] ?? 50;
}
