-- 0007_workspaces_threads_runs.sql — the IDE data model (T096)
--
-- `projects` becomes `workspaces`, and the three things that were denormalised
-- onto its row because there was never more than one of them — the conversation,
-- the run, the agent session — become tables of their own.
--
-- THIS IS A RESHAPE WITH A RENAME ATTACHED, not a rename. The original design models one
-- project as one chat thread owning one container, which is legible in the row
-- itself: `status`, `termination_reason`, `astra_session_id` and
-- `refinement_count` are not properties of a workspace, they are properties of
-- the last thing that ran in it. The moment a second thread exists,
-- `projects.status` has no defined value — two concurrent turns race for one
-- column and the loser's terminal state silently overwrites the winner's. That
-- race is impossible today only because the product cannot open a second thread.
--
-- WHAT DOES NOT MOVE, AND WHY. `status`, `termination_reason` and the three
-- `astra_session_*` columns are COPIED onto `runs` / `threads`, not moved. A
-- compatibility view can rename a column but it cannot relocate one — a view
-- column that is a CASE over another relation reports `is_updatable = NO` and
-- `UPDATE projects SET status = …` fails with "cannot update column of view".
-- `updateOnTermination` writes exactly that statement, from the API, from the
-- janitor, and from 87 test assertions. `runs` becomes the source of truth here;
-- the workspace columns stay as a maintained cache; 0008 drops them once every
-- writer is repointed. The honest cost of that choice is one milestone of
-- dual-write. The honest cost of the alternative is that this migration cannot
-- land without breaking the pipeline in the same instant.
--
-- Idempotent throughout, matching 0003–0006, so a half-applied manual psql
-- session can be replayed. There is NO down migration: scripts/migrate.ts
-- applies forward only — it has no `--down` and no `*_down.sql` convention. The
-- rollback is a MANUAL script at migrations/rollback/0007_workspaces_threads_runs.down.sql
-- (the runner's readdir is flat and filters on `.sql`, so a subdirectory is
-- invisible to it). A reader who assumes `pnpm migrate --down` exists will reach
-- for a rollback that does not.
--
-- Every index, constraint and trigger name below was read off the live
-- pg_indexes / pg_constraint, not reconstructed. `ALTER TABLE … RENAME TO`
-- carries the foreign keys but leaves every index and constraint holding the
-- dead prefix, so a rename that stops at the table leaves a schema whose `\d+`
-- reads as half-migrated forever.

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. projects → workspaces
-- ─────────────────────────────────────────────────────────────────────────────
--
-- The guard is on relkind='r' — an ordinary TABLE — and that is not fussiness.
-- After this migration a VIEW named `projects` exists (§7 below), so the obvious
-- `IF EXISTS (SELECT 1 FROM pg_class WHERE relname='projects')` fires on the
-- second run and renames the view.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = 'projects' AND c.relkind = 'r') THEN
        ALTER TABLE public.projects RENAME TO workspaces;
    END IF;
END $$;

-- Indexes. `projects_pkey` is both an index and a constraint; renaming the index
-- renames the constraint with it, so it is NOT repeated in the constraint loop.
ALTER INDEX IF EXISTS public.projects_pkey              RENAME TO workspaces_pkey;
ALTER INDEX IF EXISTS public.idx_projects_inflight      RENAME TO idx_workspaces_inflight;
ALTER INDEX IF EXISTS public.idx_projects_user_activity RENAME TO idx_workspaces_user_activity;
ALTER INDEX IF EXISTS public.idx_projects_user_starred  RENAME TO idx_workspaces_user_starred;
ALTER INDEX IF EXISTS public.projects_team_id_idx       RENAME TO workspaces_team_id_idx;

