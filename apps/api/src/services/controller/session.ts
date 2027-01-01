// session.ts — the Astra engine driver. Replaces the Anton/Dax branches of
// runEngineOverHttp (engine-http.client.ts). Drives ONE generation turn against
// the agent harness (packages/astra) over HTTP and returns a structured result.
//
// Flow:
//   1. ping /config → distinguish "unreachable" (connectFailed) from engine error.
//   2. create a fresh session, OR resume `resumeSessionId` (a refinement, or the
//      next turn of a chat thread — T097).
//   3. subscribe GET /event CONCURRENTLY → map each event into BOTH the browser
//      SSE vocabulary (event-map) and the stream contract (stream-map), and feed
//      step-finish tokens to the spend watchdog.
//   4. send POST /session/:id/prompt_async — it answers 204 in milliseconds and
//      runs the turn on the server's own scope. `session.idle` for this session
//      on the event stream is the terminal.
//   5. on spend/no-progress/wall-clock breach OR client abort → cooperatively
//      abort the session (the pipeline SIGKILLs the container on a grace timer
//      if the cooperative abort doesn't take).
//   6. read the turn's receipt back off GET /session/:id/message — the prose,
//      and the fallback meter.
//
// WHY ASYNC (T097). The blocking POST returned the finished assistant message,
// which made it the primary terminal and made the whole turn one HTTP call. It
// also meant the caller had to be the waiter: a route driving a turn could not
// answer its own client until the agent had finished, so there was no way to
// hand back `202 {runId}` and let the work continue, and no way for a second
// turn on the same thread to queue behind the first. A chat thread is many
// turns against one live session, and "many" needs the send and the wait to be
// separable.
//
// WHAT MOVED, AND WHAT DID NOT. Every guardrail in this file is unchanged and
// still armed: the spend cap, the wind-down ratio, the wall clock, the tool
// ceiling, the no-progress and no-write arms, the permission net, the
// truncation continuation loop, child-session adoption and the local price
// table. They were already driven by the event stream rather than by the
// blocking call — the watchdog has never once looked at the HTTP response — so
// removing the block removed a waiter, not a guarantee. The two things the
// response body carried, the assistant's prose and the message-level token
// fallback, are fetched explicitly at step 6.
//
// A run whose stream ended with NO TERMINAL is classified `failed`, and that
// matters more here than it did before: on the blocking path a 200 was itself
// proof the turn ran, and on this one an accepted prompt proves only that
// opencode took it. A failure after the 204 is published as `session.error` and
// the status code has already said 204, so inferring success from the accept
// would bill dead runs as wins.

import type { AstraRunSpec, AstraRunResult, AstraEvent, AstraTokens, AstraOutcome, AstraCallEvent } from './types.js';
import { emptyTokens } from './types.js';
import { OpencodeClient } from './opencode-client.js';
import {
  mapAstraEvent,
  flattenForLog,
  extractErrorMessage,
  isAbortMessage,
} from './event-map.js';
import { mapAgentEventToStream, STREAM_COST_UPDATE, STREAM_ENGINE, STREAM_STATUS } from './stream-map.js';
import { emptyVerification, foldVerificationEvent, isVerificationEvent, verificationStatus, verifyStartedStatus } from './verification.js';
import { contextTokensFromCalls } from './context-size.js';
import { renderRequestAnchor } from './request-anchor.js';
import { classifyProviderFailure, providerFailure, type ProviderFailureKind } from './provider-failure.js';
import { TurnLiveness, isVerifyLivenessEvent, VERIFY_STARTED } from './turn-liveness.js';
import { SpendWatchdog, priceTokens, rateFor, DEFAULT_PERMISSION_ASK_MS } from './spend-watchdog.js';
import {
  parsePermissionAsk,
  parsePermissionReply,
  parsePermissionReplyDecision,
  describePermissionAsk,
  decidePermissionAsk,
  type PermissionAsk,
  type PermissionReply,
  rejectionFeedback,
} from './permission-responder.js';
import {
  parseQuestionAsk,
  parseQuestionResolved,
  parseQuestionAnswers,
  isQuestionRejection,
  type QuestionAsk,
} from './question-responder.js';
import { modelForAgent } from './opencode-config.js';
import { routeEngineModelRef } from './llm-routing.js';

/** Split an opencode model ref (`openrouter/deepseek/deepseek-v4-pro`) into its
 *  provider segment and the remaining model id. */
