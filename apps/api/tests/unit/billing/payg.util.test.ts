// Unit tests for payg.util — multiplier application and dollar conversions

import { describe, it, expect } from 'vitest';
import {
  applyPaygMultiplier,
  getPaygMultiplier,
  getPaygDollarRateCents,
  paygCreditsToCents,
} from '../../../src/services/billing/utils/payg.util.js';

// ─── applyPaygMultiplier ──────────────────────────────────────────────────────

describe('applyPaygMultiplier', () => {
  it('multiplies by 2.0 and returns whole number', () => {
    expect(applyPaygMultiplier(5, 2.0)).toBe(10);
  });

  it('multiplies by 1.5 and rounds up', () => {
    expect(applyPaygMultiplier(3, 1.5)).toBe(5); // 4.5 → ceil → 5
  });

  it('multiplies by 1.3 and rounds up', () => {
    expect(applyPaygMultiplier(5, 1.3)).toBe(7); // 6.5 → ceil → 7
  });

  it('multiplies by 1.3 for exact value (no rounding needed)', () => {
    expect(applyPaygMultiplier(10, 1.3)).toBe(13); // 13.0 → 13
  });

  it('returns 1 when base is 1 and multiplier is 1.5 (ceil of 1.5 = 2)', () => {
    expect(applyPaygMultiplier(1, 1.5)).toBe(2);
  });

  it('returns 1 when base is 1 and multiplier is 1.0', () => {
    expect(applyPaygMultiplier(1, 1.0)).toBe(1);
  });

  it('Pro PAYG pricing table: new_page (base=3) → ceil(3*1.5)=5', () => {
    expect(applyPaygMultiplier(3, 1.5)).toBe(5);
  });

  it('Pro PAYG pricing table: full_web_app (base=5) → ceil(5*1.5)=8', () => {
    expect(applyPaygMultiplier(5, 1.5)).toBe(8);
  });

  it('Business PAYG pricing table: full_web_app (base=5) → ceil(5*1.3)=7', () => {
    expect(applyPaygMultiplier(5, 1.3)).toBe(7);
  });

  it('Business PAYG pricing table: full_mobile_app (base=8) → ceil(8*1.3)=11', () => {
    expect(applyPaygMultiplier(8, 1.3)).toBe(11);
  });
});

// ─── getPaygMultiplier ────────────────────────────────────────────────────────

describe('getPaygMultiplier', () => {
  it('returns 2.0 for free plan', () => {
    expect(getPaygMultiplier('free')).toBe(2.0);
  });

  it('returns 1.5 for pro plan', () => {
    expect(getPaygMultiplier('pro')).toBe(1.5);
  });

  it('returns 1.3 for business plan', () => {
    expect(getPaygMultiplier('business')).toBe(1.3);
  });

  it('uses DB override when provided', () => {
    expect(getPaygMultiplier('pro', 1.8)).toBe(1.8);
  });

  it('ignores DB override of 0 and uses default', () => {
    expect(getPaygMultiplier('pro', 0)).toBe(1.5);
  });

  it('ignores undefined DB override and uses default', () => {
    expect(getPaygMultiplier('business', undefined)).toBe(1.3);
  });
});

// ─── getPaygDollarRateCents ───────────────────────────────────────────────────

describe('getPaygDollarRateCents', () => {
  it('returns 50 cents/credit for free plan', () => {
    expect(getPaygDollarRateCents('free')).toBe(50);
  });

  it('returns 38 cents/credit for pro plan', () => {
    expect(getPaygDollarRateCents('pro')).toBe(38);
  });

  it('returns 26 cents/credit for business plan', () => {
    expect(getPaygDollarRateCents('business')).toBe(26);
  });

  it('uses DB override when provided', () => {
    expect(getPaygDollarRateCents('pro', 40)).toBe(40);
  });

  it('ignores DB override of 0', () => {
    expect(getPaygDollarRateCents('pro', 0)).toBe(38);
  });
});

// ─── paygCreditsToCents ───────────────────────────────────────────────────────

describe('paygCreditsToCents', () => {
  it('converts PAYG credits to dollar amount in cents', () => {
    // 10 credits * 38 cents/credit = 380 cents ($3.80) on Pro
    expect(paygCreditsToCents(10, 38)).toBe(380);
  });

  it('returns 0 for 0 credits', () => {
    expect(paygCreditsToCents(0, 50)).toBe(0);
  });

  it('calculates correctly for large PAYG usage', () => {
    // 100 credits * 26 cents/credit = 2600 cents ($26.00) on Business
    expect(paygCreditsToCents(100, 26)).toBe(2600);
  });

  it('calculates free plan PAYG: 5 credits * 50 cents = 250 cents ($2.50)', () => {
    expect(paygCreditsToCents(5, 50)).toBe(250);
  });
});
