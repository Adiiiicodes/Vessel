// Canonical payment error taxonomy.
//
// Every adapter maps its provider's error onto one of these codes, and generated
// apps render the canonical code. Nobody downstream parses a provider error
// string, which is what makes adding a provider a non-event for the UI.

export type PaymentErrorCode =
  /** The customer's card/instrument was declined. Terminal for this attempt. */
  | 'card_declined'
  | 'insufficient_funds'
  | 'expired_card'
  /** 3DS / RBI AFA required. Not a failure — the customer must complete a step. */
  | 'requires_action'
  /** The provider rate-limited us. Retryable with backoff. */
  | 'rate_limited'
  /** Provider 5xx / network failure. Retryable with the SAME idempotency key. */
  | 'provider_unavailable'
  /** Same idempotency key, different parameters. Never retry blindly. */
  | 'idempotency_conflict'
  /** Test credentials against a live origin or vice versa. */
  | 'mode_mismatch'
  /** Connected account exists but cannot accept charges yet (KYC outstanding). */
  | 'account_not_ready'
  | 'amount_out_of_range'
  | 'currency_unsupported'
  /** The provider rejected our request shape — a bug on our side. */
  | 'invalid_request'
  | 'authentication_failed'
  /** Capability the provider does not have (e.g. modifying a UPI mandate). */
  | 'unsupported_operation'
  | 'not_found'
  | 'unknown';

/** Codes where retrying the identical request can succeed. */
const RETRYABLE: ReadonlySet<PaymentErrorCode> = new Set<PaymentErrorCode>([
  'rate_limited',
  'provider_unavailable',
]);

export interface PaymentErrorOptions {
  provider?: string;
  /** The provider's own error code, preserved for operators. */
  providerCode?: string;
  httpStatus?: number;
  cause?: unknown;
}

/**
 * A payment failure with a stable machine code.
 *
 * `message` is safe to show a developer but NOT assumed safe for an end
 * customer — the generated app maps `code` to its own copy.
 */
export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  readonly provider: string | undefined;
  readonly providerCode: string | undefined;
  readonly httpStatus: number | undefined;

  constructor(code: PaymentErrorCode, message: string, opts: PaymentErrorOptions = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'PaymentError';
    this.code = code;
    this.provider = opts.provider;
    this.providerCode = opts.providerCode;
    this.httpStatus = opts.httpStatus;
  }

  /**
   * True when retrying the identical request (same idempotency key) may succeed.
   *
   * The ambiguous case this exists for: a network failure AFTER the provider
   * accepted the charge is indistinguishable from one before it. Retrying with
   * the same idempotency key is the only correct response — the provider returns
   * the original result instead of charging twice.
   */
  get retryable(): boolean {
    return RETRYABLE.has(this.code);
  }
}

export class UnsupportedProviderError extends PaymentError {
  constructor(providerId: string) {
    super('unsupported_operation', `No payment adapter is registered for "${providerId}".`, {
      provider: providerId,
    });
    this.name = 'UnsupportedProviderError';
  }
}

/**
 * Map an HTTP status to a canonical code, for provider errors we cannot
 * classify more precisely. Deliberately conservative: an unclassified 4xx is
 * `invalid_request` (our bug) rather than something that looks retryable.
 */
export function codeFromHttpStatus(status: number): PaymentErrorCode {
  if (status === 401 || status === 403) return 'authentication_failed';
  if (status === 404) return 'not_found';
  if (status === 409) return 'idempotency_conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'provider_unavailable';
  return 'invalid_request';
}
