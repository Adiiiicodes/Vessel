// reapStaleProvisioningContainers: a gen that throws/cancels/times-out before
// finalizeGeneration leaves its project_containers row stuck 'provisioning' —
// invisible to the running-only reconcile/inactivity reapers — leaking the
// container + both ports. This sweep frees them, but ONLY once a row is older
// than the worst-case legit gen wall-clock, so a live generation is never killed.

import { describe, it, expect, vi, type MockInstance } from 'vitest';
import { ContainerService } from './container.service.js';

type Row = {
  project_id: string;
  container_id: string;
  preview_port: number | null;
  backend_port: number | null;
};

function makeService(
  rows: Row[],
  opts?: { remove?: MockInstance },
): { svc: ContainerService; query: MockInstance; transitionSpy: MockInstance; release: MockInstance; remove: MockInstance } {
  const query = vi.fn().mockImplementation((sql: string) => {
    // No live run: the guard in front of every automatic stop/remove asks first.
    if (/FROM runs/.test(sql)) return Promise.resolve({ rowCount: 0, rows: [] });
    if (/status = 'provisioning'/.test(sql)) {
      return Promise.resolve({ rowCount: rows.length, rows });
    }
    return Promise.resolve({ rowCount: 1, rows: [{ project_id: 'p' }] });
  });
  const remove: MockInstance = opts?.remove ?? vi.fn().mockResolvedValue(undefined);
  const docker = {
    getContainer: (_id: string) => ({ remove, inspect: () => Promise.resolve({}) }),
    getImage: () => ({ inspect: () => Promise.resolve({}) }),
    listContainers: () => Promise.resolve([]),
  } as never;
  const redis = { get: vi.fn().mockResolvedValue(null) } as never;
  const config = { docker: { containerTtlMinutes: 30 } } as never;
  const db = { query } as never;
  const svc = new ContainerService(docker, redis, config, db, undefined);
  const release = vi.fn().mockResolvedValue(undefined);
  (svc as unknown as { portAllocator: { release: unknown } }).portAllocator = { release };
  const transitionSpy = vi.spyOn(svc, 'transitionStatus').mockResolvedValue(undefined as never);
  return { svc, query, transitionSpy, release, remove };
}

describe('reapStaleProvisioningContainers', () => {
  it('selects only provisioning rows older than the 90-minute safety threshold', async () => {
    const { svc, query } = makeService([]);
    await svc.reapStaleProvisioningContainers();
    const call = query.mock.calls.find((c) => /status = 'provisioning'/.test(String(c[0])));
    expect(call).toBeTruthy();
    // The age guard is what protects a legitimately-long in-flight gen (its row is
    // 'provisioning' for the whole run) — it MUST stay comfortably above the max
    // gen wall-clock. Lowering it below gen time would reap live generations.
    expect(String(call![0])).toMatch(/last_active_at < NOW\(\) - INTERVAL '1 minute' \* \$1/);
    expect(call![1]).toEqual([90]);
  });

  it('reaps a stale row: removes the container and transitions it to stopped', async () => {
    const { svc, transitionSpy, release, remove } = makeService([
      { project_id: 'p1', container_id: 'c1', preview_port: 8100, backend_port: 9100 },
    ]);
    await svc.reapStaleProvisioningContainers();
    expect(remove).toHaveBeenCalledWith({ force: true });
    expect(transitionSpy).toHaveBeenCalledWith(
      { projectId: 'p1' },
      'stopped',
      expect.objectContaining({ nullPorts: true }),
    );
    // No port release any more: ADR-0001 allocates none, so there is nothing to
    // give back. The reap itself — remove the container, park the row — is what
    // this test is actually for, and it is unchanged.
    expect(release).not.toHaveBeenCalled();
  });

  it('does nothing when there are no stale rows', async () => {
    const { svc, transitionSpy, release } = makeService([]);
    await svc.reapStaleProvisioningContainers();
    expect(transitionSpy).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('still parks the row when the orphaned container is already gone (remove 404)', async () => {
    const remove: MockInstance = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('no such container'), { statusCode: 404 }));
    const { svc, transitionSpy, release } = makeService(
      [{ project_id: 'p2', container_id: 'c2', preview_port: 8101, backend_port: null }],
      { remove },
    );
    await svc.reapStaleProvisioningContainers();
    expect(transitionSpy).toHaveBeenCalledWith(
      { projectId: 'p2' },
      'stopped',
      expect.objectContaining({ nullPorts: true }),
    );
    // The point of this case is that a 404 from `remove` must NOT abort the
    // reap — the row still has to be parked. Port release is no longer part of
    // it (ADR-0001 allocates none).
    expect(release).not.toHaveBeenCalled();
  });
});
