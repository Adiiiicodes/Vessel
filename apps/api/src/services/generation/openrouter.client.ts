// OpenRouter chat-completions client.
//
// Two callers today:
//   1. generateSummary — post-generation 2-4 sentence summary (existing).
//   2. classifyPromptCost (billing/utils/prompt-classifier.util.ts) — pre-gen
//      cost estimator.
//
// Both go through the generic chatCompletions() primitive which handles the
// fetch, timeout, and error mapping. callers supply their own system prompt,
// model, max_tokens, and temperature.
//
// ─── ROUTE-AWARE (DEEPINFRA_ENABLED) ─────────────────────────────────────────
//
// The name stays `openrouter.client` because every caller, log event and grep
// already uses it; what changes per route is the base URL, the API key, the
// model id, and two request-body fields. All four swaps are identities when
// DEEPINFRA_ENABLED is not 'true', and there is a test asserting the OpenRouter
// body is byte-identical to what shipped — that property is the entire safety
// argument for this toggle, so it is checked rather than asserted in prose.
//
// Cost accounting needs no branch: DeepInfra reports `usage.estimated_cost`,
// OpenRouter reports `usage.cost`, both are the provider's own billed figure,
// and both land as `cost_usd` with `cost_source: 'provider'`.
//
// See `src/services/controller/llm-routing.ts` for the mapping table and the
// reason the two DeepInfra base URLs differ.

import { pino } from 'pino';
import { sideCallProviderPrefs } from '../controller/openrouter-provider-prefs.js';
import {
  DEEPINFRA_PROVIDER_NAME,
  DEEPINFRA_SIDE_CALL_BASE_URL,
  deepinfraApiKey,
  isDeepinfraRoute,
  routeSideCallModel,
} from '../controller/llm-routing.js';

/**
 * The chat-completions endpoint for one call.
 *
 * ROUTE-AWARE, and resolved PER CALL rather than at module load. Two reasons:
 * the env files are loaded into `process.env` during boot (config/load-env.ts)
 * possibly after this module is first imported, and the flag has to be
 * observable by the tests that assert the OpenRouter path is unchanged.
 *
 * On the DeepInfra route the base URL is the `/v1/openai` form — this function
 * appends `/chat/completions` itself. The ENGINE's pinned base URL is the
 * `/v1` form, because `@ai-sdk/deepinfra` appends `/openai` on its own. Both are
 * named constants in llm-routing.ts precisely so they cannot be swapped.
 */
function chatCompletionsUrl(): string {
  const base = isDeepinfraRoute()
    ? DEEPINFRA_SIDE_CALL_BASE_URL
    : (process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1');
  return `${base.replace(/\/$/, '')}/chat/completions`;
}

/**
 * Minimal structured-logger shape. Satisfied by both a pino `logger` and a
 * request-scoped `fastify.log`, so callers can pass their request logger to
 * correlate the usage line with the rest of the request.
 */
export interface UsageLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  /**
   * Optional — real loggers (pino, fastify `request.log`) always have it; kept
   * optional here so a minimal test double satisfying just `info` still type-checks.
   * Used only for warn-level diagnostics (e.g. a degraded conversion brief).
   */
  warn?(obj: Record<string, unknown>, msg: string): void;
}

// Fallback logger for callers that don't pass a request-scoped `log`. Created
// lazily as a bare pino instance so importing this module never pulls in the
// env-validated app config — keeps the client usable (and unit-testable)
// without a full environment. Real request paths pass `log` and use the app
// logger (with its redaction config) directly.
let _fallbackLogger: UsageLogger | undefined;
function fallbackLogger(): UsageLogger {
  if (!_fallbackLogger) {
    _fallbackLogger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
  }
  return _fallbackLogger;
}

const SUMMARY_SYSTEM_PROMPT =
  "You write 2–4 sentence summaries of code-generation results. " +
  "Address the user's original request directly when given. " +
  "Be concrete: name what was built (frameworks, key features, files). " +
  "No greetings, no markdown headers.";

const SUMMARY_MAX_TOKENS = 200;
const SUMMARY_TEMPERATURE = 0.3;

