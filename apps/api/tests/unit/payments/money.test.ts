import { describe, it, expect } from 'vitest';
import {
  money,
  toMajorUnits,
  formatMajorUnits,
  minorUnitExponent,
  addMoney,
  multiplyMoney,
  sumMoney,
  applicationFee,
  MAX_APPLICATION_FEE_BPS,
  MoneyError,
} from '../../../src/services/payments/provider/money.js';

describe('money()', () => {
  it('accepts a plain integer minor amount and upper-cases the currency', () => {
    expect(money(1999, 'usd')).toEqual({ amountMinor: 1999, currency: 'USD' });
  });

  it('rejects the float that would silently lose a fraction of a cent', () => {
    expect(() => money(19.99, 'USD')).toThrow(MoneyError);
    expect(() => money(0.1 + 0.2, 'USD')).toThrow(MoneyError);
  });

  it('rejects negative amounts', () => {
    expect(() => money(-1, 'USD')).toThrow(MoneyError);
  });

  it('rejects a currency that is not a 3-letter code', () => {
    expect(() => money(100, 'DOLLARS')).toThrow(MoneyError);
    expect(() => money(100, '')).toThrow(MoneyError);
  });

  it('rejects an amount beyond the safe integer range', () => {
    expect(() => money(Number.MAX_SAFE_INTEGER + 2, 'USD')).toThrow(MoneyError);
  });
});

describe('zero-decimal currencies', () => {
  it('does not divide JPY by 100', () => {
    expect(minorUnitExponent('JPY')).toBe(0);
    expect(toMajorUnits(money(1000, 'JPY'))).toBe(1000);
    expect(formatMajorUnits(money(1000, 'JPY'))).toBe('1000');
  });

  it('still divides an ordinary currency by 100', () => {
    expect(toMajorUnits(money(1000, 'USD'))).toBe(10);
    expect(formatMajorUnits(money(1999, 'USD'))).toBe('19.99');
  });

  it('treats INR as two-decimal — paise are minor units like cents', () => {
    expect(minorUnitExponent('INR')).toBe(2);
    expect(formatMajorUnits(money(49900, 'INR'))).toBe('499.00');
  });
});

describe('three-decimal currencies', () => {
  it('requires a multiple of 10, because the networks settle to two places', () => {
    expect(minorUnitExponent('KWD')).toBe(3);
    expect(() => money(1234, 'KWD')).toThrow(MoneyError);
    expect(money(1230, 'KWD').amountMinor).toBe(1230);
  });

  it('formats to three decimal places', () => {
    expect(formatMajorUnits(money(1230, 'KWD'))).toBe('1.230');
  });
});

describe('arithmetic', () => {
  it('adds within a currency', () => {
    expect(addMoney(money(100, 'USD'), money(250, 'USD')).amountMinor).toBe(350);
  });

  it('refuses to add across currencies rather than silently coercing', () => {
    expect(() => addMoney(money(100, 'USD'), money(100, 'INR'))).toThrow(MoneyError);
  });

  it('multiplies a unit price by a quantity', () => {
    expect(multiplyMoney(money(499, 'USD'), 3).amountMinor).toBe(1497);
  });

  it('rejects a non-integer or zero quantity', () => {
    expect(() => multiplyMoney(money(499, 'USD'), 0)).toThrow(MoneyError);
    expect(() => multiplyMoney(money(499, 'USD'), 1.5)).toThrow(MoneyError);
  });

  it('sums a line-item list', () => {
    expect(sumMoney([money(100, 'USD'), money(250, 'USD'), money(5, 'USD')]).amountMinor).toBe(355);
  });

  it('refuses to sum nothing, rather than inventing a zero-value checkout', () => {
    expect(() => sumMoney([])).toThrow(MoneyError);
  });
});

describe('applicationFee()', () => {
  it('takes basis points of the total', () => {
    // 2.5% of 100.00
    expect(applicationFee(money(10_000, 'USD'), 250).amountMinor).toBe(250);
  });

  it('rounds DOWN, so a small charge can never carry a fee that exceeds it', () => {
    // 2.5% of 0.01 is a fifth of a cent
    expect(applicationFee(money(1, 'USD'), 250).amountMinor).toBe(0);
    // 2.5% of 1.99 = 4.975 -> 4
    expect(applicationFee(money(199, 'USD'), 250).amountMinor).toBe(4);
  });

  it('keeps the fee in the charge currency', () => {
    expect(applicationFee(money(10_000, 'INR'), 100).currency).toBe('INR');
  });

  it('rejects a nonsensical rate, including a full 100% cut', () => {
    expect(() => applicationFee(money(100, 'USD'), -1)).toThrow(MoneyError);
    // Stripe rejects a fee equal to or greater than the charge, so the rate is
    // capped just below 100% rather than at it.
    expect(() => applicationFee(money(100, 'USD'), 10_000)).toThrow(MoneyError);
  });

  it('always produces a fee strictly smaller than the charge, at every amount', () => {
    for (const amount of [1, 2, 99, 100, 999, 10_000, 1_234_567]) {
      const total = money(amount, 'USD');
      const fee = applicationFee(total, MAX_APPLICATION_FEE_BPS);
      expect(fee.amountMinor).toBeLessThan(total.amountMinor);
    }
  });
});
