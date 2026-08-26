// `llm_call_events.is_refinement` — one generation, one answer.
//
// THE BUG. A first-ever generation was badged REFINEMENT in the usage panel and
// its chat summary said "Refinement complete". Its ledger rows disagreed with
// each other: 35 rows tagged false (`astra_plan`, `astra_build`) and 3 tagged
// true (`astra_repair`), and the panel's `bool_or` over them made the 3 win.
//
// The 3 were the clean-build/backend/visual repair turns. Every turn re-derived
// "is this a refinement?" as "does this project already have a persisted Astra
// session?" — and the BUILD turn of that same generation had just persisted one
// through its `onSessionId` callback. The signal polluted itself, within a
// single generation, and only the turns that ran after the build could see it.
//
// These tests pin the property that makes the question answerable at all: every
// ledger row of ONE generation carries the SAME flag, whatever the session table
// happens to say by the time a later turn looks.

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { SandboxPipelineService } from './pipeline.service.js';

const { runAstraSpy } = vi.hoisted(() => ({ runAstraSpy: vi.fn() }));

vi.mock('../controller/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../controller/index.js')>()),
  runAstraOverHttp: runAstraSpy,
}));

const ASTRA = {
  maxSpendUsd: 0.75,
  noProgressMs: 180_000,
  maxWallclockMs: 1_800_000,
  motionNoProgressMs: 420_000,
  motionMaxWallclockMs: 2_700_000,
  toolExecutionMs: 900_000,
  planPhaseEnabled: false,
};

interface Harness {
  svc: SandboxPipelineService;
  insertCallEvents: Mock;
  /** Every is_refinement value written to the ledger, in write order. */
  flags: () => boolean[];
  /** Stages written, for readability in failure output. */
  stages: () => Array<string | null>;
}

/**
 * A pipeline service wired to a project whose persisted session behaves like
 * production: absent at first, then present the moment a turn reports one.
 * That mutation is the whole bug, so the fake has to reproduce it.
 */
function harness(initialSession: string | null = null): Harness {
  let session: string | null = initialSession;
  const insertCallEvents = vi.fn().mockResolvedValue(1);

  const svc = Object.create(SandboxPipelineService.prototype) as SandboxPipelineService;
  Object.assign(svc, {
    config: { astra: ASTRA },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    llmUsage: { insertCallEvents },
    // `Object.create(prototype)` skips the constructor, so class-field
    // initializers never run — this is the per-generation refinement latch.
    generationRefinementTag: new Map<string, boolean>(),
    projectsRepo: {
      getAstraSessionFor: vi.fn(() => Promise.resolve(session)),
      setAstraSession: vi.fn((_p: string, sid: string) => {
        // Exactly what production does: the build turn's callback makes the
        // session visible to every later turn of the SAME generation.
        session = sid;
        return Promise.resolve(undefined);
      }),
      setAstraSessionMeta: vi.fn().mockResolvedValue(undefined),
    },
  });

  type Row = { is_refinement: boolean; stage?: string | null };
  const rows = (): Row[] =>
    (insertCallEvents.mock.calls as unknown as Row[][][]).flatMap((c) => c[0] ?? []);

  return {
    svc,
    insertCallEvents,
    flags: () => rows().map((r) => r.is_refinement),
    stages: () => rows().map((r) => r.stage ?? null),
  };
}

function drive(
  svc: SandboxPipelineService,
  over: Record<string, unknown> = {},
): Promise<unknown> {
  return svc.runOneEngineAstra({
    bridgeIp: '10.0.0.5',
    port: 8000,
    containerId: 'c1',
    engine: 'anton',
    platform: 'web',
    projectId: 'p1',
    generationId: 'g1',
    userId: 'u1',
    prompt: 'build it',
    outputDir: '/app',
    ...over,
  });
}

beforeEach(() => {
  runAstraSpy.mockReset();
  runAstraSpy.mockImplementation(async (spec: { onSessionId?: (sid: string) => void }) => {
    spec.onSessionId?.('ses_new');
    return {
      outcome: 'completed',
      // The driver always sets this; a double that omits it is not a run result.
      permissionDenials: [],
      cancelled: false,
      connectFailed: false,
      timedOut: false,
      sessionId: 'ses_new',
      // One priced call, so the turn writes a ledger row we can read the flag off.
      calls: [
        {
          callIndex: 0,
          provider: 'openrouter',
          model: 'deepseek/deepseek-v4-pro',
          tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          costUsd: 0.0001,
          finishReason: 'stop',
          callTs: '2026-08-02T17:24:18.871Z',
        },
      ],
    };
  });
});

describe('is_refinement is a property of the generation, not of a turn', () => {
  it('THE REGRESSION: a repair turn after the build does not flip to refinement', async () => {
    const h = harness(null); // fresh project — no prior session

    // The build turn, exactly as runGenerationInWarmContainer drives it.
    await drive(h.svc, { isRefinement: false, stage: 'astra_build' });
    // ...which has now persisted `ses_new`. A repair turn follows in the SAME
    // generation and re-reads it. This is where `true` used to come from.
    await drive(h.svc, { stage: 'astra_repair' });

    expect(h.stages()).toEqual(['astra_build', 'astra_repair']);
    expect(h.flags()).toEqual([false, false]);
  });

  it('every row of one generation agrees, which is what bool_or needed and never had', async () => {
    const h = harness(null);
    await drive(h.svc, { isRefinement: false, stage: 'astra_build' });
    await drive(h.svc, { stage: 'astra_repair' });
    await drive(h.svc, { stage: 'astra_repair' });
    await drive(h.svc, { stage: 'astra_audit' });

    expect(new Set(h.flags())).toEqual(new Set([false]));
  });

  it('a stated refinement stays a refinement even when no session is resumable', async () => {
    // The refine path's cold retry: the warm session vanished, so the session
    // lookup answers null. The old heuristic called that a fresh generation and
    // mislabelled a real refinement in the opposite direction.
    const h = harness(null);
    await drive(h.svc, { isRefinement: true, stage: 'astra_build' });
    expect(h.flags()).toEqual([true]);
  });

  it('a refinement latches true for its repair turns too', async () => {
    const h = harness('ses_prior');
    await drive(h.svc, { isRefinement: true, stage: 'astra_build' });
    await drive(h.svc, { stage: 'astra_repair' });
    expect(h.flags()).toEqual([true, true]);
  });

  it('with nothing stated, a project with a PRIOR session still reads as a refinement', async () => {
    // The fallback is unchanged for callers that state nothing — the fix
    // narrows when the heuristic is consulted, it does not remove it.
    const h = harness('ses_prior');
    await drive(h.svc, { stage: 'astra_build' });
    expect(h.flags()).toEqual([true]);
  });

  it('the latch is per generation — a later generation is judged on its own', async () => {
    const h = harness(null);
    await drive(h.svc, { isRefinement: false, generationId: 'gen-1' });
    // Same service instance, new generation, and by now the project HAS a
    // session — so this one is genuinely a refinement.
    await drive(h.svc, { generationId: 'gen-2' });

    expect(h.flags()).toEqual([false, true]);
  });
});
