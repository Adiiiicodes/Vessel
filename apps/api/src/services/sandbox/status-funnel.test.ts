// TASK 1.6 — status-funnel: the single guarded writer for project_containers
// transitions. Updates typed columns + rolls the Redis cache forward in
// lock-step; a stale expectStatus guard rejects the write WITHOUT touching the
// cache (so the two stores can't desync).

import { describe, it, expect, vi, type MockInstance } from 'vitest';
import { ContainerService } from './container.service.js';

function makeService(queryImpl: (sql: string, params: unknown[]) => unknown): { svc: ContainerService; query: MockInstance; setex: MockInstance } {
  const query = vi.fn().mockImplementation((sql: string, params: unknown[]) => Promise.resolve(queryImpl(sql, params)));
  const setex = vi.fn().mockResolvedValue('OK');
  const get = vi.fn().mockResolvedValue(null);
  const redis = { setex, get } as never;
  const db = { query } as never;
  const config = { docker: { containerTtlMinutes: 30 } } as never;
  const svc = new ContainerService({} as never, redis, config, db, undefined);
  return { svc, query, setex };
}

describe('ContainerService.transitionStatus', () => {
  it('updates typed columns AND rolls the cache forward on a successful transition', async () => {
    const { svc, query, setex } = makeService(() => ({ rowCount: 1, rows: [{ project_id: 'p1' }] }));
    const ok = await svc.transitionStatus({ projectId: 'p1' }, 'running', {
      previewPort: 8123,
      touchLastActiveAt: true,
      containerId: 'cid',
      previewUrl: 'http://localhost:8123/',
    });
    expect(ok).toBe(true);
    // The UPDATE targets project_containers and carries the port + timestamp.
    const [sql] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('UPDATE project_containers');
    expect(sql).toContain('preview_port');
    expect(sql).toContain('last_active_at = NOW()');
    // Cache rolled forward to running + port.
    expect(setex).toHaveBeenCalledOnce();
    const cached = JSON.parse((setex.mock.calls[0] as [string, number, string])[2]) as { status: string; port: number; containerId: string };
    expect(cached).toMatchObject({ status: 'running', port: 8123, containerId: 'cid' });
  });

  it('nullPorts clears both port columns and maps stopped → cache stopped', async () => {
    const { svc, query, setex } = makeService(() => ({ rowCount: 1, rows: [{ project_id: 'p1' }] }));
    await svc.transitionStatus({ containerId: 'cid' }, 'stopped', { nullPorts: true, touchLastStoppedAt: true });
    const [sql] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('preview_port = NULL');
    expect(sql).toContain('backend_port = NULL');
    expect(sql).toContain('container_id = $1'); // keyed by container, not project
    const cached = JSON.parse((setex.mock.calls[0] as [string, number, string])[2]) as { status: string };
    expect(cached.status).toBe('stopped');
  });

  it('a stale expectStatus guard rejects the write and does NOT touch the cache', async () => {
    // rowCount 0 = the WHERE ... AND status = expectStatus matched nothing.
    const { svc, query, setex } = makeService(() => ({ rowCount: 0, rows: [] }));
    const ok = await svc.transitionStatus({ projectId: 'p1' }, 'running', { expectStatus: 'resuming' });
    expect(ok).toBe(false);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/AND status = \$\d/); // the guard is in the SQL
    expect(params).toContain('resuming');
    expect(setex).not.toHaveBeenCalled(); // cache untouched — no desync
  });

  it('a missing row (rowCount 0, no guard) is a no-op that does not touch the cache', async () => {
    const { svc, setex } = makeService(() => ({ rowCount: 0, rows: [] }));
    const ok = await svc.transitionStatus({ projectId: 'nope' }, 'destroyed');
    expect(ok).toBe(false);
    expect(setex).not.toHaveBeenCalled();
  });
});
