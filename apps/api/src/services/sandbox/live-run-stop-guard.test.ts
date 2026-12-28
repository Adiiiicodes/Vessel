// No automatic stop may take a container out from under a live run. "Idle" is
// `last_active_at` — preview traffic and the client heartbeat — which a long
// agent turn in a background tab does not move, so the reaper used to stop the
// container mid-turn: the turn died and the user's dev server with it.
import { describe, expect, it, vi, type Mock, type MockInstance } from 'vitest';
import { ContainerService, LIVE_RUN_MAX_AGE_MS, WarmContainerPool } from './container.service.js';
import { ContainerRemovalPendingError } from './confirm-container-removal.js';

/** `orphaned`: a 'running' row older than any turn can be — what a crashed API leaves behind. */
type RunsAnswer = 'none' | 'live' | 'orphaned' | 'error';

function makeService(
  runs: RunsAnswer,
  containerStatus: 'running' | 'provisioning' = 'running',
): { svc: ContainerService; stop: Mock; remove: Mock; transition: MockInstance; runsQueries: unknown[][] } {
  const stop = vi.fn().mockResolvedValue(undefined);
  const remove = vi.fn().mockResolvedValue(undefined);
  const runsQueries: unknown[][] = [];
  const query = vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
    if (/FROM runs/.test(sql)) {
      runsQueries.push([sql, params]);
      if (runs === 'error') return Promise.reject(new Error('db down'));
      if (runs === 'none') return Promise.resolve({ rows: [] });
      // Stands in for Postgres: the row counts only if the query bounds `started_at` and the row is inside the bound.
      const ageMs = runs === 'orphaned' ? LIVE_RUN_MAX_AGE_MS + 60_000 : 60_000;
      const boundMs = /started_at > NOW\(\) - \(\$2::bigint \* INTERVAL '1 millisecond'\)/.test(sql)
        ? Number(params?.[1])
        : Number.POSITIVE_INFINITY;
      return Promise.resolve({ rows: ageMs < boundMs ? [{ '?column?': 1 }] : [] });
    }
    if (/pg_try_advisory_xact_lock/.test(sql)) return Promise.resolve({ rows: [{ acquired: true }] });
    if (/FROM project_containers/.test(sql)) {
      return Promise.resolve({ rows: [{ project_id: 'w1', container_id: 'c1', status: containerStatus }] });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  const db = { query, connect: () => Promise.resolve({ query, release: () => undefined }) } as never;
  const docker = {
    listContainers: () => Promise.resolve([]),
    getContainer: () => ({ stop, remove, inspect: () => Promise.resolve({}) }),
  } as never;
  const config = { docker: { containerTtlMinutes: 30 } } as never;
  const svc = new ContainerService(docker, { get: vi.fn().mockResolvedValue(null) } as never, config, db, undefined);
  const transition = vi.spyOn(svc, 'transitionStatus').mockResolvedValue(undefined as never);
  return { svc, stop, remove, transition, runsQueries };
}

describe('a workspace with a live run is never stopped by an automatic path', () => {
  it('the idle reaper stops an idle workspace with no run', async () => {
    const { svc, stop, transition, runsQueries } = makeService('none');
    await svc.stopContainerForInactivity('w1');
    expect(stop).toHaveBeenCalled();
    expect(transition).toHaveBeenCalledWith({ containerId: 'c1' }, 'stopped', expect.anything());
    // The runs table, by workspace, queued or running.
    expect(String(runsQueries[0]?.[0])).toMatch(/workspace_id = \$1 AND status IN \('queued','running'\)/);
    expect(runsQueries[0]?.[1]).toEqual(['w1', LIVE_RUN_MAX_AGE_MS]);
  });

  it('the idle reaper refuses while a run is queued or running', async () => {
    const { svc, stop, transition } = makeService('live');
    await svc.stopContainerForInactivity('w1');
    expect(stop).not.toHaveBeenCalled();
    expect(transition).not.toHaveBeenCalled();
  });

  it('a run row orphaned by a crashed API stops pinning its container: every stop path proceeds', async () => {
    const reaper = makeService('orphaned');
    await reaper.svc.stopContainerForInactivity('w1');
    expect(reaper.stop).toHaveBeenCalled();

    const explicit = makeService('orphaned');
    await explicit.svc.stopProjectContainer('w1');
    expect(explicit.stop).toHaveBeenCalled();

    const provisioning = makeService('orphaned', 'provisioning');
    await provisioning.svc.reapStaleProvisioningContainers();
    expect(provisioning.remove).toHaveBeenCalledWith({ force: true });
    // Longer than the longest turn the watchdog allows (45 min motion cap) plus the post-turn phase.
    expect(LIVE_RUN_MAX_AGE_MS).toBeGreaterThan(2 * 2_700_000);
  });

  it('fails CLOSED: a check that errors counts as a live run', async () => {
    const { svc, stop, transition } = makeService('error');
    await svc.stopContainerForInactivity('w1');
    expect(stop).not.toHaveBeenCalled();
    expect(transition).not.toHaveBeenCalled();
  });

  it('stopProjectContainer refuses too, and leaves the row running for the caller to read back', async () => {
    const live = makeService('live');
    await live.svc.stopProjectContainer('w1');
    expect(live.stop).not.toHaveBeenCalled();
    expect(live.transition).not.toHaveBeenCalled();

    const idle = makeService('none');
    await idle.svc.stopProjectContainer('w1');
    expect(idle.stop).toHaveBeenCalled();
  });

  it('the stale-provisioning reaper does not REMOVE a container whose workspace has a run', async () => {
    const live = makeService('live', 'provisioning');
    await live.svc.reapStaleProvisioningContainers();
    expect(live.remove).not.toHaveBeenCalled();
    expect(live.transition).not.toHaveBeenCalled();

    const stranded = makeService('none', 'provisioning');
    await stranded.svc.reapStaleProvisioningContainers();
    expect(stranded.remove).toHaveBeenCalledWith({ force: true });
  });
});

// The warm-container rebind removes a container and at once launches its
// replacement under the same `vessel.container_id` label. Launching before the
// removal is confirmed left two containers answering to one label.
describe('warm-container rebind waits for a confirmed removal', () => {
  function makePool(
    remove: (o: unknown) => Promise<unknown>,
    inspect: () => Promise<unknown>,
  ): { rebind: (c: string, p: string) => Promise<string>; launch: Mock; order: string[] } {
    const order: string[] = [];
    const launch = vi.fn(() => { order.push('launch'); return Promise.resolve({ containerId: 'warm-1' }); });
    const docker = {
      listContainers: () => Promise.resolve([]),
      getContainer: () => ({
        remove: (o: unknown) => { order.push('remove'); return remove(o); },
        inspect: () => { order.push('inspect'); return inspect(); },
      }),
    } as never;
    const containerService = {
      portAllocator: {},
      volumes: { ensureProjectVolume: vi.fn().mockResolvedValue('vsl-ws-w1') },
      containerLauncher: { launch },
    } as never;
    const config = { docker: { warmPoolTargetSize: 1, poolSafetyCheckIntervalS: 60, warmPoolImage: 'img', previewHost: 'h' } } as never;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const pool = new WarmContainerPool(docker, {} as never, config, containerService, log, {} as never);
    const rebind = (pool as unknown as { rebindToWorkspace(c: string, p: string): Promise<string> }).rebindToWorkspace.bind(pool);
    return { rebind, launch, order };
  }
  const dockerError = (statusCode: number, message: string): Error => Object.assign(new Error(message), { statusCode });

  it('polls a removal still in progress to its 404 BEFORE launching the replacement', async () => {
    const remove = vi.fn().mockRejectedValue(dockerError(409, 'removal of container warm-1 is already in progress'));
    const inspect = vi.fn().mockResolvedValueOnce({}).mockRejectedValue(dockerError(404, 'no such container'));
    const { rebind, order } = makePool(remove, inspect);
    expect(await rebind('warm-1', 'w1')).toBe('warm-1');
    expect(order).toEqual(['remove', 'inspect', 'inspect', 'launch']);
  });

  it('does not launch a twin when the removal was refused, and keeps the warm container that is still running', async () => {
    const running = vi.fn().mockResolvedValue({ State: { Running: true } });
    const { rebind, launch } = makePool(vi.fn().mockRejectedValue(dockerError(500, 'daemon error')), running);
    expect(await rebind('warm-1', 'w1')).toBe('warm-1');
    expect(launch).not.toHaveBeenCalled();
  });

  it('never hands back a container the failed removal killed', async () => {
    const dead = vi.fn().mockResolvedValue({ State: { Running: false } });
    const { rebind, launch } = makePool(vi.fn().mockRejectedValue(dockerError(500, 'daemon error')), dead);
    await expect(rebind('warm-1', 'w1')).rejects.toThrow('daemon error');
    expect(launch).not.toHaveBeenCalled();
  });

  it('never hands back a container whose removal is still pending, even while it inspects as running', async () => {
    const running = vi.fn().mockResolvedValue({ State: { Running: true } });
    const { rebind } = makePool(() => Promise.reject(new ContainerRemovalPendingError('warm-1', 30_000)), running);
    await expect(rebind('warm-1', 'w1')).rejects.toBeInstanceOf(ContainerRemovalPendingError);
  });

  it('never hands back the removed container when its replacement failed to launch', async () => {
    const gone = vi.fn().mockRejectedValue(dockerError(404, 'no such container'));
    const { rebind, launch } = makePool(vi.fn().mockResolvedValue(undefined), gone);
    launch.mockRejectedValueOnce(new Error('no space left on device'));
    await expect(rebind('warm-1', 'w1')).rejects.toThrow('no space left');
  });

  it('claimContainer drops a warm container the rebind lost and claims the next one', async () => {
    const launch = vi.fn(() => Promise.resolve({ containerId: 'warm-2' }));
    // Alive when claimed; the remove kills it and then fails.
    const warm1Inspect = vi.fn().mockResolvedValueOnce({ State: { Running: true } }).mockResolvedValue({ State: { Running: false } });
    const docker = {
      listContainers: () => Promise.resolve([]),
      getContainer: (id: string) =>
        id === 'warm-1'
          ? { remove: () => Promise.reject(dockerError(500, 'daemon error')), inspect: warm1Inspect }
          : { remove: () => Promise.resolve(), inspect: () => Promise.resolve({ State: { Running: true } }) },
    } as never;
    const containerService = {
      portAllocator: {},
      volumes: { ensureProjectVolume: vi.fn().mockResolvedValue('vsl-ws-w1') },
      containerLauncher: { launch },
    } as never;
    const config = { docker: { warmPoolTargetSize: 1, poolSafetyCheckIntervalS: 60, warmPoolImage: 'img', previewHost: 'h' } } as never;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const pool = new WarmContainerPool(docker, {} as never, config, containerService, log, {} as never);
    const deleteRow = vi.fn().mockResolvedValue(undefined);
    const internals = pool as unknown as { repo: unknown; portAllocator: unknown; reconcilePool: () => Promise<void> };
    internals.repo = {
      claim: vi.fn()
        .mockResolvedValueOnce({ container_id: 'warm-1', image_id: 'img', host: 'h' })
        .mockResolvedValueOnce({ container_id: 'warm-2', image_id: 'img', host: 'h' }),
      deleteRow,
    };
    internals.portAllocator = { releaseByOwner: vi.fn().mockResolvedValue(undefined) };
    internals.reconcilePool = () => Promise.resolve();

    expect(await pool.claimContainer('w1')).toMatchObject({ containerId: 'warm-2' });
    expect(deleteRow).toHaveBeenCalledWith('warm-1');
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
