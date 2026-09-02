// retention/ — how long the append-only tables keep their rows.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.
//
// Four tables in this schema only ever grow: `generation_events` (one row per
// SSE frame of every run ever streamed), `sessions` (one row per sign-in, which
// nothing deleted on expiry), `workspace_sessions` and `file_locks` (hub rows
// whose owner may die before it can sweep them). Nothing pruned any of them
// until T114. `generation_events` is the one that matters — ~800 bytes a row and
// a cap of 5000 rows per run — and the others are small but unbounded, which is
// the same problem on a longer fuse.
//
// The financial tables are NOT here, on purpose. See services/ops/retention.job.ts
// for why `usage_events` and `ledger_transactions` are reported and never
// deleted.

import { Type } from '@sinclair/typebox';

export const retentionEnvSchema = {
  // How often the retention sweep runs, in minutes. Hourly by default: the work
  // is bounded per pass and nothing about it is urgent, so a coarse tick keeps
  // the DELETE volume small and predictable rather than bursty. 0 switches the
  // whole sweep off.
  RETENTION_INTERVAL_MINUTES: Type.String({ default: '60' }),

  // How long a terminal run's SSE frames stay replayable. The durable log is
  // what serves `GET /runs/:id/stream` once the Redis buffer has expired
  // (docs/specs/stream-contract.md 4.3); past this horizon that endpoint answers
  // its already-specified `404 no_events` and the run's timeline still renders
  // from `thread_messages`. Frames of a run that is still queued or running are
  // never pruned, whatever their age. 0 switches this prune off.
  EVENTS_RETENTION_DAYS: Type.String({ default: '14' }),

  // How long a `workspace_sessions` row survives without a heartbeat. The hub
  // re-stamps `last_seen_at` every ~30 s and sweeps its own rows at boot; 24 h
  // is the belt-and-braces pass for rows whose hub never came back to sweep
  // them. Comfortably above the hub's own HUB_SESSION_STALE_AFTER (10 min) so
  // the two sweeps cannot argue about a live connection.
  WORKSPACE_SESSION_RETENTION_HOURS: Type.String({ default: '24' }),

  // How long past `expires_at` a file lock is left alone before it is deleted.
  // NOT zero, and that is the point: the hub deletes expired locks AND
  // broadcasts `file:unlocked` for each, so an editor learns its lock is gone.
  // A silent DELETE from over here would leave a client showing a lock nobody
  // holds. The grace window is the hub's chance to do it properly first; what
  // this reaps is what a dead hub left behind.
  EXPIRED_LOCK_GRACE_HOURS: Type.String({ default: '1' }),

  // Rows per DELETE statement. Bounded so one pass cannot take a long lock on a
  // hot table or write a single enormous WAL record; the sweep loops until a
  // pass comes back short.
  RETENTION_BATCH_SIZE: Type.String({ default: '5000' }),

  // Safety stop on that loop, in passes per table per tick. At the defaults that
  // is 200k rows an hour per table — far above any real accrual rate, and low
  // enough that a mistake in a predicate cannot empty a table before somebody
  // reads the log line saying so.
  RETENTION_MAX_BATCHES: Type.String({ default: '40' }),

  // The age at which usage and ledger rows are REPORTED as archive candidates.
  // Nothing is deleted at this horizon or any other — the sweep logs the count
  // and stops. See services/ops/retention.job.ts.
  LEDGER_RETENTION_DAYS: Type.String({ default: '180' }),
};

/** Resolved retention settings, in the units the job works in. */
export interface RetentionConfig {
  intervalMinutes: number;
  eventsRetentionDays: number;
  workspaceSessionRetentionHours: number;
  expiredLockGraceHours: number;
  batchSize: number;
  maxBatches: number;
  ledgerRetentionDays: number;
}

/**
 * Read the retention settings straight from `process.env`.
 *
 * Same shape and same reason as `loadComputeMeterConfigFromEnv` next door: the
 * job and its unit tests must not pull `app.config.ts` — and its module-scope
 * `parseEnv()` — into the import graph. A non-numeric or negative value resolves
 * to 0, which switches that prune off rather than deleting on a NaN horizon.
 */
export function loadRetentionConfigFromEnv(): RetentionConfig {
  const nonNegative = (raw: string | undefined, fallback: number): number => {
    const parsed = parseInt(raw ?? '', 10);
    if (!Number.isFinite(parsed)) return fallback;
    return parsed < 0 ? 0 : parsed;
  };
  const positive = (raw: string | undefined, fallback: number): number => {
    const parsed = nonNegative(raw, fallback);
    return parsed > 0 ? parsed : fallback;
  };
  return {
    intervalMinutes: nonNegative(process.env.RETENTION_INTERVAL_MINUTES, 60),
    eventsRetentionDays: nonNegative(process.env.EVENTS_RETENTION_DAYS, 14),
    workspaceSessionRetentionHours: nonNegative(
      process.env.WORKSPACE_SESSION_RETENTION_HOURS,
      24,
    ),
    expiredLockGraceHours: nonNegative(process.env.EXPIRED_LOCK_GRACE_HOURS, 1),
    // A batch size or batch cap of 0 would be a sweep that loops for ever
    // deleting nothing, so these two floor at their defaults rather than at 0.
    batchSize: positive(process.env.RETENTION_BATCH_SIZE, 5000),
    maxBatches: positive(process.env.RETENTION_MAX_BATCHES, 40),
    ledgerRetentionDays: nonNegative(process.env.LEDGER_RETENTION_DAYS, 180),
  };
}