function splitModelRef(ref: string): { provider: string | null; model: string } {
  const slash = ref.indexOf('/');
  if (slash <= 0) return { provider: null, model: ref };
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

/** Read a finish-reason string off a step-finish part, if opencode carries one. */
function finishReasonFromPart(part: Record<string, unknown>): string | null {
  const v = part['finishReason'] ?? part['reason'] ?? part['stopReason'];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Model ref used for pricing when the spec doesn't override it. */
const DEFAULT_MODEL = process.env['VESSEL_AGENT_MODEL'] ?? 'openrouter/deepseek/deepseek-v4-pro';

/**
 * Model the `plan` agent runs, mirroring what `buildOpencodeConfig` writes into
 * the harness config as `agent.plan.model`. Absent ⇒ the plan agent runs the
 * build model, so the fallback has to be DEFAULT_MODEL, not a literal.
 */
const PLANNER_MODEL = process.env['VESSEL_AGENT_PLANNER_MODEL'] ?? DEFAULT_MODEL;

/**
 * Which model a turn ACTUALLY runs, from the agent it is addressed to.
 *
 * Every call in a turn used to be labelled AND priced as DEFAULT_MODEL, whatever
 * agent answered it. On 2026-08-03 `.env.production` had
 * VESSEL_AGENT_PLANNER_MODEL=openrouter/anthropic/claude-sonnet-4 while VESSEL_AGENT_MODEL was
 * DeepSeek: OpenRouter billed those plan turns as Sonnet, and `llm_call_events`
 * recorded every one of them as deepseek-v4-pro. Seven days of ledger contained
 * ZERO Sonnet rows despite astra_plan stages running throughout, so the
 * discrepancy was invisible in-product and only showed up as an OpenRouter
 * balance the ledger could not explain. The cost figure was wrong in the same
 * direction — a Sonnet turn priced at DeepSeek rates under-reports spend, which
 * also makes the VESSEL_AGENT_MAX_SPEND_USD cap meaningless for plan turns.
 *
 * > [!note] This stamps the CONFIGURED model, not the one the provider says it
 * > served. It is therefore right whenever the config is right, and it cannot
 * > catch a subagent (child session) running a third model, since those
 * > step-finish events are metered into this same turn. Recording the
 * > provider-reported model + generation id per call, off the response, is the
 * > queued follow-up that closes it properly.
 *
 * The mapping itself lives in `opencode-config.ts` — the same function that
 * writes `agent.<name>.model` into the harness config. Two copies of this rule is
 * how the config ends up deciding what runs while the ledger decides what we
 * believe ran, with nothing to notice the disagreement.
 */
function turnModelFor(agent: string | undefined): string {
  // ROUTED, then attributed. `routeEngineModelRef` is an identity on the
  // OpenRouter path, so nothing about that route changes here.
  //
  // On the DeepInfra path it is what stops the meter lying. VESSEL_AGENT_MODEL keeps
  // its `openrouter/deepseek/deepseek-v4-pro` spelling in .env.production (the
  // engine config translates it), so WITHOUT this mapping the watchdog would
  // look that ref up in the price table, find OpenRouter's $0.435/M input, and
  // meter a run that DeepInfra is charging $1.305/M for — a 3x under-count on
  // the number the spend cap enforces, and a ledger that names a gateway the
  // traffic never touched. That is the same shape of bug as the Sonnet plan
  // turns priced at DeepSeek rates, and it is invisible for exactly as long.
  return routeEngineModelRef(
    modelForAgent(agent, { model: DEFAULT_MODEL, plannerModel: PLANNER_MODEL }),
  );
}

/**
 * Fallback cap, used only when the caller does not pass `maxSpendUsd`.
 *
 * KEPT IN STEP WITH `env.ts` DELIBERATELY. This constant is a second,
 * independent source of the same number — it reads `process.env` directly rather
 * than the parsed config — so when the schema default in `src/config/env.ts`
 * moved from 0.75 to 2.50 and this did not, a run that reached the watchdog
 * without an explicit cap would have been metered against a budget less than a
 * third of the one the rest of the system believed in. If you change one, change
 * both.
 */
const DEFAULT_MAX_SPEND_USD = Number(process.env['VESSEL_AGENT_MAX_SPEND_USD'] ?? '2.50');

/** Fallback wind-down fraction; mirrors `VESSEL_AGENT_SPEND_WINDDOWN_RATIO` in env.ts. */
const DEFAULT_SPEND_WINDDOWN_RATIO = Number(process.env['VESSEL_AGENT_SPEND_WINDDOWN_RATIO'] ?? '0.8');
const DEFAULT_NO_PROGRESS_MS = Number(process.env['VESSEL_AGENT_NO_PROGRESS_TIMEOUT_MS'] ?? '180000');
const DEFAULT_MAX_WALLCLOCK_MS = Number(process.env['VESSEL_AGENT_MAX_WALLCLOCK_MS'] ?? '1800000');
const DEFAULT_TOOL_EXECUTION_MS = Number(process.env['VESSEL_AGENT_TOOL_EXECUTION_TIMEOUT_MS'] ?? '900000');
/** How long an UNANSWERED permission ask may wedge a turn — see spend-watchdog. */
const DEFAULT_PERMISSION_ASK_TIMEOUT_MS = Number(
  process.env['VESSEL_AGENT_PERMISSION_ASK_TIMEOUT_MS'] ?? String(DEFAULT_PERMISSION_ASK_MS),
);
/**
 * The same fuse, on a HUMAN timescale, for a turn whose asks reach a person.
 *
 * Ten minutes rather than one. The headless number is sized for "the reply
 * never landed", which is a bug and should be caught in seconds; this one is
 * sized for someone reading a diff, switching tabs, and coming back. It is
 * still a fuse and not an absence of one — a turn holds a container, an open
 * run row and a live agent session, and "the user closed the laptop" has to end
 * it eventually or the workspace is held until the janitor notices.
 */
const DEFAULT_USER_PERMISSION_ASK_TIMEOUT_MS = Number(
  process.env['VESSEL_AGENT_USER_PERMISSION_ASK_TIMEOUT_MS'] ?? '600000',
);

// What counts as the turn being alive — tool transitions, new text, the verify
// gate, and which tools count as a WRITE — lives in `turn-liveness.ts`.

/**
 * Consecutive provider failures (engine retries of a failing model call) that
 * end a turn, and how long the streak must have lasted.
 *
 * THREE OVER TWO MINUTES, the earlier production values. The count alone is
 * wrong in both directions: the engine's backoff starts at about two seconds,
 * so three failures can be a five-second network blip it is about to ride out —
 * and without any bound a provider outage holds the turn (and the person
 * watching it) until the half-hour wall clock. Two minutes is past any blip and
 * well inside a user's patience. Constants rather than env because nothing has
 * needed to tune them; `AstraRunSpec` carries a per-turn override.
 */
const DEFAULT_MAX_CONSECUTIVE_PROVIDER_FAILURES = 3;
const DEFAULT_PROVIDER_FAILURE_WINDOW_MS = 120_000;

/** Grace after the terminal idle, to flush the trailing step-finish. */
const TRAILING_FLUSH_MS = 750;

/**
 * How many messages to read back as a turn's receipt.
 *
 * `GET /session/:id/message?limit=N` returns the N most recent messages,
 * newest first (`MessageV2.page` orders by `time_created DESC`). One turn
 * writes at most `1 + MAX_TRUNCATION_CONTINUATIONS` assistant messages and the
 * same number of user messages, so eight covers the worst case with room to
 * spare — and the limit matters, because omitting it returns the WHOLE
 * conversation, which on a chat thread twenty turns deep is the one payload
 * this call must never move.
 */
const RECEIPT_MESSAGE_LIMIT = 8;

/**
 * How many times a turn cut off by the output cap is told to carry on.
 *
 * WHY THIS EXISTS. `MODEL_MAX_OUTPUT` (opencode-config.ts) caps every response at
 * 8192 tokens, and a tool call is ATOMIC — its arguments are one JSON blob in one
 * response, so a `write`/`edit` of a file bigger than the cap can never be
 * emitted, no matter how the harness streams. When it overruns, opencode records
 * the call with `input: {}`, `raw: ""`, `error: "Tool execution aborted"` and the
 * turn ends: HTTP 200, session idle, every terminal signal saying "done".
 *
 * That is how generation feb1c2c2 shipped. The model said "Now let me create the
 * main feedback board page. I'll edit the existing page.tsx:", spent all 8192
 * tokens inside that one `edit`, and stopped — leaving the template's own demo
 * page (a landing page for a fictitious product) as the delivered app while the
 * run reported success. 4 of 28 generations in the 5 days to 2026-08-03 ended a
 * build turn on `finish_reason: length`.
 *
 * TWO, not more. A continuation is cheap relative to a wasted generation, but it
 * is still a full turn against a large context. Two covers the real case — one
 * oversized file, occasionally two — and a model that is still overrunning after
 * that is not going to converge by being asked a third time; it needs the repair
 * loop, which gets a finding instead. The spend watchdog spans the whole turn, so
 * continuations are bounded by the budget as well as by this count.
 */
const MAX_TRUNCATION_CONTINUATIONS = Number(
  process.env['VESSEL_AGENT_MAX_TRUNCATION_CONTINUATIONS'] ?? '2',
);

/**
 * What a turn cut off by the output cap is told next.
 *
 * Three jobs, in order of how often they matter: state plainly that the aborted
 * tool call did NOT happen (the model's own transcript shows it announcing the
 * edit, so left to itself it assumes the edit landed and moves on); tell it to
 * split large writes so the continuation does not truncate the same way; and
 * forbid the two expensive recoveries — starting over, and re-reading the tree.
 *
 * A FOURTH job is prepended at send time, not stated here: `renderRequestAnchor`
 * restates what the user asked above this text. A truncation is exactly when
 * the harness auto-compacts, and "carry on" handed to a model holding only a
 * lossy summary is how a build drifts off its own request — see
 * `request-anchor.ts`.
 */
const TRUNCATION_CONTINUE_PROMPT =
  'Your previous response hit the output limit and was cut off part-way through. ' +
  'The tool call it ended on NEVER RAN — whatever that call was going to write or ' +
  'edit is NOT on disk. Nothing else about the workspace changed.\n\n' +
  'Carry on from exactly where you stopped: re-issue the tool call that was cut ' +
  'off, then continue with the rest of your plan.\n\n' +
  'Keep each individual write SMALL enough to fit in one response. If a file is ' +
  'large, build it up with several sequential edits instead of one big write — a ' +
  'second overrun costs the same work twice. Do not start over, do not re-read ' +
  'files you have already read, and do not summarise what you were doing.';

/** Cap on the retained assistant text — a plan is prose, not a transcript. */
const MAX_ASSISTANT_TEXT_CHARS = 60_000;

/**
 * How many message roles one turn remembers. A turn is a handful of messages;
 * a long build with subagents is a few hundred. The cap only exists so a
 * runaway turn cannot grow the map without bound, and evicting the OLDEST is
 * safe because the gate it feeds fails closed — a forgotten message's text is
 * withheld, never mis-attributed.
 */
const MAX_TRACKED_MESSAGE_ROLES = 2_000;

/**
 * The assistant's final prose, lifted out of the blocking prompt's response body.
 *
 * Needed because a turn's ANSWER can be the point of the turn: the planning turn
 * (sandbox/plan-phase.ts) produces no files at all — its whole output is text —
 * and until now this body was read for its status code and thrown away.
 *
 * Deliberately tolerant. opencode's response shape has moved between versions
 * (`{parts}`, `{info, parts}`, a bare array), and REASONING parts must be
 * excluded: they are the model thinking aloud, not its answer, and splicing them
 * into a plan makes the plan unparseable. Anything unrecognised yields '' —
 * never a throw, because a turn that did real work must not fail on the shape of
 * its own receipt.
 */
/**
 * Concatenate the prose of a turn that was continued after a truncation, so
 * `result.text` is everything the turn said rather than only its last part.
 *
 * Still bounded by MAX_ASSISTANT_TEXT_CHARS — a continued turn must not be able
 * to grow the retained text past the cap the single-shot path respects.
 */
function joinTurnText(previous: string, next: string): string {
  if (!next) return previous;
  if (!previous) return next.slice(0, MAX_ASSISTANT_TEXT_CHARS);
  return `${previous}\n${next}`.slice(0, MAX_ASSISTANT_TEXT_CHARS);
}

function assistantText(raw: unknown): string {
  const parts = ((): unknown[] => {
    if (Array.isArray(raw)) return raw;
    if (!raw || typeof raw !== 'object') return [];
    const o = raw as Record<string, unknown>;
    if (Array.isArray(o['parts'])) return o['parts'];
    const info = o['info'];
    if (info && typeof info === 'object' && Array.isArray((info as Record<string, unknown>)['parts'])) {
      return (info as Record<string, unknown>)['parts'] as unknown[];
    }
    return [];
  })();

  const out: string[] = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    const part = p as Record<string, unknown>;
    if (part['type'] !== 'text') continue;
    const t = part['text'];
    if (typeof t === 'string' && t.length > 0) out.push(t);
  }
  const text = out.join('\n').trim();
  return text.length > MAX_ASSISTANT_TEXT_CHARS ? text.slice(0, MAX_ASSISTANT_TEXT_CHARS) : text;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Pull a normalized token struct out of a `step-finish` part — or out of the
 * finished assistant MESSAGE, which opencode stamps with the same `tokens`
 * shape (see the assistant message schema: `tokens.{input,output,reasoning,
 * cache.{read,write}}` plus `cost`). One parser, two sources, on purpose: the
 * fallback below is only trustworthy because it reads the identical struct.
 */
function tokensFromStepPart(part: Record<string, unknown>): AstraTokens | null {
  const raw = part['tokens'];
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const cache = (t['cache'] ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    input: num(t['input']),
    output: num(t['output']),
    reasoning: num(t['reasoning']),
    cache: { read: num(cache['read']), write: num(cache['write']) },
  };
}

export interface RunAstraDeps {
  /** Injectable client factory for tests. */
  makeClient?: (baseUrl: string, directory: string) => OpencodeClient;
}

/**
 * A turn that ACCEPTED the prompt, went idle, and has nothing to show for it
 * but the error that stopped it.
 *
 * THE DEFECT THIS CLOSES. A chat turn on a fresh workspace was recorded
 * `succeeded / completed` and billed a credit while the container's agent had
 * failed on its very first model call: the provider answered
 * `AI_APICallError: User not found.`, the agent published `session.error` and
 * went idle, and `sawTerminal` — which on the `prompt_async` path is the ONLY
 * proof of success — was true. The reason was captured in `errorMessage` and
 * read by nothing that decided the outcome, so the `runs` row said the turn
 * worked, `RunChargeService` saw a billable status, and the user paid the
 * 1-credit floor for a turn that produced no bytes.
 *
 * THE TEST IS DELIBERATELY NARROW, because an error is not by itself a failed
 * turn: an agent that hits a rate limit, retries and then answers has published
 * a `session.error` on a turn that genuinely succeeded, and failing that turn
 * would be the same defect pointing the other way. A turn is failed here only
 * when it errored AND METERED NOTHING — no tokens on any counter, no spend.
 *
 * WHAT IS NOT PART OF THE TEST, AND WHY: `result.text`. The obvious extra
 * clause is "and it said nothing", and it was written that way first and did
 * not work. The live turn this exists for came back with `text` set to the
 * RENDERED PROMPT — the `listMessages` fallback read an assistant message whose
 * only content was the instruction block the turn was sent, and the run stored
 * that as the assistant's reply:
 *
 *   role: assistant
 *   content: "You are answering a question about the project at /app. This turn
 *             is READ-ONLY … Reply with exactly the word OK and do nothing else."
 *
 * So "it said something" was TRUE for a turn that never reached a model. That
 * echo is its own defect and is not fixed here. What it settles is that `text`
 * cannot be the evidence: the METER can. Every completed model call publishes a
 * `step-finish` with token counts, and the message fallback recovers them from
 * the assistant message when the stream misses them — so a turn with an answer
 * and a turn with zero on every token counter are not the same turn, whatever
 * prose is hanging off it.
 *
 * THE ONE CASE THIS CALLS WRONG, named rather than hidden: a turn that really
 * did answer, on a deployment where BOTH meters produced nothing (the
 * `astra_turn_completed_unmetered` warning), that ALSO reported a
 * `session.error`. It is marked failed. That is the safe direction — a turn
 * nobody can account for is not one to bill — and the warning it needs is
 * already loud.
 */
export function turnFailedWithNothingToShow(
  r: Pick<AstraRunResult, 'errorMessage' | 'tokens' | 'spentUsd'>,
): boolean {
  if (!r.errorMessage) return false;
  if (r.spentUsd > 0) return false;
  const t = r.tokens;
  return t.input + t.output + t.reasoning + t.cache.read + t.cache.write === 0;
}

/**
 * Drive one Astra generation turn. Never throws on an engine-reported failure —
 * failures come back as `outcome: 'failed'` (mirrors the runEngineOverHttp contract).
 */
export async function runAstraOverHttp(spec: AstraRunSpec, deps: RunAstraDeps = {}): Promise<AstraRunResult> {
  const baseUrl = `http://${spec.host}:${spec.port}`;
  const client = deps.makeClient ? deps.makeClient(baseUrl, spec.directory) : new OpencodeClient({ baseUrl, directory: spec.directory, workspaceId: spec.projectId });
  const log = spec.log;

  const result: AstraRunResult = {
    platform: spec.platform,
    outcome: 'failed',
    sessionId: spec.resumeSessionId ?? null,
    cancelled: false,
    connectFailed: false,
    timedOut: false,
    spendCapped: false,
    spendWinddown: false,
    text: '',
    tokens: emptyTokens(),
    spentUsd: 0,
    calls: [],
    sawTerminal: false,
    resumedSession: false,
    resumeUnavailable: false,
    truncated: false,
    continuations: 0,
    permissionDenials: [],
    permissionUnanswered: false,
    promptMessageId: null,
    errorMessage: null,
    verification: emptyVerification(),
    contextTokens: 0,
  };

  // ── The permission net ────────────────────────────────────────────────────
  //
  // Every ask this turn is still waiting on, by request id. It exists for two
  // reasons: the watchdog needs to know the turn is BLOCKED rather than busy
  // (a blocked tool call is reported as `running` and would otherwise buy the
  // 15-minute tool ceiling), and a breach needs to be able to say WHY — an
  // `astra_permission_ask_unanswered` line is the difference between diagnosing
  // this in a minute and diagnosing it the way 70db5940 was diagnosed, by
  // reading twelve minutes of missing logs.
  const pendingAsks = new Map<string, PermissionAsk>();
  /**
   * WHO IS ANSWERING THIS TURN'S ASKS.
   *
   * `auto` is the default and every pre-existing call site gets it, so the
   * generation pipeline behaves exactly as it was verified to. `user` is opted
   * into by a thread turn from the IDE, where an ask becomes a
   * `permission_asked` frame and the answer arrives on
   * `POST /runs/:id/permissions/:permissionId`.
   */
  const permissionMode = spec.permissionMode ?? 'auto';
  const questionMode = spec.questionMode ?? 'auto';
  const askTimeoutMs =
    spec.permissionAskMs ??
    (permissionMode === 'user'
      ? DEFAULT_USER_PERMISSION_ASK_TIMEOUT_MS
      : DEFAULT_PERMISSION_ASK_TIMEOUT_MS);
  /** Asks THIS driver answered, so `permission_resolved` can say `host`. */
  const hostAnsweredAsks = new Set<string>();
  /**
   * Asks a `permission_resolved` has already gone out for.
   *
   * Two things can trigger it — our own successful reply, and opencode's
   * `permission.replied` event — and on the auto path both happen for the same
   * ask. One frame per ask, whichever arrives first.
   */
  const resolvedAsks = new Set<string>();
  const resolvedQuestions = new Set<string>();
  /** A deadline a client can render, recomputed per ask from the live fuse. */
  const askDeadline = (): string => new Date(Date.now() + askTimeoutMs).toISOString();
  /**
   * Clarifying questions this turn is blocked on, by request id.
   *
   * Deliberately a SECOND map rather than sharing `pendingAsks`: a permission
   * ask and a question are answered on different routes and read differently in
   * a log, and the one thing they share — that the turn is BLOCKED rather than
   * busy — is expressed by both registering with the same watchdog fuse.
   */
  const pendingQuestions = new Map<string, QuestionAsk>();
  /**
   * Every question this turn has already declined, kept for the whole turn.
   *
   * `pendingQuestions` alone is not enough to answer once. opencode re-emits an
   * ask, and the rejection that clears the pending entry can land BETWEEN two
   * re-emissions — at which point the second one looks new and gets declined
   * again. Harmless in itself (the reject route is idempotent) and wrong in the
   * log, which is where somebody diagnosing a wedged turn will be looking.
   */
  const declinedQuestions = new Set<string>();

  // ── The turn's prose, off the stream ──────────────────────────────────────
  //
  // MEASURED on T097's first live turns: `GET /session/:id/message?limit=N`
  // came back without usable text parts, so `result.text` was empty for three
  // turns that had each said something — and the assistant's message never
  // reached the thread, because there was nothing to write. The turn's own
  // words are RIGHT HERE on the event stream (they are what the `log` frames
  // carry), so taking them from a second HTTP call was a dependency that bought
  // nothing and could fail on its own.
  //
  // Text parts are re-emitted as they stream, each carrying the whole part so
  // far, so the LAST value for a part id wins. Keyed by part id and reset per
  // assistant message: a continued turn's earlier halves are joined by
  // `joinTurnText` at the end of each prompt, not accumulated here, so a
  // re-emission cannot double a paragraph.
  const textParts = new Map<string, string>();
  let textMessageId: string | null = null;
  /**
   * Who wrote each message, learned from `message.updated`.
   *
   * A `text` part names only its `messageID`, and the turn's FIRST text part
   * is the user message — the whole rendered prompt: preamble, recap, context
   * blocks. Without the role that part was relayed to the panel as a `log`
   * frame in the agent's voice, and when the agent then said nothing (a turn
   * that died on its first model call) it was what `result.text` held, so the
   * thread stored the instruction block as the assistant's reply.
   *
   * FAIL CLOSED: text is the agent's only when its message is KNOWN to be an
   * assistant message. Unknown is treated as "the prompt, until proven
   * otherwise" — a missed sentence is recoverable from the receipt at step 6b,
   * a leaked system prompt is not.
   */
  const messageRoles = new Map<string, string>();
  /**
   * The driven session and its descendants, for the one thing that must not
   * take the subscription's scoping on trust: the verification tally. An
   * event with no `sessionID` is delivered to every driver on the server, and
   * another turn's failed build folded into this one's result is a false
   * verdict on the user's work.
   */
  const turnSessions = new Set<string>();
  const captureTurnText = (): void => {
    if (textParts.size === 0) return;
    const said = [...textParts.values()].join('\n').trim();
    textParts.clear();
    textMessageId = null;
    if (said) result.text = joinTurnText(result.text, said);
  };
  /** Reply calls in flight, awaited at teardown so none is abandoned. */
  const replyCalls: Promise<void>[] = [];

  // Per-call ledger: one entry per step-finish, priced with the SAME rate the
  // watchdog uses (so the call costs sum to result.spentUsd). Persisted to
  // llm_call_events by the pipeline for the Tokens tab.
  //
  // Resolved from the AGENT this turn is addressed to — a plan turn runs the
  // planner model, and labelling/pricing it as the build model is what hid a
  // week of Sonnet spend. See modelForAgent.
  const turnModel = turnModelFor(spec.agent);
  const { rate } = rateFor(turnModel);
  const { provider: modelProvider, model: modelId } = splitModelRef(turnModel);
  const calls: AstraCallEvent[] = [];

  // 1. Reachability probe → connectFailed lets the caller decide on a fallback.
  const reachable = await client.ping(spec.abortSignal);
  if (!reachable) {
    result.connectFailed = true;
    log?.warn?.({ host: spec.host, port: spec.port }, 'agent: opencode unreachable (connectFailed)');
    return result;
  }

  // 2. Create or resume the session.
  //
  // A resume is VERIFIED before it is used. `resumeSessionId` is only resumable
  // while the opencode process that owns it still holds it open; after a
  // stop/dehydrate/hydrate cycle the process is looking at a stale DB handle and
  // the id is invisible to it. Prompting a dead id 404s and the turn does no work
  // at all — silently. So probe first, and fall back to a fresh session when the
  // answer is anything other than "live". The caller reads `resumedSession` to
  // decide whether the prompt needs a workspace primer.
  let sessionId: string;
  try {
    if (spec.resumeSessionId && (await client.sessionExists(spec.resumeSessionId, spec.abortSignal))) {
      sessionId = spec.resumeSessionId;
      result.resumedSession = true;
      log?.info?.({ sessionId }, 'agent: resuming live opencode session');
    } else {
      if (spec.resumeSessionId) {
        log?.info?.(
          { requested: spec.resumeSessionId },
          'agent: requested session is not live in this opencode process — opening a fresh one',
        );
        // The caller's prompt assumes a warm session. Substituting a blank one
        // would run an instruction not to explore against no context at all, so
        // hand the decision back instead — nothing has been sent and nothing
        // spent.
        if (spec.requireResume) {
          result.resumeUnavailable = true;
          return result;
        }
      }
      const session = await client.createSession(spec.abortSignal);
      sessionId = session.id;
    }
  } catch (err) {
    log?.error?.({ err }, 'agent: session create failed');
    result.connectFailed = true;
    return result;
  }
  result.sessionId = sessionId;
  turnSessions.add(sessionId);
  spec.onSessionId?.(sessionId);

  // ── The turn terminal ─────────────────────────────────────────────────────
  //
  // With no blocking call to await, the turn's END is an event, so the driver
  // needs something to wait ON. This is that: a one-shot deferred, re-armed
  // before each prompt of the turn (a truncation continuation is a second
  // prompt and needs a second wait).
  //
  // `sawActivitySincePrompt` is the guard in front of it, and it is not
  // defensive programming — it is a real ordering. `session.idle` is a LEVEL,
  // not an edge: opencode publishes it whenever the status map settles, so the
  // idle belonging to the PREVIOUS turn can be delivered milliseconds after
  // this turn's prompt was accepted, and a driver that took the first idle it
  // saw would end a turn that had not started. Requiring one own-session event
  // that is not itself an idle closes that window without a timer, and the one
  // case it cannot close — opencode never starting the turn at all — is a
  // stall, which is exactly what the no-progress arm is for.
  let settleTurn: () => void = () => {};
  let sawActivitySincePrompt = false;
  /** Did THIS prompt reach a terminal? Reset per prompt; `sawTerminal` is per turn. */
  let idleThisPrompt = false;
  const armTurn = (): Promise<void> =>
    new Promise<void>((resolve) => {
      settleTurn = () => {
        settleTurn = () => {};
        resolve();
      };
    });
  const markIdle = (): void => {
    if (!sawActivitySincePrompt) return;
    idleThisPrompt = true;
    result.sawTerminal = true;
    settleTurn();
  };

  // 3. Abort plumbing: client cancel + watchdog breach both abort the run.
  const runAbort = new AbortController(); // aborts the turn
  const sseAbort = new AbortController(); // ends the SSE stream
  let clientCancelled = false;
  /**
   * The last `session.error` this turn reported that was not an abort.
   *
   * On the blocking path a failure came back as a non-200 and the caller could
   * see it. `prompt_async` has already answered 204 by then, so this event is
   * the ONLY place the reason exists — without capturing it, a turn that died
   * on a provider auth error and one that died on a context overflow are the
   * same silent `failed`.
   */
  let lastErrorMessage: string | null = null;

  // Every way this turn can be stopped ends up aborting `runAbort` — a client
  // cancel through `onClientAbort`, a watchdog breach through `onBreach` — so
  // one listener releases the wait for all of them, and neither of those two
  // has to know a wait exists.
  runAbort.signal.addEventListener('abort', () => settleTurn(), { once: true });

  /**
   * ASKING THE ENGINE TO STOP IS NOT THE ENGINE HAVING STOPPED.
   *
   * `runAbort` only releases THIS driver's wait. The session is stopped by a
   * separate HTTP call that can be refused, time out, or land on an engine too
   * wedged to honour it — and a turn reported `cancelled` while its session is
   * still running is one that keeps writing files under whatever the caller
   * does next (an undo, a second turn in the same worktree). So the abort is
   * sent ONCE, its answer is kept, and "stopped" means the engine accepted it
   * AND the session then read idle. Awaited at teardown; see
   * `abortUnconfirmed`.
   */
  let sessionAbort: Promise<boolean> | undefined;
  const requestSessionAbort = (): void => {
    sessionAbort ??= client
      .abort(sessionId)
      .then(async (accepted) => accepted !== false && (await client.isIdle(sessionId)))
      .catch(() => false);
  };

  const onClientAbort = (): void => {
    clientCancelled = true;
    runAbort.abort();
    requestSessionAbort();
  };
  if (spec.abortSignal) {
    if (spec.abortSignal.aborted) onClientAbort();
    else spec.abortSignal.addEventListener('abort', onClientAbort, { once: true });
  }

  const watchdog = new SpendWatchdog({
    model: turnModel,
    maxSpendUsd: spec.maxSpendUsd ?? DEFAULT_MAX_SPEND_USD,
    noProgressMs: spec.noProgressMs ?? DEFAULT_NO_PROGRESS_MS,
    maxWallclockMs: spec.maxWallclockMs ?? DEFAULT_MAX_WALLCLOCK_MS,
    toolExecutionMs: spec.toolExecutionMs ?? DEFAULT_TOOL_EXECUTION_MS,
    permissionAskMs: askTimeoutMs,
    // Unclamp the fuse only when somebody can actually answer it. See the note
    // on the clamp in spend-watchdog.ts: three minutes is a stall budget, not a
    // human one, and a person reading a diff before approving it loses that race.
    permissionAskAnswerable: permissionMode === 'user' || questionMode === 'user',
    // No DEFAULT_ fallback on purpose: this arm is OFF unless the caller asked
    // for it. A plan or audit turn writes nothing by design, and a default-on
    // write-progress cap would reap those instantly.
    noWriteProgressMs: spec.noWriteProgressMs ?? 0,
    maxConsecutiveProviderFailures:
      spec.maxConsecutiveProviderFailures ?? DEFAULT_MAX_CONSECUTIVE_PROVIDER_FAILURES,
    providerFailureWindowMs: spec.providerFailureWindowMs ?? DEFAULT_PROVIDER_FAILURE_WINDOW_MS,
    winddownRatio: spec.spendWinddownRatio ?? DEFAULT_SPEND_WINDDOWN_RATIO,
    onWinddown: (detail) => {
      // Advisory only — the turn in flight is NOT interrupted. Landing the
      // current turn cleanly is the whole point; what changes is that the caller
      // stops starting new work once this turn returns.
      log?.warn?.(
        { spentUsd: detail.spentUsd, maxSpendUsd: detail.maxSpendUsd },
        'agent: spend wind-down — finish what exists, start nothing new',
      );
      result.spendWinddown = true;
    },
    onBreach: (reason, detail) => {
      // Name the real cause when there is one. A breach with asks still pending
      // is not a slow model — it is a permission reply that never landed, and
      // that is a different bug with a different fix.
      if (pendingAsks.size > 0) {
        log?.error?.(
          {
            sessionId,
            asks: [...pendingAsks.entries()].map(([id, a]) => ({
              id,
              action: a.action,
              resources: a.resources.slice(0, 5),
            })),
            spentUsd: detail.spentUsd,
          },
          'astra_permission_ask_unanswered',
        );
        spec.onChunk?.('[engine] a permission request went unanswered — ending the turn\n');
      }
      log?.warn?.({ reason, spentUsd: detail.spentUsd }, 'agent: spend-watchdog breach → abort');
      if (reason === 'spend_cap') result.spendCapped = true;
      else result.timedOut = true;
      if (reason === 'permission_unanswered') {
        // Kept ALONGSIDE `timedOut` rather than instead of it. Every existing
        // reader of this result switches on `timedOut` and must keep working;
        // this is the extra bit that lets the one caller who cares record
        // `unanswered_permission` instead of a generic timeout.
        result.permissionUnanswered = true;
        // Close every dialog that is still open on a client's screen. Without
        // this the run ends and the modal stays up forever, waiting for an
        // answer to a turn that is already over.
        for (const [id] of pendingAsks) emitPermissionResolved(id, 'timeout');
        for (const [id] of pendingQuestions) emitQuestionResolved(id, 'timeout');
      }
      if (reason === 'provider_failures') {
        // On `timedOut` with every other liveness breach, which is the bucket
        // that is NOT billed: a turn that died because the provider stopped
        // answering must not charge for the retries. The code says which.
        result.providerFailure = providerFailure('unavailable');
        spec.onChunk?.('[engine] the AI provider kept failing — ending the turn\n');
      }
      // Cooperative abort first; the pipeline SIGKILLs on a grace timer.
      requestSessionAbort();
      runAbort.abort();
    },
  });
  const liveness = new TurnLiveness(watchdog);

  // ── Provider failures ─────────────────────────────────────────────────────
  //
  // See provider-failure.ts for what is recognised and why the provider's own
  // text never leaves the server.
  /** Highest retry attempt counted, so a re-published status is not a second failure. */
  let lastProviderRetryAttempt = 0;
  /** The provider's last word this turn was a failure (cleared by a metered call). */
  let unrecoveredProviderError: ProviderFailureKind | null = null;
  /**
   * `countable` is false for a second report of the same failure (the assistant
   * message's `error` beside the `session.error` that announced it), so one
   * failed call is one step toward the streak, not two.
   */
  const onProviderError = (payload: unknown, countable: boolean): void => {
    const kind = classifyProviderFailure(payload);
    if (!kind) return;
    unrecoveredProviderError = kind;
    if (kind === 'unavailable') {
      // Transient: the engine retries these itself, and a turn that then
      // answers has succeeded. Only a STREAK ends it (the watchdog's arm).
      if (countable) watchdog.providerFailed();
      return;
    }
    if (result.providerFailure) return;
    // A REJECTED KEY OR AN EMPTY BALANCE: END THE TURN NOW. No retry, by the
    // engine or by the user, can change the answer, and every second spent
    // waiting for the session to wind itself down is a second the person is
    // shown a spinner for a turn that is already over.
    result.providerFailure = providerFailure(kind);
    // ERROR, with the code as the event name an alert rule can match: both
    // kinds are OUR account's problem and only an operator can fix them.
    log?.error?.(
      { sessionId, kind, event: result.providerFailure.code },
      'astra_provider_failure_terminal',
    );
    spec.onChunk?.(`[engine] ${result.providerFailure.message}\n`);
    requestSessionAbort();
    runAbort.abort();
  };
  if (watchdog.isModelPricingUnknown) {
    log?.warn?.({ model: turnModel }, 'agent: unknown model pricing — spend metered fail-closed (overestimated)');
  }

  // 4. Event handler: map → forward, meter tokens, watch for the terminal.
  //
  // The client subscription now also delivers CHILD (subagent) session events so
  // their tokens are metered against this run — see OpencodeClient.subscribeEvents.
  // Terminal detection must therefore ignore anything that isn't OUR session: a
  // subagent finishing its task goes idle long before the parent turn is done.
  /**
   * Answer one permission ask. Registers the block with the watchdog FIRST, so
   * the turn is already being timed before the reply is attempted — if the reply
   * never lands (a route that does not exist, a harness that changed shape), the
   * ask stays registered and the watchdog reaps the turn with a loud line rather
   * than the run hanging until something outside deletes the container.
   */
  /**
   * Announce one ask to whoever is watching, and unblock the run's own timers
   * when it is settled. Emitted at most once per ask, from whichever of the two
   * triggers arrives first.
   */
  const emitPermissionResolved = (
    id: string,
    decision: 'allowed' | 'denied' | 'timeout',
    reply?: PermissionReply,
  ): void => {
    if (resolvedAsks.has(id)) return;
    resolvedAsks.add(id);
    spec.onStream?.('permission_resolved', {
      permissionId: id,
      decision,
      decidedBy: hostAnsweredAsks.has(id) ? 'host' : 'user',
      ...(reply ? { reply } : {}),
    });
  };

  const emitQuestionResolved = (
    id: string,
    source: 'user' | 'timeout' | 'host' | 'declined',
    answers: { questionId: string; optionIds: string[] }[] = [],
  ): void => {
    if (resolvedQuestions.has(id)) return;
    resolvedQuestions.add(id);
    spec.onStream?.('question_resolved', { questionSetId: id, source, answers });
  };

  /**
   * SHOW the ask and wait. The `user` path.
   *
   * Nothing is sent to opencode here, and that is the whole difference: the
   * tool call stays parked on its Deferred until a person answers on
   * `POST /runs/:id/permissions/:permissionId`, which replies to the agent
   * directly. This side only registers the block — so the watchdog knows the
   * turn is BLOCKED rather than busy, which matters because a blocked tool call
   * is reported as `running` and would otherwise buy the 15-minute tool ceiling
   * — and puts the ask on the stream.
   */
  const surfacePermissionAsk = (ask: PermissionAsk): void => {
    if (pendingAsks.has(ask.id)) return; // opencode re-emits; show once
    pendingAsks.set(ask.id, ask);
    watchdog.permissionBlocked(ask.id);
    const detail = describePermissionAsk(ask);
    log?.info?.(
      { sessionId, askId: ask.id, action: ask.action, resources: ask.resources.slice(0, 5) },
      'astra_permission_ask_user',
    );
    spec.onStream?.('permission_asked', {
      permissionId: ask.id,
      action: ask.action,
      resources: ask.resources,
      deadlineAt: askDeadline(),
      ...(ask.callId ? { callId: ask.callId } : {}),
      ...detail,
      ...(ask.always ? { always: ask.always } : {}),
    });
    spec.onChunk?.(`[engine] waiting for you: ${detail.summary}\n`);
  };

  const answerPermissionAsk = (ask: ReturnType<typeof parsePermissionAsk>): void => {
    if (!ask) return;
    if (permissionMode === 'user') {
      surfacePermissionAsk(ask);
      return;
    }
    if (pendingAsks.has(ask.id)) return; // opencode re-emits; answer once
    pendingAsks.set(ask.id, ask);
    watchdog.permissionBlocked(ask.id);
    hostAnsweredAsks.add(ask.id);

    const reply = decidePermissionAsk(ask);
    log?.warn?.(
      { sessionId, askId: ask.id, action: ask.action, resources: ask.resources.slice(0, 5), reply },
      'astra_permission_ask',
    );

    replyCalls.push(
      (async (): Promise<void> => {
        const ok = await client.replyPermission(
          ask.id,
          reply,
          reply === 'reject' ? rejectionFeedback(ask) : undefined,
        );
        if (!ok) {
          // Leave it pending on purpose: an unanswered ask MUST stay visible to
          // the watchdog. Clearing it here would restore the exact silence this
          // whole change exists to remove.
          log?.error?.(
            { sessionId, askId: ask.id, action: ask.action, reply },
            'astra_permission_reply_failed',
          );
          return;
        }
        pendingAsks.delete(ask.id);
        watchdog.permissionUnblocked(ask.id);
        emitPermissionResolved(ask.id, reply === 'reject' ? 'denied' : 'allowed', reply);
        if (reply === 'reject') {
          result.permissionDenials.push({ action: ask.action, resources: ask.resources });
          spec.onChunk?.(
            `[engine] refused permission request: ${ask.action} ${ask.resources.join(', ')}\n`,
          );
        }
      })().catch((err: unknown) => {
        log?.error?.({ err, sessionId, askId: ask.id }, 'astra_permission_reply_failed');
      }),
    );
  };

  /**
   * Decline one question, and keep the turn moving.
   *
   * Registered with the watchdog FIRST, exactly as a permission ask is: if the
   * rejection never lands, the question stays registered and the ask fuse reaps
   * the turn with a loud line — rather than the turn inheriting the
   * fifteen-minute tool ceiling, which is the state this whole function exists
   * to remove.
   */
  /**
   * SHOW the question and wait. The `user` path, and the reason T099 exists.
   *
   * T097 declined every question and said in its own log why that was a
   * placeholder: choosing an option on the user's behalf is a decision this
   * layer has no basis for, so until a thread turn had somewhere to show one,
   * declining was the honest behaviour. It has somewhere now.
   *
   * The frame carries the agent's options with the recommended one MARKED, not
   * pre-selected — `question-responder.ts` reads opencode's "put it first and
   * append (Recommended)" convention, because its schema has no flag for it —
   * and nothing here picks it. A default that answers itself is the behaviour
   * this replaces.
   */
  const surfaceQuestion = (ask: QuestionAsk): void => {
    if (pendingQuestions.has(ask.id)) return; // opencode re-emits; show once
    pendingQuestions.set(ask.id, ask);
    watchdog.permissionBlocked(ask.id);
    log?.info?.(
      { sessionId, questionId: ask.id, headers: ask.headers.slice(0, 5) },
      'astra_question_asked_user',
    );
    spec.onStream?.('question_asked', {
      questionSetId: ask.id,
      phase: 'agent_turn',
      deadlineAt: askDeadline(),
      questions: ask.questions.map((q) => ({
        id: q.id,
        text: q.text,
        ...(q.header ? { header: q.header } : {}),
        // `id` IS the label — opencode's options have no ids and its reply route
        // takes the selected labels back, so the route can forward what the
        // client echoes without holding a translation table. See the contract.
        options: q.options.map((o) => ({
          id: o.label,
          label: o.label,
          ...(o.description ? { description: o.description } : {}),
          ...(o.recommended ? { recommended: true } : {}),
        })),
        multiSelect: q.multiSelect,
        allowCustom: q.allowCustom,
      })),
    });
    spec.onChunk?.(`[engine] waiting for you: ${ask.headers[0] ?? 'a question'}\n`);
  };

  const declineQuestion = (ask: ReturnType<typeof parseQuestionAsk>): void => {
    if (!ask) return;
    if (declinedQuestions.has(ask.id)) return; // opencode re-emits; answer once
    declinedQuestions.add(ask.id);
    pendingQuestions.set(ask.id, ask);
    watchdog.permissionBlocked(ask.id);
    log?.warn?.(
      { sessionId, questionId: ask.id, headers: ask.headers.slice(0, 5) },
      'astra_question_declined',
    );
    replyCalls.push(
      (async (): Promise<void> => {
        const ok = await client.rejectQuestion(ask.id);
        if (!ok) {
          // Left pending on purpose — an unanswerable question MUST stay
          // visible to the watchdog.
          log?.error?.({ sessionId, questionId: ask.id }, 'astra_question_reject_failed');
          return;
        }
        pendingQuestions.delete(ask.id);
        watchdog.permissionUnblocked(ask.id);
        emitQuestionResolved(ask.id, 'declined');
        spec.onChunk?.('[engine] declined a clarifying question — nobody is watching this turn\n');
      })().catch((err: unknown) => {
        log?.error?.({ err, sessionId, questionId: ask.id }, 'astra_question_reject_failed');
      }),
    );
  };

  const handleEvent = (ev: AstraEvent): void => {
    // NOT `watchdog.progress()` here. An event arriving is not the turn being
    // alive — a retry loop, a replay and another session's chatter all deliver
    // events. What counts is decided in `turn-liveness.ts`, below.
    // ACTIVITY, ABOVE EVERYTHING ELSE that can return early.
    //
    // Any event this subscription delivers is already scoped to the session we
    // are driving or a descendant of it (see OpencodeClient.subscribeEvents),
    // so an event that is not itself an idle is proof that the prompt we just
    // sent has been picked up. That is the whole test `markIdle` needs.
    //
    // It has to be here rather than beside the terminal detection below,
    // because a permission ask returns before reaching that block — and a turn
    // whose first frames are an ask would then have no recorded activity, so
    // the idle that follows the ask being answered would be discarded as
    // stale and the turn would wait until the no-progress arm reaped it.
    if (ev.type !== 'session.idle') {
      const st = (ev.properties['status'] ?? {}) as Record<string, unknown>;
      if (!(ev.type === 'session.status' && st['type'] === 'idle')) {
        sawActivitySincePrompt = true;
      }
    }
    // Permission asks are answered before anything else looks at the event: the
    // turn is stopped dead until one is, and every millisecond here is a
    // millisecond of the generation's wall-clock budget.
    const ask = parsePermissionAsk(ev);
    if (ask) {
      answerPermissionAsk(ask);
      return;
    }
    // A reply WE DID NOT SEND still unblocks us — and on the `user` path that is
    // the normal case, not the exception: the route answers opencode directly
    // and this event is how the driver finds out. It is also the only place the
    // DECISION exists for such a reply, which is why the frame is emitted here
    // rather than by whoever sent it.
    const repliedId = parsePermissionReply(ev);
    if (repliedId) {
      const reply = parsePermissionReplyDecision(ev);
      pendingAsks.delete(repliedId);
      watchdog.permissionUnblocked(repliedId);
      emitPermissionResolved(
        repliedId,
        reply === 'reject' ? 'denied' : 'allowed',
        reply ?? undefined,
      );
      return;
    }
    // The agent's `question` tool, answered on the same principle and for the
    // same measured reason — see question-responder.ts.
    const question = parseQuestionAsk(ev);
    if (question) {
      if (questionMode === 'user') surfaceQuestion(question);
      else declineQuestion(question);
      return;
    }
    const resolvedQuestion = parseQuestionResolved(ev);
    if (resolvedQuestion) {
      pendingQuestions.delete(resolvedQuestion);
      watchdog.permissionUnblocked(resolvedQuestion);
      emitQuestionResolved(
        resolvedQuestion,
        isQuestionRejection(ev) ? 'declined' : 'user',
        parseQuestionAnswers(ev),
      );
      return;
    }
    // A part names its session too, and that is the only place a part event
    // built without the envelope field (an older payload) carries it.
    const evPart = ev.properties['part'];
    const evSid =
      ev.properties['sessionID'] ??
      (evPart && typeof evPart === 'object'
        ? (evPart as Record<string, unknown>)['sessionID']
        : undefined);
    const isOwnSession = typeof evSid !== 'string' || evSid === sessionId;
    const evInfo = (ev.properties['info'] ?? {}) as Record<string, unknown>;
    if (ev.type === 'session.created' || ev.type === 'session.updated') {
      const childId = typeof evInfo['id'] === 'string' ? evInfo['id'] : evSid;
      const parentId = evInfo['parentID'];
      if (typeof childId === 'string' && typeof parentId === 'string' && turnSessions.has(parentId)) {
        turnSessions.add(childId);
      }
    }
    if (ev.type === 'message.updated') {
      const id = evInfo['id'];
      const role = evInfo['role'];
      if (typeof id === 'string' && typeof role === 'string') {
        // Re-insert so a message still being streamed is the last to be evicted.
        messageRoles.delete(id);
        messageRoles.set(id, role);
        if (messageRoles.size > MAX_TRACKED_MESSAGE_ROLES) {
          messageRoles.delete(messageRoles.keys().next().value as string);
        }
      }
    }
    // Text the role gate below will withhold — the prompt, or a part whose
    // message has not been announced yet. It must not reach the liveness
    // bookkeeping: the same snapshot arriving again once its message IS known
    // to be the assistant's would then read as a re-delivery and be dropped,
    // and the agent's first sentence with it.
    const partObj = (evPart && typeof evPart === 'object' ? evPart : {}) as Record<string, unknown>;
    const withheldText =
      ev.type === 'message.part.updated' &&
      partObj['type'] === 'text' &&
      (typeof partObj['messageID'] === 'string' ? messageRoles.get(partObj['messageID']) : undefined) !==
        'assistant';
    // Liveness, and "have I already handled this exact thing?" in one pass.
    // An event with no session id counts as the turn's own, as it does for the
    // terminal: the harness stamps every part, and a lean payload that does not
    // must still keep a healthy turn alive.
    const redelivered =
      !withheldText &&
      liveness.observe(
        ev,
        typeof evSid === 'string' ? evSid : undefined,
        typeof evSid !== 'string' || turnSessions.has(evSid),
      );
    // A re-delivery is metered and relayed NOWHERE; the gate's liveness events
    // are consumed above and are not a frame any map translates — except the
    // driven session's `started`, which says what the panel is waiting on.
    if (redelivered) return;
    if (isVerifyLivenessEvent(ev)) {
      if (ev.type === VERIFY_STARTED && evSid === sessionId) {
        try {
          spec.onStream?.(STREAM_STATUS, verifyStartedStatus(ev));
        } catch (err) {
          log?.warn?.({ err }, 'agent: event relay error (non-fatal)');
        }
      }
      return;
    }
    // The verify gate's verdict on a round, consumed either way: it is not a
    // frame any map translates. Folded for the DRIVEN session only — not its
    // subagents, though their gates count as liveness above. A subagent that
    // writes files runs its own gate, and one that gave up on a build the
    // parent then fixed left the tally saying `giveUps: 1` and the panel
    // "typecheck is still failing" for a turn that ended on a passing build.
    // The tally's contract is about the build the TURN ended on, and only the
    // driven session's gate speaks for that.
    if (isVerificationEvent(ev)) {
      if (evSid === sessionId) {
        foldVerificationEvent(result.verification, ev);
        // `status` is the contract's coarse phase label, which is what this
        // is: the agent stopped writing and is being held to its own build.
        // Without it the panel shows a finished-looking turn sitting silent
        // for the length of a `next build`.
        try {
          spec.onStream?.(STREAM_STATUS, verificationStatus(ev));
        } catch (err) {
          log?.warn?.({ err }, 'agent: event relay error (non-fatal)');
        }
      }
      return;
    }
    // Set by the text gate below; a withheld part is relayed in NO vocabulary.
    let relay = true;
    // A provider's error is relayed in NO vocabulary, from any session of the
    // tree: the historical map forwards a `session.error` whole — message,
    // response body and all — and that text has carried key fragments. The
    // turn's result says what happened, in copy that is ours.
    if (
      (ev.type === 'session.error' && classifyProviderFailure(ev.properties)) ||
      (ev.type === 'message.updated' && evInfo['error'] && classifyProviderFailure({ error: evInfo['error'] }))
    ) {
      relay = false;
    }
    // Terminal detection — see the note on `sawActivitySincePrompt` above for
    // why an idle is not taken at face value.
    if (isOwnSession) {
      // The turn's own user message, captured once. See `promptMessageId`.
      // FIRST wins: a truncation continuation sends further user messages into
      // the same turn, and undoing the run means undoing from where it began,
      // not from where it resumed.
      if (ev.type === 'message.updated' && result.promptMessageId === null) {
        const info = (ev.properties['info'] ?? {}) as Record<string, unknown>;
        if (info['role'] === 'user' && typeof info['id'] === 'string' && info['id'].length > 0) {
          result.promptMessageId = info['id'];
        }
      }
      if (ev.type === 'session.idle') {
        markIdle();
      } else if (ev.type === 'session.status') {
        const status = (ev.properties['status'] ?? {}) as Record<string, unknown>;
        if (status['type'] === 'idle') markIdle();
        if (status['type'] === 'retry') {
          // The engine only retries what it judged transient, so this is one
          // more failed model call. `attempt` climbs by one per failure; a
          // status re-published for the same attempt is not a new one.
          const attempt = Number(status['attempt']);
          if (Number.isFinite(attempt) && attempt > lastProviderRetryAttempt) {
            lastProviderRetryAttempt = attempt;
            unrecoveredProviderError = 'unavailable';
            watchdog.providerFailed();
          }
        }
      }
      if (ev.type === 'session.error') {
        const message = extractErrorMessage(ev.properties);
        // An abort is not an error — it is this driver's own cancel coming back
        // to it. Recording it would make every user Stop look like an engine
        // failure in `runs.error`.
        if (message && !isAbortMessage(message)) {
          lastErrorMessage = message;
          onProviderError(ev.properties, true);
        }
      }
      // The same failure as stored on the assistant message. Read as well as
      // `session.error` because it is the copy that survives: a reconnect that
      // lost the event still re-reads the message (see subscribeEvents).
      if (ev.type === 'message.updated' && evInfo['role'] === 'assistant' && evInfo['error']) {
        const message = extractErrorMessage({ error: evInfo['error'] });
        if (!message || !isAbortMessage(message)) onProviderError({ error: evInfo['error'] }, false);
      }
    }
    // Token metering off step-finish — parent AND child sessions, so spentUsd is
    // the real number the spend cap has to enforce against.
    if (ev.type === 'message.part.updated') {
      const part = (ev.properties['part'] ?? {}) as Record<string, unknown>;
      const textMessageRole =
        typeof part['messageID'] === 'string' ? messageRoles.get(part['messageID']) : undefined;
      if (part['type'] === 'text' && textMessageRole !== 'assistant') {
        // The prompt (role `user`), or a part whose message has not been
        // announced. Neither is the agent speaking — see `messageRoles`.
        relay = false;
      } else if (part['type'] === 'text' && isOwnSession) {
        const messageId = typeof part['messageID'] === 'string' ? part['messageID'] : '';
        if (messageId && messageId !== textMessageId) {
          // A new assistant message. Whatever was accumulated belongs to the
          // previous one, and the loop has already captured it.
          textMessageId = messageId;
          textParts.clear();
        }
        const partId = typeof part['id'] === 'string' ? part['id'] : `part_${textParts.size}`;
        const said = part['text'];
        if (typeof said === 'string') textParts.set(partId, said);
      }
      if (part['type'] === 'step-finish') {
        // A model call came back: whatever the provider was failing at, it has
        // stopped failing.
        watchdog.providerSucceeded();
        lastProviderRetryAttempt = 0;
        if (!result.providerFailure) unrecoveredProviderError = null;
        const tokens = tokensFromStepPart(part);
        if (tokens) {
          watchdog.addStep(tokens);
          // CUMULATIVE, per the stream contract — and the accumulator it reads
          // is the watchdog's, which is the same number the spend cap is
          // enforced against. That identity is the point: a panel showing a
          // figure the cap does not recognise is how a user is told a run is
          // affordable right up until it is killed for cost. `stream-map.ts`
          // deliberately does not emit this event, because a `step-finish`
          // part carries ONE step and only this scope knows the total.
          spec.onStream?.(STREAM_COST_UPDATE, {
            engine: STREAM_ENGINE,
            tokens: {
              input: watchdog.tokens.input,
              output: watchdog.tokens.output,
              reasoning: watchdog.tokens.reasoning,
              cacheRead: watchdog.tokens.cache.read,
              cacheWrite: watchdog.tokens.cache.write,
            },
            costUsd: Number(watchdog.spentUsd.toFixed(6)),
          });
          // Record this call for the per-call ledger. Priced with the watchdog's
          // rate so Σ(call.costUsd) === result.spentUsd.
          calls.push({
            callIndex: calls.length,
            provider: modelProvider,
            model: modelId,
            tokens,
            costUsd: priceTokens(tokens, rate),
            finishReason: finishReasonFromPart(part),
            callTs: new Date().toISOString(),
          });
        }
      }
    }
    // Relay to the browser — in BOTH vocabularies, because the two have
    // different clients. `onEvent`/`onChunk` are the engine's historical names
    // that the generation routes and their frontend are written against;
    // `onStream` is the stream contract the agent panel reads. A caller asks
    // for whichever it speaks and pays nothing for the other.
    if (!relay) return;
    try {
      for (const m of mapAstraEvent(ev)) spec.onEvent?.(m.eventName, m.data);
      const line = flattenForLog(ev);
      if (line) spec.onChunk?.(line);
      if (spec.onStream) {
        // The worktree, so this lane's paths are workspace-relative — the form
        // the file API, the editor's tab ids and the agent's own session diff
        // all already use. See `toWorkspacePath`.
        for (const f of mapAgentEventToStream(ev, spec.directory)) spec.onStream(f.event, f.data);
      }
    } catch (err) {
      log?.warn?.({ err }, 'agent: event relay error (non-fatal)');
    }
  };

  // 5. Start the concurrent SSE subscription.
  watchdog.start();
  const ssePromise = client
    // RECONNECTING: the API↔container connection dropping mid-turn is a blip,
    // not the end of the turn. The anchor is how a reconnect that could not be
    // replayed knows which messages are THIS turn's — a thread's session holds
    // every earlier turn too, and re-reading those would bill them twice.
    .subscribeEvents(handleEvent, sseAbort.signal, sessionId, log, {
      reconnect: true,
      turnAnchor: () => result.promptMessageId,
    })
    .catch((err: unknown) => {
      if (!sseAbort.signal.aborted) log?.warn?.({ err }, 'agent: SSE subscription error');
    })
    .finally(() => {
      // THE STREAM IS THE ONLY WAY THE TURN CAN END. If it stops — opencode
      // restarted, the instance was disposed, the connection dropped — no idle
      // is ever coming, and a driver waiting on one would sit there until the
      // wall clock reaped it, holding a container and a run row open for up to
      // half an hour for a turn that is already over. Releasing the wait here
      // makes that a prompt, honest failure instead.
      settleTurn();
    });

  // 6. Send the blocking prompt — and CONTINUE it while the model is being cut
  //    off mid-response by the output cap.
  //
  //    The loop body is the old single send. It repeats only on the one signal
  //    that means "there was more to say and no room to say it": the LAST metered
  //    step of the turn finished with `length`. Every other exit — non-200, an
  //    abort, a normal `stop`/`tool-calls` finish — leaves after one pass, so the
  //    common path is byte-identical to before.
  const maxContinuations = Math.max(0, MAX_TRUNCATION_CONTINUATIONS);
  /** Finish reason of the most recently metered step, or null if none yet. */
  const lastFinishReason = (): string | null =>
    calls.length > 0 ? (calls[calls.length - 1]?.finishReason ?? null) : null;

  /** Did opencode ACCEPT at least one prompt this turn? */
  let promptAccepted = false;
  /** HTTP status of the most recent accept attempt. 204 on the happy path. */
  let acceptStatus = 0;
  let promptAborted = false;
  let prompt = spec.prompt;

  for (;;) {
    // ARM THE WAIT BEFORE THE SEND, not after.
    //
    // opencode starts publishing the turn's frames from inside the request
    // handler, so the first `message.updated` — and, for a trivially short
    // turn, the `session.idle` that ends it — can reach our event stream
    // before the 204 has finished travelling back. A wait armed after the send
    // would miss that idle and then sit until the no-progress arm reaped a
    // turn that had already finished.
    sawActivitySincePrompt = false;
    idleThisPrompt = false;
    const turnEnded = armTurn();

    try {
      const r = await client.sendPromptAsync(sessionId, prompt, runAbort.signal, spec.agent);
      acceptStatus = r.status;
    } catch (err) {
      if (runAbort.signal.aborted) promptAborted = true;
      else {
        log?.error?.({ err }, 'agent: prompt failed');
      }
      settleTurn();
      break;
    }

    // 204 is what `prompt_async` documents. 200 is accepted too, so a build of
    // opencode that answers the older shape still drives rather than failing
    // on a status code that means the same thing.
    if (acceptStatus !== 204 && acceptStatus !== 200) {
      log?.error?.({ status: acceptStatus, sessionId }, 'astra_prompt_async_rejected');
      settleTurn();
      break;
    }
    promptAccepted = true;

    // THE WAIT. Resolved by `session.idle` for this session (markIdle), by the
    // run abort — client cancel or watchdog breach, both of which abort
    // `runAbort` — or by the event subscription ending underneath us.
    await turnEnded;

    if (runAbort.signal.aborted) break;

    if (!idleThisPrompt) {
      // The wait ended without a terminal: the event stream died, or the
      // instance was disposed under us. Re-prompting into a connection that is
      // not there would spend money to watch nothing, and `sawTerminal` stays
      // false so the outcome below reports this honestly as a failure.
      log?.warn?.({ sessionId, continuations: result.continuations }, 'astra_turn_ended_without_terminal');
      break;
    }

    // Grace to flush the trailing step-finish. Must happen BEFORE the finish
    // reason is read: EVERY figure this turn produces arrives on the SSE
    // stream, and the last step's `step-finish` is routinely still in flight
    // when the idle that ended the turn is delivered.
    await delay(TRAILING_FLUSH_MS);
    // This prompt's answer, before the next one starts a new message.
    captureTurnText();

    if (lastFinishReason() !== 'length') break;
    // Truncated, and out of continuations ⇒ say so. The caller routes this into
    // the repair loop; what it must never do is report the turn as clean.
    if (result.continuations >= maxContinuations) {
      result.truncated = true;
      log?.warn?.(
        {
          sessionId,
          continuations: result.continuations,
          spentUsd: Number(watchdog.spentUsd.toFixed(6)),
        },
        'astra_turn_truncated_exhausted',
      );
      break;
    }
    result.continuations++;
    log?.warn?.(
      { sessionId, attempt: result.continuations, maxContinuations },
      'astra_turn_truncated_continuing',
    );
    spec.onChunk?.('[engine] response hit the output limit — continuing where it stopped\n');
    // Unconditional. The anchor is ~1.5k characters on a prompt sent at most
    // MAX_TRUNCATION_CONTINUATIONS times a turn, against a continuation that
    // otherwise depends on a compaction summary having kept the request.
    prompt = renderRequestAnchor(spec.userRequest ?? spec.prompt) + TRUNCATION_CONTINUE_PROMPT;
  }

  // 6b. THE TURN'S RECEIPT.
  //
  // The blocking prompt handed back the finished assistant message in its
  // response body and this driver used it for two things. `prompt_async`
  // returns 204 and nothing, so both are fetched here instead — once, after
  // the turn, rather than per event:
  //
  //   • `result.text`, the assistant's prose. Most turns are judged by the
  //     files they wrote and ignore it. THE PLAN TURN CANNOT BE: it is
  //     read-only, its text IS its output, and `parsePlanResponse` reads it
  //     out of this field. An async plan turn without this step would return a
  //     session id and an empty plan, and the build turn that continues it
  //     would silently lose its preamble — an expensive no-op that looks
  //     exactly like a success.
  //   • the metering fallback. opencode stamps the finished assistant message
  //     with the same `{tokens, cost}` struct a `step-finish` carries, and it
  //     is the only other place a turn's cost exists. Refine 857a7925 is what
  //     losing it looks like: a turn that read and edited a file, wrote no row
  //     to `llm_call_events`, and billed the user 2 credits with no trace.
  //
  // Skipped for a cancelled turn on purpose: a partial message is not an
  // answer, and asking a container we have just aborted for one is a round
  // trip that buys nothing.
  // Anything a turn said that the loop did not get to capture — an aborted
  // turn's partial answer, or a prompt that broke out before the flush.
  captureTurnText();

  // Decided ONCE, before the loop below. A per-iteration `if (!result.text)`
  // would take the first receipt and drop every one after it, which on a
  // continued turn silently discards the half of the answer that carries the
  // plan's <<<SUMMARY>>> marker.
  const streamGaveText = result.text.length > 0;
  const assistantInfos: Record<string, unknown>[] = [];
  if (promptAccepted && !clientCancelled) {
    const receipts = await client.listMessages(sessionId, RECEIPT_MESSAGE_LIMIT);
    // CHRONOLOGICAL off the wire — the harness answers `all.slice(-limit)` —
    // so this turn's answers are at the END. Reading the front (as this did,
    // believing the list newest-first) took the OLDEST of the last eight: an
    // intermediate "I'll start by reading…" on a long turn, and on a short turn
    // in a long thread a PREVIOUS turn's answer, stored as this one's reply and
    // priced as this one's call by the fallback below.
    //
    // And nothing from before this turn's own prompt, when that is in view: a
    // turn that said nothing must not inherit the last turn's words.
    const promptAt = result.promptMessageId
      ? receipts.findIndex((m) => ((m.info ?? {}) as Record<string, unknown>)['id'] === result.promptMessageId)
      : -1;
    const assistants = receipts
      .slice(promptAt + 1)
      .filter((m) => {
        const info = (m.info ?? {}) as Record<string, unknown>;
        return info['role'] === 'assistant';
      })
      .slice(-(result.continuations + 1));
    for (const m of assistants) {
      const info = (m.info ?? {}) as Record<string, unknown>;
      assistantInfos.push(info);
      // TEXT ONLY IF THE STREAM GAVE US NONE. The stream is the primary source
      // (see the accumulator above); this is the belt for a turn whose text
      // parts never arrived, and it must not append a second copy of prose we
      // already have.
      if (!streamGaveText) result.text = joinTurnText(result.text, assistantText(m));
    }
    if (assistants.length === 0 && result.sawTerminal) {
      // Not fatal — the stream is the primary source for text now, and the
      // metering fallback below only matters for an unmetered turn. But it is
      // the second source going quiet, and the first time it did that nobody
      // could tell, so it says so.
      log?.warn?.(
        { sessionId, received: receipts.length },
        'astra_turn_receipt_empty',
      );
    }
  }

  // 7. Tear down the stream (the trailing flush happens inside the loop above,
  //    once per prompt, because the truncation check depends on it).
  watchdog.stop();
  sseAbort.abort();
  await ssePromise;
  // Let any in-flight permission reply settle. They never reject (each is
  // already .catch()-ed), so this can only wait on a real HTTP round trip.
  await Promise.all(replyCalls);
  if (spec.abortSignal) spec.abortSignal.removeEventListener('abort', onClientAbort);
  // Every stop this driver asked for is confirmed before the result says the
  // turn is over — see `requestSessionAbort`.
  result.abortUnconfirmed = sessionAbort ? !(await sessionAbort) : false;
  if (result.abortUnconfirmed) log?.warn?.({ sessionId }, 'astra_abort_stop_unconfirmed');

  // 8. Finalize the accounting + outcome.
  //
  // A TURN THAT DID WORK MUST NOT METER ZERO.
  //
  // Every figure above comes from ONE source: `step-finish` parts arriving on
  // the container's SSE stream, filtered to this session and its descendants.
  // That is a good source and a fragile one — the stream can fail to establish
  // (the subscribe error is a warn, and the blocking POST still returns 200), or
  // a session id we never learned about can send the frames somewhere we drop
  // them. When it yields nothing, everything downstream silently agrees that
  // nothing happened: `calls` is empty, so the pipeline's ledger write is
  // skipped; `spentUsd` is 0, so the spend watchdog guards nothing; context
  // occupancy is not updated, so the next turn keeps reusing the same session.
  //
  // Refine 857a7925 is what that looks like from the outside: a warm-reuse turn
  // that read and edited page.tsx, wrote NO row to llm_call_events, and reported
  // a generation total of $0.000799 — the one image_plan side call. The user was
  // charged 2 credits for a turn with no trace.
  //
  // The blocking response already carried the answer. opencode stamps the
  // finished assistant message with its own `tokens` and `cost`, we parsed it,
  // and we threw it away. Use it: one ledger entry per prompt in the turn,
  // priced the same way as a step so Σ(call.costUsd) still equals spentUsd.
  // This is a FALLBACK, not a second meter — it only runs when the primary
  // produced nothing at all, so a partially-metered turn is left alone rather
  // than double-counted.
  const recovered = {
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } as AstraTokens,
    usd: 0,
  };
  if (calls.length === 0 && assistantInfos.length > 0 && promptAccepted && !clientCancelled) {
    for (const info of assistantInfos) {
      const tokens = tokensFromStepPart(info);
      if (!tokens) continue;
      const costUsd = priceTokens(tokens, rate);
      calls.push({
        callIndex: calls.length,
        provider: modelProvider,
        model: modelId,
        tokens,
        costUsd,
        finishReason: 'stop',
        callTs: new Date().toISOString(),
      });
      // Deliberately NOT watchdog.addStep(): the watchdog is already stopped,
      // and feeding it here could trip a spend breach that flips a turn which
      // completed into `failed`. Its budget was never enforced for this turn —
      // that is part of the same defect — but rewriting the verdict after the
      // fact would be worse than reporting it honestly.
      recovered.tokens.input += tokens.input;
      recovered.tokens.output += tokens.output;
      recovered.tokens.reasoning += tokens.reasoning;
      recovered.tokens.cache.read += tokens.cache.read;
      recovered.tokens.cache.write += tokens.cache.write;
      recovered.usd += costUsd;
    }
    if (calls.length > 0) {
      log?.warn?.(
        {
          sessionId,
          resumedSession: Boolean(spec.resumeSessionId),
          continuations: result.continuations,
          recovered: calls.length,
          recoveredUsd: Number(recovered.usd.toFixed(6)),
        },
        // Loud on purpose. The recovery keeps the ledger honest; it does NOT
        // make the missing SSE metering acceptable, and this line is the only
        // evidence that it happened.
        'astra_turn_metered_from_message_fallback',
      );
    }
  }
  if (calls.length === 0 && promptAccepted && !clientCancelled) {
    // Neither source had anything — the case that cannot be fixed here, only
    // reported. Previously this was pure silence, which is how a turn was billed
    // 2 credits with no ledger row and nothing anywhere said so.
    log?.warn?.(
      {
        sessionId,
        resumedSession: Boolean(spec.resumeSessionId),
        continuations: result.continuations,
      },
      'astra_turn_completed_unmetered',
    );
  }

  result.tokens = recovered.usd > 0 ? recovered.tokens : watchdog.tokens;
  result.spentUsd = watchdog.spentUsd + recovered.usd;
  result.calls = calls;
  // After the message fallback above, so a turn metered only from its receipt
  // still reports a size instead of "unknown".
  result.contextTokens = contextTokensFromCalls(calls);
  // The turn ended with the provider still failing and nothing after it: say
  // so, whatever else the outcome is. (An authentication/quota failure and a
  // failure streak have already set this.)
  if (!result.providerFailure && unrecoveredProviderError && !clientCancelled) {
    result.providerFailure = providerFailure(unrecoveredProviderError);
  }
  result.providerFailure ??= null;
  // PUBLIC copy when the provider is the cause. `errorMessage` is what the run
  // row and the panel show; the provider's own sentence stays in the log line
  // at the bottom of this function.
  result.errorMessage = result.providerFailure?.message ?? lastErrorMessage;

  let outcome: AstraOutcome;
  if (clientCancelled) {
    outcome = 'cancelled';
    result.cancelled = true;
  } else if (watchdog.breachReason) {
    outcome = 'failed'; // spend/no-progress/wallclock/tool/no-write/provider breach
  } else if (result.providerFailure && !result.providerFailure.retryable) {
    // Ended by this driver on a rejected key or an empty balance. Whatever the
    // session did on its way down — including going idle, which is all a
    // terminal proves — the turn did not do what it was asked.
    outcome = 'failed';
  } else if (promptAccepted && result.sawTerminal && turnFailedWithNothingToShow(result)) {
    // IDLE IS NOT SUCCESS WHEN THE TURN'S ONLY OUTPUT WAS ITS ERROR. The
    // engine reported a failure, the turn said nothing and metered nothing, and
    // it then went idle exactly as a finished turn does — so the terminal
    // proves only that the agent stopped, not that it answered. See
    // `turnFailedWithNothingToShow` for why the condition is this narrow.
    outcome = 'failed';
  } else if (promptAccepted && result.sawTerminal) {
    // THE TERMINAL IS THE ONLY PROOF NOW.
    //
    // On the blocking path the 200 doubled as the terminal — it could not
    // return until the turn was over — so `sawTerminal` was a corroboration
    // and the code said so by setting it when it was missing. `prompt_async`
    // answers 204 the instant opencode accepts the prompt, and a turn that
    // then fails publishes `session.error` and goes idle: the accept says
    // nothing at all about how it ended. So the observed idle is required, and
    // an accepted prompt whose terminal never arrived is a failure below.
    outcome = 'completed';
  } else if (promptAborted) {
    outcome = 'cancelled';
    result.cancelled = true;
  } else {
    outcome = 'failed'; // rejected accept, or accepted with no terminal
  }
  result.outcome = outcome;

  // ONE SETTLED TOTAL, after the turn is over.
  //
  // Every frame before this one is a running total published from inside a
  // `step-finish`, so "the last cost_update" is whichever step happened to be
  // last before the stream went quiet — a fraction of the turn whenever the
  // final step's frame is missed, and indistinguishable from a turn still in
  // progress. `final: true` is the marker that says this number is the answer.
  // It is the same accumulator the spend cap is enforced against, which is the
  // property that matters: a panel cannot show a figure the cap disagrees with.
  spec.onStream?.(STREAM_COST_UPDATE, {
    engine: STREAM_ENGINE,
    tokens: {
      input: result.tokens.input,
      output: result.tokens.output,
      reasoning: result.tokens.reasoning,
      cacheRead: result.tokens.cache.read,
      cacheWrite: result.tokens.cache.write,
    },
    costUsd: Number(result.spentUsd.toFixed(6)),
    final: true,
  });

  log?.info?.(
    {
      platform: spec.platform,
      outcome,
      sessionId,
      spentUsd: Number(result.spentUsd.toFixed(6)),
      tokens: result.tokens,
      sawTerminal: result.sawTerminal,
      acceptStatus,
      errorMessage: lastErrorMessage,
      continuations: result.continuations,
      truncated: result.truncated,
      permissionDenials: result.permissionDenials.length,
      permissionAsksUnanswered: pendingAsks.size,
      questionsUnanswered: pendingQuestions.size,
      providerFailure: result.providerFailure?.code ?? null,
      abortUnconfirmed: result.abortUnconfirmed,
      verify: result.verification.verify,
      acceptance: result.verification.acceptance,
    },
    'agent: run finished',
  );
  return result;
}
