// Web run-4 (gen eee44259): Stop at 03:06 UTC flipped `projects` to
// ready/aborted_by_user instantly, and opencode kept running for another 98
// events and $0.50 until 03:20:55.
//
// The pipeline's only live cancel input is the AbortSignal handed to it by the
// route — `runAstraOverHttp` turns that into `client.abort(sessionId)` plus an
// abort of the blocking prompt POST, and every gate/repair loop reads it
// between iterations. That controller lived in a Map inside the
// generation-routes closure, so:
//
//   * POST /projects/:id/cancel (a different route file) could not reach it,
//   * a cancel served by another PM2 worker could not reach it either.
//
// These tests pin the registry that closes both holes, and the `cancelGeneration`
// wiring that makes a Stop actually signal the engine.

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';

import {
  GenerationCancelRegistry,
  cancelMarkerKey,
  CANCEL_POLL_INTERVAL_MS,
} from './cancel-registry.js';
import { SandboxPipelineService } from './pipeline.service.js';

const GEN = 'g1';
const PROJECT = 'p1';

function makeLog(): { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
  return { info: vi.fn(), warn: vi.fn() };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('GenerationCancelRegistry', () => {
  it('aborts a registered run in-process', () => {
    const redis = { get: vi.fn().mockResolvedValue(null) };
    const reg = new GenerationCancelRegistry(redis, makeLog());
    const ctl = new AbortController();
    reg.register(GEN, PROJECT, ctl);

    expect(reg.abortLocal(GEN)).toBe(true);
    expect(ctl.signal.aborted).toBe(true);
    reg.clear();
  });

  it('reports false for a run this process does not own (the PM2-cluster case)', () => {
    const redis = { get: vi.fn().mockResolvedValue(null) };
    const reg = new GenerationCancelRegistry(redis, makeLog());
    expect(reg.abortLocal('someone-elses-generation')).toBe(false);
  });

  it('aborts from the durable marker when the cancel landed on another worker', async () => {
    const redis = { get: vi.fn().mockResolvedValue('1') };
    const reg = new GenerationCancelRegistry(redis, makeLog());
    const ctl = new AbortController();
    reg.register(GEN, PROJECT, ctl);

    await reg.pollOnce(GEN);

    expect(redis.get).toHaveBeenCalledWith(cancelMarkerKey(GEN));
    expect(ctl.signal.aborted).toBe(true);
    reg.clear();
  });

  it('leaves a healthy run alone when no marker is set', async () => {
    const redis = { get: vi.fn().mockResolvedValue(null) };
    const reg = new GenerationCancelRegistry(redis, makeLog());
    const ctl = new AbortController();
    reg.register(GEN, PROJECT, ctl);

    await reg.pollOnce(GEN);

    expect(ctl.signal.aborted).toBe(false);
    reg.clear();
  });

  it('never cancels a healthy run because Redis blipped', async () => {
    const redis = { get: vi.fn().mockRejectedValue(new Error('ECONNRESET')) };
    const log = makeLog();
    const reg = new GenerationCancelRegistry(redis, log);
    const ctl = new AbortController();
    reg.register(GEN, PROJECT, ctl);

    await expect(reg.pollOnce(GEN)).resolves.toBeUndefined();
    expect(ctl.signal.aborted).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ generationId: GEN }),
      'cancel_marker_poll_failed',
    );
    reg.clear();
  });

  it('catches a marker written BEFORE the run registered', async () => {
    const redis = { get: vi.fn().mockResolvedValue('1') };
    const reg = new GenerationCancelRegistry(redis, makeLog());
    const ctl = new AbortController();

    reg.register(GEN, PROJECT, ctl);
    // register() kicks an immediate poll; let its microtask settle.
    await vi.waitFor(() => expect(ctl.signal.aborted).toBe(true));
    reg.clear();
  });

  it('stops polling after release', async () => {
    const redis = { get: vi.fn().mockResolvedValue('1') };
    const reg = new GenerationCancelRegistry(redis, makeLog());
    const ctl = new AbortController();
    reg.register(GEN, PROJECT, ctl);
    reg.release(GEN);

    await reg.pollOnce(GEN);

    expect(reg.has(GEN)).toBe(false);
    expect(ctl.signal.aborted).toBe(false);
  });

  it('polls often enough that a cross-worker Stop is seconds late, not minutes', () => {
    // The run bills continuously, so the poll period IS the worst-case extra
    // spend a cross-worker Stop pays for. Web run-4 paid 14 minutes.
    expect(CANCEL_POLL_INTERVAL_MS).toBeLessThanOrEqual(5_000);
  });

  it('re-registering replaces the previous entry rather than leaking its timer', () => {
    const redis = { get: vi.fn().mockResolvedValue(null) };
    const reg = new GenerationCancelRegistry(redis, makeLog());
    const first = new AbortController();
    const second = new AbortController();
    reg.register(GEN, PROJECT, first);
    reg.register(GEN, PROJECT, second);

    reg.abortLocal(GEN);

    expect(second.signal.aborted).toBe(true);
    expect(first.signal.aborted).toBe(false);
    reg.clear();
  });
});

describe('cancelGeneration → engine abort', () => {
  function makePipeline(): { svc: SandboxPipelineService; info: MockInstance } {
    const info = vi.fn();
    const log = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
    const redis = {
      get: vi.fn().mockResolvedValue(null),
      setex: vi.fn().mockResolvedValue('OK'),
      del: vi.fn().mockResolvedValue(1),
    } as never;
    const container = {
      getDockerRef: () => ({}),
      getState: vi.fn().mockResolvedValue(null),
      setState: vi.fn().mockResolvedValue(undefined),
    } as never;
    const config = {
      neon: { apiKey: 'k', projectId: 'p' },
      docker: { containerTtlMinutes: 60 },
      preview: {},
      openrouter: { apiKey: '' },
    } as never;
    const svc = new SandboxPipelineService({} as never, container, redis, config, log);
    return { svc, info };
  }

  it('a Stop signals the in-flight engine turn, not just the status row', async () => {
    const { svc, info } = makePipeline();
    const ctl = new AbortController();
    svc.registerInFlightGeneration(GEN, PROJECT, ctl);

    await svc.cancelGeneration(PROJECT, GEN);

    // THIS is what web run-4 never did. The signal is what reaches
    // runAstraOverHttp → client.abort(sessionId) and every gate/repair loop.
    expect(ctl.signal.aborted).toBe(true);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ generationId: GEN, signalled: true }),
      'cancel_engine_abort_signalled',
    );
    svc.releaseInFlightGeneration(GEN);
  });

  it('records that it could NOT signal when another worker owns the run', async () => {
    const { svc, info } = makePipeline();

    await svc.cancelGeneration(PROJECT, GEN);

    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ generationId: GEN, signalled: false }),
      'cancel_engine_abort_signalled',
    );
  });

  it('aborts BEFORE any awaited write, so a Redis failure cannot strand the engine', async () => {
    const { svc } = makePipeline();
    const ctl = new AbortController();
    svc.registerInFlightGeneration(GEN, PROJECT, ctl);
    // Every Redis call throws: the markers, the state flip, the binding clear.
    const redis = (svc as unknown as { redis: { setex: ReturnType<typeof vi.fn> } }).redis;
    redis.setex.mockRejectedValue(new Error('redis down'));

    await svc.cancelGeneration(PROJECT, GEN);

    expect(ctl.signal.aborted).toBe(true);
    svc.releaseInFlightGeneration(GEN);
  });
});
