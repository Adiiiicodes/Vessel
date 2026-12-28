// spend-watchdog.ts (D9) — the cost stop-button the harness doesn't provide.
//
// The harness ships NO spend cap. Under the previous (opencode) harness its
// `cost` field was also 0 in the sealed container (Phase 0); the current one
// prices a step from the rates in the sealed config, which is not a cap and is
// not what is billed. So we METER TOKENS OURSELVES: sum the token
// counts off every `step-finish`, price them with our own rate table, and enforce
//   1. a per-run hard USD cap,
//   2. a no-progress watchdog (stall ⇒ breach; the ONESHOT / StuckLoop killer),
//   3. a wall-clock ceiling,
//   4. a BLOCKED arm: a turn parked on an unanswered permission ask is stalled,
//      not busy, and is reaped on a short fuse of its own (`permissionAskMs`).
// On breach we fire `onBreach(reason)`; the driver then aborts the session and the
// pipeline SIGKILLs the container on a short grace timer (a wedged provider call
// won't yield to a cooperative abort).
//
// Rates are per-TOKEN (USD) and live in `model-pricing.ts` — see that file for
// where they come from and, in particular, for why cache reads are NOT priced at
// OpenRouter's published discount.
//
// FAIL CLOSED: an unknown model prices at a deliberately expensive default so the
// cap trips EARLY rather than letting an unpriced run bill unbounded (D9).

import type { AstraTokens } from './types.js';
import { emptyTokens } from './types.js';
import { priceTokens, rateFor, RATES, type RateTable } from './model-pricing.js';

// Rates, the rate lookup and the pricing function now live in `model-pricing.ts`
// — ONE list, shared with the container's own config table, which used to be a
// hand-maintained second copy and had drifted from both this file and from
// OpenRouter. Re-exported here because this module's rate vocabulary is what
// callers and tests already import.
export { priceTokens, rateFor, RATES };
export type { RateTable };

export type BreachReason =
  | 'spend_cap'
  | 'no_progress'
  | 'wallclock'
  | 'tool_timeout'
  | 'no_write_progress'
  /**
   * A permission ask or a question nobody answered before its fuse ran out.
   *
   * Split out of `no_progress` by T098, and the split is the whole reason it is
   * worth having. When nothing could answer an ask, "blocked" and "stalled" were
   * the same event and one name was enough. Now a human is asked, and a human
   * not answering is an ORDINARY outcome — they closed the tab, they went to
   * lunch — while a model emitting nothing for three minutes is still a defect.
   * Reporting both as `timed_out` would put the two in the same bucket in the
   * `runs` table, which is the table anyone asking "how often does this break"
   * counts.
   */
  | 'permission_unanswered'
  /**
   * The provider kept refusing or failing the model call and the engine kept
   * retrying it.
   *
   * Its own arm because none of the others can see it. Each retry publishes a
   * status event, so the turn is not silent; no tool is in flight, so the tool
   * ceiling does not apply; a retry costs nothing, so the spend cap never moves.
   * A turn can therefore sit in a retry loop until the wall clock — half an
   * hour — while the person watching it is shown a spinner.
   */
  | 'provider_failures';

/** Default ceiling on ONE tool execution (see `toolExecutionMs`). */
export const DEFAULT_TOOL_EXECUTION_MS = 900_000;

/**
 * Default ceiling on a turn BLOCKED on a permission ask (see `permissionAskMs`).
 *
 * The host-side responder answers a legitimate ask in well under a second, so
 * reaching this at all means the reply never landed — a broken reply route, an
 * ask shape we do not understand, a harness version whose event we cannot parse.
 * One minute is long enough that no real reply loses a race with it and short
 * enough that the failure is visible while someone is still watching.
 */
export const DEFAULT_PERMISSION_ASK_MS = 60_000;

