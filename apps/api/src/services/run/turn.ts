// PHASE 3 — THE TURN: one agent run, with a budget and a way to stop.
//
// This is where the money goes, and every mechanism in here exists because one
// of the three ways a turn ends badly was measured. It ends WELL when opencode
// exits 0 having written the app. It ends badly by HANGING (no inbound event for
// minutes while the wall clock runs, because opencode's bash tool streams
// nothing and a cold `next build` is silent), by being CUT OFF mid-file (a
// truncated response leaves a half-written page that fails to parse), or by
// SPENDING past what the user has. The watchdog budgets, the truncation
// continuation and the spend cap are one each.
//
// SESSION REUSE is the biggest single cost lever on the platform, and it is
// deliberately fail-cold: no repository, no persisted id, no recorded context
// size, a different container or an unreachable engine all resolve to "start
// fresh", which is exactly what every refinement did before it existed. A warm
// start requires every check to pass affirmatively, ending with a live
// `GET /session/:id` against the engine we are about to drive — because a
// session that is not there is a turn that fails on its first call having
// already been billed for the context.
//
// THE PLAN TURN runs read-only, in the SAME session as the build. That shared
// session is the whole mechanism: without it the plan is an expensive no-op.
// The user sees only the short half of the response; the full plan stays in the
// session, written for the model at whatever length the decisions need.
//
// The `is_refinement` tag every ledger row of one generation must share is
// resolved here and LATCHED per generation. Inferring it per turn is what made
// the clean-build, backend and visual repair rounds of a FRESH generation tag
// themselves as refinements: the build turn persists a session id, and every
// later turn read it back and drew the obvious wrong conclusion.

import { agentAnswered } from '../../utils/agent-auth.util.js';
import { OpencodeClient } from '../controller/opencode-client.js';
import { runAstraOverHttp, type AstraPlatform } from '../controller/index.js';
import type { AstraCallEvent } from '../controller/types.js';
import type { AppConfig } from '../../config/index.js';
import type { LlmCallRow } from '../usage/llm-usage.repository.js';
import { contextTokensFromCalls } from '../sandbox/audit-session.js';
import {
  parsePlanResponse,
  renderBuildAfterPlanPreamble,
  renderPlanPrompt,
} from '../sandbox/plan-phase.js';
import {
  EMPTY_RUN_TOKENS,
  buildRunCost,
  sumTokens,
  type MediaSpendPrices,
} from '../sandbox/run-cost.js';
import {
  decideRefineSessionReuse,
  type SessionReuseDecision,
} from '../sandbox/session-reuse.js';
import type {
  AstraEngineRun,
  Lane,
  SandboxPipelineService,
} from '../sandbox/pipeline.service.js';
import type { MotionLevel } from './policy.js';

/**
 * What this phase reaches for on the pipeline, and nothing else. A `Pick`, so a
 * `this.` the move forgot to declare is a compile error.
 */
export type TurnDeps = Pick<
  SandboxPipelineService,
  | 'config'
  | 'generationRefinementTag'
  | 'llmUsage'
  | 'log'
  | 'projectsRepo'
>;

/**
 * Prices for a context that buys no media — the per-ENGINE cost, which is
 * OpenRouter spend only. fal spend belongs to the generation, not to an engine
 * turn, and is added once when the run total is assembled.
 */
export const MEDIA_PRICES_NONE: MediaSpendPrices = { videoUsdPerClip: 0, imageUsdPerImage: 0 };

/**
 * opencode's built-in read-only planning agent.
 *
 * Read-only is the whole point: the plan turn must not start writing files, and
 * this agent's own permissions enforce that rather than relying on the prompt
 * asking nicely.
 */
export const PLAN_AGENT = 'plan';

/**
 * Call-index band for the plan turn's ledger rows.
 *
 * The ledger is uniquely indexed on (run_id, call_index) and both the
 * plan turn and the build turn number their own calls from 0. Without a band,
 * one set is silently discarded by the ON CONFLICT DO NOTHING ingest — which
 * looks exactly like the planning turn being free.
 */
export const PLAN_CALL_INDEX_BASE = 1_000_000;

/**
 * The Controller watchdog budgets for ONE Astra turn. A motion (animated/3D)
 * build gets the raised ceilings: the watchdog's progress timer resets only on
 * inbound Astra events and opencode's bash tool streams none, so the heavy
 * `web-experience` template's cold `next build` can sit silent past the standard
 * no-progress budget and the pipeline SIGKILLs a perfectly healthy container
 * mid-gen; the extra scenes/assets also eat the wall-clock ceiling. Applies to
 * EVERY build turn (main gen, functionality audit, refine). Standard and mobile
 * turns keep today's values exactly, and the spend cap is never raised — cost is
 * still bounded by VESSEL_AGENT_MAX_SPEND_USD. Exported for unit testing.
 */
