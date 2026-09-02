// Leader lock — the two things it must never get wrong (T114).
//
// Split in two, like thread-run.repository.test.ts next door. The mocked-pool
// block pins the SHAPE — which statements are sent, in which order, and what a
// lost election does NOT do — and runs everywhere. The DB-backed block pins the
// BEHAVIOUR against a real Postgres, because the two properties this file exists
// for are properties of `pg_try_advisory_lock` and of an `ON CONFLICT ... WHERE`
// claim, and a mock that returns whatever we tell it proves neither.
//
// TWO POOLS ARE TWO INSTANCES. `pg_try_advisory_lock` is scoped to a SESSION, so
// two pools against one database are two sets of backends and behave exactly as
// two api containers do — which is what makes this a real election test rather
// than a simulated one, without a testcontainer.
//
// Every test names its job with a fresh uuid. The dev database this runs against
// is the one the live scheduler is ticking, and a test that claimed
// `container_reaper` would race the fleet and stop a real job for a real
// interval.

import { describe, it, expect, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';

import { withLeaderLock, jobLockKey, SCHEDULER_INSTANCE_ID } from './leader-lock.js';
import { TEST_DB_URL } from '../test-helpers/db.js';

const silentLog = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as FastifyBaseLogger;

// ─── shape (mocked pool) ─────────────────────────────────────────────────────

interface Recorded {
  sql: string;
  params: unknown[];
}

/**
 * A pool whose one client answers each query from a scripted queue, recording
 * what it was asked. `release` is recorded with its argument, because
 * `release(true)` — destroy the connection — is a distinct outcome this file
 * asserts on.
 */
function mockPool(answers: Array<{ rows: unknown[]; rowCount?: number }>): {
  db: Pool;
  calls: Recorded[];
  released: Array<boolean | undefined>;
} {
  const calls: Recorded[] = [];
  const released: Array<boolean | undefined> = [];
  let i = 0;
  const client = {
    query: vi.fn((sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const a = answers[i++] ?? { rows: [] };
      return Promise.resolve({ rows: a.rows, rowCount: a.rowCount ?? a.rows.length });
    }),
    release: vi.fn((destroy?: boolean) => {
      released.push(destroy);
    }),
  } as unknown as PoolClient;
  const db = { connect: vi.fn(() => Promise.resolve(client)) } as unknown as Pool;
  return { db, calls, released };
}

const ACQUIRED = { rows: [{ acquired: true }] };
const NOT_ACQUIRED = { rows: [{ acquired: false }] };
const CLAIMED = { rows: [{ run_count: '7' }] };
const NOT_CLAIMED = { rows: [], rowCount: 0 };
const UNLOCKED = { rows: [{ unlocked: true }] };

describe('withLeaderLock (mocked pool)', () => {
  it('locks, claims the tick, runs, stamps the finish and unlocks — in that order', async () => {
    const { db, calls, released } = mockPool([
      ACQUIRED,
      CLAIMED,
      { rows: [] }, // the finish stamp
      UNLOCKED,
    ]);
    const fn = vi.fn(() => Promise.resolve('done'));

    const out = await withLeaderLock(db, 'demo_job', fn, { log: silentLog });

    expect(out).toEqual({ ran: true, value: 'done' });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(calls[0]!.sql).toMatch(/pg_try_advisory_lock\(hashtext\(\$1\)\)/);
    expect(calls[0]!.params[0]).toBe('job:demo_job');
    expect(calls[1]!.sql).toMatch(/INSERT INTO scheduler_jobs/);
    expect(calls[1]!.sql).toMatch(/ON CONFLICT \(name\) DO UPDATE/);
    expect(calls[2]!.sql).toMatch(/UPDATE scheduler_jobs/);
    expect(calls[3]!.sql).toMatch(/pg_advisory_unlock\(hashtext\(\$1\)\)/);
    // Released back to the pool, NOT destroyed: the unlock said it worked.
    expect(released).toEqual([false]);
  });

  // THE ONE THAT MATTERS. A lost lock must not touch scheduler_jobs — a claim
  // written by an instance that is not running the job would move the due-date
  // for the instance that is.
  it('a lost lock runs nothing, claims nothing and unlocks nothing', async () => {
    const { db, calls, released } = mockPool([NOT_ACQUIRED]);
    const fn = vi.fn(() => Promise.resolve('nope'));

    const out = await withLeaderLock(db, 'demo_job', fn, { log: silentLog });

    expect(out).toEqual({ ran: false, reason: 'locked_elsewhere' });
    expect(fn).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls.some((c) => /scheduler_jobs/.test(c.sql))).toBe(false);
    expect(calls.some((c) => /pg_advisory_unlock/.test(c.sql))).toBe(false);
    expect(released).toEqual([false]);
  });

  it('holding the lock but losing the claim runs nothing, and still unlocks', async () => {
    const { db, calls, released } = mockPool([ACQUIRED, NOT_CLAIMED, UNLOCKED]);
    const fn = vi.fn(() => Promise.resolve('nope'));

    const out = await withLeaderLock(db, 'demo_job', fn, {
      log: silentLog,
      minIntervalMs: 60_000,
    });

    expect(out).toEqual({ ran: false, reason: 'not_due' });
    expect(fn).not.toHaveBeenCalled();
    // 60_000 ms arrives at the claim as 60 SECONDS — make_interval(secs => …).
    expect(calls[1]!.params[2]).toBe(60);
    expect(calls[2]!.sql).toMatch(/pg_advisory_unlock/);
    expect(released).toEqual([false]);
  });

  it('unlocks and rethrows when the job throws', async () => {
    const { db, calls } = mockPool([ACQUIRED, CLAIMED, { rows: [] }, UNLOCKED]);
    const boom = new Error('job exploded');

    await expect(
      withLeaderLock(db, 'demo_job', () => Promise.reject(boom), { log: silentLog }),
    ).rejects.toBe(boom);

    expect(calls.at(-1)!.sql).toMatch(/pg_advisory_unlock/);
  });

  // A session lock that rides a pooled connection back into general use wedges
  // the job for the lifetime of the process. If we cannot prove we dropped it,
  // the connection does not go back.
  it('destroys the connection when the unlock cannot be proven', async () => {
    const { db, released } = mockPool([
      ACQUIRED,
      CLAIMED,
      { rows: [] },
      { rows: [{ unlocked: false }] },
    ]);

    const out = await withLeaderLock(db, 'demo_job', () => Promise.resolve(1), {
      log: silentLog,
    });

    expect(out).toEqual({ ran: true, value: 1 });
    expect(released).toEqual([true]);
  });

  it('destroys the connection when the unlock itself throws', async () => {
    const calls: Recorded[] = [];
    const released: Array<boolean | undefined> = [];
    let i = 0;
    const answers = [ACQUIRED, CLAIMED, { rows: [] }];
    const client = {
      query: vi.fn((sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (/pg_advisory_unlock/.test(sql)) return Promise.reject(new Error('conn gone'));
        const a = answers[i++] ?? { rows: [] };
        return Promise.resolve({ rows: a.rows, rowCount: a.rows.length });
      }),
      release: vi.fn((destroy?: boolean) => { released.push(destroy); }),
    } as unknown as PoolClient;
    const db = { connect: vi.fn(() => Promise.resolve(client)) } as unknown as Pool;

    const out = await withLeaderLock(db, 'demo_job', () => Promise.resolve(1), {
      log: silentLog,
    });

    // The outcome survives a failed cleanup — `finally` never returns or throws.
    expect(out).toEqual({ ran: true, value: 1 });
    expect(released).toEqual([true]);
  });

  it('namespaces the key so a job cannot collide with a project lock by name', () => {
    expect(jobLockKey('container_reaper')).toBe('job:container_reaper');
    expect(SCHEDULER_INSTANCE_ID).toMatch(/^.+#\d+$/);
  });
});

// ─── behaviour (real Postgres, two pools = two instances) ────────────────────

describe.skipIf(!TEST_DB_URL)('withLeaderLock (two instances, real Postgres)', () => {
  const pools: Pool[] = [];
  const jobs: string[] = [];

  function instance(): Pool {
    const p = new pg.Pool({ connectionString: TEST_DB_URL, max: 4 });
    pools.push(p);
    return p;
  }
  function job(): string {
    const name = `t114_test_${randomUUID().slice(0, 8)}`;
    jobs.push(name);
    return name;
  }

  afterAll(async () => {
    if (jobs.length > 0 && pools[0]) {
      await pools[0]
        .query('DELETE FROM scheduler_jobs WHERE name = ANY($1)', [jobs])
        .catch(() => undefined);
    }
    await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
  });

  // THE ELECTION. B asks while A is inside the job — not before it, not after.
  it('only one instance is inside the job at a time', async () => {
    const a = instance();
    const b = instance();
    const name = job();

    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let bOutcome: unknown;

    const aRun = withLeaderLock(
      a,
      name,
      async () => {
        // A holds the lock for the whole of this body.
        bOutcome = await withLeaderLock(b, name, () => Promise.resolve('B ran'), {
          log: silentLog,
          instanceId: 'instance-B',
        });
        release();
        return 'A ran';
      },
      { log: silentLog, instanceId: 'instance-A' },
    );

    await held;
    expect(await aRun).toEqual({ ran: true, value: 'A ran' });
    expect(bOutcome).toEqual({ ran: false, reason: 'locked_elsewhere' });
  });

  // The half a lock cannot do. B's tick lands AFTER A has finished and released,
  // so the lock is free — and B must still not run, because the fleet already
  // took this interval. Staggered timers on two containers is precisely this.
  it('a second instance ticking later in the same interval is refused', async () => {
    const a = instance();
    const b = instance();
    const name = job();

    const first = await withLeaderLock(a, name, () => Promise.resolve(1), {
      log: silentLog,
      minIntervalMs: 60_000,
      instanceId: 'instance-A',
    });
    const second = await withLeaderLock(b, name, () => Promise.resolve(2), {
      log: silentLog,
      minIntervalMs: 60_000,
      instanceId: 'instance-B',
    });

    expect(first).toEqual({ ran: true, value: 1 });
    expect(second).toEqual({ ran: false, reason: 'not_due' });

    // And the row says who took it, once.
    const { rows } = await a.query<{ run_count: string; last_owner: string }>(
      'SELECT run_count, last_owner FROM scheduler_jobs WHERE name = $1',
      [name],
    );
    expect(rows[0]!.run_count).toBe('1');
    expect(rows[0]!.last_owner).toBe('instance-A');
  });

  it('the next interval belongs to whichever instance asks first', async () => {
    const a = instance();
    const b = instance();
    const name = job();

    await withLeaderLock(a, name, () => Promise.resolve(1), {
      log: silentLog,
      minIntervalMs: 0,
      instanceId: 'instance-A',
    });
    const second = await withLeaderLock(b, name, () => Promise.resolve(2), {
      log: silentLog,
      minIntervalMs: 0,
      instanceId: 'instance-B',
    });

    expect(second).toEqual({ ran: true, value: 2 });
    const { rows } = await a.query<{ run_count: string; last_owner: string }>(
      'SELECT run_count, last_owner FROM scheduler_jobs WHERE name = $1',
      [name],
    );
    expect(rows[0]!.run_count).toBe('2');
    expect(rows[0]!.last_owner).toBe('instance-B');
  });

  // TAKEOVER. A leader that dies does not hand anything back — its backend goes
  // away and Postgres drops the session's advisory locks. Ending the pool is the
  // closest thing to `docker kill` this test can do, and it is the same
  // mechanism: the connection closes.
  it('a dead leader releases its lock and the survivor takes the next tick', async () => {
    const dying = instance();
    const survivor = instance();
    const name = job();

    // Take the lock by hand on `dying`, on a connection we never give back.
    const client = await dying.connect();
    const { rows } = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1))::bool AS acquired',
      [jobLockKey(name)],
    );
    expect(rows[0]!.acquired).toBe(true);

    const blocked = await withLeaderLock(survivor, name, () => Promise.resolve('x'), {
      log: silentLog,
      instanceId: 'survivor',
    });
    expect(blocked).toEqual({ ran: false, reason: 'locked_elsewhere' });

    // The leader dies.
    client.release(true);
    await dying.end();

    const took = await withLeaderLock(survivor, name, () => Promise.resolve('x'), {
      log: silentLog,
      instanceId: 'survivor',
    });
    expect(took).toEqual({ ran: true, value: 'x' });
  });

  // A job that throws must still leave the lock free, or one bad tick ends the
  // job for the lifetime of the process.
  it('a job that throws leaves the lock free for the next instance', async () => {
    const a = instance();
    const b = instance();
    const name = job();

    await expect(
      withLeaderLock(a, name, () => Promise.reject(new Error('boom')), {
        log: silentLog,
        instanceId: 'instance-A',
      }),
    ).rejects.toThrow('boom');

    const after = await withLeaderLock(b, name, () => Promise.resolve('ok'), {
      log: silentLog,
      minIntervalMs: 0,
      instanceId: 'instance-B',
    });
    expect(after).toEqual({ ran: true, value: 'ok' });
  });
});
