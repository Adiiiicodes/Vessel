// leader-lock.ts — one instance runs a scheduled job, and only one.
//
// THE BUG THIS CLOSES. `plugins/scheduler.ts` registered seven `setInterval`
// jobs, and the plugin is loaded by every API process. In the PM2 cluster the
// source shipped that was five workers; here it is however many api containers
// are up. So the monthly PAYG cron, the subscription-expiry sweep, the
// abandoned-checkout sweep, the projects janitor, the attachment GC, the
// container reaper and T110's compute meter each ran N times per tick, on N
// clocks, against one database. Every one of those jobs is idempotent per item,
// which is why nothing was visibly wrong — but tolerating double work is not the
// same as not doing it: five copies of the reaper is five sets of Docker
// round-trips, five copies of the attachment GC is five S3 listings, and every
// one of them is a race that only the per-item guard is standing between.
//
// TWO LAYERS, AND THEY GUARD DIFFERENT THINGS.
//
//   1. A Postgres SESSION advisory lock on `hashtext('job:' || name)`, held for
//      the whole of `fn`. This is MUTUAL EXCLUSION: while one instance is inside
//      the container reaper, no other instance can start it. The row claim below
//      cannot do this on its own — it stamps a start time, so an instance whose
//      tick lands one interval later would claim a job the first instance is
//      still running.
//
//   2. A claim on `scheduler_jobs` (migration 0012):
//      `... ON CONFLICT (name) DO UPDATE SET last_started_at = now()
//           WHERE last_started_at <= now() - minInterval`.
//      This is ONCE PER INTERVAL ACROSS THE FLEET. The advisory lock cannot do
//      this on its own either: two instances booted 40 s apart have two
//      independent `setInterval` timers, and both find the lock free at their
//      own tick, so the job would run twice per interval without ever running
//      twice at once. The claim is what makes "exactly once per tick" true, and
//      it is what makes the proof in .agent/logs.md a proof.
//
// WHY A SESSION LOCK AND NOT `pg_try_advisory_xact_lock`. The advisory-lock
// pattern already in this codebase is `ContainerService.withProjectLock`, which
// takes a TRANSACTION-scoped lock and holds the transaction open for the length
// of the work. That is right there — the work is a handful of statements — and
// wrong here. These jobs are long: the container reaper does Docker round-trips
// for every project, and the retention job runs a bounded DELETE loop that can
// last minutes. An open transaction for that whole span pins the backend's
// `xmin`, which stops autovacuum reclaiming dead tuples database-wide — on
// exactly the tables (`generation_events`, `sessions`) the retention job exists
// to keep small. A session lock costs one pooled connection and no snapshot.
//
// THE COST OF THAT CHOICE, AND HOW IT IS PAID. A session lock outlives its
// transaction, so a connection returned to the pool still holding one would hand
// the lock to whichever request picked it up next — and the job would never run
// again. `finally` unlocks, and if the unlock throws or answers `false` the
// client is DESTROYED rather than returned (`release(true)`), because a
// connection whose lock state is unknown must not be reused. A SIGKILLed process
// needs no cleanup at all: the backend dies with the socket and Postgres drops
// every advisory lock the session held, which is what makes takeover automatic.
//
// CONNECTION BUDGET. One pooled connection per leader-locked job for the length
// of that job, and only on the instance that won it. `plugins/database.ts` sizes
// the pool at 20; there are eight leader-locked jobs whose intervals rarely
// coincide, and the seven that are not the leader's release theirs after a
// single round trip.
//
// IDEMPOTENCE STAYS. Nothing here replaces a job's per-item guard — not the
// reaper's `pg_try_advisory_xact_lock` per project, and emphatically not T110's
// `compute:{workspaceId}:{intervalStart}` key. Defence in depth: the lock stops
// the fleet doing the work N times, the per-item guard stops the work being
// wrong when the lock is not there (a single-instance deploy, a lock lost to a
// network partition, a job invoked by hand).

import type { Pool, PoolClient } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { hostname } from 'node:os';

/**
 * Who this process is, in the logs and in `scheduler_jobs.last_owner`.
 *
 * hostname + pid, because the two-instance question an operator actually asks
 * is "which container is the leader right now", and in compose the hostname IS
 * the container id.
 */
export const SCHEDULER_INSTANCE_ID = `${hostname()}#${process.pid}`;

/**
 * The advisory-lock key space for scheduled jobs.
 *
 * `hashtext` is int4, and `ContainerService.withProjectLock` hashes
 * `'sandbox-inactivity:' || projectId` into the same 32-bit space. A collision
 * between the two would mean one instance's reaper tick skipping because an
 * unrelated project lock was held — a missed tick, recovered on the next one,
 * with a `not_leader` line in the log to say so. That is the whole blast
 * radius, and the `job:` prefix keeps the two families from colliding by
 * construction rather than by luck.
 */
export function jobLockKey(jobName: string): string {
  return `job:${jobName}`;
}

