import { describe, it, expect } from 'vitest';
import {
  computeCreditsFromCost,
  validatePricingConfig,
  usdToCents,
  type PricingConfig,
} from '../../../src/services/billing/utils/cost-pricing.util.js';

// NOTE: this fixture deliberately pins costCentsPerCredit to 10, NOT the shipped
// default of 4. These cases assert the *formula* against an explicit basis, so
// they stay stable when the calibrated basis moves. The calibration itself (basis
// 4 reproducing the published action table) is pinned separately in
// src/services/billing/utils/cost-pricing.util.test.ts — do not duplicate it here.
const DEFAULT_CFG: PricingConfig = {
  marginBps: 3000,           // 30%
  costCentsPerCredit: 10,    // explicit basis for formula tests — not the shipped default
  minCredits: 1,
  maxCredits: 100,
  antonFallbackCostCents: 5,
  meteredMode: 'full',
};

describe('usdToCents', () => {
  it('converts dollars to cents', () => {
    expect(usdToCents(0.05)).toBe(5);
    expect(usdToCents(1.0)).toBe(100);
    expect(usdToCents(0.0875)).toBe(9);   // rounds .75 cent → 9 cents
    expect(usdToCents(0.0001)).toBe(0);   // rounds toward zero for sub-cent
  });

  it('returns null for non-numeric inputs', () => {
    expect(usdToCents(null)).toBeNull();
    expect(usdToCents(undefined)).toBeNull();
    expect(usdToCents(NaN)).toBeNull();
    expect(usdToCents(Infinity)).toBeNull();
  });
});

describe('validatePricingConfig', () => {
  it('passes for sane defaults', () => {
    expect(() => validatePricingConfig(DEFAULT_CFG)).not.toThrow();
  });

  it('rejects costCentsPerCredit <= 0 (would divide by zero)', () => {
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, costCentsPerCredit: 0 })).toThrow(/BILLING_COST_CENTS_PER_CREDIT/);
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, costCentsPerCredit: -1 })).toThrow(/BILLING_COST_CENTS_PER_CREDIT/);
  });

  it('rejects negative marginBps', () => {
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, marginBps: -1 })).toThrow(/MARGIN_BPS/);
  });

  it('rejects minCredits < 1', () => {
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, minCredits: 0 })).toThrow(/MIN_CREDITS/);
  });

  it('rejects maxCredits < minCredits', () => {
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, minCredits: 10, maxCredits: 5 })).toThrow(/MAX_CREDITS/);
  });

  it('rejects negative antonFallbackCostCents', () => {
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, antonFallbackCostCents: -1 })).toThrow(/ANTON_FALLBACK/);
  });

  // Production scenario: BILLING_MARGIN_BPS=abc → parseInt → NaN. NaN
  // comparisons all return false, so the bounds checks above would silently
  // accept this and produce NaN credits at request time.
  it('rejects NaN values from corrupt env parsing', () => {
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, marginBps: NaN })).toThrow(/finite number/);
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, costCentsPerCredit: NaN })).toThrow(/finite number/);
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, minCredits: NaN })).toThrow(/finite number/);
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, maxCredits: NaN })).toThrow(/finite number/);
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, antonFallbackCostCents: NaN })).toThrow(/finite number/);
  });

  it('rejects Infinity values', () => {
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, marginBps: Infinity })).toThrow(/finite number/);
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, maxCredits: -Infinity })).toThrow(/finite number/);
  });

  it('error message names the env var so ops can find the misconfig', () => {
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, marginBps: NaN }))
      .toThrow(/BILLING_MARGIN_BPS/);
    expect(() => validatePricingConfig({ ...DEFAULT_CFG, costCentsPerCredit: NaN }))
      .toThrow(/BILLING_COST_CENTS_PER_CREDIT/);
  });
});

describe('computeCreditsFromCost — happy paths', () => {
  it('matches the spec: $1 main → $1.30 charge → 13 credits', () => {
    const r = computeCreditsFromCost(
      { mainGenCostCents: 100, summaryCostCents: null, classifierCostCents: null },
      DEFAULT_CFG,
    );
    expect(r.marginCents).toBe(30);
    expect(r.totalChargeCents).toBe(130);
    expect(r.finalCredits).toBe(13);
    expect(r.fallbackUsed).toBe(false);
    expect(r.reasons).toEqual([]);
  });

  it('adds summary + classifier without margin', () => {
    // main 100c + 30c margin = 130c (main side)
    // + summary 5c + classifier 2c (pass-through, no margin)
    // = 137c → 13.7 → ceil → 14 credits
    const r = computeCreditsFromCost(
      { mainGenCostCents: 100, summaryCostCents: 5, classifierCostCents: 2 },
      DEFAULT_CFG,
    );
    expect(r.marginCents).toBe(30);
    expect(r.totalChargeCents).toBe(137);
    expect(r.finalCredits).toBe(14);
  });

  it('treats summary/classifier null as 0', () => {
    const r = computeCreditsFromCost(
      { mainGenCostCents: 200, summaryCostCents: null, classifierCostCents: null },
      DEFAULT_CFG,
    );
    expect(r.totalChargeCents).toBe(260); // 200 + 60 margin
    expect(r.finalCredits).toBe(26);
  });

  it('floors negative summary and classifier costs to 0 (provider error)', () => {
    const r = computeCreditsFromCost(
      { mainGenCostCents: 100, summaryCostCents: -50, classifierCostCents: -10 },
      DEFAULT_CFG,
    );
    // main 100 + margin 30 + summary 0 + classifier 0 = 130
    expect(r.totalChargeCents).toBe(130);
    expect(r.finalCredits).toBe(13);
  });

  it('rounds credits up — never undercharges fractions', () => {
    // 31c / 10 = 3.1 → ceil → 4 credits
    const r = computeCreditsFromCost(
      { mainGenCostCents: 24, summaryCostCents: 0, classifierCostCents: 0 },
      DEFAULT_CFG,
    );
    expect(r.totalChargeCents).toBe(31); // 24 + 7 margin (floor of 24*0.3)
    expect(r.finalCredits).toBe(4);
  });

  it('uses floor (not round) for margin to avoid over-charging sub-cent', () => {
    // 1c × 3000 / 10000 = 0.3 → floor → 0 margin (not 1c)
    const r = computeCreditsFromCost(
      { mainGenCostCents: 1, summaryCostCents: null, classifierCostCents: null },
      DEFAULT_CFG,
    );
    expect(r.marginCents).toBe(0);
    expect(r.totalChargeCents).toBe(1);
    expect(r.finalCredits).toBe(1); // 0.1 → ceil → 1 (also hits min floor)
  });
});

