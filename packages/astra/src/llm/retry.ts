// Retry policy of the old harness (02 section 2.6): unbounded, `retry-after` aware, exponential from 2 s, capped at
// 30 s only when the failed response carried no headers at all.
import type { AssistantError } from '../store/model.js';
import { abortError } from './errors.js';

export const RETRY_INITIAL_DELAY = 2000;
export const RETRY_BACKOFF_FACTOR = 2;
export const RETRY_MAX_DELAY_NO_HEADERS = 30_000;
/** max 32-bit signed int, the largest setTimeout */
export const RETRY_MAX_DELAY = 2_147_483_647;

const cap = (ms: number): number => Math.min(ms, RETRY_MAX_DELAY);

type ApiError = Extract<AssistantError, { name: 'APIError' }>;
const isApi = (error: AssistantError): error is ApiError => error.name === 'APIError';

/** Wait before retry number `attempt` (1 = first retry). */
export function delay(attempt: number, error?: AssistantError): number {
  if (error && isApi(error)) {
    const headers = error.data.responseHeaders;
    if (headers) {
      const retryAfterMs = headers['retry-after-ms'];
      if (retryAfterMs) {
        const parsedMs = Number.parseFloat(retryAfterMs);
        if (!Number.isNaN(parsedMs)) return cap(parsedMs);
      }
      const retryAfter = headers['retry-after'];
      if (retryAfter) {
        const seconds = Number.parseFloat(retryAfter);
        if (!Number.isNaN(seconds)) return cap(Math.ceil(seconds * 1000));
        const parsed = Date.parse(retryAfter) - Date.now();
        if (!Number.isNaN(parsed) && parsed > 0) return cap(Math.ceil(parsed));
      }
      // headers present but no retry-after: exponential and effectively uncapped
      return cap(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1));
    }
  }
  return cap(Math.min(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1), RETRY_MAX_DELAY_NO_HEADERS));
}

function parseJson(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether an error is worth another attempt, and the message to show in `session.status`.
 * ponytail: the former harness's hosted-gateway "free/Go usage limit" upsell branches are dropped (that gateway is gone).
 */
export function retryable(error: AssistantError): { message: string } | undefined {
  if (error.name === 'ContextOverflowError') return undefined;
  if (isApi(error)) {
    const status = error.data.statusCode;
    // 5xx are transient even when the SDK did not mark them retryable
    if (!error.data.isRetryable && !(status !== undefined && status >= 500)) return undefined;
    return { message: error.data.message.includes('Overloaded') ? 'Provider is overloaded' : error.data.message };
  }
  const data = error.data as Record<string, unknown>;
  const msg = typeof data['message'] === 'string' ? data['message'] : undefined;
  if (msg !== undefined) {
    const lower = msg.toLowerCase();
    if (lower.includes('rate increased too quickly') || lower.includes('rate limit') || lower.includes('too many requests')) {
      return { message: msg };
    }
  }
  const json = parseJson(msg);
  if (!json) return undefined;
  const code = typeof json['code'] === 'string' ? json['code'] : '';
  const inner = typeof json['error'] === 'object' && json['error'] !== null ? (json['error'] as Record<string, unknown>) : {};
  if (json['type'] === 'error' && inner['type'] === 'too_many_requests') return { message: 'Too Many Requests' };
  if (code.includes('exhausted') || code.includes('unavailable')) return { message: 'Provider is overloaded' };
  if (json['type'] === 'error' && typeof inner['code'] === 'string' && inner['code'].includes('rate_limit')) return { message: 'Rate Limited' };
  return undefined;
}

export interface RetryDecision {
  /** the payload of `session.status {type:"retry", ...}` */
  status: { type: 'retry'; attempt: number; message: string; next: number };
  delayMs: number;
}

/** Decision for failure number `attempt` (1-based) or undefined when the run must stop with the error. */
export function retryDecision(attempt: number, error: AssistantError, now: number = Date.now()): RetryDecision | undefined {
  const retry = retryable(error);
  if (!retry) return undefined;
  const delayMs = delay(attempt, error);
  return { status: { type: 'retry', attempt, message: retry.message, next: now + delayMs }, delayMs };
}

/**
 * Convenience driver: runs `attemptFn` until it succeeds, a non-retryable error occurs, or `signal` aborts.
 * `onRetry` receives the status payload to publish before each wait.
 */
export async function withRetry<T>(
  attemptFn: (attempt: number) => Promise<T>,
  opts: {
    classify: (error: unknown) => AssistantError;
    onRetry?: (status: RetryDecision['status']) => void | Promise<void>;
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  },
): Promise<T> {
  const sleep = opts.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await attemptFn(attempt);
    } catch (error) {
      // an abort wins over whatever the provider failure was: the stored error must be MessageAbortedError
      if (opts.signal?.aborted) throw abortError();
      const decision = retryDecision(attempt, opts.classify(error));
      if (!decision) throw error;
      await opts.onRetry?.(decision.status);
      await sleep(decision.delayMs, opts.signal);
      if (opts.signal?.aborted) throw abortError();
    }
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      done();
    };
    function done(): void {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