-- Constraints. `ALTER TABLE … RENAME CONSTRAINT` has no IF EXISTS, so each is
-- wrapped; `undefined_object` is the already-renamed case.
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('projects_engine_check',             'workspaces_engine_check'),
        ('projects_platform_check',           'workspaces_platform_check'),
        ('projects_status_check',             'workspaces_status_check'),
        ('projects_termination_reason_check', 'workspaces_termination_reason_check'),
        ('projects_user_id_fkey',             'workspaces_user_id_fkey'),
        ('projects_team_id_fkey',             'workspaces_team_id_fkey'),
        ('projects_notes_updated_by_fkey',    'workspaces_notes_updated_by_fkey')
    ) AS t(old, new) LOOP
        BEGIN
            EXECUTE format('ALTER TABLE public.workspaces RENAME CONSTRAINT %I TO %I', r.old, r.new);
        EXCEPTION WHEN undefined_object THEN NULL;
        END;
    END LOOP;
END $$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_projects_updated_at'
                 AND tgrelid = 'public.workspaces'::regclass) THEN
        ALTER TRIGGER trg_projects_updated_at ON public.workspaces
            RENAME TO trg_workspaces_updated_at;
    END IF;
END $$;

-- Sequences: none. `projects.id` is a uuid. `generation_events_id_seq` and
-- `llm_call_events_id_seq` are the only sequences in the schema and neither is
-- touched here.

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. project_id → workspace_id, on every referencing table
-- ─────────────────────────────────────────────────────────────────────────────
--
-- `project_containers` is deliberately EXCLUDED. The table keeps its name (the
-- project_containers → workspace_containers rename was rejected in an earlier
-- task precisely because the column is `project_id`, and T096 does not ask for
-- it), so `fk_container_project` and `idx_project_containers_*` keep theirs too.
-- Its FK now points at `workspaces(id)` automatically, which is the whole change
-- to it — and it is what lets the hub's `SELECT status FROM project_containers`
-- and the API's 25 references in container.service.ts survive untouched.
--
-- `thread_messages` is in the list for replay only: on a first run the table is
-- still `project_messages` (renamed in §4), on a second run it is already done.
--
-- THE relkind='r' FILTER IS LOAD-BEARING, for the same reason it is in §1 and
-- for a failure that is harder to see. `information_schema.columns` lists VIEW
-- columns too, and after §10 a view named `project_messages` exists with a
-- `project_id` column — so an information_schema guard fires on the second run
-- and `ALTER TABLE … RENAME COLUMN` on a view is legal, silently renaming the
-- shim's own column. The migration then dies four hundred lines later on
-- `cannot change name of view column "workspace_id" to "project_id"`, which
-- names neither the loop that did it nor the run that it was. Measured: this is
-- what the first draft did.
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT unnest(ARRAY['apk_builds','generation_attachments','generation_events',
                                 'github_repositories','llm_call_events',
                                 'partial_gen_sessions','project_messages','thread_messages',
                                 'usage_events']) AS t
    LOOP
        IF EXISTS (SELECT 1 FROM pg_attribute a
                     JOIN pg_class c     ON c.oid = a.attrelid
                     JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'public' AND c.relname = r.t AND c.relkind = 'r'
                      AND a.attname = 'project_id' AND NOT a.attisdropped) THEN
            EXECUTE format('ALTER TABLE public.%I RENAME COLUMN project_id TO workspace_id', r.t);
        END IF;
    END LOOP;
END $$;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('apk_builds',             'apk_builds_project_id_fkey',             'apk_builds_workspace_id_fkey'),
        ('generation_attachments', 'generation_attachments_project_id_fkey', 'generation_attachments_workspace_id_fkey'),
        ('generation_events',      'generation_events_project_id_fkey',      'generation_events_workspace_id_fkey'),
        ('partial_gen_sessions',   'partial_gen_sessions_project_id_fkey',   'partial_gen_sessions_workspace_id_fkey')
    ) AS t(tbl, old, new) LOOP
        BEGIN
            EXECUTE format('ALTER TABLE public.%I RENAME CONSTRAINT %I TO %I', r.tbl, r.old, r.new);
        EXCEPTION WHEN undefined_object THEN NULL;
        END;
    END LOOP;
END $$;

