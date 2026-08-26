// Motion watchdog budgets — a motion (animated/3D) turn must reach the
// Controller with the RAISED no-progress + wall-clock ceilings, and every other
// turn must reach it with today's values unchanged.
//
// These are the regression guards for the two ways this can break in production:
//   1. A healthy heavy motion build sits silent through a cold `next build`
//      (opencode's bash tool streams no progress, so the watchdog's timer never
//      resets), breaches the 180 s no-progress budget, and the pipeline SIGKILLs
//      the container mid-gen — a build that was working, killed for being slow.
//   2. A standard/mobile generation silently inherits the long budgets it never
//      asked for, so a genuinely wedged engine holds a warm slot far too long.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SpendWatchdog } from '../controller/index.js';
import type { AstraCallEvent } from '../controller/types.js';
import {
  SandboxPipelineService,
  astraWatchdogBudgets,
  astraNoWriteBudgetMs,
  THREE_D_NO_WRITE_MULTIPLIER,
  summariseTurnThroughput,
  type MotionLevel,
} from './pipeline.service.js';

const { runAstraSpy } = vi.hoisted(() => ({ runAstraSpy: vi.fn() }));

// Keep every other Controller export real (SpendWatchdog below is the genuine
// article) — only the drive call is intercepted, to read the spec it was given.
vi.mock('../controller/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../controller/index.js')>()),
  runAstraOverHttp: runAstraSpy,
}));

/** The shipped defaults (env.ts / app.config.ts). */
const ASTRA = {
  maxSpendUsd: 0.75,
  noProgressMs: 180_000,
  maxWallclockMs: 1_800_000,
  motionNoProgressMs: 420_000,
  motionMaxWallclockMs: 2_700_000,
  toolExecutionMs: 900_000,
};

/**
 * The real constructor builds VolumeService / NeonClient / PipelineLauncher
 * (heavy, side-effecting); runOneEngineAstra only reads config + log here (no
 * projectsRepo ⇒ no session lookup, no llmUsage ⇒ no ledger write), so assign
 * just those — the same isolation cancel-generation.test.ts uses.
 */
