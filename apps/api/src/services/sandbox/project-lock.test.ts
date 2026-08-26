// `withProjectLock` — the generalisation of the per-project advisory lock that
// `stopContainerForInactivity` already uses (see dehydration.test.ts for that
// one), extracted so the other per-project critical section can share it:
// provisioning a generated app's database and rewriting its `.env.local`.
//
// Two boots of one project genuinely overlap in the PM2 cluster — a resume
// landing on one worker while a generation's finalize boots on another — and
// both would be pushing the same schema and rewriting the same env file.
//
// The property that needed its own tests is the RETURN SHAPE. A lock that says
// only "did it work" would force the caller to report a contended run as a
// FAILED provision, which is a fresh lie in the exact place night3 was spent
// removing one. `{ ran: false }` means "somebody else is doing this", and the
// caller turns that into `dbProvisioned: null` — unknown — not `false`.

import { describe, it, expect, vi, type Mock } from 'vitest';
import { ContainerService } from './container.service.js';

type QueryMock = Mock<[sql: string, params?: unknown[]], Promise<{ rows: unknown[] }>>;

interface LockHarness {
  svc: ContainerService;
  connect: Mock;
  clientQuery: QueryMock;
  clientRelease: Mock;
}

function makeService(opts: { lockAcquired?: boolean; noPool?: boolean } = {}): LockHarness {
  const clientQuery: QueryMock = vi.fn((sql: string) =>
    String(sql).includes('pg_try_advisory_xact_lock')
      ? Promise.resolve({ rows: [{ acquired: opts.lockAcquired ?? true }] as unknown[] })
      : Promise.resolve({ rows: [] as unknown[] }),
  );
  const clientRelease = vi.fn();
  const connect = vi.fn().mockResolvedValue({ query: clientQuery, release: clientRelease });
  const svc = Object.create(ContainerService.prototype) as ContainerService;
  Object.assign(svc, {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...(opts.noPool ? {} : { db: { connect } }),
  });
  return { svc, connect, clientQuery, clientRelease };
}

describe('withProjectLock', () => {
  it('runs the work inside a BEGIN/COMMIT holding a lock keyed to key+project', async () => {
    const { svc, clientQuery } = makeService();
    const work = vi.fn().mockResolvedValue('done');

    const r = await svc.withProjectLock('app-db-provision', 'p1', work);

    expect(r).toEqual({ ran: true, value: 'done' });
    const calls = clientQuery.mock.calls.map((c) => String(c[0]));
    expect(calls[0]).toBe('BEGIN');
    const lockAt = calls.findIndex((sql) => sql.includes('pg_try_advisory_xact_lock'));
    expect(lockAt).toBeGreaterThan(-1);
    // Both parts of the key: a project must not be serialized against itself
    // across UNRELATED critical sections (provisioning vs. inactivity-stop).
    expect(clientQuery.mock.calls[lockAt]?.[1]).toEqual(['app-db-provision', 'p1']);
    expect(calls).toContain('COMMIT');
  });

  it('holds the lock for the whole of the work, not just the acquire', async () => {
    // pg_try_advisory_xact_lock releases at COMMIT — so the COMMIT has to come
    // after the work, or the lock protects nothing.
    const { svc, clientQuery } = makeService();
    let committedDuringWork = false;
    await svc.withProjectLock('app-db-provision', 'p1', () => {
      committedDuringWork = clientQuery.mock.calls.some((c) => String(c[0]) === 'COMMIT');
      return Promise.resolve(null);
    });
    expect(committedDuringWork).toBe(false);
  });

  it('reports CONTENTION rather than running the work twice', async () => {
    const { svc } = makeService({ lockAcquired: false });
    const work = vi.fn();

    const r = await svc.withProjectLock('app-db-provision', 'p1', work);

    expect(work).not.toHaveBeenCalled();
    // Not `{ ran: true, value: undefined }` and not a throw: the caller has to be
    // able to tell "someone else is provisioning" from "provisioning failed".
    expect(r).toEqual({ ran: false });
  });

  it('runs the work unguarded when no pool is wired', async () => {
    // A missing pool must never be a reason provisioning silently does not happen.
    const { svc, connect } = makeService({ noPool: true });
    const r = await svc.withProjectLock('app-db-provision', 'p1', () => Promise.resolve(7));
    expect(r).toEqual({ ran: true, value: 7 });
    expect(connect).not.toHaveBeenCalled();
  });

  it('releases the client on every path', async () => {
    for (const opts of [{}, { lockAcquired: false }]) {
      const { svc, clientRelease } = makeService(opts);
      await svc.withProjectLock('app-db-provision', 'p1', () => Promise.resolve(null));
      expect(clientRelease).toHaveBeenCalledTimes(1);
    }
  });

  it('rolls back and releases when the locked work throws', async () => {
    const { svc, clientQuery, clientRelease } = makeService();
    await expect(
      svc.withProjectLock('app-db-provision', 'p1', () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    expect(clientQuery.mock.calls.map((c) => String(c[0]))).toContain('ROLLBACK');
    expect(clientRelease).toHaveBeenCalledTimes(1);
  });
});
