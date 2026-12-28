import { APICallError } from 'ai';
import { describe, expect, it } from 'vitest';
import type { AssistantError } from '../store/model.js';
import { delay, fromError, isContextOverflow, parseStreamError, retryDecision, retryable, withRetry } from './index.js';

type ApiData = Extract<AssistantError, { name: 'APIError' }>['data'];
const api = (data: Partial<ApiData> = {}): AssistantError => ({
  name: 'APIError',
  data: { message: 'boom', isRetryable: true, ...data },
});

describe('retry delay', () => {
  it('doubles from 2 s and caps at 30 s when the error has no response headers', () => {
    expect([1, 2, 3, 4, 5, 6, 10].map((n) => delay(n))).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(delay(9, api())).toBe(30000);
  });

  it('is exponential and uncapped when headers exist without retry-after', () => {
    expect(delay(5, api({ responseHeaders: { 'content-type': 'x' } }))).toBe(32000);
    expect(delay(40, api({ responseHeaders: { a: 'b' } }))).toBe(2_147_483_647);
  });

  it('prefers retry-after-ms, then retry-after seconds, then an HTTP date', () => {
    expect(delay(3, api({ responseHeaders: { 'retry-after-ms': '1500', 'retry-after': '9' } }))).toBe(1500);
    expect(delay(3, api({ responseHeaders: { 'retry-after': '7.2' } }))).toBe(7200);
    const at = new Date(Date.now() + 61_000).toUTCString();
    const ms = delay(1, api({ responseHeaders: { 'retry-after': at } }));
    expect(ms).toBeGreaterThan(55_000);
    expect(ms).toBeLessThanOrEqual(61_000);
  });
});

describe('retry classification', () => {
  it('retries retryable API errors and any 5xx, never overflow or plain 4xx', () => {
    expect(retryable(api())).toEqual({ message: 'boom' });
    expect(retryable(api({ isRetryable: false, statusCode: 503 }))).toEqual({ message: 'boom' });
    expect(retryable(api({ isRetryable: false, statusCode: 400 }))).toBeUndefined();
    expect(retryable({ name: 'ContextOverflowError', data: { message: 'x' } })).toBeUndefined();
    expect(retryable(api({ message: 'Overloaded, try later' }))).toEqual({ message: 'Provider is overloaded' });
  });

  it('retries rate-limit text and JSON error codes carried in unknown errors', () => {
    const unknown = (message: string): AssistantError => ({ name: 'UnknownError', data: { message } });
    expect(retryable(unknown('Rate limit hit'))).toBeDefined();
    expect(retryable(unknown(JSON.stringify({ type: 'error', error: { type: 'too_many_requests' } })))).toEqual({ message: 'Too Many Requests' });
    expect(retryable(unknown(JSON.stringify({ code: 'resource_exhausted' })))).toEqual({ message: 'Provider is overloaded' });
    expect(retryable(unknown(JSON.stringify({ type: 'error', error: { code: 'rate_limit_exceeded' } })))).toEqual({ message: 'Rate Limited' });
    expect(retryable(unknown('weird'))).toBeUndefined();
    expect(retryable({ name: 'ProviderAuthError', data: { providerID: 'x', message: 'bad key' } })).toBeUndefined();
  });

  it('produces the session.status retry payload', () => {
    const decision = retryDecision(2, api(), 1000)!;
    expect(decision.status).toEqual({ type: 'retry', attempt: 2, message: 'boom', next: 5000 });
    expect(retryDecision(1, api({ isRetryable: false }))).toBeUndefined();
  });
});

