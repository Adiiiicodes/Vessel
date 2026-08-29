-- 0007_workspaces_threads_runs.down.sql — MANUAL rollback for 0007 (T096)
--
-- THE RUNNER WILL NEVER EXECUTE THIS FILE, and that is deliberate.
-- scripts/migrate.ts is forward-only: it has no `--down`, no `*_down.sql`
-- convention, and its readdir is flat and filters on `.sql`, so this
-- subdirectory is invisible to it. Paste this into psql by hand:
--
--   docker exec -i vessel-postgres-1 psql -U vessel -d vessel \
--     < migrations/rollback/0007_workspaces_threads_runs.down.sql
--
-- IT IS LOSSY IN ONE DIRECTION, and the direction must be stated: dropping
-- `threads` and `runs` discards any run recorded after 0007 was applied, because
-- there is nowhere on the old schema to put a second run. The latest run's state
-- is pushed back onto the workspace row first, so the surviving row is not a
-- lie — but a workspace that had three runs comes back with one.
--
-- The full-fidelity rollback is the logical backup taken before 0007 was
-- applied (~/vessel-pre-0007.sql on the build host). Use that if the shape of
-- the data matters; use this if the schema is what has to go back.

BEGIN;

DROP VIEW IF EXISTS public.project_messages;
DROP VIEW IF EXISTS public.projects;

-- Push the latest run's state back onto the workspace row BEFORE the tables go.
-- A no-op if nothing wrote to `runs` after 0007, which is the expected case.
UPDATE public.workspaces w
   SET status = CASE r.status
                    WHEN 'queued'                  THEN 'generating'
                    WHEN 'running'                 THEN 'generating'
                    WHEN 'succeeded'               THEN 'ready'
                    WHEN 'succeeded_with_warnings' THEN 'ready_with_warnings'
                    WHEN 'cancelled'               THEN 'ready'
                    ELSE 'failed' END,
       termination_reason = r.termination_reason
  FROM (SELECT DISTINCT ON (workspace_id) workspace_id, status, termination_reason
          FROM public.runs ORDER BY workspace_id, started_at DESC) r
 WHERE r.workspace_id = w.id;

-- Also push the thread's agent session back, for the same reason.
UPDATE public.workspaces w
   SET astra_session_id   = t.agent_session_id,
       astra_sessions     = t.agent_sessions,
       astra_session_meta = t.agent_session_meta
  FROM (SELECT DISTINCT ON (workspace_id) workspace_id, agent_session_id,
               agent_sessions, agent_session_meta
          FROM public.threads ORDER BY workspace_id, created_at ASC) t
 WHERE t.workspace_id = w.id AND t.agent_session_id IS NOT NULL;

ALTER TABLE public.thread_messages DROP CONSTRAINT IF EXISTS thread_messages_run_id_fkey;
ALTER TABLE public.thread_messages DROP CONSTRAINT IF EXISTS thread_messages_thread_id_fkey;
DROP INDEX IF EXISTS public.thread_messages_thread_order_idx;
ALTER TABLE public.thread_messages DROP COLUMN IF EXISTS thread_id;

DROP TABLE IF EXISTS public.runs;
DROP TABLE IF EXISTS public.threads;

ALTER TABLE public.workspaces
    DROP CONSTRAINT IF EXISTS workspaces_kind_check,
    DROP CONSTRAINT IF EXISTS workspaces_root_path_check,
    DROP CONSTRAINT IF EXISTS workspaces_run_config_shape_check;
ALTER TABLE public.workspaces
    DROP COLUMN IF EXISTS kind,
    DROP COLUMN IF EXISTS source_repo,
    DROP COLUMN IF EXISTS source_branch,
    DROP COLUMN IF EXISTS template,
    DROP COLUMN IF EXISTS root_path,
    DROP COLUMN IF EXISTS run_config,
    DROP COLUMN IF EXISTS last_opened_at;
DROP FUNCTION IF EXISTS public.workspace_run_config_is_valid(jsonb);

UPDATE public.ledger_transactions SET reference_type = 'generation' WHERE reference_type = 'run';

-- ── reverse §4: thread_messages → project_messages ──────────────────────────
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('thread_messages_role_check',        'project_messages_role_check'),
        ('thread_messages_workspace_id_fkey', 'project_messages_project_id_fkey')
    ) AS t(old, new) LOOP
        BEGIN
            EXECUTE format('ALTER TABLE public.thread_messages RENAME CONSTRAINT %I TO %I', r.old, r.new);
        EXCEPTION WHEN undefined_object THEN NULL;
        END;
    END LOOP;
END $$;

ALTER INDEX IF EXISTS public.thread_messages_pkey                 RENAME TO project_messages_pkey;
ALTER INDEX IF EXISTS public.idx_thread_messages_workspace_order  RENAME TO idx_messages_project_order;
ALTER INDEX IF EXISTS public.idx_thread_messages_run              RENAME TO idx_messages_generation;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = 'thread_messages' AND c.relkind = 'r') THEN
        ALTER TABLE public.thread_messages RENAME TO project_messages;
    END IF;
END $$;

