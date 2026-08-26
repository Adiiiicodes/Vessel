// Pure-metered credit pricing — this suite pins the credit/cost ratio itself.
// If any of these numbers change unexpectedly, that IS a billing incident:
// either the calibration basis (BILLING_COST_CENTS_PER_CREDIT) moved, or the
// formula did, and either one changes real revenue per generation. See
// CREDIT_COST_RATIO_AND_METERING_PLAN.md §3 for the full derivation this
// pins, and §6 for why `costCentsPerCredit` (formerly `creditPriceCents`) is
// a landmine name that must never be "fixed" to the customer sale price.
//
// CALIBRATION HISTORY: the plan's original §3.2/§3.3 table was derived from
// CONTINUOUS margin math (`credits = ceil(c * 1.3 / B)`) at B=5, but the
// shipped formula in `computeCreditsFromCost` FLOORS marginCents to an
// integer before summing (`Math.floor(mainCents * marginBps / 10000)`).
// Checking B=5 against the ACTUAL (floored) formula showed it mis-predicted
// its own flagship number — 15.7 cents (the real measured full-web-app
// cost) computed to 4 credits, not the claimed 5. The basis was corrected
// to **B=4** and every band below was re-verified against real computed
// output (not derived by hand) before being pinned. At B=4 there are ZERO
// mismatches: `usdToCents(0.157)` = 16 cents, and 16 cents reproduces the
// published 5-credit full-web-app price exactly (see the flagship test).

import { describe, it, expect } from 'vitest';

import {
  computeCreditsFromCost,
  usdToCents,
  validatePricingConfig,
  type CostInputs,
  type PricingConfig,
} from './cost-pricing.util.js';

/** Calibrated defaults per CREDIT_COST_RATIO_AND_METERING_PLAN.md — B=4, m=30%. */
function baseConfig(overrides: Partial<PricingConfig> = {}): PricingConfig {
  return {
    marginBps: 3000,
    costCentsPerCredit: 4,
    minCredits: 1,
    maxCredits: 100,
    antonFallbackCostCents: 5,
    meteredMode: 'full',
    ...overrides,
  };
}

function inputs(overrides: Partial<CostInputs> = {}): CostInputs {
  return {
    mainGenCostCents: null,
    summaryCostCents: null,
    classifierCostCents: null,
    ...overrides,
  };
}

describe('computeCreditsFromCost — flagship calibration anchor', () => {
  // *** THIS IS THE NUMBER THE WHOLE BASIS IS CALIBRATED AGAINST ***
  // The real measured full-web-app generation cost was $0.157. usdToCents
  // rounds that to the nearest integer cent — 16, not 15 or 15.7 — and 16
  // cents of main-gen cost MUST reproduce the published 5-credit price.
  // If this test ever goes red, the basis (costCentsPerCredit) or the
  // margin/formula moved, and the whole calibration needs re-deriving.
  it('usdToCents(0.157) rounds to exactly 16 cents', () => {
    expect(usdToCents(0.157)).toBe(16);
  });

  it('16 cents of main-gen cost yields exactly 5 credits (the published full-web-app price)', () => {
    const result = computeCreditsFromCost(inputs({ mainGenCostCents: 16 }), baseConfig());
    expect(result.finalCredits).toBe(5);
    expect(result.reasons).toEqual([]);
  });

  it('the raw unrounded measured cost (15.7c) also yields 5 credits', () => {
    const result = computeCreditsFromCost(inputs({ mainGenCostCents: 15.7 }), baseConfig());
    expect(result.finalCredits).toBe(5);
  });
});

describe('computeCreditsFromCost — credit-band boundaries (B=4, margin=30%, verified against actual output)', () => {
  // Every (creditCount, lowCents, highCents) row here was computed via
  // `ceil((c + floor(c * 0.3)) / 4)` and checked against the real function
  // output before being pinned — not copied from the plan by hand. There
  // are no known mismatches at this basis (unlike the earlier B=5 draft).
  const bands: Array<[creditCount: number, lowCents: number, highCents: number]> = [
    [1, 1, 3],   // small edit, bug fix
    [2, 4, 6],   // new component
    [3, 7, 9],   // new page, store submission
    [4, 10, 13],
    [5, 14, 16], // full web app, major redesign — brackets the measured 16c
    [6, 17, 19],
    [7, 20, 22],
    [8, 23, 25], // full mobile app
    [9, 26, 28],
  ];

  for (const [credits, low, high] of bands) {
    it(`${low}-${high}c both map to exactly ${credits} credit(s)`, () => {
      const lowResult = computeCreditsFromCost(inputs({ mainGenCostCents: low }), baseConfig());
      const highResult = computeCreditsFromCost(inputs({ mainGenCostCents: high }), baseConfig());
      expect(lowResult.finalCredits).toBe(credits);
      expect(highResult.finalCredits).toBe(credits);
    });
  }

  it("one cent below the 5-credit band's low edge (13c) still maps to 4 credits", () => {
    const result = computeCreditsFromCost(inputs({ mainGenCostCents: 13 }), baseConfig());
    expect(result.finalCredits).toBe(4);
  });

  it("one cent above the 5-credit band's high edge (17c) already maps to 6 credits", () => {
    const result = computeCreditsFromCost(inputs({ mainGenCostCents: 17 }), baseConfig());
    expect(result.finalCredits).toBe(6);
  });
});