function makeService(): SandboxPipelineService {
  const svc = Object.create(SandboxPipelineService.prototype) as SandboxPipelineService;
  Object.assign(svc, {
    config: { astra: ASTRA },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  return svc;
}

/** The guardrail fields of the AstraRunSpec the Controller is handed. */
interface DrivenGuardrails {
  noProgressMs: number;
  maxWallclockMs: number;
  maxSpendUsd: number;
  toolExecutionMs: number;
}

/** Drive one turn and return the guardrails the Controller was handed. */
async function driveTurn(motionLevel: MotionLevel | undefined): Promise<DrivenGuardrails> {
  await makeService().runOneEngineAstra({
    bridgeIp: '10.0.0.5',
    port: 8000,
    containerId: 'c1',
    engine: 'anton',
    platform: 'web',
    motionLevel,
    projectId: 'p1',
    generationId: 'g1',
    userId: 'u1',
    prompt: 'a landing page for a running shoe brand',
    outputDir: '/app',
  });
  const calls = runAstraSpy.mock.calls as unknown as DrivenGuardrails[][];
  return calls.at(-1)![0]!;
}

beforeEach(() => {
  runAstraSpy.mockReset();
  runAstraSpy.mockResolvedValue({
    outcome: 'completed',
    // The driver always sets this; a double that omits it is not a run result.
    permissionDenials: [],
    cancelled: false,
    connectFailed: false,
    timedOut: false,
    calls: [],
  });
});

describe('astraWatchdogBudgets', () => {
  it('raises both ceilings for a motion build', () => {
    for (const level of ['animated', '3d'] as MotionLevel[]) {
      expect(astraWatchdogBudgets(level, ASTRA)).toEqual({
        noProgressMs: 420_000,
        maxWallclockMs: 2_700_000,
      });
    }
  });

  it('leaves a standard build on the existing ceilings', () => {
    // The path carrying ~all of today's traffic — must not move at all.
    expect(astraWatchdogBudgets('standard', ASTRA)).toEqual({
      noProgressMs: 180_000,
      maxWallclockMs: 1_800_000,
    });
  });

  it('treats an absent motion level as standard', () => {
    // Every pre-motion call site omits the field; omission must be inert.
    expect(astraWatchdogBudgets(undefined, ASTRA)).toEqual(
      astraWatchdogBudgets('standard', ASTRA),
    );
  });

  it('never touches the tool-execution ceiling', () => {
    // The tool ceiling is LIVENESS (bounding one in-flight tool call), not a
    // motion-sized stall window — it must stay out of this function entirely and
    // reach the Controller unchanged for every motion level.
    for (const level of [undefined, 'standard', 'animated', '3d'] as (MotionLevel | undefined)[]) {
      expect(astraWatchdogBudgets(level, ASTRA)).not.toHaveProperty('toolExecutionMs');
    }
  });

  it('never touches spend', () => {
    // A raised time budget must not become a raised cost budget: the whole
    // point is that ASTRA_MAX_SPEND_USD still bounds a runaway motion gen.
    expect(Object.keys(astraWatchdogBudgets('3d', ASTRA)).sort()).toEqual([
      'maxWallclockMs',
      'noProgressMs',
    ]);
  });
});

describe('runOneEngineAstra → Controller wiring', () => {
  it('hands a motion turn the raised budgets', async () => {
    for (const level of ['animated', '3d'] as MotionLevel[]) {
      const spec = await driveTurn(level);
      expect(spec.noProgressMs).toBe(420_000);
      expect(spec.maxWallclockMs).toBe(2_700_000);
    }
  });

  it('hands a standard turn the unchanged budgets', async () => {
    const spec = await driveTurn('standard');
    expect(spec.noProgressMs).toBe(180_000);
    expect(spec.maxWallclockMs).toBe(1_800_000);
  });

  it('hands a turn with no motion level the unchanged budgets', async () => {
    // Covers the mobile (dax) engine and every non-motion caller: both the main
    // gen and the audit turn force 'standard' for mobile, and a refine of a
    // non-motion project probes 'standard' off the marker.
    const spec = await driveTurn(undefined);
    expect(spec.noProgressMs).toBe(180_000);
    expect(spec.maxWallclockMs).toBe(1_800_000);
  });

  it('passes the same spend cap either way', async () => {
    expect((await driveTurn('3d')).maxSpendUsd).toBe(ASTRA.maxSpendUsd);
    expect((await driveTurn('standard')).maxSpendUsd).toBe(ASTRA.maxSpendUsd);
  });

  it('passes the same tool-execution ceiling either way', async () => {
    // Orthogonal to motion: the ceiling bounds ONE tool call, not the build.
    for (const level of ['3d', 'animated', 'standard'] as MotionLevel[]) {
      expect((await driveTurn(level)).toolExecutionMs).toBe(ASTRA.toolExecutionMs);
    }
    expect((await driveTurn(undefined)).toolExecutionMs).toBe(ASTRA.toolExecutionMs);
  });
});

describe('the raised budget survives the watchdog it feeds', () => {
  // session.ts hands `spec.noProgressMs` straight to SpendWatchdog, so exercise
  // the real watchdog with both budgets: a silent stretch that KILLS a standard
  // build must be survivable on a motion build. This is the actual production
  // symptom (a 134 s silent build measured at 74% of the standard budget).
  function breachAt(noProgressMs: number, silentMs: number): string[] {
    let t = 0;
    const breaches: string[] = [];
    const wd = new SpendWatchdog({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      maxSpendUsd: 999,
      noProgressMs,
      maxWallclockMs: 999_999_999,
      onBreach: (r) => breaches.push(r),
      now: () => t,
    });
    wd.start();
    t = silentMs;
    wd.tick();
    return breaches;
  }

  it('survives a 300 s silent build on a motion budget but not a standard one', () => {
    expect(breachAt(ASTRA.noProgressMs, 300_000)).toEqual(['no_progress']);
    expect(breachAt(ASTRA.motionNoProgressMs, 300_000)).toEqual([]);
  });

  it('still kills a truly wedged motion engine past its own budget', () => {
    // Raised, not removed — a hung container must still be reaped.
    expect(breachAt(ASTRA.motionNoProgressMs, 500_000)).toEqual(['no_progress']);
  });
});

/**
 * THE NO-WRITE ARM, and the run that made it a per-motion decision.
 *
 * Generation 996d1090 (2026-08-15) was a `3d` build that also had a staged
 * scroll film. Its build turn made 194 reads, 56 bash calls and ZERO writes,
 * and the arm cancelled it at exactly 600 000 ms. Nothing was blocked — all 152
 * of its permission checks returned `allow`; it simply kept reading the curated
 * component sources instead of writing a page.
 *
 * The prompt-side fix (WRITE_EARLY_RULE) is the real one. This is the smaller,
 * separate claim: a `3d` turn carries several thousand more tokens of contract
 * before its first responsible write, so a ceiling sized for a standard build is
 * mis-sized for it. Only `3d` moves — and the arm must still fire, or it stops
 * being a runaway cap at all.
 */
describe('astraNoWriteBudgetMs — the runaway-read cap, per motion level', () => {
  const BASE = 600_000;

  it('raises the ceiling for 3d, which carries the biggest contract', () => {
    expect(astraNoWriteBudgetMs('3d', BASE)).toBe(BASE * THREE_D_NO_WRITE_MULTIPLIER);
    // The failing run read for 600 s. The raised ceiling has to actually clear
    // that, or the change buys nothing.
    expect(astraNoWriteBudgetMs('3d', BASE)).toBeGreaterThan(600_000);
  });

  it('leaves every other level EXACTLY where it was', () => {
    // The regression surface: standard carries ~all of today's traffic, and
    // `animated` has never been measured to need more.
    for (const level of [undefined, 'standard', 'animated'] as (MotionLevel | undefined)[]) {
      expect(astraNoWriteBudgetMs(level, BASE)).toBe(BASE);
    }
  });

  it('STILL CAPS a 3d runaway — raised, never removed', () => {
    // The arm exists to end a reading loop. A multiplier that let one run
    // forever would be worse than the bug it is fixing.
    const ceiling = astraNoWriteBudgetMs('3d', BASE);
    expect(Number.isFinite(ceiling)).toBe(true);
    expect(ceiling).toBeLessThan(BASE * 3);
  });

  it('preserves 0 — the documented "disable this arm" value', () => {
    // Scaling 0 by anything is still 0, but the guard is explicit because a
    // future multiplier must not be able to turn "off" into a live 0 ms budget
    // that fires on the first tick.
    for (const level of ['3d', 'animated', undefined] as (MotionLevel | undefined)[]) {
      expect(astraNoWriteBudgetMs(level, 0)).toBe(0);
    }
  });

  it('treats a NaN / negative budget as disabled rather than as a live 0', () => {
    expect(astraNoWriteBudgetMs('3d', Number.NaN)).toBe(0);
    expect(astraNoWriteBudgetMs('3d', -1)).toBe(0);
  });
});

/**
 * THE SPEED MEASUREMENT — chosen over guessing, after run 82b88e90 spent 48.6 of
 * its 88 minutes inside LLM streams with no way to tell a slow OpenRouter
 * upstream from a turn that simply took a lot of steps.
 *
 * The asymmetry is the whole point and is what these tests pin: the number is a
 * FLOOR (each interval contains tool time as well as generation), so a high rate
 * exonerates the provider while a low one is merely a prompt to look closer.
 */
describe('summariseTurnThroughput', () => {
  const call = (index: number, ts: string, output: number): AstraCallEvent => ({
    callIndex: index,
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4-pro',
    tokens: { input: 100, output, reasoning: 0, cache: { read: 0, write: 0 } },
    costUsd: 0.001,
    finishReason: 'stop',
    callTs: ts,
  });

  it('reports the rate over the measured span', () => {
    // Two intervals, 10s each; 1000 output tokens AFTER the first call ⇒ 50/s.
    const out = summariseTurnThroughput([
      call(0, '2026-08-15T08:00:00.000Z', 999),
      call(1, '2026-08-15T08:00:10.000Z', 500),
      call(2, '2026-08-15T08:00:20.000Z', 500),
    ]);
    expect(out).toEqual({
      calls: 3,
      outputTokens: 1000,
      spanMs: 20_000,
      tokensPerSecond: 50,
      slowestCallMs: 10_000,
    });
  });

  it("EXCLUDES the first call's tokens — they predate the first timestamp", () => {
    // Counting them would attribute tokens to an interval they were not
    // produced in and inflate the rate, which is exactly the direction of error
    // that would wrongly exonerate a slow provider.
    const out = summariseTurnThroughput([
      call(0, '2026-08-15T08:00:00.000Z', 1_000_000),
      call(1, '2026-08-15T08:00:10.000Z', 100),
    ]);
    expect(out!.outputTokens).toBe(100);
    expect(out!.tokensPerSecond).toBe(10);
  });

  it('surfaces the slowest single call, not just the average', () => {
    // An average hides one 5-minute stall inside an otherwise brisk turn, and
    // the stall is the thing worth chasing.
    const out = summariseTurnThroughput([
      call(0, '2026-08-15T08:00:00.000Z', 10),
      call(1, '2026-08-15T08:00:01.000Z', 10),
      call(2, '2026-08-15T08:05:01.000Z', 10),
    ]);
    expect(out!.slowestCallMs).toBe(300_000);
  });

  it('returns null when there is no interval to measure', () => {
    expect(summariseTurnThroughput([])).toBeNull();
    expect(summariseTurnThroughput([call(0, '2026-08-15T08:00:00.000Z', 10)])).toBeNull();
  });

  it('survives unparseable or unordered timestamps rather than reporting nonsense', () => {
    // Best-effort diagnostics must never throw inside a finished generation, and
    // a negative span would be worse than no line at all.
    expect(summariseTurnThroughput([call(0, 'not-a-date', 10), call(1, 'also-bad', 10)])).toBeNull();
    const reordered = summariseTurnThroughput([
      call(0, '2026-08-15T08:00:20.000Z', 100),
      call(1, '2026-08-15T08:00:00.000Z', 100),
    ]);
    expect(reordered!.spanMs).toBe(20_000);
    expect(reordered!.tokensPerSecond).toBeGreaterThan(0);
  });
});
