// session.ts — the Astra engine driver. Replaces the Anton/Dax branches of
// runEngineOverHttp (engine-http.client.ts). Drives ONE generation turn against
// `opencode serve` over localhost HTTP and returns a structured result.
//
// Flow (V1, confirmed Phase 0):
//   1. ping /config → distinguish "unreachable" (connectFailed) from engine error.
//   2. create a fresh session, OR resume `resumeSessionId` (refinement, D7).
//   3. subscribe GET /event CONCURRENTLY → map each event to the browser SSE
//      vocabulary (event-map) + feed step-finish tokens to the spend watchdog.
//   4. send the BLOCKING POST /session/:id/message — it returns when the turn is
//      done. That HTTP return is the primary terminal; `session.status: idle` is
//      the secondary confirmation.
//   5. on spend/no-progress/wall-clock breach OR client abort → cooperatively
//      abort the session and cancel the HTTP call (the pipeline SIGKILLs the
//      container on a grace timer if the cooperative abort doesn't take).
//
// A run whose stream ended with no terminal AND a non-200 is classified `failed`
// (a missing terminal is failure, not success — dead runs must not bill as wins).

import type { AstraRunSpec, AstraRunResult, AstraEvent, AstraTokens, AstraOutcome, AstraCallEvent } from './types.js';
import { emptyTokens } from './types.js';
import { OpencodeClient } from './opencode-client.js';
import { mapAstraEvent, flattenForLog } from './event-map.js';
import { SpendWatchdog, priceTokens, rateFor, DEFAULT_PERMISSION_ASK_MS } from './spend-watchdog.js';
import {
  parsePermissionAsk,
  parsePermissionReply,
  decidePermissionAsk,
  rejectionFeedback,
} from './permission-responder.js';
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

/** opencode tool-part statuses that mean "the harness is executing this now". */
const TOOL_IN_FLIGHT = new Set(['pending', 'running']);

/**
 * opencode tools that CHANGE the workspace. The same set `event-map.ts` uses to
 * decide when to emit a browser-facing `file_write`, kept identical on purpose:
 * the write-progress watchdog and the user-visible timeline must not disagree
 * about whether a turn produced anything.
 */
const WRITE_TOOLS = new Set(['write', 'edit', 'patch']);

/**
 * Stable identity for one tool call across its `pending → running → completed`
 * re-emissions. opencode carries `callID` (and a part `id`); we fall back to the
 * tool name so an older/leaner payload still tracks — worst case two concurrent
 * calls to the same tool share a slot, which only ever UNDER-counts in-flight
 * work (the ceiling still reaps).
 */
function toolCallKey(part: Record<string, unknown>, sessionId: unknown): string {
  const id = part['callID'] ?? part['id'] ?? part['tool'] ?? 'tool';
  const sid = typeof sessionId === 'string' ? sessionId : '';
  return `${sid}:${String(id)}`;
}

/** Grace after the blocking prompt returns, to flush trailing step-finish/idle. */
const TRAILING_FLUSH_MS = 750;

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
 * Drive one Astra generation turn. Never throws on an engine-reported failure —
 * failures come back as `outcome: 'failed'` (mirrors the runEngineOverHttp contract).
 */