export type SummaryErrorCode =
  | 'timeout'
  | 'unauthorized'
  | 'rate_limited'
  | 'upstream_error'
  | 'network_error'
  | 'bad_response'
  | 'missing_api_key';

export class OpenRouterError extends Error {
  public readonly code: SummaryErrorCode;
  public readonly status: number;

  constructor(code: SummaryErrorCode, status: number, message: string) {
    super(message);
    this.name = 'OpenRouterError';
    this.code = code;
    this.status = status;
  }
}

export interface SummaryRequest {
  /** Original user prompt/feedback. Null when not available (e.g., /plan/resume). */
  userPrompt: string | null;
  /** Pre-truncated payload to summarize. Caller is responsible for size limits. */
  finalEventPayload: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** Sent as `HTTP-Referer` to identify this app on OpenRouter dashboards. */
  appUrl: string;
  /** Optional request-scoped logger so the `openrouter_usage` line carries reqId. */
  log?: UsageLogger | undefined;
}

export interface SummaryResult {
  text: string;
  /** USD cost reported by OpenRouter; null when the field is missing or non-numeric. */
  costUsd: number | null;
  /** Prompt tokens reported by OpenRouter; null when missing. */
  tokensIn: number | null;
  /** Completion tokens reported by OpenRouter; null when missing. */
  tokensOut: number | null;
}

/**
 * One call's measured usage, as handed to {@link ChatCompletionsRequest.onUsage}.
 *
 * `costUsd` is OpenRouter's own figure (these calls opt into usage accounting),
 * not a re-derivation from a rate table — so for these calls it is the
 * authoritative number rather than an estimate. Null when the provider omitted
 * it, which the recorder stores as zero-with-a-row rather than guessing.
 */
export interface RecordedUsage {
  /** The `caller` label this call was made with, or 'unknown'. */
  caller: string;
  /** The model we ASKED FOR. See `servedModel` for what answered. */
  model: string;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  latencyMs: number;
  finishReason: string | null;
  /**
   * PROVIDER TRUTH (migration 059) — what the response says actually happened,
   * as opposed to what we configured. Three separate facts, all null when the
   * response omitted them:
   *
   *   providerGenId — OpenRouter's `id` for this call (`gen-...`). The only key
   *                   that makes `GET /api/v1/generation?id=` possible later, so
   *                   without it a cost cannot be re-checked against the invoice
   *                   at all.
   *   providerName  — the UPSTREAM that served it ('DeepSeek', 'StreamLake').
   *                   Not the gateway; the gateway is always OpenRouter here.
   *   servedModel   — the response's own `model`. Differs from the requested one
   *                   when OpenRouter routes to a fallback.
   */
  providerGenId: string | null;
  providerName: string | null;
  servedModel: string | null;
  /**
   * The GATEWAY this call actually went out through — 'deepinfra' when
   * DEEPINFRA_ENABLED routed it, 'openrouter' otherwise.
   *
   * Distinct from `providerName`, which names the UPSTREAM that served it. Both
   * facts are needed and neither implies the other.
   *
   * Reported because the ledger's `provider` column was a hardcoded
   * `'openrouter'` in SideCallRecorder, so every side call on the DeepInfra
   * route recorded the wrong gateway: run 2d464e3b's image_plan /
   * brief_expander / title_generation / post_gen_summary rows all read
   * `provider='openrouter'` while the requests were going to DeepInfra. The
   * column exists to answer "which gateway billed this", and a constant cannot.
   */
  provider: 'openrouter' | 'deepinfra';
  /**
   * Where `costUsd` came from. `'provider'` ⇒ OpenRouter's billed `usage.cost`,
   * which is authoritative for these calls. `'unknown'` ⇒ the response carried
   * no cost field, so `costUsd` is null and the row will record zero rather than
   * a guessed number.
   */
  costSource: 'provider' | 'unknown';
}

