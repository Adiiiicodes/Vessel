// "A finished turn leaves a working preview" (ported from v2's
// preview-ensure). One bounded recovery ladder per lane, lanes run serially —
// never in parallel: a 4 GiB sandbox OOMs on two bundlers restarting at once.
//
//   rung 0  verify       the real readiness probe (preview-ready.ts) plus the registered state
//           a `defect` verdict stops here: the page answers and is broken by its own source
//   rung 1  re-register  only when the server serves and the proxy state is what is wrong
//   rung 2  restart      forced, so a stale-but-answering server cannot hide behind the double-start guard
//   rung 3  rebuild      drop the dist/bundler caches, reconcile deps, full boot
//
// THE LADDER STOPS AT RUNG 3. v2 has a rung 4 that spends model turns on a
// repair; here the caller gets `{ ok: false, reason }` and decides whether a
// model turn is worth spending — the ladder must never spend a user's credits
// on its own.
//
// Split as v2 splits it: `nextRung` is the pure plan, `ensurePreviewReady`
// executes it over injected actions, so every path is testable without Docker
// and a test owns the clock. Never throws: a lane that could not be brought up
// is reported in the result, because the caller still has to finish the run.
//
// The budget is checked BETWEEN rungs only. A boot has no abort signal and
// keeps running if raced, so cutting one short would leave it mutating files
// while the next rung deletes them. The practical ceiling is `budgetMs` plus
// the one rung in flight.

export type EnsureLaneId = 'web' | 'mobile' | 'backend';

export type LaneVerdict =
  | { status: 'ok' }
  /**
   * `state`: the server serves and only the proxy registration is wrong —
   * rung 1 fixes that without touching the server. `serving`: the server
   * itself is down or its build output is gone — what a restart fixes.
   * `defect`: no restart fixes it (the server answers and the page is broken
   * by its own source, or the platform runs no server here to restart). an earlier
   * version's verdict of the same name: the ladder stops and the reason goes to
   * the caller, instead of tearing the user's dev server down twice on the
   * way to the same answer.
   */
  | { status: 'failed'; reason: string; kind: 'state' | 'serving' | 'defect' };

export type EnsureAction = 'verify' | 'register' | 'restart' | 'rebuild';
export type EnsureRung = 0 | 1 | 2 | 3;

export interface EnsureRungEvent {
  lane: EnsureLaneId;
  rung: EnsureRung;
  action: EnsureAction;
  /** Whether the lane verified after this rung. */
  ok: boolean;
  durationMs: number;
  reason?: string;
}

export interface EnsureDeps {
  verify(lane: EnsureLaneId): Promise<LaneVerdict>;
  register(lane: EnsureLaneId): Promise<void>;
  restart(lane: EnsureLaneId): Promise<void>;
  rebuild(lane: EnsureLaneId): Promise<void>;
  /** A workspace with no dev-server strategy: restarting cannot help, so rungs 2 and 3 are skipped. */
  isNotBootable?(err: unknown): boolean;
  onRung?(event: EnsureRungEvent): void;
  aborted?(): boolean;
  now?(): number;
}

export interface EnsureOptions {
  lanes: readonly EnsureLaneId[];
  deps: EnsureDeps;
  budgetMs: number;
  /** Highest rung to climb. Default 3. */
  maxRung?: EnsureRung;
}

export interface LaneOutcome {
  lane: EnsureLaneId;
  ok: boolean;
  /** The rung that made the lane ready, or the last rung tried when it never was. */
  rung: EnsureRung;
  reason: string | null;
}

export interface EnsureResult {
  ok: boolean;
  lanes: LaneOutcome[];
  budgetExhausted: boolean;
  durationMs: number;
}

/** v2's production budget for the whole ladder. */
export const DEFAULT_PREVIEW_ENSURE_BUDGET_MS = 480_000;

/**
 * The pure plan: which rung follows a failed verification, or null when the
 * ladder is spent.
 *
 * Rung 1 is ONLY for a `state` verdict. Registering a port nothing serves on is
 * how the proxy ends up framing a dead upstream as a live preview, so a dead
 * server goes straight to the restart.
 */
