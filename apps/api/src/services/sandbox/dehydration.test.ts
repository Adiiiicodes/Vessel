// Stopping a container for inactivity.
//
// This file used to pin TASK 1.8: a failed /app dehydration on stop must not be
// swallowed — retry it, surface a metric, and block the clean 'stopped'
// transition so a resume never rehydrates a stale volume. All correct while
// /app was a container layer that died with the container.
//
// ADR-0002 made /app the workspace volume itself, so nothing can be lost at stop
// time and there is no copy to fail. The cases below now pin the OPPOSITE
// property, deliberately: stopping does not dehydrate, and it stops cleanly even
// when a dehydrate would have failed.

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import { ContainerService } from './container.service.js';

function makeService(
  dehydrate: () => Promise<unknown>,
  opts: { lockAcquired?: boolean } = {},
): {
  svc: ContainerService;
  transitionSpy: MockInstance;
  dehydrate: MockInstance;
  connect: MockInstance;
  clientQuery: MockInstance;
  clientRelease: MockInstance;
} {
  const query = vi.fn().mockImplementation((sql: string) => {
    if (/SELECT \* FROM project_containers WHERE project_id/.test(sql)) {
      return Promise.resolve({
        rowCount: 1,
        rows: [{ project_id: 'p1', container_id: 'c1', status: 'running', preview_port: 8100, backend_port: 9100 }],
      });
    }
    // No live run: the stop guard asks the runs table before every automatic stop.
    if (/FROM runs/.test(sql)) return Promise.resolve({ rowCount: 0, rows: [] });
    return Promise.resolve({ rowCount: 1, rows: [{ project_id: 'p1' }] });
  });
  // FIX 5 (night3/admin-db-precedence) — stopContainerForInactivity now opens a
  // dedicated client and holds a per-project pg_try_advisory_xact_lock across
  // the whole operation (mirrors reconcilePool's pruneOrphansLocked). The
  // client's own query() answers BEGIN/COMMIT/ROLLBACK with a generic empty
  // result and the lock SELECT with `acquired` per `opts.lockAcquired`
  // (default true, so the pre-existing tests' behavior is unchanged).
  const acquired = opts.lockAcquired ?? true;
  const clientQuery = vi.fn().mockImplementation((sql: string) => {
    if (/pg_try_advisory_xact_lock/.test(sql)) {
      return Promise.resolve({ rowCount: 1, rows: [{ acquired }] });
    }
    return Promise.resolve({ rowCount: 0, rows: [] });
  });
  const clientRelease = vi.fn();
  const client = { query: clientQuery, release: clientRelease };
  const connect = vi.fn().mockResolvedValue(client);
  const docker = {
    getContainer: () => ({ stop: () => Promise.resolve(), remove: () => Promise.resolve(), inspect: () => Promise.resolve({}) }),
    listContainers: () => Promise.resolve([]),
  } as never;
  const redis = { setex: vi.fn().mockResolvedValue('OK'), get: vi.fn().mockResolvedValue(null) } as never;
  const config = { docker: { containerTtlMinutes: 30, inactivityStopMinutes: 15 } } as never;
  const svc = new ContainerService(docker, redis, config, { query, connect } as never, undefined);
  (svc as unknown as { portAllocator: { release: () => Promise<void> } }).portAllocator = {
    release: vi.fn().mockResolvedValue(undefined),
  };
  (svc as unknown as { volumes: { dehydrateWorkspace: () => Promise<unknown> } }).volumes = {
    dehydrateWorkspace: vi.fn().mockImplementation(dehydrate),
  };
  const transitionSpy = vi.spyOn(svc, 'transitionStatus').mockResolvedValue(true);
  return {
    svc,
    transitionSpy,
    dehydrate: (svc as unknown as { volumes: { dehydrateWorkspace: ReturnType<typeof vi.fn> } }).volumes
      .dehydrateWorkspace,
    connect,
    clientQuery,
    clientRelease,
  };
}