export interface SpendWatchdogOptions {
  /** opencode model ref, e.g. `openrouter/deepseek/deepseek-v4-pro`. */
  model: string;
  maxSpendUsd: number;
  noProgressMs: number;
  maxWallclockMs: number;
  /**
   * Ceiling on a SINGLE tool execution (VESSEL_AGENT_TOOL_EXECUTION_TIMEOUT_MS).
   *
   * A tool call the harness is still executing counts as liveness: opencode
   * emits one `tool` part at `running` and then streams NOTHING until the call
   * returns, so a legitimately long bash (Metro bundling a large monorepo, a
   * cold `next build`) looks identical to a stall and the no-progress arm kills
   * a perfectly healthy engine. While ≥1 tool is in flight the no-progress
   * check is suppressed and THIS budget bounds the run instead — so a genuinely
   * wedged tool is still reaped, just on a much longer fuse.
   *
   * Defaults to DEFAULT_TOOL_EXECUTION_MS. Never below noProgressMs (a shorter
   * tool ceiling would re-create the bug it exists to fix).
   */
  toolExecutionMs?: number | undefined;
  /**
   * How long a BLOCKED turn may sit before the stall arm reaps it
   * (VESSEL_AGENT_PERMISSION_ASK_TIMEOUT_MS).
   *
   * A tool call waiting on a permission reply is not executing — it is parked on
   * a Deferred that only an HTTP reply can settle. It nevertheless emits the
   * same `running` tool part as a real execution, which is why it inherited the
   * `toolExecutionMs` liveness relaxation above and bought itself 15 minutes of
   * silence instead of being reaped at `noProgressMs`. That is exactly what
   * happened to generation 70db5940 on 2026-08-03: 12m06s of nothing, no breach,
   * and the only thing that ended the run was the container being destroyed.
   *
   * So a blocked run gets its OWN, short deadline, measured from the moment the
   * ask arrived rather than from `lastProgressAt` — unrelated chatter on the
   * event stream must not be able to keep a deadlocked turn alive. Clamped to
   * `noProgressMs` so it can never fire LATER than the ordinary stall arm.
   * Defaults to DEFAULT_PERMISSION_ASK_MS.
   */
  permissionAskMs?: number | undefined;
  /**
   * Is somebody actually able to answer an ask on this turn?
   *
   * true ⇒ `permissionAskMs` is honoured as given, because the wait is a person
   * thinking rather than a deadlock. false (the default) ⇒ it is clamped to
   * `noProgressMs`, because nothing is coming.
   */
  permissionAskAnswerable?: boolean | undefined;
  /**
   * How long a BUILDING turn may run without writing a single file
   * (VESSEL_AGENT_NO_WRITE_PROGRESS_TIMEOUT_MS). Undefined/0 disables the arm.
   *
   * Every other arm here measures *activity*, and web run-4 had plenty of it:
   * 34 minutes and ~$0.90 of tool calls chasing errors that were not there,
   * with the last `file_write` 37 minutes before the run went quiet. Tool calls
   * kept the stall arm reset, each individual call finished well inside the
   * tool ceiling, and the spend cap sat above what the whole thing cost. Every
   * watchdog in the family was working exactly as designed and none of them
   * could see it, because a reading loop and a repair loop are indistinguishable
   * by activity alone. What separates them is that a repair eventually EDITS
   * something.
   *
   * So this arm measures *product*: time since the last write/edit/patch. It is
   * opt-in per turn because a plan or audit turn writes nothing by design — it
   * is passed only for turns whose job is to change files.
   */
  noWriteProgressMs?: number | undefined;
  /**
   * How many CONSECUTIVE provider failures end the turn. 0/absent disables the
   * arm. "Consecutive" is reset by any metered model call (`providerSucceeded`).
   */
  maxConsecutiveProviderFailures?: number | undefined;
  /**
   * The streak must ALSO have lasted this long. Three failures in two seconds is
   * a network blip the engine's own backoff rides out; three spread over two
   * minutes is an outage. 0/absent ⇒ the count alone decides.
   */
  providerFailureWindowMs?: number | undefined;
  onBreach: (reason: BreachReason, detail: { spentUsd: number }) => void;
  /**
   * Fraction of `maxSpendUsd` at which the run enters WIND-DOWN — the point
   * where the remaining budget should be spent finishing what exists rather
   * than starting anything new.
   *
   * WHY THIS EXISTS. Breaching the cap kills the turn outright, and the caller
   * kept whatever happened to be on disk at that instant. A run that spent its
   * last dollar half-way through writing a new section therefore handed the user
   * an app in a state no one designed: worse than either finishing OR never
   * starting. Nothing downstream even read `spendCapped`, so it shipped silently.
   *
   * Wind-down is the early warning that lets the caller stop opening new fronts
   * — extra repair rounds, further verification passes — while there is still
   * budget left to leave the workspace coherent.
   *
   * Absent or out of (0, 1] ⇒ the arm never fires and behaviour is exactly as
   * before.
   */
  winddownRatio?: number | undefined;
  /**
   * Fired ONCE, the first tick at or past the wind-down threshold. Advisory: it
   * never stops the run. Absent ⇒ no wind-down signal.
   */
  onWinddown?: ((detail: { spentUsd: number; maxSpendUsd: number }) => void) | undefined;
  /** Injectable clock for tests (ms). Defaults to Date.now. */
  now?: () => number;
}

