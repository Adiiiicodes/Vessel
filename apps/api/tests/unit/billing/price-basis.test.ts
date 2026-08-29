// The price basis, and the calibration anchor it must not move (T110).
//
// `CREDITS_METERED` was a misnamed boolean whose default said "charge a
// constant". `BILLING_PRICE_BASIS` is the same choice spelled honestly, and
// this file pins BOTH halves: which variable wins, and that flipping the
// default did not disturb the number the whole credit/cost ratio is calibrated
// against — 89 cents of measured main-gen cost is 29 credits, the figure the
// first real deduction against a real wallet actually charged.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  resolvePriceBasis,
  loadComputeMeterConfigFromEnv,
} from '../../../src/config/env/billing.js';
import {
  computeCreditsFromCost,
  loadPricingConfigFromEnv,
  usdToCents,
} from '../../../src/services/billing/utils/cost-pricing.util.js';

describe('resolvePriceBasis', () => {
  it('defaults to measured when neither variable is set', () => {
    expect(resolvePriceBasis(undefined, undefined)).toBe('measured');
    expect(resolvePriceBasis('', '')).toBe('measured');
  });

  it('lets BILLING_PRICE_BASIS win over the deprecated flag, both ways', () => {
    expect(resolvePriceBasis('flat', 'true')).toBe('flat');
    expect(resolvePriceBasis('measured', 'false')).toBe('measured');
  });

  it('honours an operator who pinned the old flag off', () => {
    expect(resolvePriceBasis('', 'false')).toBe('flat');
    expect(resolvePriceBasis(undefined, '0')).toBe('flat');
    expect(resolvePriceBasis(undefined, 'off')).toBe('flat');
    expect(resolvePriceBasis(undefined, 'no')).toBe('flat');
  });

  it('resolves a value it does not understand to MEASURED, not to the constant', () => {
    // The direction matters. Falling back to `flat` on a typo is how
    // `mainCents = 0` went unnoticed for every generation before the
    // cost-buffer listener was repaired: a constant charge looks like a charge.
    expect(resolvePriceBasis('metered', 'yes')).toBe('measured');
    expect(resolvePriceBasis('  MEASURED  ', undefined)).toBe('measured');
    expect(resolvePriceBasis('  FLAT  ', undefined)).toBe('flat');
  });
});

describe('the calibration anchor survives the default flip', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    process.env.BILLING_COST_CENTS_PER_CREDIT = '4';
    process.env.BILLING_MARGIN_BPS = '3000';
    process.env.BILLING_ANTON_FALLBACK_COST_CENTS = '5';
    process.env.BILLING_MIN_CREDITS_PER_GENERATION = '1';
    process.env.BILLING_MAX_CREDITS_PER_GENERATION = '100';
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('prices T106’s $0.886643 at 29 credits on the measured basis', () => {
    const cents = usdToCents(0.886643);
    expect(cents).toBe(89);
    const result = computeCreditsFromCost(
      { mainGenCostCents: cents, summaryCostCents: null, classifierCostCents: null },
      loadPricingConfigFromEnv(),
    );
    // 89c + floor(89 x 0.30) = 89 + 26 = 115c -> ceil(115/4) = 29.
    expect(result.finalCredits).toBe(29);
    expect(result.totalChargeCents).toBe(115);
    expect(result.fallbackUsed).toBe(false);
  });

  it('prices the same run at 2 credits on the flat basis', () => {
    // `flat` is expressed downstream as mainGenCostCents: null — the caller
    // withholds the measurement, and the formula reaches for the constant.
    const result = computeCreditsFromCost(
      { mainGenCostCents: null, summaryCostCents: null, classifierCostCents: null },
      loadPricingConfigFromEnv(),
    );
    // 5c + floor(5 x 0.30) = 6c -> ceil(6/4) = 2.
    expect(result.finalCredits).toBe(2);
    expect(result.fallbackUsed).toBe(true);
    expect(result.reasons).toContain('fallback_used');
  });

  it('the two bases differ by ~15x on the same call, which is the whole decision', () => {
    const measured = computeCreditsFromCost(
      { mainGenCostCents: 89, summaryCostCents: null, classifierCostCents: null },
      loadPricingConfigFromEnv(),
    ).finalCredits;
    const flat = computeCreditsFromCost(
      { mainGenCostCents: null, summaryCostCents: null, classifierCostCents: null },
      loadPricingConfigFromEnv(),
    ).finalCredits;
    expect(measured).toBe(29);
    expect(flat).toBe(2);
  });
});

describe('loadComputeMeterConfigFromEnv', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('defaults to a 15-minute interval at 1 credit', () => {
    delete process.env.COMPUTE_METER_INTERVAL_MINUTES;
    delete process.env.COMPUTE_CREDITS_PER_INTERVAL;
    expect(loadComputeMeterConfigFromEnv()).toEqual({
      intervalMinutes: 15,
      creditsPerInterval: 1,
    });
  });

  it('reads the configured values', () => {
    process.env.COMPUTE_METER_INTERVAL_MINUTES = '2';
    process.env.COMPUTE_CREDITS_PER_INTERVAL = '3';
    expect(loadComputeMeterConfigFromEnv()).toEqual({
      intervalMinutes: 2,
      creditsPerInterval: 3,
    });
  });

  it('treats a present-but-empty value as unset, not as NaN', () => {
    // A variable that exists and is empty satisfies the TypeBox string schema,
    // and parseInt('') is NaN — which would price an interval at NaN credits.
    process.env.COMPUTE_METER_INTERVAL_MINUTES = '';
    process.env.COMPUTE_CREDITS_PER_INTERVAL = '';
    expect(loadComputeMeterConfigFromEnv()).toEqual({
      intervalMinutes: 15,
      creditsPerInterval: 1,
    });
  });

  it('clamps a negative to zero, which switches the meter off', () => {
    process.env.COMPUTE_METER_INTERVAL_MINUTES = '-5';
    process.env.COMPUTE_CREDITS_PER_INTERVAL = '-1';
    expect(loadComputeMeterConfigFromEnv()).toEqual({
      intervalMinutes: 0,
      creditsPerInterval: 0,
    });
  });

  it('takes an explicit 0 as off', () => {
    process.env.COMPUTE_METER_INTERVAL_MINUTES = '0';
    process.env.COMPUTE_CREDITS_PER_INTERVAL = '0';
    expect(loadComputeMeterConfigFromEnv()).toEqual({
      intervalMinutes: 0,
      creditsPerInterval: 0,
    });
  });
});
