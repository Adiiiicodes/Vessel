// refine-cost-recording.test.ts — a turn that did work must leave a ledger row.
//
// THE RUN THIS EXISTS FOR. Refine 857a7925 ran on a WARM container
// (`refine_session_start reason:'reuse'`), read `page.tsx`, edited it, and landed
// visually. `llm_call_events` got two rows for it, both side calls, totalling
// $0.0011. The engine turn itself recorded NOTHING, so `generation_terminal`
// reported llm_usd 0.000799 — the `image_plan` side call, alone — with
// cache_read 0, which no real edit turn can have. The user was charged 2 credits
// for a turn with no trace of it anywhere.
//
// It was NOT a broken warm path. Warm and cold refines share one writer. The
// break is that every cost figure has a SINGLE source — `step-finish` parts on
// the container's SSE stream — and when that source yields nothing, everything
// downstream silently agrees that nothing happened: `calls` is empty, so the
// ledger write is skipped by a guard with no `else` and no log line.
//
// Three properties are pinned here:
//   1. the turn's own finished assistant message is a usable second source, and
//      it is used when the primary produced nothing (session.ts). T097 moved
//      where that message comes from — the blocking POST used to return it in
//      its response body, and the async prompt returns 204, so the driver reads
//      it back off `GET /session/:id/message`. The fallback it feeds is
//      unchanged, and so is every assertion below;
//   2. a completed turn with an empty ledger is LOUD, not silent (pipeline);
//   3. a refine's engine rows are tagged `astra_refine` + is_refinement, so the
//      cost of the user's edit is separable from the build's.

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

import { runAstraOverHttp } from '../controller/session.js';
import type { OpencodeClient } from '../controller/opencode-client.js';
import type { AstraEvent, AstraRunSpec } from '../controller/types.js';

const { runAstraSpy } = vi.hoisted(() => ({ runAstraSpy: vi.fn() }));
vi.mock('../controller/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runAstraOverHttp: runAstraSpy,
}));

const { SandboxPipelineService } = await import('./pipeline.service.js');

// ── 1. The driver: a 200 whose steps never arrived ──────────────────────────

const TOKENS = { input: 120_000, output: 900, reasoning: 0, cache: { read: 118_000, write: 0 } };

/**
 * A client that answers the prompt but publishes NO step-finish on the stream —
 * the shape of the warm refine that metered zero. `info` is the finished
 * assistant message, which opencode stamps with the turn's own tokens/cost and
 * which the driver used to parse and throw away; it is served from
 * `listMessages` now, which is where the async path finds it.
 */
function silentClient(info: unknown, script: AstraEvent[] = []): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
  return {
    async ping() {
      return true;
    },
    async createSession() {
      return { id: 'ses_warm' };
    },
    async sessionExists() {
      return true;
    },
    async subscribeEvents(onEvent: (ev: AstraEvent) => void, signal: AbortSignal) {
      handler = onEvent;
      await new Promise<void>((res) => {
        if (signal.aborted) return res();
        signal.addEventListener('abort', () => res(), { once: true });
      });
    },
    async sendPromptAsync() {
      for (const ev of script) handler?.(ev);
      // The turn ran and ended. The point of this fake is what is MISSING on
      // the way — no step-finish — not that the stream is empty: opencode
      // always creates a user message, and always goes idle.
      handler?.({ type: 'message.updated', properties: { sessionID: 'ses_warm' } });
      handler?.({ type: 'session.idle', properties: { sessionID: 'ses_warm' } });
      return { status: 204 };
    },
    async listMessages() {
      return [{ info: { role: 'assistant', ...(info as Record<string, unknown>) }, parts: [] }];
    },
    async abort() {},
    async isIdle() {
      return true;
    },
  } as unknown as OpencodeClient;
}

const runSpec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
  host: '127.0.0.1',
  port: 8000,
  platform: 'web',
  projectId: 'p1',
  generationId: 'g1',
  userId: 'u1',
  prompt: 'make the hero bigger',
  directory: '/app',
  ...over,
});

const stepEvent = (sid: string, input: number): AstraEvent => ({
  type: 'message.part.updated',
  properties: {
    sessionID: sid,
    part: {
      type: 'step-finish',
      tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  },
});

describe('an unmetered turn is recovered from the assistant message', () => {
  it('THE REGRESSION: a warm-reuse turn with no step-finish still produces a call', async () => {
    const res = await runAstraOverHttp(runSpec({ resumeSessionId: 'ses_warm' }), {
      makeClient: () => silentClient({ tokens: TOKENS, cost: 0.02 }),
    });

    expect(res.outcome).toBe('completed');
    expect(res.calls).toHaveLength(1);
    expect(res.calls[0]?.tokens.cache.read).toBe(118_000);
    expect(res.spentUsd).toBeGreaterThan(0);
  });

  it('is a FALLBACK, not a second meter — a metered turn is left alone', async () => {
    const res = await runAstraOverHttp(runSpec(), {
      makeClient: () =>
        silentClient({ tokens: TOKENS, cost: 0.02 }, [stepEvent('ses_warm', 1_000)]),
    });

    // One real step-finish: the message is NOT added on top of it.
    expect(res.calls).toHaveLength(1);
    expect(res.calls[0]?.tokens.input).toBe(1_000);
  });

  it('says so, loudly, rather than quietly balancing the books', async () => {
    const warn = vi.fn();
    await runAstraOverHttp(
      runSpec({ log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never }),
      { makeClient: () => silentClient({ tokens: TOKENS, cost: 0.02 }) },
    );
    const msgs = (warn.mock.calls as unknown[][]).map((c) => c[1] as string);
    expect(msgs).toContain('astra_turn_metered_from_message_fallback');
  });

  it('warns when NEITHER source has anything — the case it cannot fix', async () => {
    const warn = vi.fn();
    const res = await runAstraOverHttp(
      runSpec({ log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never }),
      { makeClient: () => silentClient({}) },
    );
    expect(res.calls).toHaveLength(0);
    const msgs = (warn.mock.calls as unknown[][]).map((c) => c[1] as string);
    expect(msgs).toContain('astra_turn_completed_unmetered');
  });
});

// ── 2. The pipeline: what reaches llm_call_events ───────────────────────────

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
  svc: InstanceType<typeof SandboxPipelineService>;
  insertCallEvents: Mock;
  warn: Mock;
  rows: () => Array<{ is_refinement: boolean; stage?: string | null; cost_usd: string }>;
  warnings: () => string[];
}