export class SpendWatchdog {
  private readonly opts: SpendWatchdogOptions;
  private readonly rate: RateTable;
  private readonly knownModel: boolean;
  private readonly now: () => number;
  private readonly toolExecutionMs: number;
  private readonly permissionAskMs: number;
  /** 0 ⇒ the write-progress arm is disabled for this turn. */
  private readonly noWriteProgressMs: number;

  private tokensAcc: AstraTokens = emptyTokens();
  private spent = 0;
  private startedAt = 0;
  private lastProgressAt = 0;
  /** When this turn last WROTE a file. Seeded to the turn start. */
  private lastWriteAt = 0;
  private breached: BreachReason | null = null;
  private consecutiveProviderFailures = 0;
  /** When the current failure streak began, or null when there is none. */
  private providerFailureStreakAt: number | null = null;
  private readonly maxConsecutiveProviderFailures: number;
  private readonly providerFailureWindowMs: number;
  private interval: ReturnType<typeof setInterval> | null = null;
  /** Tool call key → the ms timestamp it went in flight. */
  private readonly inflightTools = new Map<string, number>();
  /** Permission request id → the ms timestamp the turn became BLOCKED on it. */
  private readonly blockedAsks = new Map<string, number>();
  /**
   * Absolute wind-down threshold in USD, or null when the arm is disabled.
   * Resolved once in the constructor so a nonsense ratio can never produce a
   * NaN comparison that silently never fires (or fires on every tick).
   */
  private readonly winddownUsd: number | null;
  /** Latched so `onWinddown` fires exactly once per run. */
  private winddownFired = false;

  constructor(opts: SpendWatchdogOptions) {
    this.opts = opts;
    const { rate, known } = rateFor(opts.model);
    this.rate = rate;
    this.knownModel = known;
    this.now = opts.now ?? (() => Date.now());
    const tool = opts.toolExecutionMs;
    // Clamp to ≥ noProgressMs: a tool ceiling shorter than the stall budget
    // would reap a long tool EARLIER than the arm it is meant to relax.
    this.toolExecutionMs = Math.max(
      opts.noProgressMs,
      typeof tool === 'number' && Number.isFinite(tool) && tool > 0 ? tool : DEFAULT_TOOL_EXECUTION_MS,
    );
    // THE CLAMP HOLDS ONLY WHILE NOTHING CAN ANSWER.
    //
    // It reads `≤ noProgressMs: a BLOCKED turn must never outlive the ordinary
    // stall budget`, the opposite of the tool ceiling above, and it was right on
    // the premise it was written under: a tool waiting for an answer NOBODY WILL
    // GIVE is the definition of a stall, so letting it outlive the stall budget
    // would be letting a deadlock hide behind a configuration value.
    //
    // T098 changed the premise for one caller. When the ask is on a user's
    // screen, waiting IS the feature, and three minutes is not a human
    // timescale — a person reading a diff before approving an edit will lose
    // that race routinely. `permissionAskAnswerable` says which world this turn
    // is in, and it defaults to FALSE, so every headless caller keeps the clamp
    // and keeps it by default rather than by remembering to ask for it.
    const ask = opts.permissionAskMs;
    const askMs =
      typeof ask === 'number' && Number.isFinite(ask) && ask > 0 ? ask : DEFAULT_PERMISSION_ASK_MS;
    this.permissionAskMs = opts.permissionAskAnswerable
      ? askMs
      : Math.min(opts.noProgressMs, askMs);
    // Resolved to an absolute dollar figure once, rather than recomputed per
    // tick against a ratio that might be undefined/NaN: `spent >= NaN` is false
    // forever, which would disable the arm invisibly.
    // Opt-in and unclamped: it is deliberately allowed to be SHORTER than
    // noProgressMs (a turn can be busy and unproductive at the same time — that
    // is the whole failure mode) and shorter than the tool ceiling (a 15-minute
    // bash that produces no edit is exactly what this is for).
    const noWrite = opts.noWriteProgressMs;
    this.noWriteProgressMs =
      typeof noWrite === 'number' && Number.isFinite(noWrite) && noWrite > 0 ? noWrite : 0;
    const positive = (v: number | undefined): number =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
    this.maxConsecutiveProviderFailures = positive(opts.maxConsecutiveProviderFailures);
    this.providerFailureWindowMs = positive(opts.providerFailureWindowMs);
    const ratio = opts.winddownRatio;
    this.winddownUsd =
      typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 && ratio <= 1
        ? opts.maxSpendUsd * ratio
        : null;
  }

