// Phase 3 broker client (21-phase3-design.md decision 3): anything that needs the internet goes through the host.
// `callBroker('websearch', {...})` POSTs JSON to `${ASTRA_BROKER_URL}/<op>` with `Authorization: Bearer ${ASTRA_BROKER_TOKEN}`.
// The host answers `{ok: true, result}` or `{ok: false, error: {code, message}}`; every failure here is a `BrokerError` whose
// message is the text the model sees as the tool error. The token is only ever put in the request header: never in a URL, an
// error message or a log line.
import { ENV_NAMES } from '../config/env.js';
import { getLog } from '../log/logger.js';

export type BrokerErrorCode =
  | 'not_configured'
  | 'unauthorized'
  | 'not_found'
  | 'not_implemented'
  | 'rate_limited'
  | 'bad_request'
  | 'upstream'
  | 'timeout'
  | 'aborted'
  | 'too_large'
  | 'network'
  | 'bad_response';

export class BrokerError extends Error {
  constructor(
    readonly op: string,
    readonly code: BrokerErrorCode,
    detail: string,
    readonly status?: number,
  ) {
    super(`Broker ${op} failed (${code}): ${detail}`);
    this.name = 'BrokerError';
  }
}

export interface BrokerOptions {
  signal?: AbortSignal | undefined;
  /** environment holding ASTRA_BROKER_URL / ASTRA_BROKER_TOKEN; default `process.env` */
  env?: NodeJS.ProcessEnv;
  /** per attempt, default 30 s */
  timeoutMs?: number;
  /** extra attempts after the first for network errors, timeouts, 429 and 502/503/504; default 2 */
  retries?: number;
  /** response body cap in bytes, default 1 MB */
  maxResponseBytes?: number;
  /** first retry delay (doubles; `Retry-After` wins; capped at 5 s); default 250 ms */
  backoffMs?: number;
  /** test seams */
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const BROKER_DEFAULTS = { timeoutMs: 30_000, retries: 2, maxResponseBytes: 1_000_000, backoffMs: 250, maxBackoffMs: 5_000 } as const;
const OP_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const MAX_ERROR_TEXT = 500;

/** True when the container was given a broker (both variables set). Tool providers use it to stay out of the tool list otherwise. */
export function brokerConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[ENV_NAMES.brokerUrl]?.trim() && env[ENV_NAMES.brokerToken]?.trim());
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Reads at most `max` bytes; `undefined` when the body is bigger (the stream is cancelled). */
async function readCapped(response: Response, max: number): Promise<string | undefined> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface Envelope {
  ok?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

const STATUS_CODE: Record<number, BrokerErrorCode> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'unauthorized',
  404: 'not_found',
  429: 'rate_limited',
  501: 'not_implemented',
};

function failure(op: string, status: number, text: string): BrokerError {
  let detail = '';
  try {
    const message = (JSON.parse(text) as Envelope).error?.message;
    if (typeof message === 'string') detail = message.slice(0, MAX_ERROR_TEXT);
  } catch {
    /* not JSON: the HTTP status only; a raw body is never echoed (it could be a proxy page) */
  }
  return new BrokerError(op, STATUS_CODE[status] ?? 'upstream', detail || `HTTP ${status}`, status);
}

type Settings = BrokerOptions & { timeoutMs: number; maxResponseBytes: number };
type Attempt = { result: unknown } | { retry: BrokerError; retryAfterMs?: number };

/** One attempt: the result, or a retryable error; anything final is thrown. Its own timer and the caller's signal share one controller. */
async function attempt(url: string, token: string, op: string, body: string, options: Settings): Promise<Attempt> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await exchange(url, token, op, body, options, controller.signal, () => timedOut);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

