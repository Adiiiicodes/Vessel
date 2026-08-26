// Cancel helpers on SandboxPipelineService — the project↔generation bindings
// and the shared engine-cancel mechanism used by both cancel routes
// (POST /generate/plan/:generationId/cancel and POST /projects/:id/cancel).
//
// The service's real constructor instantiates VolumeService / NeonClient /
// PipelineLauncher (heavy, side-effecting). These helpers only touch redis,
// container.setState, config.anton and projectsRepo, so we build the instance
// via Object.create and assign just those private fields — the same isolation
// other unit tests get by stubbing constructor deps.

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { SandboxPipelineService } from './pipeline.service.js';

interface Harness {
  svc: SandboxPipelineService;
  redisStore: Map<string, string>;
  setState: MockInstance;
  updateOnTermination: MockInstance;
  getState: MockInstance;
  getContainerEndpoints: MockInstance;
  dehydrateWorkspace: MockInstance;
  reapStrayEngineProcesses: MockInstance;
  log: { info: MockInstance; warn: MockInstance; error: MockInstance };
}

function makeService(
  opts: {
    antonUrl?: string;
    withRepo?: boolean;
    /** container.getState resolution — defaults to a claimed warm container. */
    containerState?: { containerId?: string } | null;
    /** container.getContainerEndpoints resolution — defaults to a resolved bridge IP. */
    engineEndpoints?: { host: string; ports: { astra: number } } | null;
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
  const getContainerEndpoints = vi.fn().mockResolvedValue(
    opts.engineEndpoints === undefined
      ? { host: '10.0.0.5', ports: { astra: 8000 } }
      : opts.engineEndpoints,
  );
  const container = { setState, getState, getContainerEndpoints };
  const dehydrateWorkspace = vi.fn().mockResolvedValue(undefined);
  const volumes = { dehydrateWorkspace };
  const reapStrayEngineProcesses = vi.fn().mockResolvedValue(undefined);
  const pipelineLauncher = { reapStrayEngineProcesses };
  const updateOnTermination = vi.fn().mockResolvedValue(undefined);
  const projectsRepo = opts.withRepo === false ? undefined : { updateOnTermination };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const config = {
    anton: { url: opts.antonUrl ?? 'http://anton.local', internalSecret: 'sek' },
  };

  const svc = Object.create(SandboxPipelineService.prototype) as SandboxPipelineService;
  Object.assign(svc, {
    redis,
    container,
    volumes,
    pipelineLauncher,
    config,
    log,
    projectsRepo,
  });

  return {
    svc,
    redisStore,
    setState,
    updateOnTermination,
    getState,
    getContainerEndpoints,
    dehydrateWorkspace,
    reapStrayEngineProcesses,
    log,
  };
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
  });

  it('flips state, persists aborted_by_user, and POSTs Anton cancel on the happy path', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const { svc, setState, updateOnTermination } = makeService();

    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');

    expect(setState).toHaveBeenCalledWith('p1', expect.objectContaining({ status: 'cancelled' }));
    expect(updateOnTermination).toHaveBeenCalledWith('p1', {
      status: 'ready',
      termination_reason: 'aborted_by_user',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; headers: Record<string, string> }];
    expect(url).toBe('http://anton.local/api/v1/pipeline/g1/cancel');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Internal-Secret']).toBe('sek');
    expect(init.headers['X-User-Id']).toBe('u1');
    expect(result).toEqual({});
  });

  it('returns note:anton_unreachable when anton.url is empty and the container bridge IP cannot be resolved (warm mode)', async () => {
    const { svc, setState, getState, getContainerEndpoints } = makeService({
      antonUrl: '',
      engineEndpoints: null,
    });
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    expect(setState).toHaveBeenCalledWith('p1', expect.objectContaining({ status: 'cancelled' }));
    expect(getState).toHaveBeenCalledWith('p1');
    expect(getContainerEndpoints).toHaveBeenCalledWith('c1');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ note: 'anton_unreachable' });
  });

  it('warm mode (anton.url empty): resolves the container bridge IP via getState/getContainerEndpoints and POSTs the cancel there', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ cancelled: true, generation_id: 'g1', reason: 'already_done' }),
    });
    const { svc, setState, getState, getContainerEndpoints } = makeService({ antonUrl: '' });

    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');

    expect(getState).toHaveBeenCalledWith('p1');
    expect(getContainerEndpoints).toHaveBeenCalledWith('c1');
    expect(setState).toHaveBeenCalledWith('p1', expect.objectContaining({ status: 'cancelled' }));
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; headers: Record<string, string> }];
    expect(url).toBe('http://10.0.0.5:8000/api/v1/pipeline/g1/cancel');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Internal-Secret']).toBe('sek');
    expect(init.headers['X-User-Id']).toBe('u1');
    expect(result).toEqual({});
  });

  it('returns note:anton_unreachable when the Anton POST throws', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const { svc } = makeService();
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    expect(result).toEqual({ note: 'anton_unreachable' });
  });

  it('returns note:anton_rejected when Anton answers non-2xx', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404 });
    const { svc } = makeService();
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    expect(result).toEqual({ note: 'anton_rejected' });
  });

  it('skips the status persist when no projectsRepo is wired (still cancels)', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const { svc, setState, updateOnTermination } = makeService({ withRepo: false });
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    expect(setState).toHaveBeenCalledWith('p1', expect.objectContaining({ status: 'cancelled' }));
    expect(updateOnTermination).not.toHaveBeenCalled();
    expect(result).toEqual({});
  });
});