describe('computeCreditsFromCost — fallbacks and edge cases', () => {
  it('uses antonFallbackCostCents when mainGenCostCents is null', () => {
    const r = computeCreditsFromCost(
      { mainGenCostCents: null, summaryCostCents: 1, classifierCostCents: null },
      DEFAULT_CFG,
    );
    // fallback 5c + margin floor(5*0.3) = 1c + summary 1c = 7c → 0.7 → ceil 1
    expect(r.fallbackUsed).toBe(true);
    expect(r.reasons).toContain('fallback_used');
    expect(r.totalChargeCents).toBe(7);
    expect(r.finalCredits).toBe(1);
  });

  it('treats negative main cost as 0 and flags it', () => {
    const r = computeCreditsFromCost(
      { mainGenCostCents: -50, summaryCostCents: null, classifierCostCents: null },
      DEFAULT_CFG,
    );
    // main is forced to 0; margin is 0; total is 0 → triggers zero floor
    expect(r.reasons).toContain('negative_main_cost');
    expect(r.reasons).toContain('zero_or_negative');
    expect(r.finalCredits).toBe(DEFAULT_CFG.minCredits);
  });

  it('charges minCredits when total is zero', () => {
    const r = computeCreditsFromCost(
      { mainGenCostCents: 0, summaryCostCents: 0, classifierCostCents: 0 },
      DEFAULT_CFG,
    );
    expect(r.totalChargeCents).toBe(0);
    expect(r.finalCredits).toBe(DEFAULT_CFG.minCredits);
    expect(r.reasons).toContain('zero_or_negative');
  });

  it('caps credits at maxCredits and flags it', () => {
    // huge main cost: 100,000c × 1.3 = 130,000c → 13,000 credits → capped at 100
    const r = computeCreditsFromCost(
      { mainGenCostCents: 100_000, summaryCostCents: null, classifierCostCents: null },
      DEFAULT_CFG,
    );
    expect(r.finalCredits).toBe(100);
    expect(r.reasons).toContain('max_cap_hit');
  });

  it('respects custom min/max overrides', () => {
    const cfg: PricingConfig = { ...DEFAULT_CFG, minCredits: 5, maxCredits: 50 };
    const r = computeCreditsFromCost(
      { mainGenCostCents: 0, summaryCostCents: 0, classifierCostCents: 0 },
      cfg,
    );
    expect(r.finalCredits).toBe(5); // hits new floor
  });

  it('respects custom marginBps override (0% margin = pure passthrough)', () => {
    const cfg: PricingConfig = { ...DEFAULT_CFG, marginBps: 0 };
    const r = computeCreditsFromCost(
      { mainGenCostCents: 100, summaryCostCents: 5, classifierCostCents: 2 },
      cfg,
    );
    expect(r.marginCents).toBe(0);
    expect(r.totalChargeCents).toBe(107);
    expect(r.finalCredits).toBe(11);
  });

  it('respects custom marginBps override (100% margin = double the cost)', () => {
    const cfg: PricingConfig = { ...DEFAULT_CFG, marginBps: 10000 };
    const r = computeCreditsFromCost(
      { mainGenCostCents: 100, summaryCostCents: null, classifierCostCents: null },
      cfg,
    );
    expect(r.marginCents).toBe(100);
    expect(r.totalChargeCents).toBe(200);
    expect(r.finalCredits).toBe(20);
  });

  it('returns integer credits even when raw is fractional', () => {
    const r = computeCreditsFromCost(
      { mainGenCostCents: 137, summaryCostCents: null, classifierCostCents: null },
      DEFAULT_CFG,
    );
    // 137 + floor(137*0.3) = 137 + 41 = 178 → 17.8 → ceil → 18
    expect(r.totalChargeCents).toBe(178);
    expect(r.finalCredits).toBe(18);
    expect(Number.isInteger(r.finalCredits)).toBe(true);
  });

  it('does not flag fallback when main cost is provided as 0 (caller knows it was free)', () => {
    const r = computeCreditsFromCost(
      { mainGenCostCents: 0, summaryCostCents: 5, classifierCostCents: null },
      DEFAULT_CFG,
    );
    expect(r.fallbackUsed).toBe(false);
    expect(r.reasons).not.toContain('fallback_used');
    // 0 + 0 margin + 5 + 0 = 5c → 0.5 → ceil → 1 (also hits min floor)
    expect(r.totalChargeCents).toBe(5);
    expect(r.finalCredits).toBe(1);
  });
});
