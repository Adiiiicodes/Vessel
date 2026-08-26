// Money for the app-payments domain.
//
// One module owns minor units and the zero/three-decimal currency tables. Every
// provider adapter goes through it, because this is the one piece of domain
// trivia each new integration otherwise re-derives and gets wrong: ActiveMerchant
// has `localized_amount`, Hyperswitch has `get_currency_unit`, and both exist for
// exactly this reason.
//
// Amounts are ALWAYS integer minor units. Never a float — `0.1 + 0.2` is a
// classic way to lose a cent, and Stripe and Razorpay both reject non-integer
// amounts anyway.

export type CurrencyCode = string;

/**
 * Currencies with no minor unit. For these `amountMinor` IS the display amount
 * and must not be multiplied by 100.
 *
 * Source: Stripe's zero-decimal currency list.
 * https://docs.stripe.com/currencies#zero-decimal
 */
export const ZERO_DECIMAL_CURRENCIES: ReadonlySet<CurrencyCode> = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

/**
 * Currencies with three decimal places.
 *
 * These carry a second trap: Stripe accepts the amount in thousandths but
 * requires it to be a multiple of 10, because the card networks settle these
 * currencies to two decimal places. `assertRepresentable` enforces that rather
 * than letting the provider reject the charge at checkout time.
 *
 * https://docs.stripe.com/currencies#three-decimal
 */
export const THREE_DECIMAL_CURRENCIES: ReadonlySet<CurrencyCode> = new Set([
  'BHD', 'JOD', 'KWD', 'OMR', 'TND',
]);

/** Canonical money value. `amountMinor` is a non-negative integer. */
export interface Money {
  amountMinor: number;
  currency: CurrencyCode;
}

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

/** Digits after the decimal point for `currency`. */
export function minorUnitExponent(currency: CurrencyCode): 0 | 2 | 3 {
  const code = currency.toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return 2;
}

/**
 * Construct a Money, rejecting anything a provider would reject.
 *
 * Validating here rather than at the API boundary means a bad amount fails in
 * our own stack trace instead of as an opaque provider 400 halfway through a
 * checkout.
 */
export function money(amountMinor: number, currency: CurrencyCode): Money {
  if (!Number.isInteger(amountMinor)) {
    throw new MoneyError(`amountMinor must be an integer, got ${amountMinor}`);
  }
  if (amountMinor < 0) {
    throw new MoneyError(`amountMinor must be non-negative, got ${amountMinor}`);
  }
  if (!Number.isSafeInteger(amountMinor)) {
    throw new MoneyError(`amountMinor exceeds the safe integer range: ${amountMinor}`);
  }
  if (!/^[A-Za-z]{3}$/.test(currency)) {
    throw new MoneyError(`currency must be a 3-letter ISO 4217 code, got "${currency}"`);
  }
  const code = currency.toUpperCase();
  if (THREE_DECIMAL_CURRENCIES.has(code) && amountMinor % 10 !== 0) {
    throw new MoneyError(
      `${code} is a three-decimal currency; the amount must be a multiple of 10 ` +
      `(the networks settle it to two decimal places), got ${amountMinor}`,
    );
  }
  return { amountMinor, currency: code };
}

/** Display value. Never feed the result back into `money()`. */
export function toMajorUnits(m: Money): number {
  return m.amountMinor / 10 ** minorUnitExponent(m.currency);
}

/** `1999 USD` -> `"19.99"`. For logs and receipts, not for arithmetic. */
export function formatMajorUnits(m: Money): string {
  return toMajorUnits(m).toFixed(minorUnitExponent(m.currency));
}

export function sameCurrency(a: Money, b: Money): boolean {
  return a.currency === b.currency;
}

export function addMoney(a: Money, b: Money): Money {
  if (!sameCurrency(a, b)) {
    throw new MoneyError(`cannot add ${a.currency} to ${b.currency}`);
  }
  return money(a.amountMinor + b.amountMinor, a.currency);
}

/** Unit price times quantity. `quantity` must be a positive integer. */
export function multiplyMoney(m: Money, quantity: number): Money {
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new MoneyError(`quantity must be a positive integer, got ${quantity}`);
  }
  return money(m.amountMinor * quantity, m.currency);
}

/** Sum a line-item list. An empty list is an error — callers must not create a zero-value checkout by accident. */
export function sumMoney(amounts: readonly Money[]): Money {
  const first = amounts[0];
  if (first === undefined) {
    throw new MoneyError('cannot sum an empty list of amounts');
  }
  return amounts.slice(1).reduce<Money>((acc, next) => addMoney(acc, next), first);
}

/** Highest platform cut we will construct: 99.99%. See `applicationFee`. */
export const MAX_APPLICATION_FEE_BPS = 9_999;

/**
 * Our cut of a charge, in basis points, rounded DOWN.
 *
 * Two properties this guarantees, both of which a provider enforces anyway and
 * would otherwise fail the whole charge over:
 *
 *  - Rounding DOWN, so a fee never exceeds what the provider allows on a small
 *    charge. Costing ourselves a rounding unit beats declining the payment.
 *  - The fee is always strictly LESS than the charge. Stripe rejects a fee equal
 *    to or greater than the amount, which is why the rate is capped just under
 *    100% rather than at it: floor(n * 9999/10000) < n holds for every n >= 1.
 */
export function applicationFee(total: Money, feeBps: number): Money {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_APPLICATION_FEE_BPS) {
    throw new MoneyError(
      `feeBps must be an integer between 0 and ${MAX_APPLICATION_FEE_BPS}, got ${feeBps}`,
    );
  }
  return money(Math.floor((total.amountMinor * feeBps) / 10_000), total.currency);
}