export interface ChatCompletionsRequest {
  systemPrompt: string;
  userPrompt: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  /** Sent as `HTTP-Referer` to identify this app on OpenRouter dashboards. */
  appUrl: string;
  /** Short label of the feature making the call (e.g. 'summary', 'title'). */
  caller?: string | undefined;
  /** Optional request-scoped logger; falls back to a bare pino logger. */
  log?: UsageLogger | undefined;
  /**
   * Called once with this call's measured usage, so it can be written to the
   * `llm_call_events` ledger alongside the engine's own calls.
   *
   * Optional, and a no-op when absent, because this client is used from places
   * that have no generation to attribute spend to. But wherever a generation
   * DOES exist the caller should pass it: without this hook every gate,
   * expander, research, vision and classifier call was invisible to the usage
   * dashboard — recorded as a log line and nowhere else — so a generation's
   * reported cost systematically excluded everything spent before the engine
   * ran, with nothing to indicate the omission.
   *
   * Never throws (the client guards it); a reporting failure must not fail a
   * call that already succeeded.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
  /**
   * Disable model "thinking"/reasoning for this call. For thinking models
   * (e.g. Gemini 2.5 Flash) reasoning tokens count against `max_tokens`, so on
   * a verbose think they starve the actual completion and truncate it. For a
   * pure JSON-extraction call reasoning adds no value, so turn it off to keep
   * the whole budget for the answer.
   */
  disableReasoning?: boolean | undefined;
}

export interface ChatCompletionsResult {
  text: string;
  costUsd: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  /**
   * OpenRouter's `choices[0].finish_reason` — "stop" for a normal completion,
   * "length" when the response was cut off by `max_tokens`. Callers that need
   * the whole JSON object back (e.g. the conversion brief) use this to detect
   * a truncated completion and retry with a larger budget instead of silently
   * discarding a mid-array cutoff as "bad JSON". Optional (not just nullable)
   * so existing call sites constructing a `ChatCompletionsResult` literal
   * (mocks/tests) keep typechecking without it; real responses always set it
   * to a string or `null`.
   */
  finishReason?: string | null;
}

/** OpenRouter multimodal message content part (text or an image data/URL). */
type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

/**
 * System prompt for the image-to-app "vision pre-pass": the codegen model
 * (DeepSeek V4) is text-only, so a vision model transcribes the attached
 * design image(s) into an implementation-ready spec that is spliced into the
 * build prompt. Optimized for faithful reconstruction, not prose.
 */
const DESCRIBE_SYSTEM_PROMPT =
  'You are a senior product designer + front-end engineer. Transcribe the ' +
  "attached UI design image(s) into a precise, implementation-ready spec a " +
  'developer can rebuild pixel-faithfully WITHOUT seeing the image. Cover, in ' +
  'this order: (1) app/screen type and overall layout & structure ' +
  '(header/nav, hero, sections, sidebar, footer; grid/columns); (2) every ' +
  'distinct component and what it contains; (3) exact colors as HEX ' +
  '(background, surfaces, text, accents, borders); (4) typography — relative ' +
  'sizes, weights, and hierarchy; (5) spacing, corner radius, shadows, ' +
  'borders; (6) icons/imagery and their placement; (7) ALL visible text copy, ' +
  'verbatim. Be specific and organized by section with short bullet lines. Do ' +
  'not add commentary, greetings, or markdown headers beyond section labels.';

const DESCRIBE_MAX_TOKENS = 1800;
const DESCRIBE_TEMPERATURE = 0.2;