async function exchange(url: string, token: string, op: string, body: string, options: Settings, signal: AbortSignal, timedOut: () => boolean): Promise<Attempt> {
  const aborted = (): BrokerError => new BrokerError(op, 'aborted', 'the call was aborted');
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
      body,
      signal,
    });
  } catch {
    if (options.signal?.aborted) throw aborted();
    if (timedOut()) return { retry: new BrokerError(op, 'timeout', `no answer within ${options.timeoutMs} ms`) };
    return { retry: new BrokerError(op, 'network', 'the broker could not be reached') };
  }
  let text: string | undefined;
  try {
    text = await readCapped(response, options.maxResponseBytes);
  } catch {
    if (options.signal?.aborted) throw aborted();
    if (timedOut()) return { retry: new BrokerError(op, 'timeout', `no complete answer within ${options.timeoutMs} ms`) };
    return { retry: new BrokerError(op, 'network', 'the broker connection dropped') };
  }
  if (text === undefined) throw new BrokerError(op, 'too_large', `the answer exceeds ${options.maxResponseBytes} bytes`, response.status);
  if (!response.ok) {
    const error = failure(op, response.status, text);
    if (!RETRY_STATUS.has(response.status)) throw error;
    const seconds = Number(response.headers.get('retry-after'));
    return { retry: error, ...(response.headers.has('retry-after') && Number.isFinite(seconds) && seconds >= 0 ? { retryAfterMs: seconds * 1000 } : {}) };
  }
  let envelope: Envelope;
  try {
    envelope = JSON.parse(text) as Envelope;
  } catch {
    throw new BrokerError(op, 'bad_response', 'the answer is not JSON', response.status);
  }
  if (envelope.ok !== true) throw new BrokerError(op, 'bad_response', 'the answer carries no result', response.status);
  return { result: envelope.result };
}

/** Calls one host op and returns its `result`. Throws `BrokerError` (its message is the model-visible text). One log line per call: op, outcome, ms (never the payload or the token). */
export async function callBroker(op: string, payload: unknown, options: BrokerOptions = {}): Promise<unknown> {
  const started = Date.now();
  try {
    const result = await callBrokerOnce(op, payload, options);
    getLog().info('broker.call', `broker ${op} 200 ${Date.now() - started}ms`, { op, status: 200, ms: Date.now() - started });
    return result;
  } catch (error) {
    const e = error instanceof BrokerError ? error : undefined;
    getLog().warn('broker.call', `broker ${op} ${e?.status ?? e?.code ?? 'error'} ${Date.now() - started}ms ✗ ${e?.code ?? 'error'}`, { op, ...(e?.status === undefined ? {} : { status: e.status }), code: e?.code ?? 'error', ms: Date.now() - started });
    throw error;
  }
}

async function callBrokerOnce(op: string, payload: unknown, options: BrokerOptions = {}): Promise<unknown> {
  if (!OP_PATTERN.test(op)) throw new BrokerError(op, 'bad_request', 'invalid op name');
  const env = options.env ?? process.env;
  const base = env[ENV_NAMES.brokerUrl]?.trim().replace(/\/+$/, '');
  const token = env[ENV_NAMES.brokerToken]?.trim();
  if (!base || !token) throw new BrokerError(op, 'not_configured', 'this sandbox has no broker');
  if (options.signal?.aborted) throw new BrokerError(op, 'aborted', 'the call was aborted');

  const body = JSON.stringify(payload ?? {});
  const url = `${base}/${op}`;
  const retries = Math.max(0, options.retries ?? BROKER_DEFAULTS.retries);
  const settings: Settings = { ...options, timeoutMs: options.timeoutMs ?? BROKER_DEFAULTS.timeoutMs, maxResponseBytes: options.maxResponseBytes ?? BROKER_DEFAULTS.maxResponseBytes };
  const sleep = options.sleep ?? defaultSleep;
  for (let n = 0; ; n++) {
    const outcome = await attempt(url, token, op, body, settings);
    if ('result' in outcome) return outcome.result;
    if (n >= retries) throw outcome.retry;
    await sleep(Math.min(outcome.retryAfterMs ?? (options.backoffMs ?? BROKER_DEFAULTS.backoffMs) * 2 ** n, BROKER_DEFAULTS.maxBackoffMs), options.signal);
    if (options.signal?.aborted) throw new BrokerError(op, 'aborted', 'the call was aborted');
  }
}
