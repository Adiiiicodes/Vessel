// Retention — old rows go, fresh rows stay, money is never touched (T114).
//
// The mocked-pool block pins what the sweep is ALLOWED to send: no DELETE
// against `usage_events` or `ledger_transactions`, ever, whatever the config
// says. That is a shape assertion because it is a shape guarantee — the reason
// those two tables survive is that no statement in this job can remove a row
// from them, not that a horizon happens to be generous.
//
// The DB-backed block is the real test: for each of the four pruned tables it
// plants an OLD row and a FRESH one, runs the sweep, and asserts the old one is
// gone and the fresh one is not. Fixtures are cleaned up by id — deliberately
// NOT via test-helpers/db.ts `cleanup()`, which TRUNCATEs users CASCADE and
// would empty the dev database this runs against.

import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';

import { runRetention } from './retention.job.js';
import { loadRetentionConfigFromEnv, type RetentionConfig } from '../../config/env/retention.js';
import { TEST_DB_URL, createTestUser } from '../../test-helpers/db.js';

const silentLog = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
} as unknown as FastifyBaseLogger;

const CFG: RetentionConfig = {
  intervalMinutes: 60,
  eventsRetentionDays: 14,
  workspaceSessionRetentionHours: 24,
  expiredLockGraceHours: 1,
  batchSize: 5000,
  maxBatches: 40,
  ledgerRetentionDays: 180,
};

// ─── what the sweep is allowed to send (mocked pool) ─────────────────────────

