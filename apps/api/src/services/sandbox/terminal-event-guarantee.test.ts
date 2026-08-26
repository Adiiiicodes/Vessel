// Web run-4 (gen eee44259) ended with NO `generation_terminal` event of any
// class and a ledger that captured 58% of what the run actually spent.
//
// Two causes, both pinned here:
//
//  1. Every `logGenerationTerminal` call is a straight-line early return inside
//     `runGenerationInWarmContainer` / `runRefinementAstra`, all of them AFTER
//     the engine promises settle. Anything that throws first unwinds past all
//     of them; the route's catch records `failed_pipeline` and no terminal
//     event is ever written. `ensureGenerationTerminal` is the route-level net.
//
//  2. The cancelled / timed-out returns reported a `perEngine` SUM, which only
//     covers the engine runs that scope happens to hold — not the plan turn,
//     not the repair turns each gate ran and discarded, not the pre-engine side
//     calls. The terminal event now reads the LEDGER, after the flush.

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';

import { SandboxPipelineService, terminalReasonForTermination } from './pipeline.service.js';

const PROJECT = 'p1';
const GEN = 'g1';
const USER = 'u1';

interface Harness {
  svc: SandboxPipelineService;
  getGenerationTotals: MockInstance;
  insertCallEvents: MockInstance;
  terminalLines: () => Array<Record<string, unknown>>;
}