export function astraWatchdogBudgets(
  motionLevel: MotionLevel | undefined,
  agent: Pick<
    AppConfig['agent'],
    'noProgressMs' | 'maxWallclockMs' | 'motionNoProgressMs' | 'motionMaxWallclockMs'
  >,
): { noProgressMs: number; maxWallclockMs: number } {
  return motionLevel === 'animated' || motionLevel === '3d'
    ? { noProgressMs: agent.motionNoProgressMs, maxWallclockMs: agent.motionMaxWallclockMs }
    : { noProgressMs: agent.noProgressMs, maxWallclockMs: agent.maxWallclockMs };
}

/**
 * How long a build/repair turn may run WITHOUT WRITING A FILE, per motion level.
 *
 * The flat ceiling was the proximate cause of generation 996d1090's failure: a
 * `3d` build that also had a staged film was cancelled at exactly 600s with 194
 * reads and zero writes. Raising it is NOT the real fix — {@link WRITE_EARLY_RULE}
 * is, because a model that would not have written by minute ten usually will not
 * write by minute fifteen either, and every extra minute is spend. But the flat
 * value is genuinely mis-sized for one case, and this is that case:
 *
 * | motion   | prompt carries                                   | ceiling |
 * | -------- | ------------------------------------------------ | ------- |
 * | standard | the scaffold preamble                            | base    |
 * | animated | + MOTION_BASELINE_RULE, motion-and-3d skill      | base    |
 * | 3d       | + THREE_D_RULE (28 scenes), react-three-fiber,   | x1.5    |
 * |          |   and, with a film, the whole scroll-video block  |         |
 *
 * A `3d` build reads several thousand more tokens of contract before it can
 * responsibly write its first line, so its first write is legitimately later.
 * Only `3d` is raised — `animated` keeps today's value exactly, because nothing
 * has been measured to justify moving it.
 *
 * 1.5x rather than 2x deliberately: this arm exists to end runaway reading loops
 * (it is the one that would have ended web run-4 at ten minutes instead of
 * thirty-four), so it has to stay tight enough to still do that job. `0` on the
 * config value disables the arm entirely and is preserved through untouched.
 *
 * Exported for unit testing.
 */
export const THREE_D_NO_WRITE_MULTIPLIER = 1.5;

/** What one turn's LLM traffic actually cost in WALL TIME. See {@link summariseTurnThroughput}. */
export interface TurnThroughput {
  calls: number;
  outputTokens: number;
  /** First → last `callTs`, in ms. Excludes the first call's own latency (unknowable). */
  spanMs: number;
  /** `outputTokens / spanMs`. INCLUDES tool execution — see the note below. */
  tokensPerSecond: number;
  /** The single largest gap between consecutive calls, in ms. */
  slowestCallMs: number;
}

/**
 * Turn a turn's per-call events into the one number that answers "why did this
 * generation take an hour".
 *
 * Run 82b88e90 spent 48.6 of its 88 minutes inside LLM streams, and there was no
 * way to tell from any log whether that was the MODEL being slow (OpenRouter
 * serves `deepseek/deepseek-v4-pro` from 16 upstreams that differ by roughly 14x
 * in throughput, and we hard-pin to a two-entry order for PRICE reasons, not
 * speed) or simply a lot of steps. Guessing between those two would mean either
 * loosening a price pin that exists for a measured reason, or swapping the model
 * on a hunch. This measures it instead.
 *
 * > [!important] `tokensPerSecond` is a FLOOR, not the provider's rate.
 * > `callTs` marks when a step FINISHED, so each interval contains that call's
 * > generation AND whatever tool calls ran before the next one. A low number
 * > therefore means "slow provider OR tool-heavy turn"; a HIGH number rules the
 * > provider out. That asymmetry is the useful part, and it is why the raw
 * > inputs are reported alongside the ratio rather than replaced by it.
 *
 * Pure and total: no clock, no I/O. `null` when there is nothing to measure —
 * fewer than two calls leaves no interval to time.
 */
export function summariseTurnThroughput(calls: readonly AstraCallEvent[]): TurnThroughput | null {
  // NOT `Array.isArray(...)`: on a typed `readonly T[]` that predicate narrows to
  // `any[]`, which silently discards the element type and turns every field read
  // below into an unchecked `any` access.
  if (calls === null || calls === undefined || calls.length < 2) return null;

  const stamps: number[] = [];
  for (const c of calls) {
    const t = Date.parse(c.callTs);
    if (Number.isFinite(t)) stamps.push(t);
  }
  if (stamps.length < 2) return null;
  stamps.sort((a, b) => a - b);

  const spanMs = stamps[stamps.length - 1]! - stamps[0]!;
  // The FIRST call's tokens are excluded deliberately: its generation happened
  // before the first timestamp, so counting it would inflate the rate by
  // attributing tokens to an interval they were not produced in.
  const outputTokens = calls
    .slice(1)
    .reduce((sum, c) => sum + (Number.isFinite(c.tokens?.output) ? c.tokens.output : 0), 0);

  let slowestCallMs = 0;
  for (let i = 1; i < stamps.length; i += 1) {
    const gap = stamps[i]! - stamps[i - 1]!;
    if (gap > slowestCallMs) slowestCallMs = gap;
  }

  return {
    calls: calls.length,
    outputTokens,
    spanMs,
    tokensPerSecond: spanMs > 0 ? Math.round((outputTokens / spanMs) * 1000 * 10) / 10 : 0,
    slowestCallMs,
  };
}

