// Cancel helpers on SandboxPipelineService — the project↔generation bindings
// and the shared cancel mechanism used by both cancel routes
// (POST /generate/plan/:generationId/cancel and POST /projects/:id/cancel).
//
// The service's real constructor instantiates VolumeService / NeonClient /
// the volume service (heavy, side-effecting). These helpers only touch redis,
// container state, the volume service and projectsRepo, so we build the
// instance via Object.create and assign just those private fields — the same
// isolation other unit tests get by stubbing constructor deps.

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { SandboxPipelineService } from './pipeline.service.js';

interface Harness {
  svc: SandboxPipelineService;
  redisStore: Map<string, string>;
  setState: MockInstance;
  updateOnTermination: MockInstance;
  getState: MockInstance;
  dehydrateWorkspace: MockInstance;
  log: { info: MockInstance; warn: MockInstance; error: MockInstance };
}

function makeService(
  opts: {
    withRepo?: boolean;
    /** container.getState resolution — defaults to a claimed warm container. */
    containerState?: { containerId?: string } | null;
  } = {},
): Harness {
  const redisStore = new Map<string, string>();
  const redis = {
    get: vi.fn((k: string) => Promise.resolve(redisStore.get(k) ?? null)),
    del: vi.fn((k: string) => Promise.resolve(redisStore.delete(k) ? 1 : 0)),
    setex: vi.fn((k: string, _ttl: number, v: string) => {
      redisStore.set(k, v);
      return Promise.resolve('OK');
    }),
  };
  const setState = vi.fn().mockResolvedValue(undefined);
  const getState = vi.fn().mockResolvedValue(
    opts.containerState === undefined ? { containerId: 'c1' } : opts.containerState,
  );
  const container = { setState, getState };
  const dehydrateWorkspace = vi.fn().mockResolvedValue(undefined);
  const volumes = { dehydrateWorkspace };
  const updateOnTermination = vi.fn().mockResolvedValue(undefined);
  const projectsRepo = opts.withRepo === false ? undefined : { updateOnTermination };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const svc = Object.create(SandboxPipelineService.prototype) as SandboxPipelineService;
  Object.assign(svc, { redis, container, volumes, config: {}, log, projectsRepo });

  return { svc, redisStore, setState, updateOnTermination, getState, dehydrateWorkspace, log };
}

describe('SandboxPipelineService — project↔generation active binding', () => {
  it('getActiveGenerationForProject reads project:<id>:active_gen', async () => {
    const { svc, redisStore } = makeService();
    redisStore.set('project:p1:active_gen', 'g1');
    expect(await svc.getActiveGenerationForProject('p1')).toBe('g1');
  });

  it('returns null when no generation is in flight', async () => {
    const { svc } = makeService();
    expect(await svc.getActiveGenerationForProject('p1')).toBeNull();
  });

  it('cancelGeneration clears the active-gen binding when it points at this gen', async () => {
    const { svc, redisStore } = makeService();
    redisStore.set('project:p1:active_gen', 'g1');
    await svc.cancelGeneration('p1', 'g1');
    expect(redisStore.has('project:p1:active_gen')).toBe(false);
  });

  it('cancelGeneration leaves a newer binding intact (does not clobber a re-run)', async () => {
    const { svc, redisStore } = makeService();
    redisStore.set('project:p1:active_gen', 'g2'); // a newer generation overwrote it
    await svc.cancelGeneration('p1', 'g1'); // cancelling the OLD one
    expect(redisStore.get('project:p1:active_gen')).toBe('g2');
  });

  it('cancelGeneration flips container state to cancelled', async () => {
    const { svc, setState } = makeService();
    await svc.cancelGeneration('p1', 'g1');
    expect(setState).toHaveBeenCalledWith('p1', expect.objectContaining({ status: 'cancelled' }));
  });
});

