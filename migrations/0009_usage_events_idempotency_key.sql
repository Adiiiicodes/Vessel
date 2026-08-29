-- 0009_usage_events_idempotency_key.sql — a charge that has no run to be keyed to (T110)
--
-- Every idempotent charge on this platform is keyed by the RUN it pays for:
-- `WalletService.deductCredits` probes `usage_events` on (user_id, run_id,
-- action_type) under the wallet's FOR UPDATE lock, and a retry replays the
-- original answer instead of debiting twice.
--
-- Workspace compute time has no run. It is the rent on a container that is up,
-- charged once per COMPUTE_METER_INTERVAL_MINUTES, and the thing it is unique
-- on is a workspace and an interval: `compute:{workspaceId}:{intervalStart}`.
--
-- THE ALTERNATIVE, AND WHY IT WAS REJECTED. That string can be hashed into a
-- deterministic uuid and written to `usage_events.run_id`, which needs no
-- migration at all — the column has no foreign key. It was not done, because a
-- `run_id` that names no run makes every join from a charge back to the work it
-- paid for return a row that is not there, and the usage summary this task also
-- builds is exactly that join. A column that means "what this charge is unique
-- on" is one column; a run id that sometimes is not one is a trap in every
-- query written afterwards.
--
-- THE UNIQUE INDEX IS THE POINT, not the column. The existing probe is a
-- read-then-insert made safe by the wallet row's lock, which serialises one
-- USER's deductions. That is sufficient for compute charges — a workspace has
-- one owner — but "sufficient by an argument about another lock" is not the
-- same as "refused by the database". With the index it is refused by the
-- database. PARTIAL, so the ~all-NULL existing rows cost nothing and every
-- run-keyed charge is unaffected.
--
-- Idempotent throughout, matching 0003-0008, so a half-applied manual psql
-- session can be replayed. There is no down migration: scripts/migrate.ts
-- applies forward only. The rollback is a manual script at
-- migrations/rollback/0009_usage_events_idempotency_key.down.sql.

ALTER TABLE public.usage_events
    ADD COLUMN IF NOT EXISTS idempotency_key text;

COMMENT ON COLUMN public.usage_events.idempotency_key IS
    'What this charge is unique on when it is not unique on a run (T110). '
    'NULL for every run-keyed charge; compute:{workspaceId}:{intervalStart} for '
    'the workspace compute meter.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_usage_events_idempotency_key
    ON public.usage_events (idempotency_key)
    WHERE idempotency_key IS NOT NULL;