function makeHarness(totals?: Record<string, unknown>): Harness {
  const info = vi.fn();
  const warn = vi.fn();
  const log = { info, warn, error: vi.fn(), debug: vi.fn() } as never;
  const config = {
    neon: { apiKey: 'k', projectId: 'p' },
    docker: {},
    preview: {},
    // No OpenRouter key ⇒ the fire-and-forget cost reconciliation stays out of
    // the way; this suite is about the log line and the ledger read.
    openrouter: { apiKey: '' },
  } as never;

  const container = { getDockerRef: () => ({}) } as never;
  const svc = new SandboxPipelineService({} as never, container, {} as never, config, log);

  const getGenerationTotals = vi.fn().mockResolvedValue(
    totals ?? { hasData: false, costUsd: null, inputTokens: 0, completionTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, totalTokens: 0, numCalls: 0 },
  );
  const insertCallEvents = vi.fn().mockResolvedValue(undefined);
  (svc as unknown as { llmUsage: unknown }).llmUsage = { getGenerationTotals, insertCallEvents };

  void warn;
  return {
    svc,
    getGenerationTotals,
    insertCallEvents,
    terminalLines: (): Array<Record<string, unknown>> =>
      (info.mock.calls as unknown as unknown[][])
        .filter((c) => c[1] === 'generation_terminal')
        .map((c) => c[0] as Record<string, unknown>),
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('terminalReasonForTermination', () => {
  it('maps a user Stop to `cancelled`, never `failed`', () => {
    expect(terminalReasonForTermination('aborted_by_user')).toBe('cancelled');
  });

  it('collapses both success flavours onto `completed`', () => {
    expect(terminalReasonForTermination('completed')).toBe('completed');
    expect(terminalReasonForTermination('completed_no_preview')).toBe('completed');
  });

  it('keeps `timed_out` distinct from `failed`', () => {
    expect(terminalReasonForTermination('timed_out')).toBe('timed_out');
  });

  it('defaults anything unrecognised to `failed`', () => {
    expect(terminalReasonForTermination('failed_pipeline')).toBe('failed');
    expect(terminalReasonForTermination('something_new')).toBe('failed');
  });
});

describe('ensureGenerationTerminal', () => {
  it('emits a terminal event for a run that never reached a pipeline emit site', async () => {
    const h = makeHarness();

    await h.svc.ensureGenerationTerminal({
      projectId: PROJECT,
      generationId: GEN,
      userId: USER,
      reason: 'failed',
      startedAt: Date.now() - 1000,
    });

    const lines = h.terminalLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ projectId: PROJECT, generationId: GEN, reason: 'failed' });
  });

  it('reports the LEDGER total, not a perEngine sum of zero', async () => {
    const h = makeHarness({
      hasData: true,
      costUsd: '0.913200',
      inputTokens: 120_000,
      completionTokens: 9_000,
      cachedInputTokens: 80_000,
      cacheCreationTokens: 4_000,
      totalTokens: 129_000,
      numCalls: 41,
    });

    await h.svc.ensureGenerationTerminal({
      projectId: PROJECT,
      generationId: GEN,
      userId: USER,
      reason: 'cancelled',
      startedAt: Date.now() - 1000,
    });

    const line = h.terminalLines()[0]!;
    expect(line['reason']).toBe('cancelled');
    expect(line['llm_usd']).toBeCloseTo(0.9132, 6);
    expect(line['billable_tokens']).toBe(129_000);
    expect(line['cache_read_tokens']).toBe(80_000);
  });

  it('flushes the side-call ledger BEFORE reading the totals', async () => {
    const h = makeHarness({
      hasData: true,
      costUsd: '0.5',
      inputTokens: 1,
      completionTokens: 1,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 2,
      numCalls: 1,
    });
    const order: string[] = [];
    h.insertCallEvents.mockImplementation(async () => {
      order.push('flush');
    });
    h.getGenerationTotals.mockImplementation(async () => {
      order.push('read');
      return { hasData: false, costUsd: null, inputTokens: 0, completionTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, totalTokens: 0, numCalls: 0 };
    });

    // Seed a recorder so the flush has rows to write.
    const sink = (
      svcSink(h.svc)({ generationId: GEN, projectId: PROJECT, userId: USER }, 'image_prepass')
    );
    sink?.({ model: 'm', promptTokens: 10, completionTokens: 2, costUsd: 0.01 } as never);

    await h.svc.ensureGenerationTerminal({
      projectId: PROJECT,
      generationId: GEN,
      userId: USER,
      reason: 'cancelled',
      startedAt: Date.now(),
    });

    expect(order).toEqual(['flush', 'read']);
  });

  it('is a no-op once the pipeline has already emitted (one line per generation)', async () => {
    const h = makeHarness();

    // Simulate the pipeline's own straight-line emit.
    (
      h.svc as unknown as { logGenerationTerminal(i: Record<string, unknown>): void }
    ).logGenerationTerminal({
      projectId: PROJECT,
      generationId: GEN,
      userId: USER,
      reason: 'completed',
      startedAt: Date.now(),
      perEngine: [],
    });

    await h.svc.ensureGenerationTerminal({
      projectId: PROJECT,
      generationId: GEN,
      userId: USER,
      reason: 'failed',
      startedAt: Date.now(),
    });

    const lines = h.terminalLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!['reason']).toBe('completed');
    // And it did not go near the ledger for a line it was never going to write.
    expect(h.getGenerationTotals).not.toHaveBeenCalled();
  });

  it('latches per generation — a DIFFERENT run still gets its own line', async () => {
    const h = makeHarness();

    await h.svc.ensureGenerationTerminal({
      projectId: PROJECT, generationId: 'gA', userId: USER, reason: 'failed', startedAt: Date.now(),
    });
    await h.svc.ensureGenerationTerminal({
      projectId: PROJECT, generationId: 'gB', userId: USER, reason: 'cancelled', startedAt: Date.now(),
    });

    expect(h.terminalLines().map((l) => l['generationId'])).toEqual(['gA', 'gB']);
  });

  it('never throws when the ledger read fails — a log line cannot fail a run', async () => {
    const h = makeHarness();
    h.getGenerationTotals.mockRejectedValue(new Error('db down'));

    await expect(
      h.svc.ensureGenerationTerminal({
        projectId: PROJECT, generationId: GEN, userId: USER, reason: 'failed', startedAt: Date.now(),
      }),
    ).resolves.toBeUndefined();

    // Still emitted, just without ledger-derived totals.
    expect(h.terminalLines()).toHaveLength(1);
  });
});

/** Reach the private side-call sink factory without widening its signature. */
function svcSink(
  svc: SandboxPipelineService,
): (
  ctx: { generationId: string; projectId: string; userId: string },
  stage: string,
) => ((u: unknown) => void) | undefined {
  return (
    svc as unknown as {
      sideCallSink(
        ctx: { generationId: string; projectId: string; userId: string },
        stage: string,
      ): ((u: unknown) => void) | undefined;
    }
  ).sideCallSink.bind(svc) as never;
}