export function astraNoWriteBudgetMs(
  motionLevel: MotionLevel | undefined,
  noWriteProgressMs: number,
): number {
  // 0 is the documented "disable this arm" value and must survive the scaling,
  // as must a NaN/negative that positiveInt would already have rejected upstream.
  if (!Number.isFinite(noWriteProgressMs) || noWriteProgressMs <= 0) return 0;
  return motionLevel === '3d'
    ? Math.round(noWriteProgressMs * THREE_D_NO_WRITE_MULTIPLIER)
    : noWriteProgressMs;
}

/**
 * Probe opencode's `GET /config` over the bridge IP — the same "is it up"
 * check `OpencodeClient.ping()` uses (Controller). Never throws. opencode
 * has no `/health` route (that was Anton/Dax/IC's convention).
 */
export async function probeAstraHealth(bridgeIp: string, port: number, timeoutMs = 2_000): Promise<boolean> {
  try {
    const res = await fetch(`http://${bridgeIp}:${port}/config`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return agentAnswered(res);
  } catch {
    return false;
  }
}

/**
 * The `is_refinement` value every ledger row of one generation must share.
 *
 * Precedence: what the caller stated > what the first turn of this generation
 * already latched > the persisted-session heuristic. The heuristic is last
 * because it is only trustworthy BEFORE this generation has written a session
 * id of its own — see the note on `resumeSessionId` in `runOneEngineAstra`.
 */
export function resolveRefinementTag(
  deps: TurnDeps,
  runId: string,
  explicit: boolean | undefined,
  resumeSessionId: string | null | undefined,
): boolean {
  if (typeof explicit === 'boolean') {
    deps.generationRefinementTag.set(runId, explicit);
    return explicit;
  }
  const latched = deps.generationRefinementTag.get(runId);
  if (typeof latched === 'boolean') return latched;
  const seeded = !!resumeSessionId;
  deps.generationRefinementTag.set(runId, seeded);
  return seeded;
}

/**
 * Should this refinement CONTINUE the project's opencode session?
 *
 * The expensive half of a refinement is not the edit — it is the model working
 * out what it is editing. A continued session already knows, so this decision
 * is the single biggest cost lever on the refine path.
 *
 * Fail-cold by construction: no repository, no persisted id, no recorded
 * context size, a different container, or an unreachable engine all resolve to
 * "start fresh", which is exactly what every refinement did before. The only
 * way to get a warm start is for every check to affirmatively pass, ending with
 * a live `GET /session/:id` against the engine we are about to drive.
 *
 * Named for the CLASS method it backs; `decideRefineSessionReuse` in this
 * scope is the pure decision helper in `sandbox/session-reuse.ts` that it
 * calls, and one scope cannot hold both.
 */
export async function resolveRefineSessionReuse(
  deps: TurnDeps,
  input: {
    projectId: string;
    platform: AstraPlatform;
    containerId: string;
    bridgeIp: string | null;
    port: number;
  },
): Promise<SessionReuseDecision> {
  if (!deps.projectsRepo || !input.bridgeIp) {
    return { resumeSessionId: null, reason: 'no_session' };
  }
  const [sessionId, meta] = await Promise.all([
    deps.projectsRepo.getAstraSessionFor(input.projectId, input.platform).catch(() => null),
    deps.projectsRepo.getAstraSessionMeta(input.projectId, input.platform).catch(() => null),
  ]);
  const client = new OpencodeClient({
    baseUrl: `http://${input.bridgeIp}:${input.port}`,
    directory: '/app',
    workspaceId: input.projectId,
  });
  return decideRefineSessionReuse({
    sessionId,
    meta,
    containerId: input.containerId,
    probeLive: (id) => client.sessionExists(id),
  });
}

/**
 * One read-only planning turn, ahead of the build.
 *
 * Returns the session it ran in, so the caller can continue it — that shared
 * session IS the mechanism by which the builder gets the plan, and without it
 * this turn would be an expensive no-op.
 *
 * The user sees only the short half of the response. The full plan stays in
 * the session, unshown: it is written for the model, at whatever length the
 * decisions need, and pasting that into a chat bubble is precisely the "huge
 * dump" this two-part format exists to avoid.
 */
export async function runPlanTurn(
  deps: TurnDeps,
  bridgeIp: string,
  spec: {
    port: number;
    platform: AstraPlatform;
    projectId: string;
    runId: string;
    userId: string;
    /** Generation-wide ledger tag — see `runOneEngineAstra`'s `isRefinement`. */
    isRefinement?: boolean | undefined;
    prompt: string;
    outputDir: string;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
    abortSignal?: AbortSignal | undefined;
  },
  budgets: { noProgressMs: number; maxWallclockMs: number },
): Promise<{ sessionId: string; summary: string | null } | null> {
  spec.onChunk?.('[plan] working out what to build\n');
  const res = await runAstraOverHttp({
    host: bridgeIp,
    port: spec.port,
    platform: spec.platform,
    projectId: spec.projectId,
    generationId: spec.runId,
    userId: spec.userId,
    prompt: renderPlanPrompt(spec.prompt),
    directory: spec.outputDir,
    agent: PLAN_AGENT,
    maxSpendUsd: deps.config.agent.maxSpendUsd,
    spendWinddownRatio: deps.config.agent.spendWinddownRatio,
    noProgressMs: budgets.noProgressMs,
    maxWallclockMs: budgets.maxWallclockMs,
    // The plan's own tool calls and thinking stream to the client like any
    // other turn — watching it decide is most of the value of showing a plan
    // at all. Only the RESPONSE is filtered down to its short half.
    onEvent: (name, data) => spec.onEvent?.(name, data),
    log: deps.log,
    ...(spec.abortSignal ? { abortSignal: spec.abortSignal } : {}),
  });

  // The plan turn's own spend, to the ledger.
  //
  // It runs through runAstraOverHttp DIRECTLY rather than through
  // runOneEngineAstra, which is where per-call rows are normally persisted —
  // so without this the planning turn would be the one part of a generation
  // that costs real money and appears nowhere in the cost breakdown. Tagged
  // astra_plan so the panel can show what planning is actually worth.
  if (deps.llmUsage && res.calls.length > 0) {
    // Same generation-wide tag the build turn writes — a hardcoded `false`
    // here would mis-label the plan turn of a genuine refinement and put a
    // disagreeing row in a generation that must speak with one voice.
    const isRefinement = resolveRefinementTag(deps, spec.runId, spec.isRefinement, null);
    const planRows = res.calls.map((c) => {
      const promptTokens = c.tokens.input + c.tokens.cache.read;
      const completionTokens = c.tokens.output + c.tokens.reasoning;
      return {
        run_id: spec.runId,
        workspace_id: spec.projectId,
        user_id: spec.userId,
        is_refinement: isRefinement,
        // OFFSET. The plan turn numbers its calls from 0, and so does the
        // build turn that follows it in the same generation — and the ledger
        // is uniquely indexed on (run_id, call_index), so writing them
        // raw would make the idempotent ingest silently drop one set of rows.
        // Lane build turns own 0..N, side calls own the negatives, and the
        // plan turn owns this band.
        call_index: PLAN_CALL_INDEX_BASE + c.callIndex,
        agent: 'astra',
        stage: 'astra_plan',
        units: null,
        provider: c.provider,
        model: c.model,
        input_tokens: c.tokens.input,
        cached_input_tokens: c.tokens.cache.read,
        cache_creation_tokens: c.tokens.cache.write,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        cost_usd: c.costUsd.toFixed(6),
        latency_ms: null,
        finish_reason: c.finishReason,
        is_fallback: false,
        call_ts: c.callTs,
        // PROVIDER TRUTH — declared absent rather than left implicit.
        // opencode's `step-finish` part carries no provider request id, no
        // upstream provider and no served model (its schema is
        // {id, sessionID, messageID, type, reason, snapshot?, cost, tokens},
        // and publish-llm-event.ts drops providerMetadata on that branch), so
        // an engine row cannot observe any of them. `cost_usd` above is
        // spend-watchdog rate-table arithmetic, which is exactly what
        // 'table' means: right only while the model attribution is right.
        // See migration 059 for the remaining-gap note.
        provider_gen_id: null,
        provider_name: null,
        served_model: null,
        cost_source: 'table' as const,
      };
    });
    await deps.llmUsage
      .insertCallEvents(planRows)
      .catch((err: unknown) =>
        deps.log.warn(
          { err, projectId: spec.projectId, runId: spec.runId },
          'plan_turn_ledger_write_failed',
        ),
      );
  }

  if (!res.sessionId) return null;
  const parsed = parsePlanResponse(res.text ?? '');
  if (parsed.summary) {
    spec.onChunk?.(`\n${parsed.summary}\n\n`);
    // FLAT, and `engine: 'astra'`. It used to be
    // `{ engine: 'web', data: { summary } }` — the ENGINE lane's nested
    // envelope, which is right for the events that lane invented
    // (`agent_progress` buries its text at `data.thinking`) and wrong for this
    // one: `plan_ready` is a CONTRACT name, `StreamPlanReadyPayload` declares
    // `{ engine, summary }` at the top level, and this is its only producer
    // anywhere. A client reading the declared shape found no summary and
    // rendered no plan (T103). Nothing else consumes it — the API never reads
    // its own `plan_ready` back, and the panel is the only reader — so there is
    // no old shape to keep alive beside the correct one.
    spec.onEvent?.(
      'plan_ready',
      JSON.stringify({ engine: 'astra', summary: parsed.summary }),
    );
  }
  deps.log.info(
    {
      projectId: spec.projectId,
      runId: spec.runId,
      sessionId: res.sessionId,
      planChars: parsed.plan.length,
      hadSummary: parsed.summary !== null,
      spentUsd: res.spentUsd,
    },
    'astra_plan_turn',
  );
  return { sessionId: res.sessionId, summary: parsed.summary };
}

/**
 * Phase 2 (hot path, Astra) — drive ONE resolved engine slot over opencode's
 * HTTP surface (Controller's `runAstraOverHttp`) and stream its SSE back via
 * onChunk/onEvent. Replaces `runOneEngineHttp`/`runEngineOverHttp` (kept below,
 * unused from this call site — P4 deletes them along with the Anton/Dax
 * containers and the docker-exec recovery path). Unlike the old path, a
 * connect failure here is NOT retried via docker-exec — that whole recovery
 * mechanism is intentionally not ported; an unreachable opencode endpoint is
 * reported as a clean failure of this run. An engine-reported failure is
 * returned as a value, NOT a throw, so allSettled semantics hold.
 */
export async function runOneEngineAstra(
  deps: TurnDeps,
  spec: {
    /** Reachable container address; null ⇒ no HTTP endpoint to drive at all. */
    bridgeIp: string | null;
    port: number;
    /** Docker container id — needed to restart opencode on the resume path. */
    containerId: string;
    engine: Lane;
    platform: AstraPlatform;
    /**
     * Effective motion level of THIS workspace (web-only — a mobile engine is
     * always 'standard'). Only picks the watchdog budgets; absent ⇒ 'standard'.
     */
    motionLevel?: MotionLevel | undefined;
    projectId: string;
    runId: string;
    userId: string;
    prompt: string;
    /**
     * Run the read-only `plan` agent first, in the SAME session, and build to
     * its plan.
     *
     * Opt-in per call rather than global, because most callers must NOT plan:
     * the clean-build and backend repair loops are already working from a
     * concrete error, and a planning turn there would spend money re-deciding
     * a structure that is not the problem. Only a fresh generation asks for it.
     */
    planFirst?: boolean | undefined;
    /**
     * Ledger tag for this turn (`astra_build`, `astra_repair`, `astra_audit`).
     * Defaults to `astra_build`.
     */
    stage?: string | undefined;
    /**
     * Is the GENERATION this turn belongs to a refinement?
     *
     * Stated by the caller, because only the caller knows. It used to be
     * inferred per-turn from "does this project already have a persisted Astra
     * session?", which is wrong in a way that is invisible until you read the
     * ledger: the BUILD turn of a fresh generation persists a session id, so
     * every LATER turn of that SAME generation — the clean-build, backend and
     * visual repair rounds — read it back and tagged themselves `is_refinement`.
     * A first-ever generation therefore produced a mix of true and false rows,
     * and the panel's `bool_or` over them badged generation 1 as a REFINEMENT.
     *
     * Absent ⇒ inherited from the first turn of the same generation, falling
     * back to the session lookup. See `resolveRefinementTag`.
     */
    isRefinement?: boolean | undefined;
    outputDir: string;
    /**
     * CONTINUE this opencode session instead of creating a fresh one.
     *
     * Two callers set it, for the same reason (a warm session already knows the
     * code, so the turn skips re-discovery entirely) but with different proof
     * that the session is live:
     *   • the functionality-audit turn — the session was created by THIS pipeline
     *     invocation moments ago, so liveness is structural.
     *   • a refinement — liveness is PROBED (`decideRefineSessionReuse` →
     *     `OpencodeClient.sessionExists`), because a persisted id is not live
     *     after a container recycle.
     * Both go through the same headroom gate in `session-reuse.ts`. The Controller
     * re-probes as a safety net and silently opens a fresh session if the id has
     * gone away between our check and the prompt.
     */
    resumeSessionId?: string | undefined;
    /**
     * The prompt assumes the resumed session is warm, so a silent fallback to a
     * fresh session is not acceptable — see `AstraRunSpec.requireResume`. The
     * turn returns `resumeUnavailable` having done nothing, and the caller
     * retries with a prompt built for a cold session.
     */
    requireResume?: boolean | undefined;
    /**
     * Is this engine the project's PRIMARY surface? Only the primary writes the
     * scalar `projects.astra_session_id`/`platform` columns; every engine always
     * writes its own key in the per-platform `astra_sessions` map. For a one-shot
     * 'both' run the two engines drive CONCURRENTLY against the same row, so
     * without this the mobile engine's callback would clobber the web engine's
     * pointer AND flip the project's platform to 'mobile' (last write wins), and
     * a later resume would regenerate an arbitrary half. Web is the primary
     * surface of a dual project — the same rule migration 034 backfilled with.
     * Defaults to TRUE ⇒ single-engine runs are byte-identical to before.
     */
    primarySession?: boolean | undefined;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
    abortSignal?: AbortSignal | undefined;
  },
): Promise<AstraEngineRun> {
  const failClean = (reason: string): AstraEngineRun => {
    deps.log.warn(
      { engine: spec.engine, platform: spec.platform, bridgeIp: spec.bridgeIp, port: spec.port, reason },
      'astra_drive_failed_no_fallback',
    );
    spec.onChunk?.(`[astra] ${reason}\n`);
    return {
      engine: spec.engine,
      exitCode: -1,
      outputDir: spec.outputDir,
      // A turn that never drove opencode emitted no response at all, so it
      // cannot have been cut off by the output cap.
      truncated: false,
      // A turn that never drove opencode spent nothing and moved no tokens —
      // so it cannot have breached, or approached, the budget either.
      llmUsd: 0,
      tokens: { ...EMPTY_RUN_TOKENS, cache: { ...EMPTY_RUN_TOKENS.cache } },
      killed: false,
      timedOut: false,
      spendCapped: false,
      spendWinddown: false,
      sessionId: null,
      contextTokens: 0,
    };
  };

  if (!spec.bridgeIp) {
    // No bridge IP at all (rare — IPAM lag / reaped container). The old
    // Anton/Dax path fell back to docker-exec here; that recovery mechanism
    // is removed with the Anton/Dax containers in P4, so this is now a
    // clean failure rather than a docker-exec retry.
    return failClean('no reachable container address — cannot drive opencode');
  }

  // PER-ENGINE read. A dual project holds one session per platform, so "is this
  // a refinement?" must be answered for THIS engine's half — the web half being
  // a refinement says nothing about the mobile half that is being added.
  //
  // NOT a billing tag on its own — see `resolveRefinementTag`. This lookup is
  // SELF-POLLUTING within a generation (the build turn persists the session id
  // that a later repair turn then reads back), so it is only ever the SEED for
  // the generation-wide answer, never the per-turn answer.
  const resumeSessionId = deps.projectsRepo
    ? await deps.projectsRepo
        .getAstraSessionFor(spec.projectId, spec.platform)
        .catch((err: unknown) => {
          deps.log.warn({ err, projectId: spec.projectId }, 'astra_session_lookup_failed');
          return null;
        })
    : null;

  // No-progress + wall-clock ceilings for this turn — raised for a motion
  // (animated/3D) build, unchanged for everything else.
  const budgets = astraWatchdogBudgets(spec.motionLevel, deps.config.agent);

  // Session handling. `resumeSessionId` above is read for the is_refinement
  // billing tag only — whether this turn actually CONTINUES a session is
  // `spec.resumeSessionId`, decided by the caller.
  //
  // A resume is never assumed. A warm container boots opencode against an EMPTY
  // /app and keeps that empty session DB open after hydrate, so a persisted
  // `astra_session_id` is frequently NOT live in the running process; prompting
  // a dead id 404s and the turn silently does nothing. Rather than restart
  // opencode to make it re-read the hydrated DB (tried, and unreliable in prod
  // — `restart_opencode_health_timeout` left containers with a dead engine),
  // the caller PROBES `GET /session/:id` and only passes an id that answered.
  // When the probe says no, the turn opens a fresh session against the hydrated
  // /app — correct, because opencode reads the project files per-request via
  // ?directory= — and the caller hands it a workspace index instead
  // (project-context.ts) so it still does not have to go exploring.
  // PLAN BEFORE BUILD.
  //
  // Runs against the read-only `plan` agent and returns a session id, which is
  // then handed to the build turn below as `resumeSessionId` — so the builder
  // continues the SAME conversation and already has the plan as its own last
  // message. That is why the plan text is not re-injected into the build
  // prompt: doing so would pay for the same tokens twice and demote a decision
  // the model made into reference material it may ignore.
  //
  // Entirely best-effort. Any failure — the agent is unavailable, the response
  // is unparseable, the budget is gone — falls through to the unchanged
  // one-shot build. A planning step must never be the reason a build does not
  // happen.
  let planSessionId: string | undefined;
  let buildPrompt = spec.prompt;
  const planBridgeIp = spec.bridgeIp;
  if (
    spec.planFirst &&
    deps.config.agent.planPhaseEnabled &&
    planBridgeIp &&
    !spec.abortSignal?.aborted
  ) {
    const planned = await runPlanTurn(deps, planBridgeIp, spec, budgets).catch((err: unknown) => {
      deps.log.warn(
        { err, projectId: spec.projectId, runId: spec.runId },
        'astra_plan_turn_failed_continuing',
      );
      return null;
    });
    if (planned?.sessionId) {
      planSessionId = planned.sessionId;
      buildPrompt = renderBuildAfterPlanPreamble() + spec.prompt;
    }
  }

  const res = await runAstraOverHttp({
    host: spec.bridgeIp,
    port: spec.port,
    platform: spec.platform,
    projectId: spec.projectId,
    generationId: spec.runId,
    userId: spec.userId,
    prompt: buildPrompt,
    directory: spec.outputDir,
    // The plan turn's session wins when there is one: continuing it is what
    // puts the plan in the builder's context.
    resumeSessionId: planSessionId ?? spec.resumeSessionId,
    // When the caller built a prompt that ASSUMES a warm session, a silent
    // substitution would run "you already know this project" against a blank
    // one. Report instead, so the caller can rebuild and retry cold.
    ...(spec.requireResume ? { requireResume: true } : {}),
    onSessionId: (sid) => {
      if (!deps.projectsRepo) return;
      void deps.projectsRepo
        .setAstraSession(spec.projectId, sid, spec.platform, {
          primary: spec.primarySession !== false,
        })
        .catch((err: unknown) => {
          deps.log.warn({ err, projectId: spec.projectId }, 'astra_session_persist_failed');
        });
    },
    onChunk: spec.onChunk,
    onEvent: spec.onEvent,
    abortSignal: spec.abortSignal,
    maxSpendUsd: deps.config.agent.maxSpendUsd,
    spendWinddownRatio: deps.config.agent.spendWinddownRatio,
    noProgressMs: budgets.noProgressMs,
    maxWallclockMs: budgets.maxWallclockMs,
    // Liveness ceiling, not a budget — deliberately outside astraWatchdogBudgets
    // (which sizes the STALL window per motion level). Every turn gets the same
    // per-tool ceiling regardless of motion.
    toolExecutionMs: deps.config.agent.toolExecutionMs,
    // RUNAWAY CAP — the arm that would have ended web run-4 at 10 minutes
    // instead of 34. Every turn this method drives (build, and each gate's
    // repair) exists to CHANGE files, so "no write in N minutes" is a
    // well-defined failure for all of them. The plan turn does not come
    // through here (runPlanTurn), which is what keeps a turn that writes
    // nothing by design out of the arm's way.
    //
    // Scaled for `3d`, which carries several thousand more tokens of contract
    // (THREE_D_RULE + the scroll-video block) before its first responsible
    // write — see astraNoWriteBudgetMs for why only that level moves.
    noWriteProgressMs: astraNoWriteBudgetMs(
      spec.motionLevel,
      deps.config.agent.noWriteProgressMs,
    ),
    log: deps.log,
  });

  // THE SPEED MEASUREMENT. One line per turn, so the next slow generation is
  // diagnosable from the log instead of re-derived by hand from timestamps.
  // See summariseTurnThroughput for why a LOW rate is ambiguous and a HIGH one
  // is not.
  const throughput = summariseTurnThroughput(res.calls);
  if (throughput) {
    deps.log.info(
      {
        projectId: spec.projectId,
        runId: spec.runId,
        engine: spec.engine,
        motionLevel: spec.motionLevel,
        model: res.calls[0]?.model ?? null,
        provider: res.calls[0]?.provider ?? null,
        ...throughput,
      },
      'astra_turn_throughput',
    );
  }

  // Persist the per-call token/cost ledger to llm_call_events (the Tokens
  // tab). Best-effort — a failure here must never fail the generation.
  // Idempotent on (run_id, call_index) so a replay is safe.
  if (deps.llmUsage && res.calls.length > 0) {
    const isRefinement = resolveRefinementTag(
      deps,
      spec.runId,
      spec.isRefinement,
      resumeSessionId,
    );
    const rows: LlmCallRow[] = res.calls.map((c) => {
      const promptTokens = c.tokens.input + c.tokens.cache.read;
      const completionTokens = c.tokens.output + c.tokens.reasoning;
      return {
        run_id: spec.runId,
        workspace_id: spec.projectId,
        user_id: spec.userId,
        is_refinement: isRefinement,
        call_index: c.callIndex,
        agent: 'astra',
        // Which KIND of engine turn this was, so the cost breakdown can
        // separate the build from the repair rounds and the plan. Without it
        // every engine call reads as one undifferentiated blob and the most
        // useful question — how much went on fixing what the build got wrong —
        // has no answer.
        stage: spec.stage ?? 'astra_build',
        units: null,
        provider: c.provider,
        model: c.model,
        input_tokens: c.tokens.input,
        cached_input_tokens: c.tokens.cache.read,
        cache_creation_tokens: c.tokens.cache.write,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        cost_usd: c.costUsd.toFixed(6),
        latency_ms: null,
        finish_reason: c.finishReason,
        is_fallback: false,
        call_ts: c.callTs,
        // See the identical block on the plan-turn rows above: the engine
        // stream cannot observe provider identity, and `cost_usd` here is
        // rate-table math.
        provider_gen_id: null,
        provider_name: null,
        served_model: null,
        cost_source: 'table' as const,
      };
    });
    await deps.llmUsage.insertCallEvents(rows).catch((err: unknown) => {
      deps.log.warn(
        { err, projectId: spec.projectId, runId: spec.runId },
        'llm_call_events_persist_failed',
      );
    });
  } else if (deps.llmUsage && res.outcome === 'completed') {
    // AN UNMETERED TURN IS NOW LOUD.
    //
    // This branch did not exist. A turn that completed with an empty ledger
    // took the `if` and fell out the bottom in perfect silence, so the only
    // symptom was a generation_terminal whose llm_usd was implausibly small —
    // which is exactly how refine 857a7925 was billed 2 credits for a turn
    // with no trace of it anywhere. `llm_call_events_persist_failed` below
    // fires only on a DB error and could never have covered this: nothing was
    // ever handed to the DB.
    //
    // Not an error: the run itself succeeded and must not be failed for a
    // telemetry hole. But it is a defect every time, so it says so.
    deps.log.warn(
      {
        projectId: spec.projectId,
        runId: spec.runId,
        engine: spec.engine,
        stage: spec.stage ?? 'astra_build',
        isRefinement: spec.isRefinement === true,
        resumedSession: Boolean(resumeSessionId),
        sessionId: res.sessionId,
      },
      'llm_call_events_missing_for_completed_turn',
    );
  }

  // Record how full this session now is, so the NEXT turn (a refinement, in a
  // later request and often a later process) can decide whether continuing it
  // beats starting cold. Without this the decision has no input and every
  // refinement is forced to start blind. Best-effort: a failure here only costs
  // the next turn its warm start.
  if (deps.projectsRepo && res.sessionId) {
    const contextTokens = contextTokensFromCalls(res.calls);
    if (contextTokens > 0) {
      await deps.projectsRepo
        .setAstraSessionMeta(spec.projectId, spec.platform, {
          contextTokens,
          containerId: spec.containerId,
        })
        .catch((err: unknown) => {
          deps.log.warn({ err, projectId: spec.projectId }, 'astra_session_meta_persist_failed');
        });
    }
  }

  if (res.connectFailed) {
    return failClean(`opencode endpoint unreachable at ${spec.bridgeIp}:${spec.port}`);
  }

  // A permission the sandbox refused on the model's behalf. Never expected on
  // a healthy turn: the sealed config allows everything a generation legitimately
  // needs, so a denial means the engine reached for something outside it — and
  // the alternative to refusing is waiting forever, which is what cost
  // generation 70db5940 twelve silent minutes. Logged against the GENERATION id
  // (the Controller only knows the session id) so the two halves join up.
  if (res.permissionDenials.length > 0) {
    deps.log.warn(
      {
        projectId: spec.projectId,
        runId: spec.runId,
        sessionId: res.sessionId,
        denials: res.permissionDenials,
      },
      'astra_permission_denied',
    );
  }

  // Map the Astra outcome onto the existing perEngine shape: exitCode 0 =
  // success, non-zero = failed; killed = client-cancelled (skips finalize);
  // timedOut = the Controller's spend/no-progress/wall-clock watchdog killed
  // it (also skips finalize, but must never be read as a user cancel — see
  // `cancelled` above in runGenerationInWarmContainer). The Controller only
  // ever reports outcome:'completed' when sawTerminal is true (see
  // session.ts) — a run that ended without a clean terminal is already
  // 'failed', so no extra check is needed here.
  return {
    engine: spec.engine,
    exitCode: res.outcome === 'completed' ? 0 : -1,
    outputDir: spec.outputDir,
    killed: res.cancelled,
    timedOut: res.timedOut,
    // Budget signals, surfaced so the verification/repair loops can stop
    // opening new fronts. `spendCapped` used to be set by the Controller and
    // read by nobody: a run killed at the cap simply ended, and whatever
    // half-written state was on disk shipped as the finished app.
    spendCapped: res.spendCapped,
    spendWinddown: res.spendWinddown,
    // Cut off by the per-response output cap with its continuations spent. The
    // exitCode below is still 0 — the HTTP call returned 200 and the session
    // went idle — so without this the turn is indistinguishable from one that
    // finished, which is exactly how feb1c2c2 shipped a starter template.
    truncated: res.truncated,
    // Session seam for a follow-up turn in the SAME opencode process (the
    // functionality audit). `contextTokens` is the LAST metered step's prompt
    // size — the cheapest true measure of how full the session is (a token SUM
    // would over-count wildly, since every step re-sends the conversation).
    sessionId: res.sessionId,
    contextTokens: contextTokensFromCalls(res.calls),
    ...(res.resumeUnavailable ? { resumeUnavailable: true } : {}),
    // The metered truth for this turn. `spentUsd` is what the spend cap
    // enforced against, so it wins over re-summing the per-call costs.
    llmUsd: buildRunCost({
      calls: res.calls,
      spentUsd: res.spentUsd,
      prices: MEDIA_PRICES_NONE,
    }).llmUsd,
    tokens: sumTokens(res.calls),
  };
}