export interface DescribeImagesRequest {
  /** Images to transcribe, as base64 + MIME (e.g. from downloadAssetBuffer). */
  images: Array<{ base64: string; contentType: string }>;
  /** Optional extra instruction appended to the default text part. */
  instruction?: string | undefined;
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** Sent as `HTTP-Referer` to identify this app on OpenRouter dashboards. */
  appUrl: string;
  /** Optional request-scoped logger; falls back to a bare pino logger. */
  log?: UsageLogger | undefined;
  /**
   * See {@link ChatCompletionsRequest.onUsage}. `describeImages` shares `postChat`
   * with `chatCompletions`, but until this field existed it had no way to carry
   * the hook through — the image-to-app vision pre-pass is likely the single
   * most expensive of the non-engine calls, and it was reporting to nothing but
   * a log line.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

interface ChatCompletionsResponse {
  /**
   * OpenRouter's own id for this generation (`gen-...`). Present on every
   * successful chat-completions response; the lookup key for
   * `GET /api/v1/generation?id=`, i.e. the only way to re-check what a call was
   * actually billed. Recorded into `llm_call_events.provider_gen_id`.
   */
  id?: string;
  /**
   * The UPSTREAM that served the request ('DeepSeek', 'StreamLake', ...).
   * OpenRouter-specific and absent on other OpenAI-compatible bases, hence
   * optional. This is the fact that made an 8x ledger/invoice gap
   * unattributable when it was missing.
   */
  provider?: string;
  /** The model the response says it used — not always the one requested. */
  model?: string;
  choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    /**
     * OpenRouter's authoritative billed dollar cost. Only present when the
     * request opts in via `usage: { include: true }`. Newer responses use
     * `cost`; older/some models use `total_cost`. We read `cost` first.
     */
    cost?: number;
    total_cost?: number;
    /**
     * DeepInfra reports the billed dollar amount here instead of `cost`, on
     * EVERY response, with nothing to opt into. Verified live 2026-08-03:
     * `{"prompt_tokens":921,"completion_tokens":2,"estimated_cost":0.0012025,
     *   "prompt_tokens_details":{"cached_tokens":0}}`.
     * Authoritative for the call — the local rate table is not consulted when
     * this is present.
     */
    estimated_cost?: number;
  };
}

/** Coerce a possibly-missing numeric field into number | null. */
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Coerce a possibly-missing string field into a non-empty string | null. */
function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function composeUserMessage(userPrompt: string | null, payload: string): string {
  if (userPrompt && userPrompt.trim().length > 0) {
    return `User asked: ${userPrompt}\n\nGenerated artifact:\n${payload}`;
  }
  return `Generated artifact:\n${payload}`;
}

interface PostChatOpts {
  apiKey: string;
  model: string;
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  appUrl: string;
  caller: string;
  log?: UsageLogger | undefined;
  /** See ChatCompletionsRequest.onUsage. Shared by the text and vision paths. */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
  disableReasoning?: boolean | undefined;
}

/**
 * Core POST → parse → usage-log for one chat-completions call. Shared by the
 * text `chatCompletions` and the multimodal `describeImages` so both get the
 * identical timeout/error-mapping/cost-accounting behavior; only the `messages`
 * shape differs. Throws OpenRouterError for every failure mode; never anything else.
 */
