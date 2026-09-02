// retention.job.ts — the tables that only ever grew (T114).
//
// Four tables in this schema had no delete path at all. `generation_events` gets
// a row per SSE frame of every run ever streamed — up to 5000 a run, ~800 bytes
// each — and nothing ever removed one. `sessions` gets a row per sign-in and
// keeps it after `expires_at` has passed, so the table is a complete history of
// every refresh token ever issued. `workspace_sessions` and `file_locks` are
// swept by the hub that owns them, which is exactly the wrong owner for the case
// that matters: a hub that is SIGKILLed sweeps nothing, and its rows are then
// nobody's.
//
// WHAT THIS DELETES, AND WHAT IT REFUSES TO.
//
// `generation_events` — frames older than EVENTS_RETENTION_DAYS whose run is not
// still queued or running. The age test alone would be wrong: a run that has
// been going for three weeks (an agent in a loop, a container waiting on a
// human) would have its opening frames deleted underneath a client that is still
// streaming it, and `Last-Event-ID` replay would return a stream with a hole in
// the front. The `NOT EXISTS` covers the other two cases for free — a NULL
// `run_id` (a pre-0007 project generation) and a `run_id` whose run row is gone
// are both "no in-flight run depends on this", which is the actual predicate.
//
// The cost of the deletion is defined, not incidental:
// docs/specs/stream-contract.md §4.3 already specifies what the replay endpoint
// does when neither the Redis buffer nor the durable log has anything —
// `404 { error: 'no_events' }`. So a run older than the horizon loses its
// frame-by-frame replay and keeps everything else: the run row, its status,
// cost, tokens and summary, and the `thread_messages` the turn produced, which
// is what the timeline actually renders.
//
// `sessions` — rows whose `expires_at` has passed, with no grace. An expired
// refresh token is already refused by the auth path; the row is not evidence of
// anything a live system needs, and keeping it is keeping a hash of a dead
// credential for ever.
//
// `workspace_sessions` — rows unheartbeaten for WORKSPACE_SESSION_RETENTION_HOURS
// (24 h by default). The hub re-stamps `last_seen_at` every ~30 s and sweeps its
// own rows at boot, and its own staleness threshold is ten minutes. This is not
// a second opinion on liveness — 24 h is far outside any window the hub argues
// about — it is the pass that reaps what a hub that never came back left behind.
//
// `file_locks` — rows expired more than EXPIRED_LOCK_GRACE_HOURS ago. NOT
// simply `expires_at < now()`, and the grace window is the whole point: the hub
// deletes an expired lock AND broadcasts `file:unlocked` so the editor holding
// it learns. Deleting one from over here is silent, and a silent delete inside
// the hub's own window would leave a client rendering a lock that no longer
// exists. What is left an hour later is debris.
//
// ── THE LEDGER DECISION ──────────────────────────────────────────────────────
//
// `usage_events` and `ledger_transactions` are NOT pruned. Not at 180 days, not
// at any horizon. This was the one open question in T114 and the answer is no,
// for three reasons that are each sufficient on their own:
//
//   1. `usage_events` IS THE IDEMPOTENCY STORE FOR MONEY. Migration 0009 put a
//      unique index on `idempotency_key`, and `WalletService.deductCredits`
//      decides whether a charge has already settled by looking for the row —
//      inside the transaction, after the wallet is locked FOR UPDATE. Deleting
//      an old row does not archive a charge, it re-arms it: any replay that
//      reaches the same key afterwards debits the user a second time. T110's
//      compute meter keys on `compute:{workspaceId}:{intervalStart}`, an
//      interval start that is a pure function of the clock, so this is not
//      hypothetical arithmetic about unlikely retries — it is a key that comes
//      round again by construction.
//
//   2. THE ROWS ARE READ AS LIFETIME TOTALS, not as a window.
//      `getCreditsChargedTotalForProject` sums every event a workspace ever had,
//      and `countRevisionsForApp` counts every revision ever to derive the next
//      revision number. Pruning silently rewrites a displayed total and
//      renumbers revisions — the class of bug where the database is consistent
//      and the product lies.
//
//   3. THE LEDGER IS THE BOOKS. `ledger_transactions` is double-entry credit
//      movement against real payments. A retention policy over it is a records-
//      retention decision with a legal answer, not an engineering one, and the
//      safe default for books is to keep them.
//
// SO WHAT DOES "RETENTION" MEAN FOR THEM? Measurement, and nothing else. Each
// tick counts the rows older than LEDGER_RETENTION_DAYS and logs the number, so
// the growth of the two tables is a visible series rather than a surprise. The
// day that number justifies the work, the safe shape is known and is NOT this
// job: a monthly rollup written to a `usage_events_archive` (or shipped to
// object storage by the backup service) with the `idempotency_key` column
// retained IN PLACE — a narrow, permanently-kept key table that keeps the
// double-charge door shut after the wide row has moved. That is a migration and
// a reconciliation test of its own. Today: 16 rows and 112 kB. It has not earned
// the risk.
//
// ── REDIS ────────────────────────────────────────────────────────────────────
//
// Nothing here touches Redis, because Redis needs nothing: every key this
// platform writes carries a TTL at write time — the generation replay buffer
// expires with the container, the preview targets with the lane, the rate-limit
// and token-epoch keys with their windows. Retention for Redis is a property of
// the writes, and it is already there.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

import {
  loadRetentionConfigFromEnv,
  type RetentionConfig,
} from '../../config/env/retention.js';