export async function runAstraOverHttp(spec: AstraRunSpec, deps: RunAstraDeps = {}): Promise<AstraRunResult> {
  const baseUrl = `http://${spec.host}:${spec.port}`;
  const client = deps.makeClient ? deps.makeClient(baseUrl, spec.directory) : new OpencodeClient({ baseUrl, directory: spec.directory });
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
  const pendingAsks = new Map<string, { action: string; resources: string[] }>();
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
  spec.onSessionId?.(sessionId);

  // 3. Abort plumbing: client cancel + watchdog breach both abort the run.
  const runAbort = new AbortController(); // cancels the blocking prompt fetch
  const sseAbort = new AbortController(); // ends the SSE stream
  let clientCancelled = false;

  const onClientAbort = (): void => {
    clientCancelled = true;
    runAbort.abort();
    void client.abort(sessionId);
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
    permissionAskMs: spec.permissionAskMs ?? DEFAULT_PERMISSION_ASK_TIMEOUT_MS,
    // No DEFAULT_ fallback on purpose: this arm is OFF unless the caller asked
    // for it. A plan or audit turn writes nothing by design, and a default-on
    // write-progress cap would reap those instantly.
    noWriteProgressMs: spec.noWriteProgressMs ?? 0,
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
      // Cooperative abort first; the pipeline SIGKILLs on a grace timer.
      void client.abort(sessionId);
      runAbort.abort();
    },
  });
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
  const answerPermissionAsk = (ask: ReturnType<typeof parsePermissionAsk>): void => {
    if (!ask) return;
    if (pendingAsks.has(ask.id)) return; // opencode re-emits; answer once
    pendingAsks.set(ask.id, { action: ask.action, resources: ask.resources });
    watchdog.permissionBlocked(ask.id);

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

  const handleEvent = (ev: AstraEvent): void => {
    watchdog.progress();
    // Permission asks are answered before anything else looks at the event: the
    // turn is stopped dead until one is, and every millisecond here is a
    // millisecond of the generation's wall-clock budget.
    const ask = parsePermissionAsk(ev);
    if (ask) {
      answerPermissionAsk(ask);
      return;
    }
    // A reply we did not send (a human on the TUI, a plugin) still unblocks us.
    const repliedId = parsePermissionReply(ev);
    if (repliedId) {
      pendingAsks.delete(repliedId);
      watchdog.permissionUnblocked(repliedId);
      return;
    }
    const evSid = ev.properties['sessionID'];
    const isOwnSession = typeof evSid !== 'string' || evSid === sessionId;
    // Terminal detection.
    if (isOwnSession) {
      if (ev.type === 'session.idle') result.sawTerminal = true;
      if (ev.type === 'session.status') {
        const status = (ev.properties['status'] ?? {}) as Record<string, unknown>;
        if (status['type'] === 'idle') result.sawTerminal = true;
      }
    }
    // Token metering off step-finish — parent AND child sessions, so spentUsd is
    // the real number the spend cap has to enforce against.
    if (ev.type === 'message.part.updated') {
      const part = (ev.properties['part'] ?? {}) as Record<string, unknown>;
      // In-flight tool tracking (liveness). A single long bash — Metro bundling
      // a big monorepo, a cold build — emits ONE running tool part and then goes
      // silent for minutes, which used to read as a stall and got a healthy
      // engine killed with reason `no_progress`. Parent AND child sessions: a
      // subagent's tool is real work too.
      if (part['type'] === 'tool') {
        const state = (part['state'] ?? {}) as Record<string, unknown>;
        const status = typeof state['status'] === 'string' ? state['status'] : 'running';
        const key = toolCallKey(part, evSid);
        if (TOOL_IN_FLIGHT.has(status)) watchdog.toolStarted(key);
        else watchdog.toolFinished(key); // completed | error | anything terminal
        // WRITE progress — the one signal that separates a repair loop from a
        // runaway reading loop. Same tool names and same `completed` gate the
        // browser-facing `file_write` event uses (event-map.ts), so the arm and
        // the timeline agree on what counts as having changed something.
        if (status === 'completed' && WRITE_TOOLS.has(String(part['tool'] ?? ''))) {
          watchdog.wrote();
        }
      }
      if (part['type'] === 'step-finish') {
        const tokens = tokensFromStepPart(part);
        if (tokens) {
          watchdog.addStep(tokens);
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
    // Relay to the browser.
    try {
      for (const m of mapAstraEvent(ev)) spec.onEvent?.(m.eventName, m.data);
      const line = flattenForLog(ev);
      if (line) spec.onChunk?.(line);
    } catch (err) {
      log?.warn?.({ err }, 'agent: event relay error (non-fatal)');
    }
  };

  // 5. Start the concurrent SSE subscription.
  watchdog.start();
  const ssePromise = client
    .subscribeEvents(handleEvent, sseAbort.signal, sessionId, log)
    .catch((err: unknown) => {
      if (!sseAbort.signal.aborted) log?.warn?.({ err }, 'agent: SSE subscription error');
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

  let status = 0;
  let promptAborted = false;
  let prompt = spec.prompt;
  // The finished assistant message of each prompt in this turn. Kept because it
  // is a SECOND, independent record of what the turn cost — see the fallback at
  // step 8. Previously parsed and thrown away.
  const assistantInfos: Record<string, unknown>[] = [];

  for (;;) {
    try {
      const r = await client.sendPromptBlocking(sessionId, prompt, runAbort.signal, spec.agent);
      status = r.status;
      if (r.info && typeof r.info === 'object') {
        assistantInfos.push(r.info as Record<string, unknown>);
      }
      const text = assistantText(r.raw);
      // A continued turn's answer is everything it said across the parts. The
      // plan turn is parsed out of `result.text`, and its <<<SUMMARY>>> marker
      // can land either side of a truncation, so replacing rather than appending
      // would throw away the half that carries it.
      result.text = result.continuations === 0 ? text : joinTurnText(result.text, text);
    } catch (err) {
      if (runAbort.signal.aborted) promptAborted = true;
      else {
        log?.error?.({ err }, 'agent: prompt failed');
      }
      break;
    }

    // Grace to flush trailing step-finish/idle. Must happen BEFORE the finish
    // reason is read: the step-finish carrying it arrives on the SSE stream, not
    // in the blocking response, so without this the last call of the turn is
    // routinely still missing when we look.
    if (runAbort.signal.aborted) break;
    await delay(TRAILING_FLUSH_MS);

    if (status !== 200) break;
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
    prompt = TRUNCATION_CONTINUE_PROMPT;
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
  if (calls.length === 0 && assistantInfos.length > 0 && status === 200 && !clientCancelled) {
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
  if (calls.length === 0 && status === 200 && !clientCancelled) {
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

  let outcome: AstraOutcome;
  if (clientCancelled) {
    outcome = 'cancelled';
    result.cancelled = true;
  } else if (watchdog.breachReason) {
    outcome = 'failed'; // spend/no-progress/wallclock breach
  } else if (status === 200) {
    // The blocking 200 IS the terminal in V1 (returned the finished message).
    outcome = 'completed';
    if (!result.sawTerminal) {
      result.sawTerminal = true;
      log?.debug?.('agent: 200 returned without an observed idle event (still terminal)');
    }
  } else if (promptAborted) {
    outcome = 'cancelled';
    result.cancelled = true;
  } else {
    outcome = 'failed'; // missing terminal / non-200
  }
  result.outcome = outcome;

  log?.info?.(
    {
      platform: spec.platform,
      outcome,
      sessionId,
      spentUsd: Number(result.spentUsd.toFixed(6)),
      tokens: result.tokens,
      sawTerminal: result.sawTerminal,
      continuations: result.continuations,
      truncated: result.truncated,
      permissionDenials: result.permissionDenials.length,
      permissionAsksUnanswered: pendingAsks.size,
    },
    'agent: run finished',
  );
  return result;
}
