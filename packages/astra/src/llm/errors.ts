// Turning whatever the AI SDK / network throws into the stored `AssistantError` shapes (02 section 2.4, 2.6).
import { STATUS_CODES } from 'node:http';
import { APICallError, LoadAPIKeyError } from 'ai';
import type { AssistantError } from '../store/model.js';

export class HeaderTimeoutError extends Error {
  public override readonly name = 'ProviderHeaderTimeoutError';
  constructor(public readonly ms: number) {
    super(`Provider response headers timed out after ${ms}ms`);
  }
}

export class ResponseStreamError extends Error {
  public override readonly name = 'ProviderResponseStreamError';
}

/** Thrown as the stop signal of an abort so the session layer can tell it from a failure. */
export function abortError(message = 'Aborted'): DOMException {
  return new DOMException(message, 'AbortError');
}

const OVERFLOW_PATTERNS = [
  /prompt is too long/i,
  /input is too long for requested model/i,
  /exceeds the context window/i,
  /input token count.*exceeds the maximum/i,
  /tokens in request more than max tokens allowed/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  /maximum context length is \d+ tokens/i,
  /exceeds the limit of \d+/i,
  /exceeds the available context size/i,
  /greater than the context length/i,
  /context window exceeds limit/i,
  /exceeded model token limit/i,
  /context[_ ]length[_ ]exceeded/i,
  /request entity too large/i,
  /context length is only \d+ tokens/i,
  /input length.*exceeds.*context length/i,
  /prompt too long; exceeded (?:max )?context length/i,
  /too large for model with \d+ maximum context length/i,
  /model_context_window_exceeded/i,
];

export const isContextOverflow = (message: string): boolean =>
  OVERFLOW_PATTERNS.some((pattern) => pattern.test(message)) || /^4(00|13)\s*(status code)?\s*\(no body\)/i.test(message);

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseJson(input: unknown): Rec | undefined {
  if (typeof input === 'string') {
    try {
      const result: unknown = JSON.parse(input);
      return isRec(result) ? result : undefined;
    } catch {
      return undefined;
    }
  }
  return isRec(input) ? input : undefined;
}

/** Human message for a failed HTTP call: status text fallback, `message: provider message`, HTML gateway pages. */
function callMessage(e: APICallError): string {
  const msg = e.message;
  if (msg === '') {
    if (e.responseBody) return e.responseBody.trim();
    if (e.statusCode) {
      const text = STATUS_CODES[e.statusCode];
      if (text) return text;
    }
    return 'Unknown error';
  }
  if (!e.responseBody || (e.statusCode && msg !== STATUS_CODES[e.statusCode])) return msg.trim();
  try {
    const body = JSON.parse(e.responseBody) as Rec;
    const nested = isRec(body['error']) ? body['error']['message'] : undefined;
    const errMsg = body['message'] || body['error'] || nested;
    if (errMsg && typeof errMsg === 'string') return `${msg}: ${errMsg}`.trim();
  } catch {
    // not JSON
  }
  if (/^\s*<!doctype|^\s*<html/i.test(e.responseBody)) {
    if (e.statusCode === 401) {
      return 'Unauthorized: request was blocked by a gateway or proxy. Your authentication token may be missing or expired.';
    }
    if (e.statusCode === 403) {
      return 'Forbidden: request was blocked by a gateway or proxy. You may not have permission to access this resource - check your account and provider settings.';
    }
    return msg.trim();
  }
  return `${msg}: ${e.responseBody}`.trim();
}

type ApiError = Extract<AssistantError, { name: 'APIError' }>;

export function parseAPICallError(input: { providerID: string; error: APICallError }): AssistantError {
  const { error } = input;
  const message = callMessage(error);
  const body = parseJson(error.responseBody);
  const nested = body && isRec(body['error']) ? body['error'] : undefined;
  if (isContextOverflow(message) || error.statusCode === 413 || nested?.['code'] === 'context_length_exceeded') {
    return {
      name: 'ContextOverflowError',
      data: { message, ...(error.responseBody === undefined ? {} : { responseBody: error.responseBody }) },
    };
  }
  // OpenAI sometimes answers 404 for models that exist, so 404 is retried for the openai provider.
  const retryable =
    input.providerID.startsWith('openai') && error.statusCode !== undefined && error.statusCode !== 0
      ? error.statusCode === 404 || error.isRetryable
      : error.isRetryable;
  const data: ApiError['data'] = { message, isRetryable: retryable };
  if (error.statusCode !== undefined) data.statusCode = error.statusCode;
  if (error.responseHeaders !== undefined) data.responseHeaders = error.responseHeaders;
  if (error.responseBody !== undefined) data.responseBody = error.responseBody;
  if (error.url) data.metadata = { url: error.url };
  return { name: 'APIError', data };
}