export function nextRung(s: {
  /** The last rung tried (0 = only the first verify has run). */
  rung: EnsureRung;
  kind: 'state' | 'serving' | 'defect';
  notBootable: boolean;
  maxRung: EnsureRung;
}): { rung: 1 | 2 | 3; action: 'register' | 'restart' | 'rebuild' } | null {
  if (s.kind === 'defect') return null;
  if (s.rung === 0 && s.kind === 'state' && s.maxRung >= 1) return { rung: 1, action: 'register' };
  if (s.notBootable) return null;
  if (s.rung < 2 && s.maxRung >= 2) return { rung: 2, action: 'restart' };
  if (s.rung < 3 && s.maxRung >= 3) return { rung: 3, action: 'rebuild' };
  return null;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

export async function ensurePreviewReady(opts: EnsureOptions): Promise<EnsureResult> {
  const { deps } = opts;
  const now = (): number => (deps.now ? deps.now() : Date.now());
  const started = now();
  const maxRung = opts.maxRung ?? 3;
  const lanes: LaneOutcome[] = [];
  let failed = false;
  let budgetExhausted = false;

  const stopReason = (): string | null => {
    if (deps.aborted?.()) return 'aborted';
    if (now() - started >= opts.budgetMs) {
      budgetExhausted = true;
      return `the ${Math.round(opts.budgetMs / 1000)}s ensure budget is spent`;
    }
    return null;
  };

  for (const lane of opts.lanes) {
    let rung: EnsureRung = 0;
    let notBootable = false;
    let last: Extract<LaneVerdict, { status: 'failed' }> = { status: 'failed', reason: 'not verified', kind: 'serving' };

    const check = async (at: EnsureRung, action: EnsureAction, t0: number): Promise<boolean> => {
      let verdict: LaneVerdict;
      try {
        verdict = await deps.verify(lane);
      } catch (e) {
        verdict = { status: 'failed', reason: `verification threw: ${message(e)}`, kind: 'serving' };
      }
      rung = at;
      if (verdict.status === 'failed') last = verdict;
      const ok = verdict.status === 'ok';
      deps.onRung?.({ lane, rung: at, action, ok, durationMs: now() - t0, ...(ok ? {} : { reason: last.reason }) });
      return ok;
    };

    /** Run an action that can throw, then verify. An error is the reason for the next rung, never a throw out of the ladder. */
    const attempt = async (at: 1 | 2 | 3, action: EnsureAction, run: () => Promise<void>): Promise<boolean> => {
      const t0 = now();
      try {
        await run();
      } catch (e) {
        if (deps.isNotBootable?.(e)) notBootable = true;
        last = { status: 'failed', reason: `${action} failed: ${message(e)}`, kind: 'serving' };
      }
      if (await check(at, action, t0)) return true;
      // A restart or rebuild relaunches the server and can leave its lane
      // unregistered (v2 live bf56b8ba: the server answered after rungs 2
      // and 3, nothing re-registered it, and a healthy app failed). A `state`
      // verdict means the probe passed, so registering cannot bless a dead
      // server. Once per rung, at the same rung number.
      if (action !== 'register' && last.kind === 'state') return attempt(at, 'register', () => deps.register(lane));
      return false;
    };

    const ready = async (): Promise<boolean> => {
      if (await check(0, 'verify', now())) return true;
      // After one lane failed the result is failing: later lanes are only
      // verified, so their state is reported truthfully, never spent on.
      if (failed) return false;
      for (;;) {
        const step = nextRung({ rung, kind: last.kind, notBootable, maxRung });
        if (!step) return false;
        const halt = stopReason();
        if (halt) {
          last = { status: 'failed', reason: halt, kind: last.kind };
          return false;
        }
        const { action } = step;
        if (await attempt(step.rung, action, () => deps[action](lane))) return true;
      }
    };

    const ok = await ready();
    lanes.push({ lane, ok, rung, reason: ok ? null : last.reason });
    if (!ok) failed = true;
  }

  return { ok: !failed, lanes, budgetExhausted, durationMs: now() - started };
}