describe('computeCreditsFromCost — caps, floors, fallback, negative cost', () => {
  it('emits max_cap_hit and clamps to maxCredits on a runaway-cost generation', () => {
    // Mirrors the plan's own $4.49 historical-runaway example (§4): at B=4
    // this raw cost computes to well over 100 credits uncapped.
    const result = computeCreditsFromCost(
      inputs({ mainGenCostCents: 449 }),
      baseConfig({ maxCredits: 100 }),
    );
    expect(result.reasons).toContain('max_cap_hit');
    expect(result.finalCredits).toBe(100);
  });

  it('emits min_floor_hit when a raised minCredits exceeds the raw-computed credits', () => {
    // A small cost that would ceil to 1 credit, but minCredits is raised to 3.
    const result = computeCreditsFromCost(
      inputs({ mainGenCostCents: 3 }),
      baseConfig({ minCredits: 3 }),
    );
    expect(result.reasons).toContain('min_floor_hit');
    expect(result.finalCredits).toBe(3);
  });

  it('uses the antonFallbackCostCents constant and emits fallback_used when main cost is null', () => {
    const cfg = baseConfig({ antonFallbackCostCents: 5 });
    const result = computeCreditsFromCost(inputs({ mainGenCostCents: null }), cfg);
    expect(result.fallbackUsed).toBe(true);
    expect(result.reasons).toContain('fallback_used');
    // fallback cost (5c) -> margin floor(5*0.3)=1 -> total 6 -> raw 6/4=1.5 -> ceil 2
    expect(result.finalCredits).toBe(2);
  });

  it('treats a negative main cost as 0 (not as a negative charge) and emits negative_main_cost', () => {
    const result = computeCreditsFromCost(
      inputs({ mainGenCostCents: -50, summaryCostCents: 10, classifierCostCents: 0 }),
      baseConfig(),
    );
    expect(result.reasons).toContain('negative_main_cost');
    expect(result.fallbackUsed).toBe(false);
    // main treated as 0 -> margin 0 -> total = 0 + 0 + 10 + 0 = 10 -> raw 10/4=2.5 -> ceil 3
    expect(result.finalCredits).toBe(3);
    expect(result.totalChargeCents).toBe(10);
  });

  it('charges minCredits and emits zero_or_negative when total charge is zero', () => {
    const result = computeCreditsFromCost(
      inputs({ mainGenCostCents: -50, summaryCostCents: null, classifierCostCents: null }),
      baseConfig(),
    );
    expect(result.reasons).toContain('zero_or_negative');
    expect(result.finalCredits).toBe(1);
  });
});

describe('validatePricingConfig — costCentsPerCredit sanity bound (1-50 inclusive)', () => {
  it('rejects 0 (fails the > 0 check)', () => {
    expect(() => validatePricingConfig(baseConfig({ costCentsPerCredit: 0 }))).toThrow(/must be > 0/);
  });

  it('rejects 250 — a pasted sale-price-in-cents value, would be catastrophic', () => {
    expect(() => validatePricingConfig(baseConfig({ costCentsPerCredit: 250 }))).toThrow(
      /must be between 1 and 50 cents inclusive/,
    );
  });

  it('rejects NaN (corrupt/unparseable env value)', () => {
    expect(() => validatePricingConfig(baseConfig({ costCentsPerCredit: NaN }))).toThrow(
      /must be a finite number/,
    );
  });

  it('accepts the boundary values 1 and 50 (inclusive bound, not exclusive)', () => {
    expect(() => validatePricingConfig(baseConfig({ costCentsPerCredit: 1 }))).not.toThrow();
    expect(() => validatePricingConfig(baseConfig({ costCentsPerCredit: 50 }))).not.toThrow();
  });

  it('accepts the calibrated default of 4', () => {
    expect(() => validatePricingConfig(baseConfig({ costCentsPerCredit: 4 }))).not.toThrow();
  });
});

describe('validatePricingConfig — meteredMode', () => {
  it('accepts off, shadow, and full', () => {
    expect(() => validatePricingConfig(baseConfig({ meteredMode: 'off' }))).not.toThrow();
    expect(() => validatePricingConfig(baseConfig({ meteredMode: 'shadow' }))).not.toThrow();
    expect(() => validatePricingConfig(baseConfig({ meteredMode: 'full' }))).not.toThrow();
  });

  it('rejects an invalid mode', () => {
    expect(() =>
      validatePricingConfig(baseConfig({ meteredMode: 'capped' as unknown as PricingConfig['meteredMode'] })),
    ).toThrow(/must be one of/);
  });
});
