-- Rollback for 0011_workspace_import_analysis.sql (T108).
--
-- MANUAL. scripts/migrate.ts applies forward only; this file exists so the
-- reversal is written down by the person who knows what the column held rather
-- than reconstructed later from a diff.
--
-- DESTRUCTIVE. Dropping the column discards every imported workspace's analysis
-- permanently — the repository is still cloned into the volume and can be read
-- again, but the described form of it (and the `GET /workspaces/:id/analysis`
-- panel) is gone until something re-analyses. `source_repo` and `source_branch`
-- are NOT touched: they came in with 0007 and say where the code came from,
-- which stays true.

DROP INDEX IF EXISTS public.workspaces_import_analysis_idx;

ALTER TABLE public.workspaces
    DROP COLUMN IF EXISTS import_analysis;
