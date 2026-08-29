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
  getContainerEndpoints: MockInstance;
  getAstraSession: MockInstance;
  dehydrateWorkspace: MockInstance;
  log: { info: MockInstance; warn: MockInstance; error: MockInstance };
}

function makeService(
  opts: {
    withRepo?: boolean;
    /** container.getState resolution — defaults to a claimed warm container. */
    containerState?: { containerId?: string } | null;
    /** container.getContainerEndpoints resolution — defaults to a resolved bridge IP. */
    endpoints?: { host: string; ports: { agent: number } } | null;
    /** projects.astra_session_id + the per-platform astra_sessions map. */
    session?: { astraSessionId: string | null; sessions: Record<string, string> } | null;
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
    opts.endpoints === undefined ? { host: '10.0.0.5', ports: { agent: 8000 } } : opts.endpoints,
  );
  const container = { setState, getState, getContainerEndpoints };
  const dehydrateWorkspace = vi.fn().mockResolvedValue(undefined);
  const volumes = { dehydrateWorkspace };
  const updateOnTermination = vi.fn().mockResolvedValue(undefined);
  const getAstraSession = vi.fn().mockResolvedValue(
    opts.session === undefined
      ? { astraSessionId: 'ses_web', platform: 'web', sessions: { web: 'ses_web' } }
      : opts.session,
  );
  const projectsRepo =
    opts.withRepo === false ? undefined : { updateOnTermination, getAstraSession };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const svc = Object.create(SandboxPipelineService.prototype) as SandboxPipelineService;
  Object.assign(svc, { redis, container, volumes, config: {}, log, projectsRepo });

  return {
    svc, redisStore, setState, updateOnTermination, getState,
    getContainerEndpoints, getAstraSession, dehydrateWorkspace, log,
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
    }, 'g1');
  });

  // THE POINT OF CANCELLING. Everything else here is bookkeeping on our side:
  // it makes the run LOOK cancelled without the agent ever hearing about it.
  // Dropping the SSE stream does not abort an opencode session, so without this
  // POST the model keeps running — and keeps spending — after the user clicks
  // Stop.
  it('aborts the live agent session in the container', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const { svc } = makeService();

    await svc.cancelEnginePipeline('p1', 'g1');

    expect(fetchMock).toHaveBeenCalledWith(
      'http://10.0.0.5:8000/session/ses_web/abort',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('aborts EVERY session a dual run opened, not just the scalar pointer', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const { svc } = makeService({
      session: { astraSessionId: 'ses_web', sessions: { web: 'ses_web', mobile: 'ses_mob' } },
    });

    await svc.cancelEnginePipeline('p1', 'g1');

    const urls = fetchMock.mock.calls.map(([u]) => u as string);
    expect(urls).toContain('http://10.0.0.5:8000/session/ses_web/abort');
    expect(urls).toContain('http://10.0.0.5:8000/session/ses_mob/abort');
    // De-duplicated: ses_web appears in both the scalar and the map.
    expect(urls).toHaveLength(2);
  });

  // REGRESSION GUARD. The cancel used to POST to a separate engine HTTP service
  // deleted in P4 (image) and T009 (client), and reported that POST's inevitable
  // failure to the caller as `note: 'engine_unreachable'` — so a cancel that had
  // actually worked was surfaced to the user as degraded.
  it('never calls the retired engine cancel endpoint', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const { svc } = makeService();

    await svc.cancelEnginePipeline('p1', 'g1');

    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.includes('/api/v1/pipeline/'))).toBe(false);
  });

  it('bounds the abort so a wedged agent cannot hang the Stop click', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const { svc } = makeService();

    await svc.cancelEnginePipeline('p1', 'g1');

    const [, init] = fetchMock.mock.calls[0] as [string, { signal?: AbortSignal }];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('no session yet ⇒ nothing to abort, and no request', async () => {
    const { svc } = makeService({ session: { astraSessionId: null, sessions: {} } });

    await svc.cancelEnginePipeline('p1', 'g1');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an unresolvable container endpoint degrades quietly', async () => {
    const { svc, getAstraSession } = makeService({ endpoints: null });

    await expect(svc.cancelEnginePipeline('p1', 'g1')).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    // Not even looked up — there is nowhere to send the abort.
    expect(getAstraSession).not.toHaveBeenCalled();
  });

  it('an agent that refuses or is unreachable never breaks the cancel', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const { svc, setState } = makeService();

    await expect(svc.cancelEnginePipeline('p1', 'g1')).resolves.toBeUndefined();
    // The authoritative local signal still landed.
    expect(setState).toHaveBeenCalledWith('p1', expect.objectContaining({ status: 'cancelled' }));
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
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // ADR-0002 / T106b REGRESSION GUARD. This backstop used to dehydrate BEFORE
  // the second abort, so the partial /app reached the project volume and a
  // stopped run's files stayed inspectable. That was correct while /app was a
  // container layer that died with the container.
  //
  // /app IS the volume now, so the partial work is already durable and the copy
  // is a self-copy: its staging swap parks every top-level entry of the volume
  // aside and promotes a tree that excludes `.next`, which deletes
  // `.next/static` from under whatever dev server is still serving the last good
  // preview. Cancelling is exactly when a user is looking at that preview.
  it('does NOT dehydrate on escalation — the partial work is already on the volume', async () => {
    const { svc, dehydrateWorkspace } = makeService();

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(dehydrateWorkspace).not.toHaveBeenCalled();
  });

  // REGRESSION GUARD for the T009 fallout. This branch used to call
  // reapStrayEngineProcesses; T009 deleted that method and left behind a bare
  // `this.log.warn(..., 'cancel_escalation_pkill_done')` — the backstop reported
  // success while killing nothing, so a run wedged past the grace window kept
  // spending with no remaining mechanism to stop it.
  it('re-issues the agent abort after the grace window instead of only logging', async () => {
    const { svc } = makeService();

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1');
    const immediate = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);

    expect(immediate).toBe(1);
    // A second, idempotent abort — the first can miss if the agent had not yet
    // registered the session when Stop was clicked.
    expect(fetchMock.mock.calls.length).toBe(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://10.0.0.5:8000/session/ses_web/abort',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  // The grace window is still the load-bearing part of this backstop, so it is
  // still pinned — via the abort, which is now the only thing the escalation
  // does. (It used to be pinned via the dehydrate, which no longer happens.)
  it('does not escalate before the grace window elapses', async () => {
    const { svc } = makeService();

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1');
    const immediate = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(fetchMock.mock.calls.length).toBe(immediate);
  });

  it('no containerId ⇒ nothing to escalate against, and no crash', async () => {
    const { svc, dehydrateWorkspace } = makeService({ containerState: null });

    vi.useFakeTimers();
    await svc.cancelEnginePipeline('p1', 'g1');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(dehydrateWorkspace).not.toHaveBeenCalled();
    // Nothing to abort against either — the immediate attempt needs endpoints
    // it can only get from a container.
    expect(fetchMock.mock.calls.length).toBe(0);
  });

  it('an abort failure never throws out of the background task', async () => {
    const { svc } = makeService();
    // The escalation is deliberately fire-and-forget: the Stop click must not
    // wait ~15s for it, so a rejection here has no caller to surface it to.
    fetchMock.mockRejectedValue(new Error('agent unreachable'));

    vi.useFakeTimers();
    await expect(svc.cancelEnginePipeline('p1', 'g1')).resolves.toBeUndefined();
    // Draining the escalation must not reject either — a rejection here would be
    // an unhandled one, since the escalation is fire-and-forget by design.
    await vi.advanceTimersByTimeAsync(20_000);
    // And it still TRIED, twice — a swallowed failure, not a skipped escalation.
    expect(fetchMock.mock.calls.length).toBe(2);
  });
});