-- ── reverse §3: run_id → generation_id ──────────────────────────────────────
ALTER INDEX IF EXISTS public.idx_generation_events_run  RENAME TO idx_generation_events_generation;
ALTER INDEX IF EXISTS public.idx_llm_call_events_run    RENAME TO idx_llm_call_events_generation;
ALTER INDEX IF EXISTS public.idx_llm_call_events_provider_run RENAME TO idx_llm_call_events_provider_gen;
ALTER INDEX IF EXISTS public.idx_llm_call_events_run_stage    RENAME TO idx_llm_call_events_stage;
ALTER INDEX IF EXISTS public.idx_usage_events_run       RENAME TO idx_usage_events_generation;
ALTER INDEX IF EXISTS public.uq_llm_call_events_run_idx RENAME TO uq_llm_call_events_gen_idx;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT unnest(ARRAY['generation_attachments','generation_events','llm_call_events',
                                 'partial_gen_sessions','project_messages','usage_events']) AS t
    LOOP
        IF EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = r.t AND column_name = 'run_id') THEN
            EXECUTE format('ALTER TABLE public.%I RENAME COLUMN run_id TO generation_id', r.t);
        END IF;
    END LOOP;
END $$;

-- ── reverse §2: workspace_id → project_id ───────────────────────────────────
ALTER INDEX IF EXISTS public.idx_apk_builds_workspace_recent        RENAME TO idx_apk_builds_project_recent;
ALTER INDEX IF EXISTS public.idx_one_active_apk_build_per_workspace RENAME TO idx_one_active_apk_build_per_project;
ALTER INDEX IF EXISTS public.idx_generation_events_workspace_seq    RENAME TO idx_generation_events_project_seq;
ALTER INDEX IF EXISTS public.idx_github_repositories_workspace_id   RENAME TO idx_github_repositories_project_id;
ALTER INDEX IF EXISTS public.idx_llm_call_events_workspace_created  RENAME TO idx_llm_call_events_project_created;
ALTER INDEX IF EXISTS public.idx_partial_gen_sessions_workspace_id  RENAME TO idx_partial_gen_sessions_project_id;
ALTER INDEX IF EXISTS public.idx_usage_events_workspace_created     RENAME TO idx_usage_events_project_created;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('apk_builds',             'apk_builds_workspace_id_fkey',             'apk_builds_project_id_fkey'),
        ('generation_attachments', 'generation_attachments_workspace_id_fkey', 'generation_attachments_project_id_fkey'),
        ('generation_events',      'generation_events_workspace_id_fkey',      'generation_events_project_id_fkey'),
        ('partial_gen_sessions',   'partial_gen_sessions_workspace_id_fkey',   'partial_gen_sessions_project_id_fkey')
    ) AS t(tbl, old, new) LOOP
        BEGIN
            EXECUTE format('ALTER TABLE public.%I RENAME CONSTRAINT %I TO %I', r.tbl, r.old, r.new);
        EXCEPTION WHEN undefined_object THEN NULL;
        END;
    END LOOP;
END $$;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT unnest(ARRAY['apk_builds','generation_attachments','generation_events',
                                 'github_repositories','llm_call_events',
                                 'partial_gen_sessions','project_messages','usage_events']) AS t
    LOOP
        IF EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = r.t AND column_name = 'workspace_id') THEN
            EXECUTE format('ALTER TABLE public.%I RENAME COLUMN workspace_id TO project_id', r.t);
        END IF;
    END LOOP;
END $$;

-- ── reverse §1: workspaces → projects ───────────────────────────────────────
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_workspaces_updated_at'
                 AND tgrelid = 'public.workspaces'::regclass) THEN
        ALTER TRIGGER trg_workspaces_updated_at ON public.workspaces
            RENAME TO trg_projects_updated_at;
    END IF;
END $$;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('workspaces_engine_check',             'projects_engine_check'),
        ('workspaces_platform_check',           'projects_platform_check'),
        ('workspaces_status_check',             'projects_status_check'),
        ('workspaces_termination_reason_check', 'projects_termination_reason_check'),
        ('workspaces_user_id_fkey',             'projects_user_id_fkey'),
        ('workspaces_team_id_fkey',             'projects_team_id_fkey'),
        ('workspaces_notes_updated_by_fkey',    'projects_notes_updated_by_fkey')
    ) AS t(old, new) LOOP
        BEGIN
            EXECUTE format('ALTER TABLE public.workspaces RENAME CONSTRAINT %I TO %I', r.old, r.new);
        EXCEPTION WHEN undefined_object THEN NULL;
        END;
    END LOOP;
END $$;

ALTER INDEX IF EXISTS public.workspaces_pkey              RENAME TO projects_pkey;
ALTER INDEX IF EXISTS public.idx_workspaces_inflight      RENAME TO idx_projects_inflight;
ALTER INDEX IF EXISTS public.idx_workspaces_user_activity RENAME TO idx_projects_user_activity;
ALTER INDEX IF EXISTS public.idx_workspaces_user_starred  RENAME TO idx_projects_user_starred;
ALTER INDEX IF EXISTS public.workspaces_team_id_idx       RENAME TO projects_team_id_idx;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = 'workspaces' AND c.relkind = 'r') THEN
        ALTER TABLE public.workspaces RENAME TO projects;
    END IF;
END $$;

-- THE LINE PEOPLE FORGET. Without it `pnpm migrate` reports 0007 as applied and
-- the schema silently stays down.
DELETE FROM public.schema_migrations WHERE version = '0007_workspaces_threads_runs.sql';

COMMIT;