describe('stopContainerForInactivity — dehydration failure handling', () => {
  beforeEach(() => {
    // Reset the shared counter's accumulation between tests by reading deltas.
  });

  it('on success, marks the container cleanly stopped', async () => {
    const { svc, transitionSpy } = makeService(() => Promise.resolve({ hydrated: true }));
    await svc.stopContainerForInactivity('p1');
    expect(transitionSpy).toHaveBeenCalledWith({ containerId: 'c1' }, 'stopped', expect.anything());
    expect(transitionSpy).not.toHaveBeenCalledWith({ containerId: 'c1' }, 'failed', expect.anything());
  });

  // ADR-0002 REGRESSION GUARD. Stopping used to copy the whole workspace to the
  // volume, retry once, and — on exhaustion — mark the row `failed` instead of
  // `stopped` so a resume would treat the volume as stale. All of that was
  // correct while /app was a container layer that died with the container.
  //
  // /app IS the volume now. The copy is a read-and-write-back of the same data,
  // and worse: its failure path could turn a perfectly healthy stop into a
  // `failed` row. Reintroducing it would be a silent regression — the stack
  // would still work, just slower and more fragile at every stop.
  it('does NOT dehydrate on stop — the volume is already the live store', async () => {
    const { svc, dehydrate, transitionSpy } = makeService(() => Promise.resolve());
    await svc.stopContainerForInactivity('p1');

    expect(dehydrate).not.toHaveBeenCalled();
    expect(transitionSpy).toHaveBeenCalledWith(expect.anything(), 'stopped', expect.anything());
  });

  it('stops cleanly even when dehydration would have failed', async () => {
    // The old code marked such a container `failed`. Nothing can be lost at stop
    // time any more, so there is nothing to report.
    const { svc, transitionSpy } = makeService(() => Promise.reject(new Error('volume offline')));
    await svc.stopContainerForInactivity('p1');

    expect(transitionSpy).not.toHaveBeenCalledWith(expect.anything(), 'failed', expect.anything());
    expect(transitionSpy).toHaveBeenCalledWith(expect.anything(), 'stopped', expect.anything());
  });
});

// FIX 5 (night3/admin-db-precedence, 2026-08-05) — the advisory-lock wrapper
// itself. Two PM2 cluster workers can both see the same project as 'running'
// and both call stopContainerForInactivity for it; only the one that wins the
// per-project pg_try_advisory_xact_lock may proceed. The loser must be a
// clean, non-throwing no-op — the winner's run already covers the same ground
// (see container.service.ts's doc comment on stopContainerForInactivity).
describe('stopContainerForInactivity — advisory lock (concurrent PM2 workers)', () => {
  it('acquires the lock keyed to THIS project, inside a BEGIN/COMMIT transaction', async () => {
    const { svc, connect, clientQuery } = makeService(() => Promise.resolve({ hydrated: true }));
    await svc.stopContainerForInactivity('p1');
    expect(connect).toHaveBeenCalledTimes(1);
    const calls = clientQuery.mock.calls.map((c) => String(c[0]));
    expect(calls[0]).toBe('BEGIN');
    const lockCallIndex = calls.findIndex((sql) => sql.includes('pg_try_advisory_xact_lock'));
    expect(lockCallIndex).toBeGreaterThan(-1);
    // Parameterized by projectId, not a single global key like warm-pool-refill —
    // unrelated projects must never be serialized against each other.
    expect(clientQuery.mock.calls[lockCallIndex]?.[1]).toEqual(['p1']);
    expect(calls).toContain('COMMIT');
  });

  it('when the lock is NOT acquired, does nothing — no docker/dehydrate work, no throw', async () => {
    const { svc, transitionSpy, dehydrate, clientRelease } = makeService(
      () => Promise.resolve({ hydrated: true }),
      { lockAcquired: false },
    );
    await expect(svc.stopContainerForInactivity('p1')).resolves.toBeUndefined();
    expect(dehydrate).not.toHaveBeenCalled();
    expect(transitionSpy).not.toHaveBeenCalled();
    // The client is still released even though the lock was not won.
    expect(clientRelease).toHaveBeenCalledTimes(1);
  });

  it('releases the client on the ordinary (lock-acquired) path too', async () => {
    const { svc, clientRelease } = makeService(() => Promise.resolve({ hydrated: true }));
    await svc.stopContainerForInactivity('p1');
    expect(clientRelease).toHaveBeenCalledTimes(1);
  });

  it('releases the client even when the locked work throws unexpectedly', async () => {
    const { svc, clientRelease } = makeService(() => Promise.resolve({ hydrated: true }));
    // stopContainerForInactivityLocked itself does not normally throw (a
    // dehydrate failure is caught and marks the row 'failed'), so simulate a
    // genuinely unexpected throw from inside the locked section to prove the
    // outer wrapper's finally{} still runs.
    const locked = vi
      .spyOn(
        svc as unknown as { stopContainerForInactivityLocked: (id: string) => Promise<void> },
        'stopContainerForInactivityLocked' as never,
      )
      .mockRejectedValue(new Error('unexpected'));
    await expect(svc.stopContainerForInactivity('p1')).rejects.toThrow('unexpected');
    expect(clientRelease).toHaveBeenCalledTimes(1);
    locked.mockRestore();
  });
});
