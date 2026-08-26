// Shared HTTP plumbing for the payment adapters.
//
// Both adapters are hand-written REST clients rather than vendored SDKs, matching
// how this codebase already talks to Razorpay and Dodo in the billing domain.
// That keeps the dependency surface at zero, pins the API version explicitly, and
// means a provider SDK's own breaking change can never take a deploy down.
//
// Nothing here ever logs a request or response body. Both carry live credentials
// and customer PII, and a redaction filter you have to remember to apply is a
// redaction filter that eventually isn't.

import { PaymentError, codeFromHttpStatus } from './errors.js';

export type FetchFn = typeof fetch;

/** A value Stripe's form encoder accepts. */
export type FormValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly FormValue[]
  | { readonly [key: string]: FormValue };

export type FormObject = { readonly [key: string]: FormValue };

/**
 * Encode an object the way Stripe's API expects: nested keys in brackets, arrays
 * indexed positionally.
 *
 *   { a: 1, b: { c: 2 }, d: [{ e: 3 }] }  ->  a=1&b[c]=2&d[0][e]=3
 *
 * `undefined` and `null` are omitted entirely rather than sent as empty strings —
 * Stripe treats an empty string as "unset this field", which is not the same as
 * "don't mention this field" when updating an object.
 */
export function formEncode(obj: FormObject): string {
  const parts: string[] = [];

  const walk = (prefix: string, value: FormValue): void => {
    if (value === undefined || value === null) return;

    if (Array.isArray(value)) {
      // `Array.isArray` widens to `any[]`, so re-narrow through the declared
      // element type rather than letting `any` leak into the recursion.
      const items: readonly FormValue[] = value;
      items.forEach((item, index) => walk(`${prefix}[${index}]`, item));
      return;
    }

    if (typeof value === 'object') {
      for (const [key, inner] of Object.entries(value as Record<string, FormValue>)) {
        walk(`${prefix}[${key}]`, inner);
      }
      return;
    }

    parts.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`);
  };

  for (const [key, value] of Object.entries(obj)) {
    walk(key, value);
  }

  return parts.join('&');
}

export interface ProviderRequest {
  fetch: FetchFn;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  /** Already-serialised body. Omit for GET. */
  body?: string;
  /** Provider name, for error attribution. */
  provider: string;
  /** Network-level timeout. Providers occasionally hang; a checkout must not. */
  timeoutMs?: number;
}

interface ProviderErrorBody {
  error?: { message?: string; code?: string; type?: string; decline_code?: string };
  /** Razorpay nests one level deeper under the same key. */
  message?: string;
  description?: string;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Perform a provider request and parse the JSON response.
 *
 * A non-2xx becomes a PaymentError with a canonical code. The provider's own
 * code is preserved on `providerCode` so operators keep the detail without
 * downstream code having to branch on it.
 */
export async function providerRequest<T>(req: ProviderRequest): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let response: Response;
  try {
    const init: RequestInit = {
      method: req.method,
      headers: req.headers,
      signal: controller.signal,
    };
    if (req.body !== undefined) init.body = req.body;
    response = await req.fetch(req.url, init);
  } catch (cause) {
    // Abort or transport failure. Retryable with the SAME idempotency key: the
    // provider may already have accepted the charge.
    const aborted = cause instanceof Error && cause.name === 'AbortError';
    throw new PaymentError(
      'provider_unavailable',
      aborted
        ? `${req.provider} request timed out after ${req.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`
        : `${req.provider} request failed before a response was received`,
      { provider: req.provider, cause },
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();

  if (!response.ok) {
    let providerCode: string | undefined;
    let message = `${req.provider} returned ${response.status}`;
    try {
      const parsed = JSON.parse(text) as ProviderErrorBody;
      providerCode = parsed.error?.decline_code ?? parsed.error?.code ?? parsed.error?.type;
      const detail = parsed.error?.message ?? parsed.message ?? parsed.description;
      if (detail !== undefined && detail !== '') message = `${req.provider}: ${detail}`;
    } catch {
      // Non-JSON error body (a gateway HTML page, typically). The status is the
      // only signal, and it is enough to classify.
    }
    const opts: { provider: string; httpStatus: number; providerCode?: string } = {
      provider: req.provider,
      httpStatus: response.status,
    };
    if (providerCode !== undefined) opts.providerCode = providerCode;
    throw new PaymentError(mapProviderErrorCode(providerCode, response.status), message, opts);
  }

  if (text === '') return undefined as T;

  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw new PaymentError('unknown', `${req.provider} returned a non-JSON success body`, {
      provider: req.provider,
      httpStatus: response.status,
      cause,
    });
  }
}

/**
 * Provider error code -> canonical code, falling back to the HTTP status.
 *
 * Covers the codes worth distinguishing in product copy; everything else lands
 * on the status-derived classification rather than being guessed at.
 */
function mapProviderErrorCode(
  providerCode: string | undefined,
  status: number,
): PaymentError['code'] {
  switch (providerCode) {
    case 'card_declined':
    case 'BAD_REQUEST_PAYMENT_FAILED':
      return 'card_declined';
    case 'insufficient_funds':
      return 'insufficient_funds';
    case 'expired_card':
      return 'expired_card';
    case 'authentication_required':
      return 'requires_action';
    case 'idempotency_error':
      return 'idempotency_conflict';
    case 'rate_limit_error':
      return 'rate_limited';
    case 'api_error':
      return 'provider_unavailable';
    case 'invalid_request_error':
    case 'BAD_REQUEST_ERROR':
      return 'invalid_request';
    case 'authentication_error':
      return 'authentication_failed';
    case 'amount_too_small':
    case 'amount_too_large':
      return 'amount_out_of_range';
    default:
      return codeFromHttpStatus(status);
  }
}
