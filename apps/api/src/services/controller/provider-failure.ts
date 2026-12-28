// Recognising a turn that died on the MODEL PROVIDER rather than on anything
// the agent or the user did.
//
// WHY IT IS ITS OWN THING. A rejected provider key, an empty provider balance
// and a provider outage all reach the driver the same way every other engine
// failure does: a `session.error` whose text is whatever the provider wrote.
// Recorded as that text, the run row says `User not found.` — OpenRouter's 401
// body — which reads to the person looking at it as something wrong with THEIR
// account, tells support nothing they can match on, and is raw upstream text
// that can carry a key fragment or an internal URL on a different day.
//
// So a provider failure gets a stable machine `code` for whoever branches on
// it, and a fixed PUBLIC sentence for whoever reads it. The provider's own
// words stay in the server log and go nowhere else.

export type ProviderFailureKind = 'authentication' | 'quota' | 'unavailable';

/** What a turn's result carries when the provider is what stopped it. */
export interface ProviderFailure {
  kind: ProviderFailureKind;
  /** Stable, for branching and alert rules. Never reworded. */
  code: 'provider_authentication' | 'provider_quota' | 'provider_unavailable';
  /** Fixed copy. Contains nothing the provider said. */
  message: string;
  /** false ⇒ sending the same turn again cannot work until an operator acts. */
  retryable: boolean;
}

const PUBLIC: Record<ProviderFailureKind, ProviderFailure> = {
  authentication: {
    kind: 'authentication',
    code: 'provider_authentication',
    message:
      'The AI provider rejected the platform’s credentials. This is a configuration problem on our side, not something in your project — retrying will not help until it is fixed.',
    retryable: false,
  },
  quota: {
    kind: 'quota',
    code: 'provider_quota',
    message:
      'The AI provider account behind this workspace is out of credit. This is on our side, not yours — retrying will not help until it is topped up.',
    retryable: false,
  },
  unavailable: {
    kind: 'unavailable',
    code: 'provider_unavailable',
    message: 'The AI provider is temporarily unavailable. Nothing was lost — please try again in a moment.',
    retryable: true,
  },
};

export function providerFailure(kind: ProviderFailureKind): ProviderFailure {
  return { ...PUBLIC[kind] };
}

/** Deep enough for `{error:{cause:{response:{error:{code}}}}}`; bounded so a cyclic or huge payload cannot spin. */
const MAX_DEPTH = 5;

function statusCodes(value: unknown, depth = 0): number[] {
  if (depth > MAX_DEPTH || value == null || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((item) => statusCodes(item, depth + 1));
  return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
    const status = /^(?:status|statuscode|httpstatus|code)$/i.test(key) ? Number(item) : Number.NaN;
    return [
      ...(Number.isInteger(status) && status >= 100 && status <= 599 ? [status] : []),
      ...statusCodes(item, depth + 1),
    ];
  });
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** The harness's names for "the key is missing or was refused" (packages/astra/src/store/model.ts) and the AI SDK's. */
const AUTH_ERROR_NAME = /^(?:ProviderAuthError|(?:AI_)?LoadAPIKeyError)$/;
/**
 * The only OTHER names a provider's failure arrives under: an HTTP error, and
 * the catch-all the harness wraps a thrown string in. Every other name is the
 * harness reporting on ITSELF (`StuckLoopError`, `ContextOverflowError`,
 * `MessageAbortedError`, …) and is never a provider failure, whatever its
 * message happens to contain.
 */
const PROVIDER_ERROR_NAME = /^(?:APIError|AI_APICallError|UnknownError)$/;

// Phrases are matched against the error's own MESSAGE and nothing else, and are
// whole provider sentences rather than words. `session.error` carries every
// way a turn can die, and the text around a non-provider death is the user's
// project: a stuck-loop error names the files being edited, a 400's response
// body echoes the tool schema. Matching `authentication` anywhere in that told
// a person building a login page that our API key had been rejected.
const AUTH_PHRASE =
  /invalid api.?key|incorrect api.?key|missing api.?key|api key not valid|no auth credentials|invalid credentials?|invalid authentication|authentication (?:failed|error|required)|^"?unauthori[sz]ed|^"?user not found/;
const QUOTA_PHRASE =
  /insufficient (?:credit|balance)|credit balance|quota (?:is )?(?:exceeded|exhausted)|billing limit|payment required|account balance/;
// The second alternative is the IN-STREAM failure: an upstream that dies after
// the HTTP 200 sends an error chunk, the SDK keeps only its message string and
// drops the status, and the harness wraps that as `UnknownError` with the
// string JSON-quoted — `"Provider returned error"` is OpenRouter's whole
// report of an upstream 502. Anchored to the start because these are entire
// messages, and "internal server error" in the middle of a sentence is not.
const UNAVAILABLE_PHRASE =
  /provider.*(?:timeout|unavailable|overloaded)|connection (?:reset|refused|timed out)|econnreset|econnrefused|enotfound|fetch failed|service unavailable|^"?(?:provider returned error|internal server error|upstream (?:error|connect)|bad gateway|overloaded)/;

/**
 * Classify an error payload — a `session.error`'s properties, or an assistant
 * message's `error` — as a provider failure, or null for everything else.
 *
 * THE SHAPE IS CHECKED BEFORE ANY WORDS ARE. The driver hands this EVERY
 * non-abort error of a turn, and most are not the provider's. So: the error's
 * name must be one a provider failure arrives under (or absent — an older
 * build sent only the message), status codes are read from the error object,
 * and phrases only from its message.
 *
 * ORDER MATTERS: authentication before quota before unavailable, so a 401 whose
 * body also says "service unavailable" is the configuration problem it is and
 * not a "try again in a moment".
 *
 * 403 IS NOT A SIGNAL. A rejected key is a 401; a 403 is also a moderation
 * refusal of the user's own prompt and the LLM gateway's `no_open_run` /
 * `model_not_allowed`, and calling those "the platform's credentials were
 * rejected" both misinforms the user and pages an operator for nothing. A 403
 * is authentication only if its message says so.
 *
 * `user not found` is OpenRouter's entire 401 body. It is listed because the
 * first live turn that hit a rejected key arrived with that sentence and no
 * status code at all (provider-auth-failure.test.ts has the transcript).
 */
export function classifyProviderFailure(payload: unknown): ProviderFailureKind | null {
  const error = record(record(payload)?.['error']) ?? record(payload);
  if (!error) return null;
  const name = typeof error['name'] === 'string' ? error['name'] : undefined;
  if (name !== undefined && AUTH_ERROR_NAME.test(name)) return 'authentication';
  if (name !== undefined && !PROVIDER_ERROR_NAME.test(name)) return null;

  const raw = record(error['data'])?.['message'] ?? error['message'];
  const message = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const statuses = statusCodes(error);

  if (statuses.includes(401) || AUTH_PHRASE.test(message)) return 'authentication';
  if (statuses.includes(402) || QUOTA_PHRASE.test(message)) return 'quota';
  if (statuses.some((s) => s === 408 || s === 429 || s >= 500) || UNAVAILABLE_PHRASE.test(message)) {
    return 'unavailable';
  }
  return null;
}
