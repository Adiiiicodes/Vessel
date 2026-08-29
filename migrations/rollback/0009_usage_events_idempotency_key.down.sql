-- 0009_usage_events_idempotency_key.down.sql — MANUAL rollback for 0008 (T110)
--
-- scripts/migrate.ts applies forward only: it has no `--down` and no
-- `*_down.sql` convention, and its readdir is flat, so this subdirectory is
-- invisible to it. Run it by hand:
--
--   docker exec -i vessel-postgres-1 psql -U vessel -d vessel \
--     < migrations/rollback/0009_usage_events_idempotency_key.down.sql
--
-- WHAT THIS LOSES. Every compute charge's idempotency key. The charges
-- themselves — the `ledger_transactions` debits and the `usage_events` rows —
-- survive, because they are money that moved; what goes is the ability to prove
-- a given workspace-interval was already billed. Re-applying 0008 afterwards
-- gives you the column back EMPTY, so the meter will charge each currently-open
-- interval once more. Stop the API, or accept one duplicated interval per
-- running workspace.

DROP INDEX IF EXISTS public.uq_usage_events_idempotency_key;

ALTER TABLE public.usage_events
    DROP COLUMN IF EXISTS idempotency_key;