describe('SandboxPipelineService.cancelEnginePipeline', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('flips the container to cancelled and clears the active-gen binding', async () => {
    const { svc, setState, redisStore } = makeService();
    redisStore.set('project:p1:active_gen', 'g1');

    await svc.cancelEnginePipeline('p1', 'g1');

    expect(setState).toHaveBeenCalledWith('p1', expect.objectContaining({ status: 'cancelled' }));
    expect(redisStore.has('project:p1:active_gen')).toBe(false);
  });

  it('records the terminal status as a user abort, not a pipeline failure', async () => {
    const { svc, updateOnTermination } = makeService();

    await svc.cancelEnginePipeline('p1', 'g1');

    // A project-keyed cancel cannot reach the streaming handler's in-process
    // AbortController, so without this write the run would land as
    // failed_pipeline — a user's own Stop click showing up as a crash.
    expect(updateOnTermination).toHaveBeenCalledWith('p1', {
      status: 'ready',
      termination_reason: 'aborted_by_user',
    });
  });

  // REGRESSION GUARD. This used to POST a cancel to a separate engine HTTP
  // service. That service was deleted (its image in P4, its client in T009), so
  // the POST could only ever fail — and its failure was reported to the caller
  // as `note: 'engine_unreachable'`, making a SUCCESSFUL cancel look broken.
  // Cancelling must now touch no network at all.
  it('performs no HTTP call — the container-state flip is the whole mechanism', async () => {
    const { svc } = makeService();

    await svc.cancelEnginePipeline('p1', 'g1');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves to undefined — there is no degraded outcome left to report', async () => {
    const { svc } = makeService();
    await expect(svc.cancelEnginePipeline('p1', 'g1')).resolves.toBeUndefined();
  });

  it('works without a projects repository (it is an optional dependency)', async () => {
    const { svc } = makeService({ withRepo: false });
    await expect(svc.cancelEnginePipeline('p1', 'g1')).resolves.toBeUndefined();
  });

  it('a failing termination write never breaks the cancel', async () => {
    const { svc, updateOnTermination, setState } = makeService();
    updateOnTermination.mockRejectedValue(new Error('db down'));

    await expect(svc.cancelEnginePipeline('p1', 'g1')).resolves.toBeUndefined();
    // The authoritative signal still landed.
    expect(setState).toHaveBeenCalledWith('p1', expect.objectContaining({ status: 'cancelled' }));
  });

  it('a failing container-state lookup never breaks the cancel', async () => {
    const { svc, getState } = makeService();
    getState.mockRejectedValue(new Error('redis down'));

    await expect(svc.cancelEnginePipeline('p1', 'g1')).resolves.toBeUndefined();
  });
});

describe('SandboxPipelineService.cancelEnginePipeline — grace-then-escalate backstop', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dehydrates the workspace once the grace window expires', async () => {
    const { svc, dehydrateWorkspace } = makeService();

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1');
    await vi.advanceTimersByTimeAsync(20_000);

    // Dehydrate runs BEFORE any kill so the partial /app is persisted to the
    // project volume — a stopped run's files stay inspectable.
    expect(dehydrateWorkspace).toHaveBeenCalledWith('c1', 'p1');
  });

  it('does not touch the workspace before the grace window elapses', async () => {
    const { svc, dehydrateWorkspace } = makeService();

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1');
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dehydrateWorkspace).not.toHaveBeenCalled();
  });

  it('no containerId ⇒ nothing to escalate against, and no crash', async () => {
    const { svc, dehydrateWorkspace } = makeService({ containerState: null });

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(dehydrateWorkspace).not.toHaveBeenCalled();
  });

  it('escalation failure (dehydrate rejects) never throws out of the background task', async () => {
    const { svc, dehydrateWorkspace } = makeService();
    dehydrateWorkspace.mockRejectedValue(new Error('volume offline'));

    vi.useFakeTimers();
    // The escalation is deliberately fire-and-forget: the Stop click must not
    // wait ~15s for it, so a rejection here has no caller to surface it to.
    await expect(svc.cancelEnginePipeline('p1', 'g1')).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(dehydrateWorkspace).toHaveBeenCalled();
  });
});