  /** true when the driven model had no known pricing (we're overestimating). */
  get isModelPricingUnknown(): boolean {
    return !this.knownModel;
  }

  /** Begin the wall-clock + no-progress timers. */
  start(): void {
    const t = this.now();
    this.startedAt = t;
    this.lastProgressAt = t;
    // From the turn's start, not from its first write: a turn that reads for 20
    // minutes before touching anything is the same failure as one that stops
    // writing 20 minutes in.
    this.lastWriteAt = t;
    // Poll a quarter of the SHORTEST time-based window (bounded 1..10s) so a
    // stall is caught promptly without a busy loop. The blocked-on-permission
    // fuse is normally the shorter of the two, and polling on the longer one
    // would add its whole period as slop to a deadlock's detection time.
    // Skipped when now() is injected (tests drive tick() directly).
    if (!this.opts.now) {
      const window = Math.min(this.opts.noProgressMs, this.permissionAskMs);
      const periodMs = Math.min(10_000, Math.max(1_000, Math.floor(window / 4)));
      this.interval = setInterval(() => this.tick(), periodMs);
      // Do not keep the event loop alive on this timer.
      (this.interval as unknown as { unref?: () => void }).unref?.();
    }
  }

  /** Accumulate one step's tokens, reprice the running total, and check the cap. */
  addStep(tokens: AstraTokens): void {
    this.tokensAcc.input += tokens.input;
    this.tokensAcc.output += tokens.output;
    this.tokensAcc.reasoning += tokens.reasoning;
    this.tokensAcc.cache.read += tokens.cache.read;
    this.tokensAcc.cache.write += tokens.cache.write;
    this.spent = priceTokens(this.tokensAcc, this.rate);
    this.progress();
    this.tick();
  }

  /** Reset the no-progress timer. Call on EVERY inbound event (any activity). */
  progress(): void {
    this.lastProgressAt = this.now();
  }

  /**
   * A tool call went in flight (opencode reported it `pending`/`running`).
   * Re-announcing the same key keeps the ORIGINAL start time — opencode re-emits
   * the same part on every state change, and refreshing the clock each time
   * would make the tool ceiling unreachable.
   */
  toolStarted(key: string): void {
    this.progress();
    if (!this.inflightTools.has(key)) this.inflightTools.set(key, this.now());
  }

  /** A tool call left flight (`completed`/`error`). Unknown keys are inert. */
  toolFinished(key: string): void {
    this.progress();
    this.inflightTools.delete(key);
  }

  /**
   * The turn produced something — a completed write/edit/patch. Resets the
   * write-progress clock. Inert when the arm is disabled, so callers can call
   * it unconditionally.
   */
  wrote(): void {
    this.progress();
    this.lastWriteAt = this.now();
  }

  /** Number of tool calls currently executing (exposed for tests/diagnostics). */
  /** One failed model call the engine is about to retry (or has given up on). */
  providerFailed(): void {
    this.providerFailureStreakAt ??= this.now();
    this.consecutiveProviderFailures += 1;
    this.tick();
  }

  /** A model call completed: whatever was failing has stopped failing. */
  providerSucceeded(): void {
    this.consecutiveProviderFailures = 0;
    this.providerFailureStreakAt = null;
  }

  get providerFailureCount(): number {
    return this.consecutiveProviderFailures;
  }

  get inflightToolCount(): number {
    return this.inflightTools.size;
  }

  /**
   * The turn is BLOCKED on permission request `id` — it is waiting, not working.
   *
   * This is the whole point of the arm: opencode reports a permission-blocked
   * tool call with the same `running` tool part as a genuinely executing one, so
   * without this the call looks like liveness and buys the 15-minute tool
   * ceiling. Announcing the block here overrides that: from now until the ask is
   * answered, the turn makes NO progress by definition.
   *
   * Re-announcing the same id keeps the original timestamp, for the same reason
   * `toolStarted` does — a repeated event must not push the deadline forward.
   */
  permissionBlocked(id: string): void {
    if (!this.blockedAsks.has(id)) this.blockedAsks.set(id, this.now());
    this.tick();
  }

  /** The ask was answered (or abandoned). Unknown ids are inert. */
  permissionUnblocked(id: string): void {
    if (this.blockedAsks.delete(id)) this.progress();
  }

