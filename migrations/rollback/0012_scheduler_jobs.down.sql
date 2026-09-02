-- Rollback for 0012_scheduler_jobs.sql (T114).
--
-- MANUAL. scripts/migrate.ts applies forward only; this file exists so the
-- reversal is written down by the person who knows what the table held rather
-- than reconstructed later from a diff.
--
-- WHAT BREAKS IF YOU RUN THIS WITHOUT REVERTING THE CODE. Every leader-locked
-- tick raises `relation "scheduler_jobs" does not exist` from inside
-- `withLeaderLock`, which the scheduler's per-job `.catch` logs and swallows —
-- so the symptom is not a crash, it is every scheduled job silently ceasing:
-- no reaper, no janitor, no compute meter, no retention. Revert
-- `plugins/scheduler.ts` and `utils/leader-lock.ts` FIRST, then drop the table.
--
-- Dropping it discards only the schedule's memory (when each job last ran and
-- on which instance). No user data lives here, and every job under the lock is
-- idempotent, so the fleet's first tick after a re-apply simply runs everything
-- once. The advisory locks are session state and need no cleanup at all.

DROP TABLE IF EXISTS public.scheduler_jobs;
