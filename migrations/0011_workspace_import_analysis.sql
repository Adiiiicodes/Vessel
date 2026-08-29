-- 0011_workspace_import_analysis.sql — what we learned about an imported repo (T108)
--
-- `source_repo` and `source_branch` have existed since 0007. They say WHERE the
-- code came from. This says what it turned out to BE: the stack, the scripts,
-- the dev-server strategy, the routes and tables the static analyser found, and
-- the gaps — no dev script, no lockfile, an unrecognised framework — that a
-- person will otherwise discover by wondering why a preview never came up.
--
-- ONE JSONB COLUMN, NOT A TABLE. Every field of it is written once, by the
-- provision that produced it, and read whole by one route
-- (`GET /workspaces/:id/analysis`) and one prompt builder. Nothing joins to it,
-- nothing aggregates over it, and no part of it is queried on its own — which is
-- the case a document column is for. A normalised `workspace_import_routes`
-- alongside `workspace_import_gaps` alongside `workspace_import_scripts` would
-- be three tables and two foreign keys to answer a question nobody asks in SQL.
--
-- NO CHECK ON ITS SHAPE, unlike `run_config` next to it, and the difference is
-- deliberate. `run_config` is read by the platform to DO things — the resume
-- path boots what it names — so a malformed one is a broken workspace and the
-- database is the right place to refuse it. This is a description, produced by
-- one function and consumed by one route; a stale shape here renders an
-- incomplete panel, and freezing an evolving analysis in a CHECK constraint
-- would mean a migration every time the analyser learns to detect something.
--
-- NULLABLE, and null is meaningful: this workspace was not imported, or it was
-- imported by a build that predates the analysis. Neither is an error, and
-- `GET /workspaces/:id/analysis` answers 404 for both rather than inventing an
-- empty analysis that would read as "we looked and found nothing".
--
-- Idempotent, matching 0003-0010. There is no down migration; scripts/migrate.ts
-- applies forward only. The rollback is a manual script at
-- migrations/rollback/0011_workspace_import_analysis.down.sql.

ALTER TABLE public.workspaces
    ADD COLUMN IF NOT EXISTS import_analysis jsonb;

COMMENT ON COLUMN public.workspaces.import_analysis IS
    'What one read of an imported repository found (T108): stack, scripts, '
    'dev-server strategy, the static AnalysisResult, and the named gaps. NULL '
    'for every workspace that was not imported.';

-- A partial index, because the only question asked of this column is "which of
-- my workspaces were imported and analysed" and the overwhelming majority of
-- rows are NULL. A full index would carry every template workspace to answer a
-- question none of them are part of.
CREATE INDEX IF NOT EXISTS workspaces_import_analysis_idx
    ON public.workspaces (id)
 WHERE import_analysis IS NOT NULL;