export interface LeaderLockOptions {
  /**
   * How long must have passed since ANY instance last started this job.
   *
   * Set it BELOW the tick interval — the scheduler uses 90% — or the leader
   * refuses its own next tick: `setInterval` fires at the interval plus event-
   * loop drift, and `now() - last_started_at` is measured from the start of the
   * previous run, so an exact-interval gate loses every other tick.
   *
   * Omit it (or pass 0) for mutual exclusion only, with no due-date.
   */
  minIntervalMs?: number;
  log?: FastifyBaseLogger;
  /** Overridable for tests, which need two identities against one database. */
  instanceId?: string;
}

export type LeaderLockOutcome<T> =
  | { ran: true; value: T }
  | { ran: false; reason: 'locked_elsewhere' | 'not_due' };

const CLAIM_SQL = `
  INSERT INTO scheduler_jobs AS j (name, last_started_at, last_owner, run_count)
       VALUES ($1, now(), $2, 1)
  ON CONFLICT (name) DO UPDATE
          SET last_started_at = now(),
              last_owner      = $2,
              run_count       = j.run_count + 1
        WHERE j.last_started_at <= now() - make_interval(secs => $3::double precision)
    RETURNING run_count`;

const FINISH_SQL = `
  UPDATE scheduler_jobs
     SET last_finished_at = now(),
         last_duration_ms = $2
   WHERE name = $1`;

/**
 * Run `fn` on exactly one instance, at most once per `minIntervalMs`.
 *
 * Returns `{ ran: false, reason }` without calling `fn` when another instance
 * holds the lock or has already taken this tick. Never throws for either — a
 * lost election is the normal case on every instance but one.
 *
 * Errors from `fn` propagate, after the lock is released. That is deliberate:
 * the scheduler's per-job `.catch` is what decides how a job failure is logged,
 * and swallowing it here would make every job look like it succeeded.
 */
export async function withLeaderLock<T>(
  db: Pool,
  jobName: string,
  fn: () => Promise<T>,
  opts: LeaderLockOptions = {},
): Promise<LeaderLockOutcome<T>> {
  const log = opts.log;
  const instanceId = opts.instanceId ?? SCHEDULER_INSTANCE_ID;
  const key = jobLockKey(jobName);

  const client: PoolClient = await db.connect();
  let held = false;
  try {
    const locked = await client.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_lock(hashtext($1))::bool AS acquired`,
      [key],
    );
    held = locked.rows[0]?.acquired === true;
    if (!held) {
      log?.debug(
        { job: jobName, instanceId, reason: 'locked_elsewhere' },
        'scheduler_job_skipped_not_leader',
      );
      return { ran: false, reason: 'locked_elsewhere' };
    }

    // We hold the lock; now ask whether the tick is ours to take. An instance
    // that wins the lock but loses the claim is the ordinary staggered-timer
    // case, not an error — the fleet already ran this job inside the window.
    const claim = await client.query<{ run_count: string }>(CLAIM_SQL, [
      jobName,
      instanceId,
      Math.max(0, opts.minIntervalMs ?? 0) / 1000,
    ]);
    if ((claim.rowCount ?? 0) === 0) {
      log?.debug(
        { job: jobName, instanceId, reason: 'not_due' },
        'scheduler_job_skipped_not_leader',
      );
      return { ran: false, reason: 'not_due' };
    }

    const startedAt = Date.now();
    try {
      const value = await fn();
      return { ran: true, value };
    } finally {
      const durationMs = Date.now() - startedAt;
      // INFO, not debug: "which instance is running the schedule" is the first
      // question asked of a fleet whose cron looks stuck, and it must be
      // answerable without turning debug logging on in production.
      log?.info(
        { job: jobName, instanceId, runCount: Number(claim.rows[0]?.run_count ?? 0), durationMs },
        'scheduler_job_ran',
      );
      const finishParams: unknown[] = [jobName, durationMs];
      await client
        .query(FINISH_SQL, finishParams)
        .catch((err: unknown) =>
          log?.warn({ err, job: jobName }, 'scheduler_job_finish_stamp_failed'),
        );
    }
  } finally {
    // NOTHING IN THIS BLOCK MAY `return` OR `throw`: a `return` in a `finally`
    // discards the outcome the `try` produced, and a throw would replace an
    // error from `fn` with a cleanup error. Every path below ends in exactly one
    // `release`.
    let clean = false;
    if (held) {
      try {
        const un = await client.query<{ unlocked: boolean }>(
          `SELECT pg_advisory_unlock(hashtext($1))::bool AS unlocked`,
          [key],
        );
        clean = un.rows[0]?.unlocked === true;
      } catch (err) {
        log?.error({ err, job: jobName }, 'scheduler_job_unlock_failed');
      }
    }
    // `release(true)` DESTROYS the connection instead of returning it. Taken
    // whenever we held the lock and cannot prove we dropped it: a connection of
    // unknown lock state going back into the pool would hand the lock to the
    // next query that borrows it, and this job would never run again.
    client.release(held && !clean);
  }
}