-- Index PREDICATES follow the column rename on their own — a partial index's
-- predicate is stored parsed, by attribute number, not as text. Only the names
-- need touching.
ALTER INDEX IF EXISTS public.idx_apk_builds_project_recent        RENAME TO idx_apk_builds_workspace_recent;
ALTER INDEX IF EXISTS public.idx_one_active_apk_build_per_project RENAME TO idx_one_active_apk_build_per_workspace;
ALTER INDEX IF EXISTS public.idx_generation_events_project_seq    RENAME TO idx_generation_events_workspace_seq;
ALTER INDEX IF EXISTS public.idx_github_repositories_project_id   RENAME TO idx_github_repositories_workspace_id;
ALTER INDEX IF EXISTS public.idx_llm_call_events_project_created  RENAME TO idx_llm_call_events_workspace_created;
ALTER INDEX IF EXISTS public.idx_partial_gen_sessions_project_id  RENAME TO idx_partial_gen_sessions_workspace_id;
ALTER INDEX IF EXISTS public.idx_usage_events_project_created     RENAME TO idx_usage_events_workspace_created;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. generation_id → run_id
-- ─────────────────────────────────────────────────────────────────────────────
--
-- The assist path has already overloaded this column to mean "any unit of work
-- that spends money": assist-internal.routes.ts writes `assist:${requestId}`
-- into `llm_call_events.generation_id`, which is `text NOT NULL`, and 11 of the
-- 12 live distinct values are that shape. That is corroboration for the rename,
-- and it is also why `runs` gets no foreign key from the event and usage tables
-- (§6).
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT unnest(ARRAY['generation_attachments','generation_events','llm_call_events',
                                 'partial_gen_sessions','project_messages','thread_messages',
                                 'usage_events']) AS t
    LOOP
        -- relkind='r' for the reason spelled out in §2: the `project_messages`
        -- shim view also has a `generation_id` column.
        IF EXISTS (SELECT 1 FROM pg_attribute a
                     JOIN pg_class c     ON c.oid = a.attrelid
                     JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'public' AND c.relname = r.t AND c.relkind = 'r'
                      AND a.attname = 'generation_id' AND NOT a.attisdropped) THEN
            EXECUTE format('ALTER TABLE public.%I RENAME COLUMN generation_id TO run_id', r.t);
        END IF;
    END LOOP;
END $$;

-- idx_generation_attachments_orphan_gc keeps its name: it is named for what it
-- does (orphan GC), not for the column, and its predicate follows the rename.
ALTER INDEX IF EXISTS public.idx_generation_events_generation RENAME TO idx_generation_events_run;
ALTER INDEX IF EXISTS public.idx_llm_call_events_generation   RENAME TO idx_llm_call_events_run;
ALTER INDEX IF EXISTS public.idx_llm_call_events_provider_gen RENAME TO idx_llm_call_events_provider_run;
ALTER INDEX IF EXISTS public.idx_llm_call_events_stage        RENAME TO idx_llm_call_events_run_stage;
ALTER INDEX IF EXISTS public.idx_usage_events_generation      RENAME TO idx_usage_events_run;
ALTER INDEX IF EXISTS public.uq_llm_call_events_gen_idx       RENAME TO uq_llm_call_events_run_idx;

-- `ledger_transactions.reference_id` is POLYMORPHIC — the same column also holds
-- `topup_purchase` and `app` references (billing.service.ts:2849, 2877, 2943) —
-- so renaming it would be wrong. What changes is the reference_type VALUE.
UPDATE public.ledger_transactions SET reference_type = 'run' WHERE reference_type = 'generation';

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. project_messages → thread_messages
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = 'project_messages' AND c.relkind = 'r') THEN
        ALTER TABLE public.project_messages RENAME TO thread_messages;
    END IF;
END $$;