async function postChat(messages: ChatMessage[], opts: PostChatOpts): Promise<ChatCompletionsResult> {
  const deepinfra = isDeepinfraRoute();

  // ROUTE SWAP — key, model, URL. Every one of these is an identity when the
  // flag is off, so the OpenRouter path below is byte-for-byte what shipped.
  //
  // The key falls back to DEEPINFRA_API_KEY only on the DeepInfra route. It is
  // NOT a general fallback: on the OpenRouter path an empty `opts.apiKey` must
  // keep throwing `missing_api_key`, because several callers gate themselves on
  // that same emptiness and a silent env fallback here would turn a deliberately
  // disabled feature back on.
  const apiKey = opts.apiKey || (deepinfra ? deepinfraApiKey() : '');
  if (!apiKey) {
    throw new OpenRouterError(
      'missing_api_key',
      500,
      deepinfra ? 'DEEPINFRA_API_KEY is not set' : 'OPENROUTER_API_KEY is not set',
    );
  }
  const model = routeSideCallModel(opts.model);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const startedAt = Date.now();
  // OpenRouter gateway concept — omitted entirely on the DeepInfra path, where
  // there is no upstream to pin because DeepInfra IS the upstream.
  const providerPrefs = deepinfra ? undefined : sideCallProviderPrefs(model);

  let response: Response;
  try {
    response = await fetch(chatCompletionsUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': opts.appUrl,
        'X-Title': 'microdolphin-core-services',
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: opts.maxTokens,
        temperature: opts.temperature,
        // Opt into OpenRouter usage accounting so the response carries the
        // authoritative `usage.cost` (credits). Without this the usage block
        // has token counts but no cost, and `cost_usd` would log as 0.
        //
        // OPENROUTER ONLY. DeepInfra returns `usage.estimated_cost` on every
        // response with nothing to opt into, and `usage` is not a field in its
        // request schema — sending it is at best ignored and at worst a 400.
        ...(deepinfra ? {} : { usage: { include: true } }),
        // Pin the upstream for DeepSeek side calls (questions gate, brief
        // expander, domain research, summary, titles). These went out with NO
        // provider preferences at all, so they were eligible for the same
        // expensive re-hosts the engine traffic was landing on — measured
        // 2026-08-03 at up to 27× the first-party cache-read rate. Undefined
        // for every other vendor (Gemini), which keeps those bodies byte-identical
        // to what shipped. See controller/openrouter-provider-prefs.ts.
        ...(providerPrefs ? { provider: providerPrefs } : {}),
        // Turn off reasoning for callers that don't need it, so thinking tokens
        // don't consume the max_tokens budget and truncate the completion.
        ...(opts.disableReasoning ? { reasoning: { enabled: false } } : {}),
      }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if ((err as Error).name === 'AbortError') {
      throw new OpenRouterError('timeout', 504, `OpenRouter request timed out after ${opts.timeoutMs}ms`);
    }
    throw new OpenRouterError('network_error', 503, `OpenRouter network error: ${(err as Error).message}`);
  }
  clearTimeout(timer);

  if (response.status === 401 || response.status === 403) {
    throw new OpenRouterError('unauthorized', 401, `OpenRouter rejected the API key (status ${response.status})`);
  }
  if (response.status === 429) {
    throw new OpenRouterError('rate_limited', 429, 'OpenRouter rate limit exceeded');
  }
  if (response.status >= 500) {
    throw new OpenRouterError('upstream_error', 502, `OpenRouter upstream error (status ${response.status})`);
  }
  if (!response.ok) {
    throw new OpenRouterError('upstream_error', 502, `OpenRouter returned status ${response.status}`);
  }

  let body: ChatCompletionsResponse;
  try {
    body = (await response.json()) as ChatCompletionsResponse;
  } catch (err) {
    throw new OpenRouterError('bad_response', 502, `Failed to parse OpenRouter response: ${(err as Error).message}`);
  }

  const text = body.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new OpenRouterError('bad_response', 502, 'OpenRouter response missing choices[0].message.content');
  }

  const costUsd =
    num(body.usage?.cost) ?? num(body.usage?.total_cost) ?? num(body.usage?.estimated_cost);
  const tokensIn = num(body.usage?.prompt_tokens);
  const tokensOut = num(body.usage?.completion_tokens);
  const finishReasonRaw = body.choices?.[0]?.finish_reason;
  const finishReason = typeof finishReasonRaw === 'string' && finishReasonRaw.length > 0 ? finishReasonRaw : null;

  // PROVIDER TRUTH — what the response says, not what we configured. These
  // three fields were on every response all along and were being thrown away;
  // capturing them is what turns "the ledger and the invoice disagree" from an
  // archaeology exercise into a lookup. See migration 059.
  const providerGenId = str(body.id);
  // `provider` is an OpenRouter GATEWAY field naming the upstream it chose.
  // DeepInfra does not send one because there is no choice to report — it is the
  // upstream. Stamping the constant keeps the column meaning "who actually
  // served this", which is the question the column exists to answer; leaving it
  // null would read as "we didn't look", the exact state migration 059 ended.
  const providerName = deepinfra ? DEEPINFRA_PROVIDER_NAME : str(body.provider);
  const servedModel = str(body.model);

  // One structured usage line per side call. Event name + field schema are
  // shared with the Anton (`openrouter_usage`) and IC services for cross-service
  // grepping, so the NAME stays `openrouter_usage` on both routes — renaming it
  // would silently break every existing grep and dashboard. The `provider` field
  // is what says which gateway answered.
  (opts.log ?? fallbackLogger()).info(
    {
      service: 'core-services',
      provider: deepinfra ? 'deepinfra' : 'openrouter',
      caller: opts.caller,
      // The model that REACHED THE WIRE (routed), not the configured slug.
      model,
      prompt_tokens: tokensIn ?? 0,
      completion_tokens: tokensOut ?? 0,
      total_tokens: num(body.usage?.total_tokens) ?? (tokensIn ?? 0) + (tokensOut ?? 0),
      cost_usd: costUsd ?? 0,
      cost_source: costUsd === null ? 'unknown' : 'provider',
      latency_ms: Date.now() - startedAt,
      // Nulls are logged rather than omitted: an absent field reads as "we
      // didn't look", which is the state this change exists to end.
      provider_gen_id: providerGenId,
      served_by: providerName,
      served_model: servedModel,
    },
    'openrouter_usage',
  );

  // The same measurement, to the ledger. Guarded: this call has already
  // succeeded and the caller is about to use its result, so a reporting hook
  // that throws must not turn a good call into a failed one.
  try {
    opts.onUsage?.({
      caller: opts.caller ?? 'unknown',
      model,
      tokensIn,
      tokensOut,
      costUsd,
      latencyMs: Date.now() - startedAt,
      finishReason,
      providerGenId,
      providerName,
      servedModel,
      // The route that was actually taken, not a constant — see RecordedUsage.
      provider: deepinfra ? 'deepinfra' : 'openrouter',
      costSource: costUsd === null ? 'unknown' : 'provider',
    });
  } catch (err) {
    // `warn` is optional on UsageLogger so a minimal test double satisfying only
    // `info` still typechecks — hence the optional call.
    (opts.log ?? fallbackLogger()).warn?.({ err, caller: opts.caller }, 'openrouter_usage_hook_failed');
  }

  return {
    text: text.trim(),
    costUsd,
    tokensIn,
    tokensOut,
    finishReason,
  };
}