/** Error payloads that arrive inside a 200 SSE stream (`{type:"error", error:{code}}`). */
export function parseStreamError(input: unknown): AssistantError | undefined {
  const raw = parseJson(input);
  const inner = raw && typeof raw['message'] === 'string' ? (parseJson(raw['message']) ?? raw) : raw;
  if (!inner) return undefined;
  const responseBody = JSON.stringify(inner);
  if (inner['type'] !== 'error') return undefined;
  const err = isRec(inner['error']) ? inner['error'] : {};
  const errMessage = typeof err['message'] === 'string' ? err['message'] : undefined;
  switch (err['code']) {
    case 'context_length_exceeded':
      return { name: 'ContextOverflowError', data: { message: 'Input exceeds context window of this model', responseBody } };
    case 'insufficient_quota':
      return { name: 'APIError', data: { message: 'Quota exceeded. Check your plan and billing details.', isRetryable: false, responseBody } };
    case 'usage_not_included':
      return { name: 'APIError', data: { message: 'To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.', isRetryable: false, responseBody } };
    case 'invalid_prompt':
      return { name: 'APIError', data: { message: errMessage ?? 'Invalid prompt.', isRetryable: false, responseBody } };
    case 'server_is_overloaded':
    case 'server_error':
      return { name: 'APIError', data: { message: errMessage ?? 'Server error.', isRetryable: true, responseBody } };
    default:
      return undefined;
  }
}

/** Node transport failures the old (Bun) harness saw as ECONNRESET / ZlibError: always worth retrying. */
const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'Z_DATA_ERROR', 'ZlibError', 'ERR_STREAM_PREMATURE_CLOSE',
]);

function errorCode(e: unknown): string | undefined {
  if (!isRec(e)) return undefined;
  if (typeof e['code'] === 'string' && TRANSIENT_CODES.has(e['code'])) return e['code'];
  return isRec(e['cause']) ? errorCode(e['cause']) : undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    if (error.message) return error.message;
    if (error.name) return error.name;
  }
  if (isRec(error) && typeof error['message'] === 'string' && error['message']) return error['message'];
  if (isRec(error) && isRec(error['data']) && typeof error['data']['message'] === 'string' && error['data']['message']) {
    return error['data']['message'];
  }
  const text = String(error);
  if (text && text !== '[object Object]') return text;
  try {
    return JSON.stringify(error) ?? 'unknown error';
  } catch {
    return 'unknown error';
  }
}

/** The old `MessageV2.fromError`. `aborted` marks failures caused by our own abort (decompression teardown). */
export function fromError(e: unknown, ctx: { providerID: string; aborted?: boolean }): AssistantError {
  if (e instanceof DOMException && e.name === 'AbortError') return { name: 'MessageAbortedError', data: { message: e.message } };
  if (isRec(e) && e['name'] === 'MessageOutputLengthError') return { name: 'MessageOutputLengthError', data: {} };
  if (LoadAPIKeyError.isInstance(e)) return { name: 'ProviderAuthError', data: { providerID: ctx.providerID, message: e.message } };
  if (e instanceof HeaderTimeoutError) {
    return { name: 'APIError', data: { message: e.message, isRetryable: true, metadata: { code: e.name, timeoutMs: String(e.ms) } } };
  }
  if (e instanceof ResponseStreamError) {
    return { name: 'APIError', data: { message: e.message, isRetryable: true, metadata: { code: e.name } } };
  }
  if (APICallError.isInstance(e)) return parseAPICallError({ providerID: ctx.providerID, error: e });
  const code = errorCode(e);
  if (code) {
    if (ctx.aborted) return { name: 'MessageAbortedError', data: { message: errorMessage(e) } };
    const message =
      code === 'ECONNRESET' ? 'Connection reset by server' : /ZlibError|Z_DATA/.test(code) ? 'Response decompression failed' : errorMessage(e);
    return { name: 'APIError', data: { message, isRetryable: true, metadata: { code, message: errorMessage(e) } } };
  }
  if (e instanceof Error) return { name: 'UnknownError', data: { message: errorMessage(e) } };
  try {
    const parsed = parseStreamError(e);
    if (parsed) return parsed;
  } catch {
    // fall through
  }
  return { name: 'UnknownError', data: { message: JSON.stringify(e) ?? String(e) } };
}