ALTER INDEX IF EXISTS public.project_messages_pkey      RENAME TO thread_messages_pkey;
ALTER INDEX IF EXISTS public.idx_messages_project_order RENAME TO idx_thread_messages_workspace_order;
ALTER INDEX IF EXISTS public.idx_messages_generation    RENAME TO idx_thread_messages_run;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('project_messages_role_check',       'thread_messages_role_check'),
        ('project_messages_project_id_fkey',  'thread_messages_workspace_id_fkey')
    ) AS t(old, new) LOOP
        BEGIN
            EXECUTE format('ALTER TABLE public.thread_messages RENAME CONSTRAINT %I TO %I', r.old, r.new);
        EXCEPTION WHEN undefined_object THEN NULL;
        END;
    END LOOP;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. threads
-- ─────────────────────────────────────────────────────────────────────────────
--
-- `agent_sessions` and `agent_session_meta` are not optional and not decoration.
-- `projects.astra_sessions` is not a scalar pointer — project.repository.ts
-- shows it is a PER-PLATFORM map, {"web": "<sid>", "mobile": "<sid>"}, written
-- concurrently by the two engines of a dual run, with `astra_session_id` as the
-- primary engine's copy of the same value. Moving only the scalar would drop the
-- mobile half of every dual workspace, and the failure would surface as a resume
-- regenerating the wrong lane — the exact bug `opts.primary` exists to prevent.
-- All three move together.
CREATE TABLE IF NOT EXISTS public.threads (
    id                 uuid        NOT NULL DEFAULT gen_random_uuid(),
    workspace_id       uuid        NOT NULL,
    title              text        NOT NULL,
    created_by         uuid,
    agent_session_id   text,
    agent_sessions     jsonb       NOT NULL DEFAULT '{}'::jsonb,
    agent_session_meta jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    last_message_at    timestamptz,
    archived           boolean     NOT NULL DEFAULT false,

    CONSTRAINT threads_pkey PRIMARY KEY (id),
    CONSTRAINT threads_workspace_id_fkey FOREIGN KEY (workspace_id)
        REFERENCES public.workspaces(id) ON DELETE CASCADE,
    -- ON DELETE SET NULL, not CASCADE: deleting a user must not delete a team's
    -- conversation, only the attribution on it — 0006's rule for
    -- notes_updated_by.
    CONSTRAINT threads_created_by_fkey FOREIGN KEY (created_by)
        REFERENCES public.users(id) ON DELETE SET NULL
);

-- `last_message_at` is nullable and separate from `updated_at` on purpose: a
-- thread that is renamed or archived has its `updated_at` moved by the trigger,
-- and sorting the sidebar by that would float an archived thread to the top.
CREATE INDEX IF NOT EXISTS threads_workspace_active_idx
    ON public.threads (workspace_id, last_message_at DESC NULLS LAST) WHERE NOT archived;
CREATE INDEX IF NOT EXISTS threads_workspace_id_idx ON public.threads (workspace_id);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_threads_updated_at'
                     AND tgrelid = 'public.threads'::regclass) THEN
        CREATE TRIGGER trg_threads_updated_at BEFORE UPDATE ON public.threads
            FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
    END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 6. runs