// Grace-then-escalate backstop (warm mode only — it needs a containerId to
// pkill/dehydrate). The primary POST above already returns synchronously;
// these tests use fake timers to drive the fire-and-forget escalation
// polling loop without the ~15s of real wall-clock time it schedules.
describe('SandboxPipelineService.cancelEnginePipeline — grace-then-escalate backstop', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('already_done: no escalation is scheduled even after the grace window elapses', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ reason: 'already_done' }) });
    const { svc, reapStrayEngineProcesses, dehydrateWorkspace } = makeService({ antonUrl: '' });

    vi.useFakeTimers();
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(result).toEqual({});
    // Only the primary cancel POST fired — no escalation polls scheduled.
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(reapStrayEngineProcesses).not.toHaveBeenCalled();
    expect(dehydrateWorkspace).not.toHaveBeenCalled();
  });

  it('not_found: no escalation is scheduled (task had already ended before the cancel POST)', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ reason: 'not_found' }) });
    const { svc, reapStrayEngineProcesses, dehydrateWorkspace } = makeService({ antonUrl: '' });

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(reapStrayEngineProcesses).not.toHaveBeenCalled();
    expect(dehydrateWorkspace).not.toHaveBeenCalled();
  });

  it('a live task that stops within the grace window: polling confirms not_found and skips the pkill', async () => {
    let call = 0;
    fetchMock.mockImplementation(() => {
      call += 1;
      // Primary POST + first poll: still running. Second poll: registry
      // entry gone (stream.py pops it on every exit path) — confirmed stopped.
      const reason = call <= 2 ? 'cancelled' : 'not_found';
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ reason }) });
    });
    const { svc, reapStrayEngineProcesses, dehydrateWorkspace } = makeService({ antonUrl: '' });

    vi.useFakeTimers();
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(result).toEqual({}); // primary response unaffected by the background escalation
    expect(call).toBeGreaterThanOrEqual(3); // primary POST + at least 2 escalation polls
    expect(reapStrayEngineProcesses).not.toHaveBeenCalled();
    expect(dehydrateWorkspace).not.toHaveBeenCalled();
  });

  it('a task that stays alive past the whole grace window: dehydrates the workspace THEN pkills the engine', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ reason: 'cancelled' }) });
    const { svc, reapStrayEngineProcesses, dehydrateWorkspace } = makeService({ antonUrl: '' });

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(dehydrateWorkspace).toHaveBeenCalledWith('c1', 'p1');
    expect(reapStrayEngineProcesses).toHaveBeenCalledWith('c1');
    // The partial /app must be persisted BEFORE the hard kill — same
    // ordering as the existing dehydrate-on-user-cancel behavior.
    const dehydrateOrder = dehydrateWorkspace.mock.invocationCallOrder[0]!;
    const pkillOrder = reapStrayEngineProcesses.mock.invocationCallOrder[0]!;
    expect(dehydrateOrder).toBeLessThan(pkillOrder);
  });

  // ---------------------------------------------------------------------
  // Anton's container image was deleted in P4, so the primary cancel POST
  // ALWAYS fails on a live deployment. The escalation used to be reachable
  // only after that POST succeeded, which made the entire backstop dead code:
  // on web run-4 the cancel route returned `anton_unreachable` and nothing
  // ever pkilled the engine, which billed for 14 more minutes.
  // ---------------------------------------------------------------------

  it('unreachable Anton still escalates — the backstop is not gated on a dead engine', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const { svc, reapStrayEngineProcesses, dehydrateWorkspace } = makeService({ antonUrl: '' });

    vi.useFakeTimers();
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(result).toEqual({ note: 'anton_unreachable' });
    expect(dehydrateWorkspace).toHaveBeenCalledWith('c1', 'p1');
    expect(reapStrayEngineProcesses).toHaveBeenCalledWith('c1');
  });

  it('a rejected Anton cancel still escalates', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({}) });
    const { svc, reapStrayEngineProcesses } = makeService({ antonUrl: '' });

    vi.useFakeTimers();
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(result).toEqual({ note: 'anton_rejected' });
    expect(reapStrayEngineProcesses).toHaveBeenCalledWith('c1');
  });

  it('no resolvable engine endpoint still escalates on the containerId we do have', async () => {
    const { svc, reapStrayEngineProcesses, dehydrateWorkspace } = makeService({
      antonUrl: '',
      engineEndpoints: null,
    });

    vi.useFakeTimers();
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(result).toEqual({ note: 'anton_unreachable' });
    expect(dehydrateWorkspace).toHaveBeenCalledWith('c1', 'p1');
    expect(reapStrayEngineProcesses).toHaveBeenCalledWith('c1');
  });

  it('no containerId ⇒ nothing to escalate against, and no crash', async () => {
    const { svc, reapStrayEngineProcesses } = makeService({ antonUrl: '', containerState: null });

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(reapStrayEngineProcesses).not.toHaveBeenCalled();
  });

  it('escalation failures (dehydrate + pkill both reject) never throw out of the background task', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ reason: 'cancelled' }) });
    const { svc, reapStrayEngineProcesses, dehydrateWorkspace } = makeService({ antonUrl: '' });
    dehydrateWorkspace.mockRejectedValue(new Error('volume offline'));
    reapStrayEngineProcesses.mockRejectedValue(new Error('docker exec failed'));

    vi.useFakeTimers();
    const result = await svc.cancelEnginePipeline('p1', 'g1', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);

    // The route-facing result is unaffected — the failures are swallowed.
    expect(result).toEqual({});
    expect(dehydrateWorkspace).toHaveBeenCalled();
    expect(reapStrayEngineProcesses).toHaveBeenCalled();
  });
});
