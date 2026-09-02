-- 0012_scheduler_jobs.sql — which instance took this tick, and when (T114)
--
-- One row per scheduled job, holding the fleet's answer to "has anybody run
-- this recently". `utils/leader-lock.ts` claims a tick with
--
--   INSERT ... ON CONFLICT (name) DO UPDATE SET last_started_at = now()
--    WHERE last_started_at <= now() - <the job's interval>
--
-- and runs the job only when that returns a row.
--
-- WHY A TABLE AT ALL, when the advisory lock is right there. A
-- `pg_try_advisory_lock` gives MUTUAL EXCLUSION and nothing else: two api
-- containers booted forty seconds apart hold two independent `setInterval`
-- timers, and each finds the lock free at its own tick. The job then runs twice
-- per interval without ever running twice at once — which is exactly the
-- duplicate work T114 exists to stop, and exactly what a lock alone cannot see.
-- The last-started stamp is the part that is shared, durable and comparable
-- across processes, and a durable shared value is a row.
--
-- WHY NOT REDIS, which this plugin already depends on. Two reasons, and the
-- second is the deciding one. First, every job under the lock is a database
-- job; putting their schedule in a different store means a restore of the
-- database alone comes back with a schedule from another timeline. Second, the
-- claim has to be atomic with respect to a value already in Postgres or it is
-- not a claim, and `SET NX PX` in Redis buys a lease whose expiry is a second
-- clock to be wrong about.
--
-- WHY NOT `last_finished_at` AS THE GATE. Because a job that dies without
-- finishing — SIGKILL mid-tick — would leave `last_finished_at` behind for ever
-- and every instance would then run it on every tick, which is the failure mode
-- inverted. The gate is the START, and overlap is prevented by the advisory
-- lock, which the dead process's backend releases for us.
--
-- NO FOREIGN KEYS, NO CASCADE, AND ROWS ARE NEVER DELETED. The name is the
-- identity: a job removed from the code leaves a row that costs nothing and
-- records when it last ran, and a job added to the code inserts its own row on
-- first tick (the INSERT half of the upsert). There is no bootstrap step and no
-- seed list to keep in sync with `plugins/scheduler.ts`.
--
-- Idempotent, matching 0003-0011. There is no down migration; scripts/migrate.ts
-- applies forward only. The rollback is a manual script at
-- migrations/rollback/0012_scheduler_jobs.down.sql.

CREATE TABLE IF NOT EXISTS public.scheduler_jobs (
    -- The job's name in `plugins/scheduler.ts`, and the string hashed into the
    -- advisory-lock key as `job:<name>`. TEXT, not an enum: an enum would need a
    -- migration to add a job, and the set of scheduled jobs is code, not data.
    name text NOT NULL,

    -- When the claim was last WON. Not null and defaulted, so the INSERT half of
    -- the upsert cannot leave a row the WHERE clause has to special-case for
    -- null on the very next tick.
    last_started_at timestamptz DEFAULT now() NOT NULL,

    -- When that run returned. NULL means "the last run has not come back" —
    -- either it is still going, or the process died inside it. Diagnostic only:
    -- nothing gates on this column, deliberately (see the header).
    last_finished_at timestamptz,

    -- hostname#pid of the instance that took the last tick. This is the column
    -- an operator reads to answer "which container is the leader", and it is why
    -- the identity is written at all rather than left implicit in the logs.
    last_owner text,

    -- Wall time of the last completed run. Cheap trend data for the one thing
    -- that makes a scheduled job dangerous — a tick that grows past its own
    -- interval, so the next tick is refused by a lock rather than by the clock.
    last_duration_ms integer,

    -- Total ticks this job has been elected for, across the fleet and across
    -- restarts. Monotonic, and the number the T114 two-instance proof counts.
    run_count bigint DEFAULT 0 NOT NULL,

    CONSTRAINT scheduler_jobs_pkey PRIMARY KEY (name)
);

COMMENT ON TABLE public.scheduler_jobs IS
    'One row per scheduled job (T114): when the fleet last started it, which '
    'instance took that tick, and how long it ran. The gate that makes an '
    'interval job run once per interval across N api instances rather than N '
    'times. Written only by utils/leader-lock.ts.';