describe('error mapping', () => {
  const call = (init: Partial<ConstructorParameters<typeof APICallError>[0]>): APICallError =>
    new APICallError({ message: 'Bad', url: 'https://x/y', requestBodyValues: {}, ...init });
  const retryableFlag = (e: AssistantError): boolean => (e as { data: { isRetryable: boolean } }).data.isRetryable;

  it('maps API errors with status, headers and url metadata', () => {
    const e = fromError(
      call({ message: 'Service Unavailable', statusCode: 503, isRetryable: true, responseHeaders: { 'retry-after': '3' }, responseBody: '' }),
      { providerID: 'deepseek' },
    );
    expect(e).toEqual({
      name: 'APIError',
      data: { message: 'Service Unavailable', isRetryable: true, statusCode: 503, responseHeaders: { 'retry-after': '3' }, responseBody: '', metadata: { url: 'https://x/y' } },
    });
  });

  it('recognises context overflow by message, status 413 and error code', () => {
    expect(isContextOverflow("This model's maximum context length is 131072 tokens")).toBe(true);
    expect(isContextOverflow('400 status code (no body)')).toBe(true);
    expect(isContextOverflow('fine')).toBe(false);
    expect(fromError(call({ statusCode: 413 }), { providerID: 'x' }).name).toBe('ContextOverflowError');
    const coded = call({ statusCode: 400, message: 'Bad Request', responseBody: JSON.stringify({ error: { code: 'context_length_exceeded', message: 'm' } }) });
    expect(fromError(coded, { providerID: 'x' }).name).toBe('ContextOverflowError');
    expect(fromError(new Error('prompt is too long: 300000 tokens'), { providerID: 'x' }).name).toBe('UnknownError');
  });

  it('retries openai 404s but not other providers', () => {
    const e = call({ statusCode: 404, isRetryable: false, message: 'Not Found' });
    expect(retryableFlag(fromError(e, { providerID: 'openai' }))).toBe(true);
    expect(retryableFlag(fromError(e, { providerID: 'deepseek' }))).toBe(false);
  });

  it('maps aborts, network resets and in-stream error payloads', () => {
    expect(fromError(new DOMException('Aborted', 'AbortError'), { providerID: 'x' })).toEqual({ name: 'MessageAbortedError', data: { message: 'Aborted' } });
    const reset = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    expect(fromError(reset, { providerID: 'x' })).toMatchObject({ name: 'APIError', data: { message: 'Connection reset by server', isRetryable: true } });
    expect(parseStreamError({ type: 'error', error: { code: 'server_error', message: 'oops' } })).toMatchObject({ name: 'APIError', data: { isRetryable: true, message: 'oops' } });
    expect(parseStreamError({ type: 'error', error: { code: 'context_length_exceeded' } })?.name).toBe('ContextOverflowError');
    expect(parseStreamError({ type: 'nope' })).toBeUndefined();
    expect(fromError({ type: 'error', error: { code: 'insufficient_quota' } }, { providerID: 'openai' })).toMatchObject({ name: 'APIError', data: { isRetryable: false } });
  });
});

describe('withRetry', () => {
  it('retries until success, publishing status and sleeping the computed delay', async () => {
    const statuses: unknown[] = [];
    const sleeps: number[] = [];
    let calls = 0;
    const result = await withRetry(
      (attempt) => {
        calls++;
        return attempt < 3 ? Promise.reject(new Error(`fail ${attempt}`)) : Promise.resolve('ok');
      },
      {
        classify: () => api(),
        onRetry: (s) => void statuses.push({ ...s, next: 0 }),
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(sleeps).toEqual([2000, 4000]);
    expect(statuses).toEqual([
      { type: 'retry', attempt: 1, message: 'boom', next: 0 },
      { type: 'retry', attempt: 2, message: 'boom', next: 0 },
    ]);
  });

  it('stops on a non-retryable error and on abort', async () => {
    await expect(withRetry(() => Promise.reject(new Error('x')), { classify: () => api({ isRetryable: false }), sleep: () => Promise.resolve() })).rejects.toThrow('x');
    const ctl = new AbortController();
    ctl.abort();
    await expect(withRetry(() => Promise.reject(new Error('y')), { classify: () => api(), signal: ctl.signal, sleep: () => Promise.resolve() })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('turns an abort during the backoff sleep into an AbortError, not the stale provider error', async () => {
    const ctl = new AbortController();
    const waiting = withRetry(() => Promise.reject(new Error('provider down')), { classify: () => api(), signal: ctl.signal, onRetry: () => queueMicrotask(() => ctl.abort()) });
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  });
});