describe('runRetention (mocked pool)', () => {
  function mockDb(): { db: Pool; sent: string[] } {
    const sent: string[] = [];
    const db = {
      query: vi.fn((sql: string) => {
        sent.push(sql);
        if (/^\s*SELECT/.test(sql)) {
          return Promise.resolve({
            rows: [{ usage_events: '3', ledger_transactions: '4' }],
            rowCount: 1,
          });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      }),
    } as unknown as Pool;
    return { db, sent };
  }

  it('never issues a DELETE against usage_events or ledger_transactions', async () => {
    const { db, sent } = mockDb();
    await runRetention(db, silentLog, CFG);
    const deletes = sent.filter((s) => /^\s*DELETE/.test(s));
    expect(deletes.length).toBeGreaterThan(0);
    for (const d of deletes) {
      expect(d).not.toMatch(/usage_events|ledger_transactions/);
    }
    // They are read, and only read.
    expect(sent.some((s) => /^\s*SELECT[\s\S]*count\(\*\)[\s\S]*usage_events/.test(s))).toBe(true);
  });

  it('reports the financial tables as archive candidates rather than deleting them', async () => {
    const { db } = mockDb();
    const report = await runRetention(db, silentLog, CFG);
    expect(report.archiveCandidates).toEqual({ usageEvents: 3, ledgerTransactions: 4 });
  });

  // The predicate that stops a three-week-old run losing the front of its own
  // stream while a client is still reading it.
  it('excludes events of runs that are still queued or running', async () => {
    const { db, sent } = mockDb();
    await runRetention(db, silentLog, CFG);
    const ge = sent.find((s) => /DELETE FROM generation_events/.test(s))!;
    expect(ge).toMatch(/NOT EXISTS/);
    expect(ge).toMatch(/r\.status IN \('queued', 'running'\)/);
    expect(ge).toMatch(/LIMIT \$2/);
  });

  it('skips the events prune entirely when the horizon is 0', async () => {
    const { db, sent } = mockDb();
    await runRetention(db, silentLog, { ...CFG, eventsRetentionDays: 0 });
    expect(sent.some((s) => /generation_events/.test(s))).toBe(false);
    // …and still sweeps the rest.
    expect(sent.some((s) => /DELETE FROM sessions/.test(s))).toBe(true);
  });

  it('stops looping at maxBatches and says so', async () => {
    const db = {
      // Every DELETE comes back full, so the loop can only end at the cap.
      query: vi.fn((sql: string) =>
        Promise.resolve(
          /^\s*DELETE/.test(sql)
            ? { rows: [], rowCount: 3 }
            : { rows: [{ usage_events: '0', ledger_transactions: '0' }], rowCount: 1 },
        ),
      ),
    } as unknown as Pool;
    const report = await runRetention(db, silentLog, { ...CFG, batchSize: 3, maxBatches: 2 });
    expect(report.capped).toContain('generation_events');
    expect(report.deleted.generationEvents).toBe(6);
  });
});

describe('loadRetentionConfigFromEnv', () => {
  it('falls back rather than looping for ever on a zero batch size', () => {
    const before = process.env.RETENTION_BATCH_SIZE;
    process.env.RETENTION_BATCH_SIZE = '0';
    try {
      expect(loadRetentionConfigFromEnv().batchSize).toBe(5000);
    } finally {
      if (before === undefined) delete process.env.RETENTION_BATCH_SIZE;
      else process.env.RETENTION_BATCH_SIZE = before;
    }
  });

  it('reads 0 as "this prune is off" for the horizons that may be switched off', () => {
    const before = process.env.EVENTS_RETENTION_DAYS;
    process.env.EVENTS_RETENTION_DAYS = '0';
    try {
      expect(loadRetentionConfigFromEnv().eventsRetentionDays).toBe(0);
    } finally {
      if (before === undefined) delete process.env.EVENTS_RETENTION_DAYS;
      else process.env.EVENTS_RETENTION_DAYS = before;
    }
  });
});

// ─── old goes, fresh stays (real Postgres) ───────────────────────────────────

describe.skipIf(!TEST_DB_URL)('runRetention (real Postgres)', () => {
  let db: Pool;
  let userId: string;
  let workspaceId: string;
  let threadId: string;
  let terminalRunId: string;
  let liveRunId: string;

  beforeAll(async () => {
    db = new pg.Pool({ connectionString: TEST_DB_URL, max: 4 });
    userId = await createTestUser(db);

    const ws = await db.query<{ id: string }>(
      `INSERT INTO workspaces (user_id, title, status) VALUES ($1, $2, 'ready') RETURNING id`,
      [userId, 't114 retention'],
    );
    workspaceId = ws.rows[0]!.id;

    const th = await db.query<{ id: string }>(
      `INSERT INTO threads (workspace_id, title) VALUES ($1, $2) RETURNING id`,
      [workspaceId, 't114'],
    );
    threadId = th.rows[0]!.id;

    const terminal = await db.query<{ id: string }>(
      `INSERT INTO runs (thread_id, workspace_id, status, started_at, finished_at)
       VALUES ($1, $2, 'succeeded', now() - interval '90 days', now() - interval '90 days')
       RETURNING id`,
      [threadId, workspaceId],
    );
    terminalRunId = terminal.rows[0]!.id;

    // A run that is STILL RUNNING, started long before the horizon. Its frames
    // must survive: a client streaming it can still ask to replay from 0.
    const live = await db.query<{ id: string }>(
      `INSERT INTO runs (thread_id, workspace_id, status, started_at)
       VALUES ($1, $2, 'running', now() - interval '90 days')
       RETURNING id`,
      [threadId, workspaceId],
    );
    liveRunId = live.rows[0]!.id;
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await db.query('DELETE FROM generation_events WHERE workspace_id = $1', [workspaceId]);
      await db.query('DELETE FROM file_locks WHERE workspace_id = $1', [workspaceId]);
      await db.query('DELETE FROM workspace_sessions WHERE workspace_id = $1', [workspaceId]);
      await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      await db.query('DELETE FROM runs WHERE workspace_id = $1', [workspaceId]);
      await db.query('DELETE FROM threads WHERE workspace_id = $1', [workspaceId]);
      await db.query('DELETE FROM workspaces WHERE id = $1', [workspaceId]);
      await db.query('DELETE FROM users WHERE id = $1', [userId]);
    } finally {
      await db.end();
    }
  });

  async function event(runId: string | null, ageDays: number, seq: number): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO generation_events (workspace_id, run_id, seq, event_name, record, created_at)
       VALUES ($1, $2, $3, 'log', 'id: 1\ndata: {}\n\n', now() - make_interval(days => $4::int))
       RETURNING id`,
      [workspaceId, runId, seq, ageDays],
    );
    return rows[0]!.id;
  }

  async function session(expiresInDays: number): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO sessions (user_id, refresh_token_hash, expires_at)
       VALUES ($1, $2, now() + make_interval(days => $3::int)) RETURNING id`,
      [userId, randomUUID().replace(/-/g, ''), expiresInDays],
    );
    return rows[0]!.id;
  }

  async function hubSession(lastSeenHoursAgo: number): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO workspace_sessions (workspace_id, user_id, connection_id, last_seen_at, hub_instance)
       VALUES ($1, $2, $3, now() - make_interval(hours => $4::int), 't114')
       RETURNING id`,
      [workspaceId, userId, `t114-${randomUUID()}`, lastSeenHoursAgo],
    );
    return rows[0]!.id;
  }

  async function lock(path: string, expiresHoursAgo: number): Promise<void> {
    const params: unknown[] = [
      workspaceId, path, userId, `t114-${randomUUID()}`, expiresHoursAgo,
    ];
    await db.query(
      `INSERT INTO file_locks (workspace_id, path, user_id, connection_id, expires_at)
       VALUES ($1, $2, $3, $4, now() - make_interval(hours => $5::int))`,
      params,
    );
  }

  async function exists(table: string, id: string): Promise<boolean> {
    const { rowCount } = await db.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id]);
    return (rowCount ?? 0) > 0;
  }

  it('deletes what is past its horizon and keeps everything else', async () => {
    // generation_events — one row of each kind, and only the first three go.
    const oldTerminal = await event(terminalRunId, 30, 1); // past the horizon, run is done
    const oldOrphan = await event(null, 30, 2);            // no run at all
    const oldMissing = await event(randomUUID(), 30, 3);   // run row is gone
    const oldLive = await event(liveRunId, 30, 4);         // run is STILL RUNNING
    const freshTerminal = await event(terminalRunId, 1, 5); // inside the horizon

    const expiredSession = await session(-1);
    const liveSession = await session(30);

    const staleHub = await hubSession(48);
    const freshHub = await hubSession(1);

    await lock('t114/old.ts', 5);   // expired 5 h ago — past the 1 h grace
    await lock('t114/new.ts', 0);   // expires_at = now() — inside the grace

    const report = await runRetention(db, silentLog, CFG);

    // GONE
    expect(await exists('generation_events', oldTerminal)).toBe(false);
    expect(await exists('generation_events', oldOrphan)).toBe(false);
    expect(await exists('generation_events', oldMissing)).toBe(false);
    expect(await exists('sessions', expiredSession)).toBe(false);
    expect(await exists('workspace_sessions', staleHub)).toBe(false);

    // KEPT
    expect(await exists('generation_events', oldLive)).toBe(true);
    expect(await exists('generation_events', freshTerminal)).toBe(true);
    expect(await exists('sessions', liveSession)).toBe(true);
    expect(await exists('workspace_sessions', freshHub)).toBe(true);

    const locks = await db.query<{ path: string }>(
      'SELECT path FROM file_locks WHERE workspace_id = $1 ORDER BY path',
      [workspaceId],
    );
    expect(locks.rows.map((r) => r.path)).toEqual(['t114/new.ts']);

    // The counts are counts of OUR rows plus whatever else the shared dev
    // database had to give, so they are asserted as floors, not equalities.
    expect(report.deleted.generationEvents).toBeGreaterThanOrEqual(3);
    expect(report.deleted.sessions).toBeGreaterThanOrEqual(1);
    expect(report.deleted.workspaceSessions).toBeGreaterThanOrEqual(1);
    expect(report.deleted.fileLocks).toBeGreaterThanOrEqual(1);
    expect(report.capped).toEqual([]);
  });

  it('is a no-op the second time — nothing left is old', async () => {
    const report = await runRetention(db, silentLog, CFG);
    expect(report.deleted).toEqual({
      generationEvents: 0,
      sessions: 0,
      workspaceSessions: 0,
      fileLocks: 0,
    });
  });

  // The books. Whatever the horizon, the row count does not move.
  it('leaves usage_events and ledger_transactions exactly as it found them', async () => {
    const before = await db.query<{ u: string; l: string }>(
      `SELECT (SELECT count(*) FROM usage_events) AS u,
              (SELECT count(*) FROM ledger_transactions) AS l`,
    );
    await runRetention(db, silentLog, { ...CFG, ledgerRetentionDays: 0 });
    const after = await db.query<{ u: string; l: string }>(
      `SELECT (SELECT count(*) FROM usage_events) AS u,
              (SELECT count(*) FROM ledger_transactions) AS l`,
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
  });
});
