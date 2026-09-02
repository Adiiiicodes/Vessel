-- Rollback for 0013_starter_grant_once.sql (ADR-0008).
--
-- MANUAL. scripts/migrate.ts applies forward only; this file exists so the
-- reversal is written down by the person who knows what the index held rather
-- than reconstructed later from a diff.
--
-- WHAT BREAKS IF YOU RUN THIS WITHOUT REVERTING THE CODE. Nothing, immediately,
-- and that is the point worth stating: `WalletService.ensureWallet` does not
-- depend on this index to be correct — the `wallets` unique constraint and
-- `ON CONFLICT DO NOTHING` are what stop a double grant on that path. Dropping
-- it removes the guarantee for every OTHER path: a backfill, a psql session, a
-- future second grant seam. The failure it stops being able to stop is a user
-- funded twice, which nothing logs and nothing errors on.
--
-- No data is lost. The `starter_grant` ledger rows are untouched; only the
-- promise that there is at most one of them per user goes away.

DROP INDEX IF EXISTS public.ledger_starter_grant_once;