export interface RetentionReport {
  /** Rows deleted, per table. Counts only — never an id, a user or a payload. */
  deleted: {
    generationEvents: number;
    sessions: number;
    workspaceSessions: number;
    fileLocks: number;
  };
  /**
   * Tables that hit RETENTION_MAX_BATCHES and still had matching rows. Not an
   * error: the next tick continues. It IS the signal that the horizon or the
   * batch cap no longer matches the accrual rate.
   */
  capped: string[];
  /** Financial rows past LEDGER_RETENTION_DAYS. Counted, never deleted. */
  archiveCandidates: { usageEvents: number; ledgerTransactions: number };
  durationMs: number;
}

/**
 * DELETE in bounded passes until a pass comes back short.
 *
 * `WHERE ctid IN (SELECT ctid ... LIMIT n)` rather than a bare predicate: one
 * unbounded DELETE over a table that has never been pruned is a single
 * transaction holding row locks on everything it touches and writing one WAL
 * record proportional to the whole backlog. The ctid subselect is the cheapest
 * way to bound a delete on a table with no convenient key range — `generation_events`
 * has a bigint id, but `sessions` and `file_locks` have neither a serial nor a
 * usable ordering, and one shape for all four is one shape to get right.
 *
 * Each pass is its own transaction (no explicit BEGIN), so an interrupted sweep
 * leaves the passes that finished, finished.
 */
async function deleteInBatches(
  db: Pool,
  table: string,
  predicate: string,
  params: readonly unknown[],
  cfg: RetentionConfig,
  log: FastifyBaseLogger,
): Promise<{ deleted: number; capped: boolean }> {
  const sql =
    `DELETE FROM ${table}
      WHERE ctid IN (
        SELECT t.ctid FROM ${table} t
         WHERE ${predicate}
         LIMIT $${params.length + 1})`;
  let deleted = 0;
  for (let pass = 0; pass < cfg.maxBatches; pass++) {
    const res = await db.query(sql, [...params, cfg.batchSize]);
    const n = res.rowCount ?? 0;
    deleted += n;
    if (n < cfg.batchSize) return { deleted, capped: false };
  }
  log.warn(
    { table, deleted, maxBatches: cfg.maxBatches, batchSize: cfg.batchSize },
    'retention_batch_cap_reached',
  );
  return { deleted, capped: true };
}

/**
 * One retention sweep. Safe to run concurrently with anything — every predicate
 * is age-based and the deletes are independent — but the scheduler runs it under
 * the leader lock anyway, because N instances each deleting the same backlog is
 * N times the WAL for one table's worth of shrinkage.
 */
export async function runRetention(
  db: Pool,
  log: FastifyBaseLogger,
  config: RetentionConfig = loadRetentionConfigFromEnv(),
): Promise<RetentionReport> {
  const startedAt = Date.now();
  const capped: string[] = [];
  const deleted = {
    generationEvents: 0,
    sessions: 0,
    workspaceSessions: 0,
    fileLocks: 0,
  };

  const note = (table: string, r: { deleted: number; capped: boolean }): number => {
    if (r.capped) capped.push(table);
    if (r.deleted > 0) log.info({ table, deleted: r.deleted }, 'retention_pruned');
    return r.deleted;
  };

  // ── generation_events: terminal runs only, past the replay horizon ─────────
  if (config.eventsRetentionDays > 0) {
    deleted.generationEvents = note(
      'generation_events',
      await deleteInBatches(
        db,
        'generation_events',
        `t.created_at < now() - make_interval(days => $1::int)
           AND NOT EXISTS (
                 SELECT 1 FROM runs r
                  WHERE r.id = t.run_id
                    AND r.status IN ('queued', 'running'))`,
        [config.eventsRetentionDays],
        config,
        log,
      ),
    );
  }

  // ── sessions: the refresh token is already dead ───────────────────────────
  deleted.sessions = note(
    'sessions',
    await deleteInBatches(db, 'sessions', `t.expires_at < now()`, [], config, log),
  );

  // ── workspace_sessions: what a hub that never came back left behind ───────
  if (config.workspaceSessionRetentionHours > 0) {
    deleted.workspaceSessions = note(
      'workspace_sessions',
      await deleteInBatches(
        db,
        'workspace_sessions',
        `t.last_seen_at < now() - make_interval(hours => $1::int)`,
        [config.workspaceSessionRetentionHours],
        config,
        log,
      ),
    );
  }

  // ── file_locks: expired, and past the hub's chance to announce it ─────────
  deleted.fileLocks = note(
    'file_locks',
    await deleteInBatches(
      db,
      'file_locks',
      `t.expires_at < now() - make_interval(hours => $1::int)`,
      [config.expiredLockGraceHours],
      config,
      log,
    ),
  );

  // ── the financial tables: measured, never touched ─────────────────────────
  const archive = await db.query<{ usage_events: string; ledger_transactions: string }>(
    `SELECT (SELECT count(*) FROM usage_events
              WHERE created_at < now() - make_interval(days => $1::int))        AS usage_events,
            (SELECT count(*) FROM ledger_transactions
              WHERE created_at < now() - make_interval(days => $1::int))        AS ledger_transactions`,
    [config.ledgerRetentionDays],
  );
  const archiveCandidates = {
    usageEvents: Number(archive.rows[0]?.usage_events ?? 0),
    ledgerTransactions: Number(archive.rows[0]?.ledger_transactions ?? 0),
  };

  const report: RetentionReport = {
    deleted,
    capped,
    archiveCandidates,
    durationMs: Date.now() - startedAt,
  };
  log.info({ ...report, horizonDays: config.eventsRetentionDays }, 'retention_tick');
  return report;
}