/**
 * Generic (text-only) chat completions call. Throws OpenRouterError for every
 * failure mode mapped to a frontend status code; never throws anything else.
 */
export async function chatCompletions(req: ChatCompletionsRequest): Promise<ChatCompletionsResult> {
  return postChat(
    [
      { role: 'system', content: req.systemPrompt },
      { role: 'user', content: req.userPrompt },
    ],
    {
      apiKey: req.apiKey,
      model: req.model,
      maxTokens: req.maxTokens,
      temperature: req.temperature,
      timeoutMs: req.timeoutMs,
      appUrl: req.appUrl,
      caller: req.caller ?? 'unknown',
      log: req.log,
      onUsage: req.onUsage,
      disableReasoning: req.disableReasoning,
    },
  );
}

/**
 * Vision pre-pass for image-to-app: transcribe the attached design image(s)
 * into an implementation-ready spec using a vision-capable model. The result
 * text is spliced into the codegen prompt so the (text-only) build model can
 * reconstruct the design. Same error/cost handling as chatCompletions.
 */
export async function describeImages(req: DescribeImagesRequest): Promise<ChatCompletionsResult> {
  if (req.images.length === 0) {
    throw new OpenRouterError('bad_response', 400, 'describeImages called with no images');
  }
  const textPart: ContentPart = {
    type: 'text',
    text:
      'Transcribe the attached design' +
      (req.images.length > 1 ? 's' : '') +
      ' into a rebuild spec.' +
      (req.instruction ? ` ${req.instruction}` : ''),
  };
  const imageParts: ContentPart[] = req.images.map((img) => ({
    type: 'image_url',
    image_url: { url: `data:${img.contentType};base64,${img.base64}` },
  }));
  return postChat(
    [
      { role: 'system', content: DESCRIBE_SYSTEM_PROMPT },
      { role: 'user', content: [textPart, ...imageParts] },
    ],
    {
      apiKey: req.apiKey,
      model: req.model,
      maxTokens: DESCRIBE_MAX_TOKENS,
      temperature: DESCRIBE_TEMPERATURE,
      timeoutMs: req.timeoutMs,
      appUrl: req.appUrl,
      caller: 'image_describe',
      log: req.log,
      onUsage: req.onUsage,
    },
  );
}

/**
 * Call OpenRouter and return a short summary. Wrapper over chatCompletions()
 * with summary-specific system prompt, max_tokens, and temperature.
 */
export async function generateSummary(req: SummaryRequest): Promise<SummaryResult> {
  return chatCompletions({
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    userPrompt: composeUserMessage(req.userPrompt, req.finalEventPayload),
    apiKey: req.apiKey,
    model: req.model,
    maxTokens: SUMMARY_MAX_TOKENS,
    temperature: SUMMARY_TEMPERATURE,
    timeoutMs: req.timeoutMs,
    appUrl: req.appUrl,
    caller: 'summary',
    log: req.log,
  });
}