function harness(): Harness {
  const insertCallEvents = vi.fn().mockResolvedValue(1);
  const warn = vi.fn();
  const svc = Object.create(
    SandboxPipelineService.prototype,
  ) as InstanceType<typeof SandboxPipelineService>;
  Object.assign(svc, {
    config: { agent: ASTRA },
    log: { info: vi.fn(), warn, error: vi.fn() },
    llmUsage: { insertCallEvents },
    generationRefinementTag: new Map<string, boolean>(),
    projectsRepo: {
      getAstraSessionFor: vi.fn(() => Promise.resolve('ses_warm')),
      setAstraSession: vi.fn().mockResolvedValue(undefined),
      setAstraSessionMeta: vi.fn().mockResolvedValue(undefined),
    },
  });
  return {
    svc,
    insertCallEvents,
    warn,
    rows: () =>
      (insertCallEvents.mock.calls as unknown as Array<Array<Array<never>>>).flatMap(
        (c) => c[0] ?? [],
      ),
    warnings: () => (warn.mock.calls as unknown[][]).map((c) => c[1] as string),
  };
}

/** The refine turn as runRefinementAstra drives it (warm reuse). */
function driveRefine(
  svc: InstanceType<typeof SandboxPipelineService>,
  over: Record<string, unknown> = {},
): Promise<unknown> {
  return svc.runOneEngineAstra({
    bridgeIp: '10.0.0.5',
    port: 8000,
    containerId: 'c1',
    engine: 'web',
    platform: 'web',
    projectId: 'p1',
    generationId: 'g1',
    userId: 'u1',
    prompt: 'make the hero bigger',
    outputDir: '/app',
    isRefinement: true,
    stage: 'astra_refine',
    resumeSessionId: 'ses_warm',
    requireResume: true,
    ...over,
  } as never);
}

const RESULT = (calls: unknown[]): Record<string, unknown> => ({
  outcome: 'completed',
  permissionDenials: [],
  cancelled: false,
  connectFailed: false,
  timedOut: false,
  sessionId: 'ses_warm',
  calls,
});

const CALL = {
  callIndex: 0,
  provider: 'deepinfra',
  model: 'deepseek/deepseek-v4-pro',
  tokens: { input: 2_000, output: 900, reasoning: 0, cache: { read: 118_000, write: 0 } },
  costUsd: 0.0421,
  finishReason: 'stop',
  callTs: '2026-08-03T14:12:00.000Z',
};

beforeEach(() => {
  runAstraSpy.mockReset();
});

describe("a warm-reuse refine's engine calls reach llm_call_events", () => {
  it('writes an engine row tagged astra_refine + is_refinement', async () => {
    runAstraSpy.mockResolvedValue(RESULT([CALL]));
    const h = harness();

    await driveRefine(h.svc);

    const rows = h.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.stage).toBe('astra_refine');
    expect(rows[0]?.is_refinement).toBe(true);
    // The number the terminal sums — the whole point of the row existing.
    expect(Number(rows[0]?.cost_usd)).toBeCloseTo(0.0421, 6);
  });

  it('records the SAME way whether the session was reused or fresh', async () => {
    runAstraSpy.mockResolvedValue(RESULT([CALL]));
    const warm = harness();
    const cold = harness();

    await driveRefine(warm.svc);
    await driveRefine(cold.svc, { resumeSessionId: undefined, requireResume: undefined });

    expect(warm.rows()).toHaveLength(1);
    expect(cold.rows()).toHaveLength(1);
    expect(warm.rows()[0]?.stage).toBe(cold.rows()[0]?.stage);
  });

  it('THE SILENCE: a completed turn that wrote nothing now warns', async () => {
    // The exact 857a7925 shape — the turn succeeded, the ledger is empty. It
    // used to fall out of the guard with no branch and no log, so the only
    // symptom anywhere was an implausibly small generation_terminal total.
    runAstraSpy.mockResolvedValue(RESULT([]));
    const h = harness();

    await driveRefine(h.svc);

    expect(h.insertCallEvents).not.toHaveBeenCalled();
    expect(h.warnings()).toContain('llm_call_events_missing_for_completed_turn');
  });

  it('stays quiet for a turn that legitimately did nothing (cancelled)', async () => {
    runAstraSpy.mockResolvedValue({ ...RESULT([]), outcome: 'cancelled', cancelled: true });
    const h = harness();

    await driveRefine(h.svc);

    expect(h.warnings()).not.toContain('llm_call_events_missing_for_completed_turn');
  });
});