-- ─────────────────────────────────────────────────────────────────────────────
--
-- `termination_reason` REUSES the workspace vocabulary verbatim — all eight
-- values, read off the live constraint — so `updateOnTermination` and
-- `clearUnbootableTermination` write the same strings to `runs` that they write
-- to the workspace cache, with no mapping table anywhere.
--
-- `status` deliberately does NOT reuse it. `generating`/`ready` are workspace
-- words describing a workspace's readiness to be opened; a run is
-- queued|running|succeeded|succeeded_with_warnings|failed|cancelled. The
-- translation lives in exactly one place — the compatibility view's CASE is not
-- needed because §1 keeps the cache columns, so it lives in the repository — and
-- a writer that misses it writes 'ready' into runs.status and is rejected by
-- this CHECK rather than accepted silently.
CREATE TABLE IF NOT EXISTS public.runs (
    id                 uuid          NOT NULL DEFAULT gen_random_uuid(),
    thread_id          uuid          NOT NULL,
    workspace_id       uuid          NOT NULL,
    status             text          NOT NULL DEFAULT 'queued',
    termination_reason text,
    intent             jsonb         NOT NULL DEFAULT '{}'::jsonb,
    cost_usd           numeric(14,6) NOT NULL DEFAULT 0,
    credits_charged    integer       NOT NULL DEFAULT 0,
    tokens             jsonb         NOT NULL DEFAULT '{}'::jsonb,
    started_at         timestamptz   NOT NULL DEFAULT now(),
    finished_at        timestamptz,
    error              jsonb,
    summary            jsonb,

    CONSTRAINT runs_pkey PRIMARY KEY (id),
    CONSTRAINT runs_status_check CHECK (status = ANY (ARRAY[
        'queued','running','succeeded','succeeded_with_warnings','failed','cancelled'])),
    CONSTRAINT runs_termination_reason_check CHECK (
        termination_reason IS NULL OR termination_reason = ANY (ARRAY[
            'completed','completed_no_preview','aborted_by_user','client_disconnect',
            'failed_engine','failed_pipeline','timed_out',
            'workspace_not_bootable_generation_failed'])),
    -- Written as an equality between two booleans rather than two implications,
    -- because that form also forbids the OTHER half: a `running` row carrying a
    -- `finished_at`, which is what a crashed finaliser leaves behind and what
    -- makes a duration metric quietly wrong.
    CONSTRAINT runs_terminal_has_finished_at CHECK (
        (status IN ('queued','running')) = (finished_at IS NULL)),
    CONSTRAINT runs_thread_id_fkey FOREIGN KEY (thread_id)
        REFERENCES public.threads(id) ON DELETE CASCADE,
    CONSTRAINT runs_workspace_id_fkey FOREIGN KEY (workspace_id)
        REFERENCES public.workspaces(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS runs_thread_started_idx    ON public.runs (thread_id, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_workspace_started_idx ON public.runs (workspace_id, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_inflight_idx          ON public.runs (started_at) WHERE status IN ('queued','running');

-- NO FOREIGN KEY from llm_call_events / usage_events / generation_events, for
-- three independent reasons each sufficient on its own:
--   1. llm_call_events.run_id is `text NOT NULL` and 11 of its 12 live distinct
--      values are `assist:{requestId}`, not UUIDs. An FK would require a type
--      change the data forbids.
--   2. usage_events has rows whose workspace_id is NULL and whose run_id
--      corresponds to no workspace. They cannot be attributed, so no `runs` row
--      can be created for them.
--   3. They are append-only telemetry and billing. An FK would let a `runs`
--      delete cascade into, or be blocked by, the billing ledger. The ledger must
--      outlive the thing it bills for.

-- ─────────────────────────────────────────────────────────────────────────────
-- 7. thread_messages.thread_id
-- ─────────────────────────────────────────────────────────────────────────────
--
-- `workspace_id` is KEPT, denormalised, even though it is derivable through
-- `thread_id`. Two reasons: (workspace_id, created_at) is the hot read on this
-- table and a join to reach it would be a regression; and keeping it lets the
-- compatibility view be a straight column alias rather than a join.
ALTER TABLE public.thread_messages ADD COLUMN IF NOT EXISTS thread_id uuid;
ALTER TABLE public.thread_messages ADD COLUMN IF NOT EXISTS run_id    uuid;

CREATE INDEX IF NOT EXISTS thread_messages_thread_order_idx
    ON public.thread_messages (thread_id, created_at);

-- ─────────────────────────────────────────────────────────────────────────────
-- 8. new workspace columns
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS kind           text NOT NULL DEFAULT 'generated';
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS source_repo    text;
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS source_branch  text;
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS template       text;
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS root_path      text NOT NULL DEFAULT '/app';
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS run_config     jsonb NOT NULL
    DEFAULT '{"devCommand": null, "ports": []}'::jsonb;
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS last_opened_at timestamptz;

-- `run_config` shape, enforced in the database rather than trusted to the
-- application, for the same reason `workspace_sessions.connection_id` is UNIQUE:
-- the database is the last place a malformed value can be stopped. `visibility`
-- in particular is an AUTHORIZATION input — a `public` port is reachable through
-- the preview proxy without a Bearer token — so a typo that reads as "not
-- private" is a data leak.
--
-- IT HAS TO BE A FUNCTION. A CHECK constraint may not contain a subquery, so the
-- `NOT EXISTS (SELECT 1 FROM jsonb_array_elements(...))` form the design sketched
-- is rejected outright by Postgres ("cannot use subquery in check constraint").
-- The standard workaround is an IMMUTABLE function called from the CHECK, which
-- is what this is; the semantics are the design's, unchanged. (The sketch also
-- had `jsonb_typeof(p ->> 'name')`, which does not typecheck at all — `->>`
-- yields text and there is no jsonb_typeof(text).)
CREATE OR REPLACE FUNCTION public.workspace_run_config_is_valid(cfg jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $fn$
    SELECT jsonb_typeof(cfg) = 'object'
       AND jsonb_typeof(cfg -> 'ports') = 'array'
       -- present, may be JSON null: `-> 'devCommand'` is SQL NULL only when the
       -- key is absent, and JSON null when it is there and empty.
       AND (cfg -> 'devCommand') IS NOT NULL
       AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(cfg -> 'ports') p
             WHERE jsonb_typeof(p -> 'port') <> 'number'
                OR jsonb_typeof(p -> 'name') <> 'string'
                OR COALESCE(p ->> 'visibility', '') NOT IN ('private','team','public'));
$fn$;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('workspaces_kind_check',
         'kind = ANY (ARRAY[''generated'',''imported'',''template'',''blank''])'),
        -- Rejects a relative path and a `..` traversal at the storage boundary,
        -- matching what internal/fs.CleanPath enforces at the hub boundary.
        ('workspaces_root_path_check',
         'root_path LIKE ''/%'' AND root_path NOT LIKE ''%..%'''),
        ('workspaces_run_config_shape_check',
         'public.workspace_run_config_is_valid(run_config)')
    ) AS t(name, expr) LOOP
        BEGIN
            EXECUTE format('ALTER TABLE public.workspaces ADD CONSTRAINT %I CHECK (%s)', r.name, r.expr);
        EXCEPTION WHEN duplicate_object THEN NULL;
        END;
    END LOOP;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 9. Backfill
-- ─────────────────────────────────────────────────────────────────────────────
--
-- ONE THREAD PER EXISTING WORKSPACE. `title` = the workspace title;
-- `created_by` = the owner, which is the only user who could have started the
-- conversation under the pre-teams model. The NOT EXISTS guard is what makes the
-- insert replayable.
INSERT INTO public.threads (workspace_id, title, created_by,
                            agent_session_id, agent_sessions, agent_session_meta,
                            created_at, updated_at, last_message_at)
SELECT w.id, w.title, w.user_id,
       w.astra_session_id,
       COALESCE(w.astra_sessions, '{}'::jsonb),
       COALESCE(w.astra_session_meta, '{}'::jsonb),
       w.created_at, w.updated_at,
       (SELECT max(m.created_at) FROM public.thread_messages m WHERE m.workspace_id = w.id)
  FROM public.workspaces w
 WHERE NOT EXISTS (SELECT 1 FROM public.threads t WHERE t.workspace_id = w.id);

-- ONE RUN PER EXISTING GENERATION.
--
-- `generation_events` is the source of truth and the only place a generation id
-- is reliably paired with a workspace id in a uuid column — there is no
-- `generations` table and there never was. It is unioned with `thread_messages`
-- (which can carry a run id for a turn whose events were evicted) and with the
-- UUID-shaped subset of `llm_call_events` (whose other rows are `assist:*` and
-- are not runs). `usage_events` is excluded: its workspace_id is NULL on every
-- live row, so those rows cannot be attributed to a workspace at all.
--
-- `runs.id` IS TAKEN FROM THE EXISTING GENERATION ID, not minted fresh. That is
-- the single most important line here: it means every run_id value already
-- sitting in llm_call_events, usage_events, generation_events and
-- ledger_transactions.reference_id continues to point at the right row, with no
-- mapping table and no rewrite of the telemetry.
--
-- DISTINCT ON (run_id) rather than the bare union: one generation id observed
-- against two workspace ids would otherwise be two rows fighting over one
-- primary key, and a workspace with more than one thread would fan the join out.
WITH candidates AS (
    SELECT DISTINCT workspace_id, run_id FROM public.generation_events WHERE run_id IS NOT NULL
    UNION
    SELECT DISTINCT workspace_id, run_id FROM public.thread_messages   WHERE run_id IS NOT NULL
    UNION
    SELECT DISTINCT workspace_id::uuid, run_id::uuid FROM public.llm_call_events
     WHERE run_id       ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND workspace_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
),
resolved AS (
    SELECT DISTINCT ON (c.run_id)
           c.run_id, t.id AS thread_id, c.workspace_id, w.status AS ws_status,
           w.termination_reason, w.created_at AS ws_created_at, w.updated_at AS ws_updated_at
      FROM candidates c
      JOIN public.workspaces w ON w.id = c.workspace_id
      JOIN public.threads    t ON t.workspace_id = c.workspace_id
     WHERE NOT EXISTS (SELECT 1 FROM public.runs r WHERE r.id = c.run_id)
     ORDER BY c.run_id, t.created_at ASC
)
INSERT INTO public.runs (id, thread_id, workspace_id, status, termination_reason,
                         cost_usd, started_at, finished_at)
SELECT r.run_id, r.thread_id, r.workspace_id,
       CASE r.ws_status WHEN 'generating'          THEN 'running'
                        WHEN 'ready'               THEN 'succeeded'
                        WHEN 'ready_with_warnings' THEN 'succeeded_with_warnings'
                        WHEN 'failed'              THEN 'failed' END,
       r.termination_reason,
       COALESCE((SELECT sum(l.cost_usd) FROM public.llm_call_events l
                  WHERE l.run_id = r.run_id::text), 0),
       COALESCE((SELECT min(e.created_at) FROM public.generation_events e WHERE e.run_id = r.run_id),
                r.ws_created_at),
       CASE WHEN r.ws_status = 'generating' THEN NULL
            -- The COALESCE is not decoration: a terminal status whose events
            -- were evicted would give a NULL finished_at, and
            -- runs_terminal_has_finished_at would reject the row. It does not
            -- fire on this database (the one live run has 976 events) but it
            -- must be here before this runs against another one.
            ELSE COALESCE((SELECT max(e.created_at) FROM public.generation_events e WHERE e.run_id = r.run_id),
                          r.ws_updated_at) END
  FROM resolved r;

-- Attach every existing message to its workspace's (only) thread.
UPDATE public.thread_messages m
   SET thread_id = t.id
  FROM public.threads t
 WHERE t.workspace_id = m.workspace_id AND m.thread_id IS NULL;

-- Only AFTER the backfill. Adding it NOT NULL up front would fail on the
-- existing rows.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'thread_messages'
                  AND column_name = 'thread_id' AND is_nullable = 'YES') THEN
        ALTER TABLE public.thread_messages ALTER COLUMN thread_id SET NOT NULL;
    END IF;
END $$;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('thread_messages_thread_id_fkey',
         'FOREIGN KEY (thread_id) REFERENCES public.threads(id) ON DELETE CASCADE'),
        -- ON DELETE SET NULL rather than CASCADE: deleting a run must not delete
        -- the user's message that started it.
        ('thread_messages_run_id_fkey',
         'FOREIGN KEY (run_id) REFERENCES public.runs(id) ON DELETE SET NULL')
    ) AS t(name, def) LOOP
        BEGIN
            EXECUTE format('ALTER TABLE public.thread_messages ADD CONSTRAINT %I %s', r.name, r.def);
        EXCEPTION WHEN duplicate_object THEN NULL;
        END;
    END LOOP;