  /** Number of permission asks the turn is currently blocked on. */
  get blockedAskCount(): number {
    return this.blockedAsks.size;
  }

  /** Oldest unanswered ask's timestamp, or null when nothing is blocked. */
  private oldestBlockedAt(): number | null {
    let oldest: number | null = null;
    for (const blockedAt of this.blockedAsks.values()) {
      if (oldest === null || blockedAt < oldest) oldest = blockedAt;
    }
    return oldest;
  }

  /** Oldest in-flight tool's start ms, or null when nothing is executing. */
  private oldestToolStartedAt(): number | null {
    let oldest: number | null = null;
    for (const startedAt of this.inflightTools.values()) {
      if (oldest === null || startedAt < oldest) oldest = startedAt;
    }
    return oldest;
  }

  /** Evaluate all breach conditions once. Fires onBreach at most once. */
  tick(): void {
    if (this.breached) return;
    const t = this.now();
    // Checked BEFORE the hard cap so a run that jumps straight past both in one
    // step still emits the wind-down signal — the caller uses it to decide what
    // NOT to start next, and that decision is just as valid after the fact.
    if (
      !this.winddownFired &&
      this.winddownUsd !== null &&
      this.spent >= this.winddownUsd &&
      this.opts.onWinddown
    ) {
      this.winddownFired = true;
      this.opts.onWinddown({ spentUsd: this.spent, maxSpendUsd: this.opts.maxSpendUsd });
    }
    if (this.spent >= this.opts.maxSpendUsd) {
      this.fire('spend_cap');
      return;
    }
    if (t - this.startedAt >= this.opts.maxWallclockMs) {
      this.fire('wallclock');
      return;
    }
    // ABOVE the liveness arms, on purpose. Both of the checks below `return`
    // early while a tool is in flight or an ask is outstanding, and a runaway
    // repair loop is never short of tool calls — putting this after them would
    // hand it the same blind spot that let web run-4 burn 34 minutes. This one
    // asks a question activity cannot answer: has anything actually changed?
    if (this.noWriteProgressMs > 0 && t - this.lastWriteAt >= this.noWriteProgressMs) {
      this.fire('no_write_progress');
      return;
    }
    // Before the blocked/tool relaxations below, for the same reason the write
    // arm is: a retry loop can sit behind a tool part the failed step left
    // `pending`, and that would buy it the fifteen-minute tool ceiling.
    if (
      this.maxConsecutiveProviderFailures > 0 &&
      this.consecutiveProviderFailures >= this.maxConsecutiveProviderFailures &&
      t - (this.providerFailureStreakAt ?? t) >= this.providerFailureWindowMs
    ) {
      this.fire('provider_failures');
      return;
    }
    // BLOCKED BEATS BUSY. Checked before the tool-liveness relaxation below,
    // because a permission-blocked tool call is reported as `running` and would
    // otherwise inherit the 15-minute tool ceiling — which is precisely how
    // generation 70db5940 sat silent for 12m06s without a single breach. A turn
    // waiting for an answer is stalled, and it is measured from the ask, not
    // from `lastProgressAt`, so unrelated stream chatter cannot keep it alive.
    const blockedAt = this.oldestBlockedAt();
    if (blockedAt !== null) {
      if (t - blockedAt >= this.permissionAskMs) this.fire('permission_unanswered');
      return;
    }
    // Liveness, not budget: a tool the harness is still running IS progress even
    // though it streams no events. Suppress the stall arm while one is in flight
    // and bound the run with the longer tool ceiling instead.
    const toolStartedAt = this.oldestToolStartedAt();
    if (toolStartedAt !== null) {
      if (t - toolStartedAt >= this.toolExecutionMs) {
        this.fire('tool_timeout');
      }
      return;
    }
    if (t - this.lastProgressAt >= this.opts.noProgressMs) {
      this.fire('no_progress');
      return;
    }
  }

  private fire(reason: BreachReason): void {
    this.breached = reason;
    this.stop();
    this.opts.onBreach(reason, { spentUsd: this.spent });
  }

  /** Stop the timers. Idempotent. */
  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  get spentUsd(): number {
    return this.spent;
  }

  get tokens(): AstraTokens {
    return this.tokensAcc;
  }

  get breachReason(): BreachReason | null {
    return this.breached;
  }

  /**
   * True once the run has passed the wind-down threshold. Read by the caller to
   * stop opening new fronts (extra repair rounds, further verification passes)
   * while there is still budget left to leave the workspace coherent.
   */
  get inWinddown(): boolean {
    return this.winddownFired;
  }
}