END $$;

-- `last_opened_at` answers "when did a human last LOOK at this", which is what a
-- recent-workspaces list sorts by and what a dehydration reaper must not count
-- as activity; `last_activity_at` is written by the pipeline and answers "when
-- did this workspace last DO something". Seeded from the latter; NULL stays
-- legal and means "never opened since the column existed".
UPDATE public.workspaces SET last_opened_at = last_activity_at WHERE last_opened_at IS NULL;

-- Provenance for an imported workspace, from the most recent import session.
-- Zero rows today; the statement is what makes 0007 correct on a database that
-- has them.
UPDATE public.workspaces w
   SET source_repo = s.source_repo_full_name,
       source_branch = s.source_branch,
       kind = 'imported'
  FROM (SELECT DISTINCT ON (workspace_id) workspace_id, source_repo_full_name, source_branch
          FROM public.partial_gen_sessions
         WHERE source_repo_full_name IS NOT NULL
         ORDER BY workspace_id, created_at DESC) s
 WHERE s.workspace_id = w.id AND w.source_repo IS NULL;

-- ─────────────────────────────────────────────────────────────────────────────
-- 10. The compatibility layer
-- ─────────────────────────────────────────────────────────────────────────────
--
-- A DEPLOY-SKEW SHIM WITH A SCHEDULED DEATH, not a permanent translation layer.
-- It exists because the hub ships as a built image (vessel-hub:dev) and cannot
-- land in the same instant as this migration, so for the width of one deploy its
-- four `projects` statements have to keep working. Measured, not assumed: a view
-- over one table with simple column references is auto-updatable and
-- insertable-into, and base-table defaults apply through it.
--
-- DROP THESE IN 0008, once `grep -rn 'FROM projects\|UPDATE projects\|project_messages'`
-- over apps/ returns nothing. If they are still here two milestones from now,
-- this design failed.
--
-- WHAT THEY DELIBERATELY DO NOT COVER, each of which fails LOUDLY:
--   1. TRUNCATE. `TRUNCATE TABLE projects` → `"projects" is not a table`.
--      test-helpers/db.ts cannot ride the view and is updated in the same commit.
--   2. Foreign keys. `REFERENCES projects(id)` → `is not a table`. All three new
--      FKs target `workspaces` directly.
--   3. The new columns. kind, run_config, root_path, last_opened_at are not in
--      the view, so no new code can be written against the old name.
--   4. Anything that relocates. Not applicable here only because §1 keeps the
--      cache columns — and it is exactly why §1 keeps them.
-- A fifth, which is why insertMessage is rewritten rather than left on the view:
-- `thread_messages.thread_id` is NOT NULL with no default, so an INSERT through
-- `project_messages` cannot succeed.
--
-- Column order follows the base table's, not the design sketch's, so a
-- positional reader of the old `SELECT *` sees what it saw before.
CREATE OR REPLACE VIEW public.projects AS
    SELECT id, user_id, title, summary, status, termination_reason, is_starred,
           refinement_count, artifact_url, last_activity_at, created_at, updated_at,
           engine, astra_session_id, platform, astra_sessions, astra_session_meta,
           team_id, notes, notes_version, notes_updated_by
      FROM public.workspaces;

CREATE OR REPLACE VIEW public.project_messages AS
    SELECT id, workspace_id AS project_id, role, content, stream_events,
           run_id AS generation_id, created_at, attachments
      FROM public.thread_messages;

COMMENT ON VIEW public.projects IS
    'T096 compatibility shim over `workspaces`. DROP IN 0008 (milestone M5) once every reader is on the new name. Does NOT cover TRUNCATE, foreign keys, or the columns added in 0007.';
COMMENT ON VIEW public.project_messages IS
    'T096 compatibility shim over `thread_messages`. DROP IN 0008 (milestone M5). READ-ONLY in practice: thread_messages.thread_id is NOT NULL with no default, so an INSERT through this view cannot succeed.';

-- `project_containers` needs no view: neither the table nor its `project_id`
-- column is renamed, so the hub's `SELECT status FROM project_containers WHERE
-- project_id = $1` and the API's 25 references in container.service.ts keep
-- working untouched. This is the one place where the earlier rejected
-- project_containers → workspace_containers rename turns out to have bought
-- something.
