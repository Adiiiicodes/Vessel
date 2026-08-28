# workspaces, threads and runs

**Design for T096.** Target: `migrations/0007_workspaces_threads_runs.sql`.
Nothing in this document has been applied. Every schema fact below was read off
the live database on the build host, not reconstructed from the migration files
— a near-miss in T021 (a CHECK reconstructed
from memory that got three of eight values wrong) is the reason.

---

## 0. The shape mismatch, stated once

The original design modelled **one project as one chat thread owning one container**. That
is legible in the `projects` row itself: it carries `status`
(`generating|ready|ready_with_warnings|failed`), `termination_reason`,
`astra_session_id` and `refinement_count`. Those are not properties of a
workspace. They are properties of *the last thing that ran in it*, denormalised
onto the workspace row because there was never more than one.

An IDE workspace has **many threads and many runs**. The moment a second thread
exists, `projects.status` has no defined value: two concurrent turns would race
for one column, and the loser's terminal state silently overwrites the winner's.
Today that race is impossible only because the product cannot open a second
thread.

So this is not primarily a rename. It is a **reshape** — moving four columns off
one row into two new tables — with a rename attached. The rename is the cheap
half and the reshape is the load-bearing half, and §5 recommends splitting them
on exactly that line.

### What the data says

Read from `vessel-postgres-1` (the migration ledger is at `0006_workspace_notes.sql`):

| Table | Rows | Notes |
| --- | --- | --- |
| `projects` | **50** | 48 `ready`/no reason, 1 `ready`/`completed`, 1 `failed`/`workspace_not_bootable_generation_failed`; 10 carry a `team_id`; **1** distinct `astra_session_id` |
| `project_containers` | **42** | |
| `project_messages` | **3** | all 3 carry a `generation_id`; **1** distinct; **1** distinct project |
| `generation_events` | **976** | **1** distinct `generation_id`, **1** distinct `project_id` |
| `llm_call_events` | **40** | 12 distinct `generation_id` — **29 rows on 1 UUID, 11 rows on 11 non-UUID `assist:*` ids** |
| `usage_events` | **3** | 3 distinct `generation_id`, **`project_id` NULL on all three** |
| `ledger_transactions` | **3** | all `reference_type = 'generation'` |
| `workspace_sessions`, `file_locks`, `teams`, `team_members` | 0 | |

Two numbers decide the whole backfill:

* **49 of the 50 workspaces have never produced a single message or event.**
  There is exactly **one** real run in this database:
  `267a92cc-c9a1-4e8e-81d6-32b027d0fc7b` on workspace `99bb08df-…`.
* **The 11 `assist:*` ids in `llm_call_events` are not runs.**
  `assist-internal.routes.ts:357` writes `` generationId: `assist:${ctx.requestId}` ``
  into a `text NOT NULL` column. The assist path has already overloaded
  `generation_id` to mean "any unit of work that spends money" — which is
  precisely what `run_id` will mean. This is corroboration for the rename, and
  it is also the reason `runs` gets **no foreign key from `llm_call_events`**
  (§1.5).

The backfill is therefore **50 threads and 1 run**. Whatever this migration
costs, it does not cost data risk.

---

## 1. Target schema

### 1.1 `workspaces` (renamed from `projects`)

```sql
CREATE TABLE public.workspaces (
    -- ── unchanged from `projects` ────────────────────────────────────────────
    id                  uuid        NOT NULL DEFAULT gen_random_uuid(),
    user_id             uuid        NOT NULL,
    title               text        NOT NULL,
    summary             text,
    is_starred          boolean     NOT NULL DEFAULT false,
    artifact_url        text,
    last_activity_at    timestamptz NOT NULL DEFAULT now(),
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    engine              text,
    platform            text,
    team_id             uuid,                     -- 0003
    notes               text,                     -- 0006
    notes_version       integer     NOT NULL DEFAULT 0,
    notes_updated_by    uuid,

    -- ── DENORMALISED FROM THE LATEST RUN. Source of truth is `runs`. ─────────
    -- Kept for the transition, NOT dropped by this migration. See §1.6.
    status              text        NOT NULL,
    termination_reason  text,
    refinement_count    integer     NOT NULL DEFAULT 0,
    astra_session_id    text,
    astra_sessions      jsonb       NOT NULL DEFAULT '{}'::jsonb,
    astra_session_meta  jsonb       NOT NULL DEFAULT '{}'::jsonb,

    -- ── NEW (T096) ──────────────────────────────────────────────────────────
    kind                text        NOT NULL DEFAULT 'generated',
    source_repo         text,
    source_branch       text,
    template            text,
    root_path           text        NOT NULL DEFAULT '/app',
    run_config          jsonb       NOT NULL DEFAULT '{"devCommand": null, "ports": []}'::jsonb,
    last_opened_at      timestamptz,

    CONSTRAINT workspaces_pkey PRIMARY KEY (id),
    CONSTRAINT workspaces_engine_check   CHECK (engine   IS NULL OR engine   = ANY (ARRAY['web','mobile','both'])),
    CONSTRAINT workspaces_platform_check CHECK (platform IS NULL OR platform = ANY (ARRAY['web','mobile'])),
    CONSTRAINT workspaces_status_check   CHECK (status = ANY (ARRAY['generating','ready','ready_with_warnings','failed'])),
    CONSTRAINT workspaces_termination_reason_check CHECK (
        termination_reason IS NULL OR termination_reason = ANY (ARRAY[
            'completed','completed_no_preview','aborted_by_user','client_disconnect',
            'failed_engine','failed_pipeline','timed_out',
            'workspace_not_bootable_generation_failed'])),

    -- NEW constraints
    CONSTRAINT workspaces_kind_check CHECK (kind = ANY (ARRAY['generated','imported','template','blank'])),
    CONSTRAINT workspaces_root_path_check CHECK (root_path LIKE '/%' AND root_path NOT LIKE '%..%'),
    CONSTRAINT workspaces_run_config_shape_check CHECK (
        jsonb_typeof(run_config) = 'object'
        AND jsonb_typeof(run_config -> 'ports') = 'array'
        AND (run_config -> 'devCommand') IS NOT NULL      -- present, may be JSON null
        AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(run_config -> 'ports') p
             WHERE jsonb_typeof(p -> 'port') <> 'number'
                OR jsonb_typeof(p ->> 'name') IS NULL
                OR COALESCE(p ->> 'visibility', '') NOT IN ('private','team','public'))),

    CONSTRAINT workspaces_user_id_fkey  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT workspaces_team_id_fkey  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE SET NULL,
    CONSTRAINT workspaces_notes_updated_by_fkey FOREIGN KEY (notes_updated_by) REFERENCES users(id) ON DELETE SET NULL
);
```

Notes on the new columns, each of which is answering a question the current row
cannot:

* **`kind`** — the 50 existing rows are all `'generated'` (every one came out of
  the pipeline). `'imported'` is what a `partial_gen_sessions` row with a
  `source_repo_full_name` produces today; `'template'` and `'blank'` are what
  `POST /dev/workspaces` and the T100 `stageStarterTemplate` path produce. The
  CHECK exists because `kind` will be branched on, and a typo'd fifth value that
  silently falls through every branch is the failure this constraint prevents.

* **`source_repo` / `source_branch`** — `partial_gen_sessions` already carries
  `source_repo_full_name` and `source_branch`, but on the *session*, which is
  deleted-shaped and per-import. A workspace imported from a repo keeps that
  provenance for its whole life. Backfilled from the most recent
  `partial_gen_sessions` row per project (0 rows today).

* **`template`** — free text, deliberately not a CHECK. `stageStarterTemplate`
  resolves the template name from motion level and database need at run time;
  pinning the vocabulary in the database would mean a new starter template
  requires a migration.

* **`root_path`** — `RunContext.workspace.outputDir` is `'/app'`, or
  `/app/website` and `/app/mobile-app` on a dual run
  (`run/run-context.ts:126-128`). The scalar here is the workspace root, not the
  per-lane output dir; the lane split stays in `RunWorkspace.outputDirFor`
  because it is decided per run, not per workspace. The CHECK rejects a relative
  path and a `..` traversal at the storage boundary, matching the rule
  `internal/fs.CleanPath` enforces at the hub boundary.

* **`run_config`** — the dev command and the declared ports. The shape:

  ```json
  { "devCommand": "pnpm dev",
    "ports": [ { "name": "web",     "port": 3000, "visibility": "public"  },
               { "name": "backend", "port": 5000, "visibility": "private" } ] }
  ```

  `port` is the **container-internal** port, which per ADR-0001 is the only kind
  that exists — nothing is published to the host. `visibility` is a CHECK'd
  three-value union because it is an authorization input: a `public` port is
  reachable through the preview proxy without a Bearer token, and a typo that
  reads as "not private" is a data leak. The whole-object CHECK is written as an
  `EXISTS` over `jsonb_array_elements` rather than trusted to the application,
  for the same reason `workspace_sessions.connection_id` is UNIQUE: the database
  is the last place a malformed value can be stopped.

  Default `'{"devCommand": null, "ports": []}'` rather than `'{}'` so every
  reader can address `run_config -> 'ports'` without a `COALESCE`, and so the
  shape CHECK is satisfiable by the default itself.

* **`last_opened_at`** — distinct from `last_activity_at`, and the distinction is
  the point. `last_activity_at` is written by the pipeline
  (`incrementRefinementCount`, `updateOnTermination`) and answers "when did this
  workspace last *do* something". `last_opened_at` answers "when did a human last
  look at it", which is what an IDE's recent-workspaces list sorts by and what a
  dehydration reaper should *not* count as activity. Backfilled to
  `last_activity_at`; NULL is legal and means "never opened since the column
  existed".

* **`team_id`** — already present since `0003_teams.sql`. T096 lists it; there is
  nothing to do.

### 1.2 `threads` (new)

```sql
CREATE TABLE public.threads (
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
        REFERENCES workspaces(id) ON DELETE CASCADE,
    CONSTRAINT threads_created_by_fkey FOREIGN KEY (created_by)
        REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX threads_workspace_active_idx
    ON threads (workspace_id, last_message_at DESC NULLS LAST) WHERE NOT archived;
CREATE INDEX threads_workspace_id_idx ON threads (workspace_id);

CREATE TRIGGER trg_threads_updated_at BEFORE UPDATE ON threads
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
```

**`agent_sessions` and `agent_session_meta` are additions to T096's column list,
and they are not optional.** `projects.astra_sessions` is *not* a scalar pointer
— `project.repository.ts:169-186` shows it is a **per-platform map**,
`{"web": "<sid>", "mobile": "<sid>"}`, written concurrently by the two engines
of a dual run, with `astra_session_id` as the primary engine's copy of the same
value. Moving only `astra_session_id` onto `threads` would drop the mobile half
of every dual workspace, and the failure would surface as a resume regenerating
the wrong lane — the exact bug `opts.primary` exists to prevent. All three
columns move together or none do.

`created_by` is `ON DELETE SET NULL`, not CASCADE: deleting a user must not
delete a team's conversation, only the attribution on it — the rule
`0006_workspace_notes.sql` states for `notes_updated_by`.

`last_message_at` is nullable and separate from `updated_at`: a thread that is
renamed or archived has its `updated_at` moved by the trigger, and sorting the
thread list by that would float an archived thread to the top of the sidebar.

### 1.3 `thread_messages` (renamed from `project_messages`)

```sql
CREATE TABLE public.thread_messages (
    id             uuid        NOT NULL DEFAULT gen_random_uuid(),
    thread_id      uuid        NOT NULL,               -- NEW
    workspace_id   uuid        NOT NULL,               -- was project_id
    run_id         uuid,                               -- was generation_id
    role           text        NOT NULL,
    content        text        NOT NULL,
    stream_events  jsonb       NOT NULL DEFAULT '[]'::jsonb,
    attachments    jsonb,
    created_at     timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT thread_messages_pkey PRIMARY KEY (id),
    CONSTRAINT thread_messages_role_check CHECK (role = ANY (ARRAY['user','assistant','system'])),
    CONSTRAINT thread_messages_thread_id_fkey FOREIGN KEY (thread_id)
        REFERENCES threads(id) ON DELETE CASCADE,
    CONSTRAINT thread_messages_workspace_id_fkey FOREIGN KEY (workspace_id)
        REFERENCES workspaces(id) ON DELETE CASCADE,
    CONSTRAINT thread_messages_run_id_fkey FOREIGN KEY (run_id)
        REFERENCES runs(id) ON DELETE SET NULL
);

CREATE INDEX thread_messages_thread_order_idx    ON thread_messages (thread_id, created_at);
CREATE INDEX idx_thread_messages_workspace_order ON thread_messages (workspace_id, created_at);
CREATE INDEX idx_thread_messages_run             ON thread_messages (run_id) WHERE run_id IS NOT NULL;
```

`workspace_id` is **kept, denormalised**, even though it is derivable through
`thread_id`. Two reasons: `idx_messages_project_order (project_id, created_at)`
is the hot read on this table today and a join to reach it would be a
regression; and keeping it means the compatibility view of §2.6 can be a
straight column alias rather than a join.

`run_id` is `ON DELETE SET NULL` rather than CASCADE: deleting a run must not
delete the user's message that started it.

### 1.4 `runs` (new)

```sql
CREATE TABLE public.runs (
    id                 uuid        NOT NULL DEFAULT gen_random_uuid(),
    thread_id          uuid        NOT NULL,
    workspace_id       uuid        NOT NULL,
    status             text        NOT NULL DEFAULT 'queued',
    termination_reason text,
    intent             jsonb       NOT NULL DEFAULT '{}'::jsonb,
    cost_usd           numeric(14,6) NOT NULL DEFAULT 0,
    credits_charged    integer     NOT NULL DEFAULT 0,
    tokens             jsonb       NOT NULL DEFAULT '{}'::jsonb,
    started_at         timestamptz NOT NULL DEFAULT now(),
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
    CONSTRAINT runs_terminal_has_finished_at CHECK (
        (status IN ('queued','running')) = (finished_at IS NULL)),
    CONSTRAINT runs_thread_id_fkey FOREIGN KEY (thread_id)
        REFERENCES threads(id) ON DELETE CASCADE,
    CONSTRAINT runs_workspace_id_fkey FOREIGN KEY (workspace_id)
        REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE INDEX runs_thread_started_idx    ON runs (thread_id, started_at DESC);
CREATE INDEX runs_workspace_started_idx ON runs (workspace_id, started_at DESC);
CREATE INDEX runs_inflight_idx          ON runs (started_at) WHERE status IN ('queued','running');
```

**`termination_reason` reuses `projects_termination_reason_check` verbatim** —
all eight values, including `completed_no_preview`, `client_disconnect` and
`workspace_not_bootable_generation_failed`. They were read off the live
constraint, not reconstructed. `updateOnTermination` and
`clearUnbootableTermination` can therefore write the same strings to `runs` that
they write to `projects` today, with no mapping table anywhere.

**`status` does NOT reuse the project vocabulary.** `generating`/`ready` are
workspace words describing a workspace's readiness to be opened; a run is
`queued|running|succeeded|succeeded_with_warnings|failed|cancelled`. The
translation lives in exactly one place — the compatibility view's CASE (§2.6) —
and §2.6 shows why that placement makes a missed writer a loud error rather than
a silent one.

`runs_terminal_has_finished_at` is written as an equality between two booleans
rather than two implications, because that is the form that also forbids the
*other* half: a `running` row with a `finished_at`, which is what a crashed
finaliser leaves behind and what makes a duration metric quietly wrong.

`intent` carries `RunIntent` (`run-context.ts:105-112`: platform, lanes,
motionLevel, interactive3d, scrollFilmRequested) as JSONB rather than seven
columns, because it is read as a whole by the thing that replays a run and never
filtered on.

`tokens` carries `RunTokenTotals` (`sandbox/run-cost.ts`) as JSONB **with the
categories separate** — input, output, reasoning, cached, cache-creation. The
module's own header is explicit that flattening them produces "a number that is
simultaneously too large to be the billable input and too small to be the
context processed", and a single `tokens integer` column would re-introduce
exactly that. `billableTokens` is derived on read, not stored.

`cost_usd numeric(14,6)` matches `llm_call_events.cost_usd` exactly, so a run's
recorded cost and the sum of its call rows are comparable without a cast.
`credits_charged integer` matches `usage_events.credits_charged`.

### 1.5 The `run_id` renames

| Table | Column | Type | FK to `runs`? |
| --- | --- | --- | --- |
| `llm_call_events` | `generation_id` → `run_id` | `text NOT NULL` | **No** |
| `usage_events` | `generation_id` → `run_id` | `uuid` | **No** |
| `generation_events` | `generation_id` → `run_id` | `uuid` | **No** |
| `generation_attachments` | `generation_id` → `run_id` | `text` | No |
| `partial_gen_sessions` | `generation_id` → `run_id` | `text` | No |
| `project_messages` → `thread_messages` | `generation_id` → `run_id` | `uuid` | **Yes** |
| `ledger_transactions` | `reference_id` **unchanged** | `uuid` | No |

**No foreign keys from the event and usage tables, deliberately.** Three
independent reasons, each sufficient on its own:

1. `llm_call_events.generation_id` is `text NOT NULL` and **11 of its 12 live
   distinct values are not UUIDs** — they are `assist:{requestId}`. An FK would
   require a type change that the data forbids.
2. `usage_events` has 3 rows whose `project_id` is NULL and whose
   `generation_id` corresponds to no project. They cannot be attributed to a
   workspace, so no `runs` row can be created for them.
3. These are **append-only telemetry and billing** tables. An FK would let a
   `runs` delete cascade into, or be blocked by, the billing ledger. The ledger
   must outlive the thing it bills for.

`ledger_transactions.reference_id` is **polymorphic** — the same column also
holds `topup_purchase` and `app` references (`billing.service.ts:2849, 2877,
2943`). Renaming it would be wrong. What changes is the *value* of
`reference_type`: `'generation'` → `'run'`, one writer
(`wallet.service.ts:327`), 3 rows.

### 1.6 What moves off `workspaces`, and what stays

| Column | Destination | Moved by this migration? |
| --- | --- | --- |
| `status` | `runs.status` | **Copied, not moved.** Stays on `workspaces` as the latest-run cache. |
| `termination_reason` | `runs.termination_reason` | **Copied, not moved.** |
| `astra_session_id` | `threads.agent_session_id` | **Copied, not moved.** |
| `astra_sessions` | `threads.agent_sessions` | **Copied, not moved.** |
| `astra_session_meta` | `threads.agent_session_meta` | **Copied, not moved.** |
| `refinement_count` | `count(*) FROM runs` | **Kept.** Derivable, but 8 call sites read it. |
| `user_id`, `team_id`, `title`, `summary`, `is_starred`, `artifact_url`, `engine`, `platform`, `notes*`, `last_activity_at`, `created_at`, `updated_at` | — | Stay. These are workspace properties. |

**Why copy rather than move, when T096 says "generation state moves off the
workspace row".** Because a compatibility view can rename a column but cannot
relocate one, and that limit was measured rather than assumed:

```
-- a view whose `status` is a CASE over a column in another shape:
 column_name | is_updatable
-------------+--------------
 id          | YES
 title       | YES
 status      | NO

UPDATE p2 SET status = 'failed';
ERROR:  cannot update column "status" of view "p2"
DETAIL:  View columns that are not columns of their base relation are not updatable.
```

`updateOnTermination` does `UPDATE projects SET status = $1, termination_reason
= $2`. If `status` genuinely leaves the row in 0007, that statement fails the
moment the migration lands — in the API, in the janitor job, and in the 87 test
occurrences that assert on it. Dropping the columns is a **separate, later**
migration, taken once every writer has been repointed at `runs`. This migration
makes `runs` the source of truth and leaves the workspace columns as a
maintained cache; migration 0008 drops them.

The honest cost of that choice is one milestone of dual-write. The honest cost
of the alternative is that step 1 of §4 cannot be green.

---

## 2. Draft migration `0007_workspaces_threads_runs.sql`

`scripts/migrate.ts` applies each file in **its own transaction** and records it
in `schema_migrations` on commit. There is **no down-migration support in the
runner** — `migrate.ts` has no `--down` and no `*_down.sql` convention — so §2.7
is a documented manual script, not a file the runner will ever execute. Say so
in the file header; a reader who assumes otherwise will reach for a rollback
that does not exist.

The file follows the house convention set by 0003–0006 and is **idempotent
throughout**, so a half-applied manual `psql` session can be replayed.

### 2.1 The one guard that is easy to get wrong

`ALTER TABLE ... RENAME TO` is not idempotent, so it needs a guard. The obvious
guard is wrong:

```sql
-- WRONG. After this migration, a VIEW named `projects` exists (§2.6), so this
-- fires on the second run and tries to rename the view.
IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'projects') THEN ...
```

The guard must be on **`relkind = 'r'`** — an ordinary table — so it sees the
table on the first run and the view on the second and does nothing:

```sql
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = 'projects' AND c.relkind = 'r') THEN
        ALTER TABLE public.projects RENAME TO workspaces;
    END IF;
END $$;
```

### 2.2 Names do not follow the table

Measured on a scratch temp table: after `ALTER TABLE p_t RENAME TO w_t`, the
foreign keys **do** follow (`c_t_project_id_fkey` now references `w_t`), but
every index and constraint keeps its old name — `p_t_pkey`, `idx_p_t_status`,
`p_t_status_check` all still carry the dead prefix. A rename that stops at the
table leaves a schema whose `\d+` reads as half-migrated forever. Every name
below is from the live `pg_indexes` / `pg_constraint`.

```sql
-- ─────────────────────────────────────────────────────────────────────────────
-- 0007_workspaces_threads_runs.sql — the IDE data model (T096)
--
-- Idempotent throughout, matching 0003–0006. There is NO down migration:
-- scripts/migrate.ts applies forward only. The rollback in
-- docs/specs/workspaces-threads-runs.md §2.7 is a manual script.
-- ─────────────────────────────────────────────────────────────────────────────

-- ── 1. projects → workspaces ────────────────────────────────────────────────
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname='public' AND c.relname='projects' AND c.relkind='r') THEN
        ALTER TABLE public.projects RENAME TO workspaces;
    END IF;
END $$;

-- Indexes. `projects_pkey` is both an index and a constraint; renaming the
-- index renames the constraint with it, so it is NOT repeated below.
ALTER INDEX IF EXISTS public.projects_pkey             RENAME TO workspaces_pkey;
ALTER INDEX IF EXISTS public.idx_projects_inflight     RENAME TO idx_workspaces_inflight;
ALTER INDEX IF EXISTS public.idx_projects_user_activity RENAME TO idx_workspaces_user_activity;
ALTER INDEX IF EXISTS public.idx_projects_user_starred RENAME TO idx_workspaces_user_starred;
ALTER INDEX IF EXISTS public.projects_team_id_idx      RENAME TO workspaces_team_id_idx;

-- Constraints. ALTER TABLE ... RENAME CONSTRAINT has no IF EXISTS, so each is
-- wrapped; `undefined_object` is the already-renamed case.
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('projects_engine_check',            'workspaces_engine_check'),
        ('projects_platform_check',          'workspaces_platform_check'),
        ('projects_status_check',            'workspaces_status_check'),
        ('projects_termination_reason_check','workspaces_termination_reason_check'),
        ('projects_user_id_fkey',            'workspaces_user_id_fkey'),
        ('projects_team_id_fkey',            'workspaces_team_id_fkey'),
        ('projects_notes_updated_by_fkey',   'workspaces_notes_updated_by_fkey')
    ) AS t(old, new) LOOP
        BEGIN
            EXECUTE format('ALTER TABLE public.workspaces RENAME CONSTRAINT %I TO %I', r.old, r.new);
        EXCEPTION WHEN undefined_object THEN NULL;
        END;
    END LOOP;
END $$;

-- Trigger. RENAME is available; the guard is the trigger's existence.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_projects_updated_at'
                 AND tgrelid='public.workspaces'::regclass) THEN
        ALTER TRIGGER trg_projects_updated_at ON public.workspaces
            RENAME TO trg_workspaces_updated_at;
    END IF;
END $$;

-- Sequences: none. `projects.id` is a uuid. `generation_events_id_seq` and
-- `llm_call_events_id_seq` are the only sequences in the schema and neither is
-- touched by this migration.
```

### 2.3 `project_id` → `workspace_id`, on every referencing table

Eight tables carry `project_id`. **`project_containers` is the ninth and is
deliberately excluded** — the table keeps its name (the
`project_containers` → `workspace_containers` rename was rejected in an earlier
task precisely because the column is `project_id`, and T096 does not ask for it),
so `fk_container_project` and `idx_project_containers_*` also keep theirs. Its FK
now points at `workspaces(id)` automatically, which is the whole change to it.

```sql
-- ── 2. project_id → workspace_id ────────────────────────────────────────────
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT unnest(ARRAY['apk_builds','generation_attachments','generation_events',
                                 'github_repositories','llm_call_events',
                                 'partial_gen_sessions','project_messages','usage_events']) AS t
    LOOP
        IF EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema='public' AND table_name=r.t AND column_name='project_id') THEN
            EXECUTE format('ALTER TABLE public.%I RENAME COLUMN project_id TO workspace_id', r.t);
        END IF;
    END LOOP;
END $$;

ALTER TABLE public.apk_builds            RENAME CONSTRAINT apk_builds_project_id_fkey            TO apk_builds_workspace_id_fkey;
ALTER TABLE public.generation_attachments RENAME CONSTRAINT generation_attachments_project_id_fkey TO generation_attachments_workspace_id_fkey;
ALTER TABLE public.generation_events     RENAME CONSTRAINT generation_events_project_id_fkey     TO generation_events_workspace_id_fkey;
ALTER TABLE public.partial_gen_sessions  RENAME CONSTRAINT partial_gen_sessions_project_id_fkey  TO partial_gen_sessions_workspace_id_fkey;
-- (each wrapped in the same undefined_object guard as §2.2; elided here for length)

ALTER INDEX IF EXISTS public.idx_apk_builds_project_recent        RENAME TO idx_apk_builds_workspace_recent;
ALTER INDEX IF EXISTS public.idx_one_active_apk_build_per_project RENAME TO idx_one_active_apk_build_per_workspace;
ALTER INDEX IF EXISTS public.idx_generation_events_project_seq    RENAME TO idx_generation_events_workspace_seq;
ALTER INDEX IF EXISTS public.idx_github_repositories_project_id   RENAME TO idx_github_repositories_workspace_id;
ALTER INDEX IF EXISTS public.idx_llm_call_events_project_created  RENAME TO idx_llm_call_events_workspace_created;
ALTER INDEX IF EXISTS public.idx_partial_gen_sessions_project_id  RENAME TO idx_partial_gen_sessions_workspace_id;
ALTER INDEX IF EXISTS public.idx_usage_events_project_created     RENAME TO idx_usage_events_workspace_created;
```

Index **predicates** follow the column rename automatically — the partial
predicate on `idx_llm_call_events_project_created`
(`WHERE project_id IS NOT NULL`) is stored parsed, by attribute number, not as
text. Only the names need touching.

### 2.4 `generation_id` → `run_id`

```sql
-- ── 3. generation_id → run_id ───────────────────────────────────────────────
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT unnest(ARRAY['generation_attachments','generation_events','llm_call_events',
                                 'partial_gen_sessions','project_messages','usage_events']) AS t
    LOOP
        IF EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema='public' AND table_name=r.t AND column_name='generation_id') THEN
            EXECUTE format('ALTER TABLE public.%I RENAME COLUMN generation_id TO run_id', r.t);
        END IF;
    END LOOP;
END $$;

-- idx_generation_attachments_orphan_gc keeps its name: it is named for what it
-- does (orphan GC), not for the column, and its predicate follows the rename.
ALTER INDEX IF EXISTS public.idx_generation_events_generation  RENAME TO idx_generation_events_run;
ALTER INDEX IF EXISTS public.idx_llm_call_events_generation    RENAME TO idx_llm_call_events_run;
ALTER INDEX IF EXISTS public.idx_llm_call_events_provider_gen  RENAME TO idx_llm_call_events_provider_run;
ALTER INDEX IF EXISTS public.idx_llm_call_events_stage         RENAME TO idx_llm_call_events_run_stage;
ALTER INDEX IF EXISTS public.idx_usage_events_generation       RENAME TO idx_usage_events_run;
ALTER INDEX IF EXISTS public.uq_llm_call_events_gen_idx        RENAME TO uq_llm_call_events_run_idx;

-- The polymorphic reference VALUE, not the column.
UPDATE public.ledger_transactions SET reference_type = 'run' WHERE reference_type = 'generation';
```

### 2.5 `project_messages` → `thread_messages`, `threads`, `runs`

```sql
-- ── 4. project_messages → thread_messages ───────────────────────────────────
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                WHERE n.nspname='public' AND c.relname='project_messages' AND c.relkind='r') THEN
        ALTER TABLE public.project_messages RENAME TO thread_messages;
    END IF;
END $$;

ALTER INDEX IF EXISTS public.project_messages_pkey  RENAME TO thread_messages_pkey;
ALTER INDEX IF EXISTS public.idx_messages_project_order RENAME TO idx_thread_messages_workspace_order;
ALTER INDEX IF EXISTS public.idx_messages_generation    RENAME TO idx_thread_messages_run;
-- constraints: project_messages_role_check → thread_messages_role_check,
--              project_messages_project_id_fkey → thread_messages_workspace_id_fkey

-- ── 5. threads, runs ────────────────────────────────────────────────────────
-- (DDL exactly as §1.2 and §1.4, each wrapped in CREATE TABLE IF NOT EXISTS,
--  each index CREATE INDEX IF NOT EXISTS.)
-- ORDER MATTERS: `threads` before `runs` (FK), `runs` before the
-- thread_messages.run_id FK is added.

-- ── 6. new workspace columns ────────────────────────────────────────────────
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'generated';
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS source_repo text;
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS source_branch text;
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS template text;
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS root_path text NOT NULL DEFAULT '/app';
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS run_config jsonb NOT NULL
    DEFAULT '{"devCommand": null, "ports": []}'::jsonb;
ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS last_opened_at timestamptz;
-- CHECKs added after the columns, each guarded by duplicate_object.
```

### 2.5.1 Backfill

**One `threads` row per existing workspace.** 50 rows.

```sql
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
```

`title = workspace title` per T096. `created_by = workspaces.user_id` — the
owner, which is the only user who could have started the conversation under the
pre-0003 model. The `NOT EXISTS` guard is what makes the insert replayable.

**One `runs` row per existing generation.** The source of truth has to be
decided from the data, and the data decides it:

| Candidate source | Distinct ids | Usable? |
| --- | --- | --- |
| `generation_events` | 1 | **Yes** — both `workspace_id` and `run_id` are non-null and uuid |
| `thread_messages` | 1 (same id) | Yes — subset of the above |
| `llm_call_events` | 12 | **Partially** — 11 are `assist:*`, not runs |
| `usage_events` | 3 | **No** — `workspace_id` is NULL on all three |

There is no `generations` table; there never was. `generation_events` is the
event store and the only place a generation id is reliably paired with a
workspace id in a uuid column. It is the source of truth, **unioned with**
`thread_messages` (which can carry a run id for a turn whose events were
evicted) and with the UUID-shaped subset of `llm_call_events`:

```sql
WITH candidates AS (
    SELECT DISTINCT workspace_id, run_id FROM public.generation_events WHERE run_id IS NOT NULL
    UNION
    SELECT DISTINCT workspace_id, run_id FROM public.thread_messages     WHERE run_id IS NOT NULL
    UNION
    SELECT DISTINCT workspace_id::uuid, run_id::uuid FROM public.llm_call_events
     WHERE run_id       ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND workspace_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
)
INSERT INTO public.runs (id, thread_id, workspace_id, status, termination_reason,
                         cost_usd, started_at, finished_at)
SELECT c.run_id, t.id, c.workspace_id,
       CASE w.status WHEN 'generating'          THEN 'running'
                     WHEN 'ready'               THEN 'succeeded'
                     WHEN 'ready_with_warnings' THEN 'succeeded_with_warnings'
                     WHEN 'failed'              THEN 'failed' END,
       w.termination_reason,
       COALESCE((SELECT sum(l.cost_usd) FROM public.llm_call_events l
                  WHERE l.run_id = c.run_id::text), 0),
       COALESCE((SELECT min(e.created_at) FROM public.generation_events e WHERE e.run_id = c.run_id), w.created_at),
       CASE WHEN w.status = 'generating' THEN NULL
            ELSE (SELECT max(e.created_at) FROM public.generation_events e WHERE e.run_id = c.run_id) END
  FROM candidates c
  JOIN public.workspaces w ON w.id = c.workspace_id
  JOIN public.threads    t ON t.workspace_id = c.workspace_id
 WHERE NOT EXISTS (SELECT 1 FROM public.runs r WHERE r.id = c.run_id);
```

`runs.id` is **taken from the existing generation id**, not minted fresh. That is
the single most important line in the backfill: it means every `run_id` value
already sitting in `llm_call_events`, `usage_events`, `generation_events` and
`ledger_transactions.reference_id` continues to point at the right row, with no
mapping table and no rewrite of the telemetry.

`finished_at` is derived and could be NULL when a terminal status has no events;
the `runs_terminal_has_finished_at` CHECK would then reject the row, so the
`COALESCE(..., w.updated_at)` fallback belongs in the real file. On this database
it does not fire (the one run has 976 events), but it must be there before this
runs against anything else.

Then `thread_messages.thread_id`:

```sql
UPDATE public.thread_messages m
   SET thread_id = t.id
  FROM public.threads t
 WHERE t.workspace_id = m.workspace_id AND m.thread_id IS NULL;

-- Only after the backfill. Adding it NOT NULL up front would fail on the 3
-- existing rows.
ALTER TABLE public.thread_messages ALTER COLUMN thread_id SET NOT NULL;
```

`workspaces.last_opened_at`:

```sql
UPDATE public.workspaces SET last_opened_at = last_activity_at WHERE last_opened_at IS NULL;
```

`workspaces.source_repo` / `source_branch` from the most recent import session
(0 rows today, but the statement is what makes 0007 correct on a database that
has them):

```sql
UPDATE public.workspaces w
   SET source_repo = s.source_repo_full_name, source_branch = s.source_branch,
       kind = 'imported'
  FROM (SELECT DISTINCT ON (workspace_id) workspace_id, source_repo_full_name, source_branch
          FROM public.partial_gen_sessions
         WHERE source_repo_full_name IS NOT NULL
         ORDER BY workspace_id, created_at DESC) s
 WHERE s.workspace_id = w.id AND w.source_repo IS NULL;
```

### 2.6 The compatibility layer

```sql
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
```

**`project_containers` needs no view.** The table is not renamed and its column
is not renamed, so the hub's
`SELECT status FROM project_containers WHERE project_id = $1`
(`store.go:185`) and every one of the API's 25 references in
`container.service.ts` keep working untouched. This is the one place where the
earlier rejected rename turns out to have bought something.

#### Does the hub's SQL work through the views?

Measured, not assumed. A view over one table with simple column references is
auto-updatable, and base-table defaults apply to inserts through it:

```
 is_updatable | is_insertable_into | is_trigger_updatable
--------------+--------------------+----------------------
 YES          | YES                | NO

INSERT INTO projects_v (user_id, title) VALUES (…) RETURNING id, status, notes_version, created_at;
       id (gen_random_uuid) | ready | 0 | 2026-08-28 23:36:21+00     ← all three base defaults applied
UPDATE 1   DELETE 1
```

Statement by statement:

| Statement | File | Through a view? |
| --- | --- | --- |
| `SELECT 1 FROM projects p WHERE p.id=$1 AND p.user_id=$2` | `hub/internal/store/pg/store.go:82` | **Yes** |
| `SELECT 1 FROM projects p …` team-membership variant (`projects.team_id` → `team_members`) | `store.go:84` | **Yes** |
| `SELECT … FROM projects p LEFT JOIN users u ON u.id = p.notes_updated_by` | `hub/internal/store/pg/notepad.go:49` | **Yes** — a join *against* a view is unrestricted |
| `UPDATE projects SET notes=…, notes_version=…, notes_updated_by=…` | `notepad.go:85` | **Yes** — all three are simple columns of `workspaces` |
| `SELECT status FROM project_containers WHERE project_id=$1` | `store.go:185` | **N/A** — table unchanged |
| `workspace_sessions.workspace_id` FK → `projects(id)` | `0004` | **N/A** — the FK followed the rename; the column was already named right |
| `file_locks.workspace_id` FK → `projects(id)` | `0005` | **N/A** — same |

So **all four of the hub's `projects` statements work through the view, and the
hub needs no rewrite to survive the migration.** That is what makes the deploy
ordering in §4 safe: the hub is shipped as a built image (`vessel-hub:dev`,
`infra/compose/docker-compose.yml:235-236`), so it cannot be updated in the same
instant as the migration, and the view is what covers the gap.

**Recommendation: create both views, and rewrite the hub's SQL anyway, in step
2.** The view is a deploy-skew shim with a scheduled death, not a permanent
translation layer. Four statements in two Go files is a smaller change than the
one this document is designing, and leaving them on the view means the view can
never be dropped without re-doing the work later under worse conditions.

#### What the views deliberately do NOT cover

Four things, and each one fails **loudly**, which is the argument for this
design rather than against it:

1. **`TRUNCATE`.** Measured: `TRUNCATE TABLE projects_v` →
   `ERROR: "projects_v" is not a table`. `apps/api/src/test-helpers/db.ts:62-65`
   does `TRUNCATE TABLE project_messages, project_containers, projects, …
   CASCADE`. **This file must be updated in step 1; it cannot ride the view.**
   Every DB-backed test fails on the first statement otherwise, which is the
   fastest possible way to find out.
2. **Foreign keys.** Measured: `REFERENCES b_v(id)` →
   `ERROR: referenced relation "b_v" is not a table`. No new table may reference
   `projects`. All three new FKs target `workspaces` directly.
3. **The new columns.** `kind`, `run_config`, `root_path`, `last_opened_at` are
   not in the view. Anything that wants them must use `workspaces`. Good: it
   means no new code can be written against the old name.
4. **Anything that moves to `runs`/`threads`.** Not applicable in 0007 because
   §1.6 keeps those columns on `workspaces` — but it is exactly why §1.6 keeps
   them. If they moved, `UPDATE projects SET status=…` would fail with
   `cannot update column "status" of view "projects"`.

The views carry a `DROP VIEW` deadline in a comment naming the milestone.

### 2.7 The DOWN migration

`scripts/migrate.ts` is forward-only. This is a **manual rollback script** to be
pasted into `psql`, and it is lossy in one direction that must be stated:
dropping `threads` and `runs` discards any run recorded after 0007 was applied,
because there is nowhere on the old schema to put a second run.

```sql
BEGIN;
DROP VIEW IF EXISTS public.project_messages;
DROP VIEW IF EXISTS public.projects;

-- Push the latest run's state back onto the workspace row before the tables go.
-- A no-op if nothing wrote to `runs` after 0007, which is the expected case.
UPDATE public.workspaces w SET status = CASE r.status
        WHEN 'running' THEN 'generating' WHEN 'queued' THEN 'generating'
        WHEN 'succeeded' THEN 'ready'    WHEN 'succeeded_with_warnings' THEN 'ready_with_warnings'
        ELSE 'failed' END,
       termination_reason = r.termination_reason
  FROM (SELECT DISTINCT ON (workspace_id) workspace_id, status, termination_reason
          FROM public.runs ORDER BY workspace_id, started_at DESC) r
 WHERE r.workspace_id = w.id;

ALTER TABLE public.thread_messages DROP CONSTRAINT IF EXISTS thread_messages_run_id_fkey;
ALTER TABLE public.thread_messages DROP CONSTRAINT IF EXISTS thread_messages_thread_id_fkey;
ALTER TABLE public.thread_messages DROP COLUMN IF EXISTS thread_id;
DROP TABLE IF EXISTS public.runs;
DROP TABLE IF EXISTS public.threads;

ALTER TABLE public.workspaces DROP COLUMN IF EXISTS kind, DROP COLUMN IF EXISTS source_repo,
    DROP COLUMN IF EXISTS source_branch, DROP COLUMN IF EXISTS template,
    DROP COLUMN IF EXISTS root_path, DROP COLUMN IF EXISTS run_config,
    DROP COLUMN IF EXISTS last_opened_at;

UPDATE public.ledger_transactions SET reference_type = 'generation' WHERE reference_type = 'run';
-- reverse §2.4, §2.3, §2.2 renames in that order, then:
ALTER TABLE public.thread_messages RENAME TO project_messages;
ALTER TABLE public.workspaces      RENAME TO projects;
DELETE FROM public.schema_migrations WHERE version = '0007_workspaces_threads_runs.sql';
COMMIT;
```

The `DELETE FROM schema_migrations` is the line people forget; without it
`pnpm migrate` reports the file as applied and the schema silently stays down.

---

## 3. Rename map

Counts are `grep -rn -o <token>` over `apps packages migrations scripts`,
`--include=*.{ts,tsx,go,sql}`, excluding `node_modules`, `dist`, `.next`.

| Token | Occurrences | Files |
| --- | --- | --- |
| `projectId` | **2,484** | 209 |
| `generationId` | **882** | 101 |
| `project_id` | **364** | 74 |
| `generation_id` | **201** | 42 |
| `project_containers` | 117 | 46 |
| `/projects` (path literal) | **123** | 51 |
| `project_messages` | 36 | 14 |
| bare `projects` in SQL (`FROM`/`JOIN`/`INTO`/`UPDATE`) | 43 lines | 18 |
| `workspaceId` (already correct) | 320 | 65 |

Total lines containing any of these: **3,562 across 272 files.**

### (a) DB/SQL identifiers — MUST change

These are the only ones the migration forces. **~644 occurrences.**

| File | `project_id` | `generation_id` | bare `projects` | Notes |
| --- | --- | --- | --- | --- |
| `apps/api/src/services/project/project.repository.ts` | 6 | 2 | **21** | The single densest SQL file. 4 `project_messages`, 4 `project_containers`. |
| `apps/api/src/services/usage/llm-usage.repository.ts` | 19 | **27** | 0 | The `run_id` epicentre. |
| `apps/api/src/services/generation/routes/generation.routes.ts` | 19 | 7 | 0 | |
| `apps/api/src/services/generation/partial-gen.service.ts` | 18 | 1 | 0 | |
| `apps/api/src/services/generation/routes/partial-gen.routes.ts` | 17 | 13 | 0 | |
| `apps/api/src/services/sandbox/container.service.ts` | **31** | 0 | 0 | All 31 are `project_containers` SQL — **no change** (§2.3). |
| `apps/api/src/services/generation/types/generation.dto.ts` | 13 | 0 | 0 | |
| `apps/api/src/services/generation/utils/generation-event-store.ts` | 7 | **14** | 0 | Also `latestGenerationId`, `recordsForReplay`, `generations()`. |
| `apps/api/src/services/billing/billing.repository.ts` | 5 | 4 | 0 | |
| `apps/api/src/services/billing/billing.service.ts` | 5 | 4 | 0 | |
| `apps/api/src/services/sandbox/resume.service.ts` | 5 | 0 | 0 | `project_containers` — no change |
| `apps/api/src/services/github/github.repository.ts` | 6 | 0 | 0 | |
| `apps/api/src/services/usage/side-call-recorder.ts` | 2 | 6 | 0 | |
| `apps/api/src/services/usage/llm-usage.service.ts` | 0 | 6 | 0 | |
| `apps/api/src/services/generation/attachment.repository.ts` | 2 | 4 | 0 | |
| `apps/api/src/services/usage/routes/usage.routes.ts` | 0 | 3 | 0 | |
| `apps/api/src/services/workspace/workspace.repository.ts` | 0 | 0 | 1 | |
| `apps/api/src/services/team/membership.ts` + `team.repository.ts` | 0 | 0 | 2 | `workspaceAccessPredicate` — the shared access rule |
| `apps/api/src/services/figma/figma.repository.ts` | 0 | 0 | 1 | |
| `apps/api/src/services/dev/dev.routes.ts` | 0 | 0 | 1 | |
| `apps/api/src/services/apk/apk-build.{service,repository}.ts` | 4 | 0 | 1 | |
| `apps/api/src/services/sandbox/routes/sandbox.routes.ts` | 0 | 0 | 1 | |
| `apps/api/src/test-helpers/db.ts` | 0 | 0 | 2 | **`TRUNCATE` — cannot use the view (§2.6).** |
| `apps/hub/internal/store/pg/store.go` | 1 | 0 | **2** | Works through the view; rewrite anyway |
| `apps/hub/internal/store/pg/notepad.go` | 0 | 0 | **2** | `SELECT` + `UPDATE`, both view-safe |
| `apps/hub/internal/fs/resolve.go` | 1 | 0 | 0 | `project_containers` — no change |
| `apps/auth/internal/oauth/oauth.go` | 0 | 0 | 1 | |
| `apps/api/tests/**` + `**/*.test.ts` | ~90 | ~60 | ~7 | 109 test files touch this surface |

### (b) TypeScript / Go identifiers — SHOULD change, mechanical

**`projectId` → `workspaceId`: 2,484 occurrences in 209 files.** The ten
densest: `sandbox.routes.ts` 147, `container.service.ts` 135,
`pipeline.service.ts` 119, `generation.routes.ts` 95, `run/resume-boot.ts` 83,
`sandbox/resume.service.ts` 71, `run/refine.ts` 60,
`project.repository.test.ts` 50, `run/cancel.ts` 47,
`preview-proxy.server.ts` 46.

**31 of these must NOT change.** They are Neon's own API vocabulary:
`dbviewer.service.ts` (14), `neon-dsn.resolver.ts` (8), `neon.client.ts` (7),
`dbviewer/routes/dbviewer.routes.ts` (2) — `${NEON_API_BASE}/projects/${this.projectId}/branches`
is a third-party URL. A blind sed breaks the database viewer.

**`generationId` → `runId`: 882 occurrences in 101 files.** The `run/` modules
that T100 just produced are where it now lives: `cancel.ts` 43 lines,
`finalize.ts` 29, `refine.ts` 26, `prepare.ts` 20, `turn.ts` 19, `gates.ts` 12,
plus `media/gates-ts-only/gates-scan/backend` at 11 each — ~212 matching lines
across 17 files. `RunContext.ids.generationId` (`run-context.ts:26`) is the
canonical declaration; renaming that one field is what makes the type checker
enumerate the rest.

**One collision.** `apps/web/src/lib/error-detective.ts:26,37` and
`components/terminal/xterm-view.test.tsx:217` already use `runId` to mean **a
pty/terminal id** (`runId: terminalId`, documented as "a pty is the closest thing
this surface has to a run"). A blanket `generationId → runId` rename in the web
app would land on top of a live, different meaning. The web app has **zero**
`generationId` occurrences, so the collision is avoidable simply by not touching
`apps/web`.

`packages/shared/src/types/branded.types.ts:13` declares
`export type ProjectId = Brand<string, 'ProjectId'>` with a `createProjectId`
factory whose error message embeds the name. There is no `GenerationId`. This is
the one type-level rename that also changes a runtime string.

### (c) HTTP paths — `/projects/*` → `/workspaces/*`, aliases for one milestone

**Three separate route modules mount on `/projects`** — `project`, `apk` and
`dbviewer` barrels, all registered at `app.ts:276, 278, 280`. A prefix move has
to move all three.

| # | Method + path | Declared |
| --- | --- | --- |
| 1 | `GET /projects` | `project/routes/project.routes.ts:120` |
| 2 | `GET /projects/:id` | `project.routes.ts:136` |
| 3 | `GET /projects/:id/status` | `project.routes.ts:152` |
| 4 | `PATCH /projects/:id` | `project.routes.ts:165` |
| 5 | `DELETE /projects/:id` | `project.routes.ts:185` |
| 6 | `POST /projects/:id/resume` | `project.routes.ts:204` |
| 7 | `POST /projects/:id/stop` | `project.routes.ts:224` |
| 8 | `POST /projects/:id/cancel` | `project.routes.ts:242` |
| 9 | `POST /projects/:id/prompt` | `project.routes.ts:291` |
| 10 | `GET /projects/:id/prompt/events` (SSE) | `project.routes.ts:639` |
| 11 | `POST /projects/:id/apk` | `apk/routes/apk-build.routes.ts:69` |
| 12 | `GET /projects/:id/apk` | `apk-build.routes.ts:79` |
| 13 | `GET /projects/:id/apk/download` | `apk-build.routes.ts:95` |
| 14 | `GET /projects/:id/apk/logs` | `apk-build.routes.ts:113` |
| 15 | `GET /projects/:id/database` | `dbviewer/routes/dbviewer.routes.ts:73` |
| 16 | `GET /projects/:id/database/tables` | `dbviewer.routes.ts:84` |
| 17 | `GET /projects/:id/database/tables/:table/rows` | `dbviewer.routes.ts:98` |
| 18 | `POST /projects/:id/database/tables/:table/rows` | `dbviewer.routes.ts:115` |
| 19 | `PATCH /projects/:id/database/tables/:table/rows` | `dbviewer.routes.ts:132` |
| 20 | `DELETE /projects/:id/database/tables/:table/rows` | `dbviewer.routes.ts:150` |
| 21 | `GET /usage/projects/:projectId` | `usage/routes/usage.routes.ts:115` |

**`/workspaces` is a collision, not a landing pad.** It already exists with
*different semantics*: `GET /workspaces` returns a **bare array** of
`WorkspaceSummary` capped at 200, and its own header says so —
"This is not a replacement for `GET /projects`… This is the flat 'what do I have
access to' question" (`workspace.routes.ts:36-39`). `GET /projects` is
paginated, filtered, and joins container state. Route #1 above **cannot** simply
become `GET /workspaces`.

Recommendation: move routes **2–20** to `/workspaces/:id/*` and register
`/projects/:id/*` as deprecated aliases for one milestone, responding with a
`Deprecation` header. Leave route **1** where it is and resolve `GET /projects`
vs `GET /workspaces` as a separate task about pagination — merging two
incompatible list shapes is not a rename. `GET /usage/projects/:projectId`
(#21) becomes `/usage/workspaces/:workspaceId` with an alias.

Also carrying `:projectId` **without** a `/projects` segment, so untouched by a
prefix move but hit by a param rename — 22 more routes: 15 in
`sandbox.routes.ts` (`/sandbox/containers/:projectId`, `/sandbox/proxy/:projectId/*`,
`/sandbox/files/:projectId/*`, `/sandbox/ws/logs/:projectId`, …), 3 in
`preview.routes.ts`, 3 in `generation.routes.ts`
(`/generate/plan/events/:projectId`, `/generate/plan/:generationId/cancel`), 2 in
`github.routes.ts` (including the literal segment `push-project`).

**The highest-risk file in this category is `apps/api/src/plugins/route-guard.ts`.**
It hard-codes route patterns as strings: `SELF_AUTH_PREFIXES` at `:81-100`
(`/internal/`, `/sandbox/containers`, `/sandbox/preview/`, `/sandbox/ws/logs/`,
`/sandbox/files/`, `/sandbox/proxy/`, `/preview/`) and `PUBLIC_ROUTES` at
`:52-55`. These match `request.routeOptions.url`. A path renamed without
updating this file **moves silently across the deny-by-default Bearer gate** —
in the safe direction (a 401) or the unsafe one. `route-guard.test.ts` has 7
`/projects` literals and is the test that pins it.

Two pre-existing defects found while inventorying, neither caused by this work
and neither in scope: `leave-dialog.tsx:60` posts to
`/projects/:id/container/stop`, which is registered nowhere (the real route is
`POST /projects/:id/stop`); and `route-guard.ts:73` allow-lists
`/store/p/:projectId/privacy` for a service that does not exist.

### (d) Redis key prefixes — keep byte-identical unless transient

There is **no key-builder module**. `apps/api/src/plugins/redis.ts` is a bare
`ioredis` client with no prefix option, so every key is composed at its call
site; there is no chokepoint to change and no way to dual-write cheaply.

**Seventeen prefixes interpolate a `projectId`:**

| Key | Built at | TTL | Safe to rename? |
| --- | --- | --- | --- |
| `container:{projectId}` | `sandbox/container.service.ts:76` | yes, container TTL | **NO** — cross-language contract |
| `backend:live:{projectId}` | `container.service.ts:85` | yes | Yes |
| `preview:target:{projectId}` | `preview/preview.registry.ts:17` | yes | Yes |
| `preview:activity:{projectId}` | `container.service.ts:881` | yes, `EX` NX gate | Yes |
| `preview:heal:{projectId}` | `preview-proxy.server.ts:106` | yes, 45 s | Yes |
| `sandbox:ready:{projectId}` | `sandbox/preview-readiness.ts:27` | yes, 3600 s | Yes |
| `sandbox:readiness:{projectId}` | `sandbox/readiness.service.ts:58` | yes, 5 s | Yes |
| `engine:cancel:{projectId}` | `run/cancel.ts:273` | yes, 2 h | Yes |
| `project:{projectId}:active_gen` | `run/prepare.ts:210` | yes, 2 h | Yes |
| `md:gen:replay:{projectId}` | `generation-replay-buffer.util.ts:31` | yes, container TTL | Yes |
| `md:gen:replay:seq:{projectId}` | `generation-replay-buffer.util.ts:35` | yes | Yes |
| `prompt:{projectId}` | `project.routes.ts:337` | yes, 30 min | Yes |
| `github:push:{projectId}` | `github.routes.ts:393` | yes, 60 s | Yes |
| `astra:question:asked:{projectId}` | `questions.store.ts:33` | yes, 7 days | Yes |
| `log:{projectId}` | read at `sandbox.routes.ts:300,512` | **none** | Moot — no writer exists |

**`container:{projectId}` is the one that must stay byte-identical.** It is
written by TypeScript (`container.service.ts:76`) and read by **Go**
(`apps/hub/internal/fs/resolve.go:157`,
`r.Redis.Get(ctx, "container:"+workspaceID)`). The hub is a separately built
image; renaming this key means the two services must deploy in the same instant
or every file read in every live workspace fails. It is also the only key whose
TTL is long enough for a rename to strand live rows.

Everything else is transient with a TTL between 5 s and 7 days, so a rename
drains itself. But there is no reason to pay for it: none of these strings
appears in a contract, a document or a UI. **Recommendation: rename nothing in
Redis in this milestone.** The identifier interpolated into them changes name in
TypeScript; the string literal does not. That is 17 diffs not taken, in exchange
for zero user-visible benefit and one genuine cross-language hazard.

**Five prefixes interpolate a `generationId`** — `gen:{id}:project`
(`run/prepare.ts:197`), `gen:{id}:cancelled` (`sandbox/cancel-registry.ts:53`),
`generation:{id}:cost_running` (`cost-buffer.util.ts:33`),
`billing:gen:{id}:deducted` and `billing:gen:{id}:media_clip_deducted`
(`generation.routes.ts:319,406`). All transient, the longest TTL 48 h. All five
are safe to rename to `run:*` after a 48-hour drain window — **and none of them
needs to be**, for the same reason. Note that `gen:{id}:project` holds a
projectId as its *value*, and `project:{projectId}:active_gen` holds a
generationId as its value; a half-done rename that flips one and not the other
produces a lookup that succeeds and returns the wrong id.

The generation event store's Redis mirror is keyed by **projectId only** —
`md:gen:replay:{projectId}` is a Redis Stream fed from the same funnel as the
Postgres rows (`generation-replay-buffer.util.ts:85-89`, sink first, `xadd`
second). So the `generation_id → run_id` rename touches **zero Redis keys**.

### (e) SSE / socket contract fields — already renamed; do not bump the version

The measurement that decides this section: **`packages/contract` contains zero
fields named `projectId` and zero named `generationId`.** The only two mentions
are historical comments (`socket.ts:14, 357`). `apps/hub` likewise: zero
`json:"projectId"` tags, zero `json:"generationId"`, and its three `projectId`
hits are comments about the old Node socket server.

What the contract *does* have:

* **`workspaceId` in 23 payload fields** — 22 in `socket.ts`, 1 in `stream.ts`
  — mirrored by 19 Go structs with `json:"workspaceId"` across
  `hub/frames.go`, `fileframes.go`, `voice/frames.go`, `collab.go`,
  `engine.go`, `assist.go`.
* **`runId` in 4 payloads already**: `StreamRunStartPayload` (`stream.ts:344`,
  which also carries `workspaceId`), `StreamRunCompletePayload` (`:359`),
  `StreamRunErrorPayload` (`:375`), `StreamRunCancelledPayload` (`:381`).

**The wire is already speaking the target vocabulary and the API is the laggard.**
`StreamRunStartPayload` is `{ runId, workspaceId, engine, agent }` — the exact
shape T096 is designing toward — and **nothing in `apps/api` produces it**. The
only importer anywhere is `apps/web/src/lib/error-detective.ts`.

So the trade-off the task asks to be weighed does not arise. There is nothing to
keep for v1 and nothing to add alongside, because there is nothing wrong. The
recommendation is neither "keep the wire name" nor "bump the version":

> **Do not touch `packages/contract`. Do not bump `CONTRACT_VERSION`.**
> Adopt the payloads that already exist by making the API emit them.

`events.go:11-18` states that a payload field rename is a mandatory
`CONTRACT_VERSION 1 → 2` bump in both files. Adding *no* field triggers no bump,
and a bump would force every connected client to close (`socket-contract.md`
§Versioning: unknown `v` ⇒ close with 1002) for a change with no wire effect.

One caveat for whoever implements it: `pnpm check:contract` compares **event
name strings only**, not payload field names. It will not catch a half-finished
field rename in either language. That gate is not the safety net it looks like.

### (f) Prose and comments — leave

`.md` files carry 45 `projectId`, 13 `generation_id`, 6 `project_id`, 3
`generationId`. Most are load-bearing *history*: `0003_teams.sql` and
`0004_hub_sessions.sql` both explain that "`projects` is the table; 'workspace'
is the wire name (see 0003's note on the rejected rename)". Those comments
describe the state of the schema **at the time that migration ran** and are
correct as written. Editing them would make the migration history lie.

Add a note to `0003`–`0006` pointing forward to 0007 if desired; do not rewrite
them. Source comments naming the old table (e.g. `sse-persist.util.ts:5,97,130`,
which names `project_messages.stream_events` and `projects.artifact_url`) should
be updated in the same commit as the code they annotate, not swept separately.

---

## 4. Sequencing

Each step is one commit that leaves `pnpm --filter @vessel/api typecheck`,
`pnpm --filter @vessel/api test`, `go vet ./...`, `go test ./...` and
`pnpm migrate --dry-run` green.

### Step 1 — migration, views, repository layer

**Files: ~90. Lines: ~700.** Everything in §2, plus every SQL string in §3(a),
plus `test-helpers/db.ts`.

* `migrations/0007_workspaces_threads_runs.sql` (new, ~400 lines with comments).
* Repository SQL: `project.repository.ts` (21 bare-`projects` sites),
  `llm-usage.repository.ts`, `workspace.repository.ts`, `team/membership.ts`,
  `team.repository.ts`, `figma.repository.ts`, `github.repository.ts`,
  `apk-build.repository.ts`, `billing.repository.ts`,
  `generation-event-store.ts`, `attachment.repository.ts`,
  `partial-gen.repository.ts`.
* **`apps/api/src/test-helpers/db.ts` — mandatory, cannot ride the view.**
* New `ThreadRepository` and `RunRepository`; `updateOnTermination` writes
  `runs` **and** the workspace cache, in one transaction.

Pinned by: `project.repository.test.ts` (50 `projectId`, 6 `updateOnTermination`),
`llm-usage.repository.test.ts` (24/18/16), `generation-event-store.test.ts`,
`partial-gen.repository.test.ts`, `billing.repository.test.ts`,
`onStreamEnd.test.ts` (10 `updateOnTermination`),
`resume-unbootable-workspace.test.ts` (20), `janitor.job.test.ts` (8),
`dual-preview-boot.test.ts` (13), `cancel-generation.test.ts` (8),
`expo-readiness-budget.test.ts` (10).

**Risk: highest of the five.** It is the only step that touches the live
database, and `updateOnTermination` has **95 occurrences, 87 of them in tests** —
a signature change there is the single largest diff in the milestone. It is also
the step where the run-status vocabulary translation lands, and the CASE in the
view is what makes a missed writer fail loudly rather than write `'ready'` into
`runs.status` and pass the CHECK by accident. (It would not pass — `'ready'` is
not in `runs_status_check` — which is the design working.)

### Step 2 — hub SQL, then rebuild the image

**Files: 2. Lines: ~6.** `store.go:82,84,185` and `notepad.go:49,85`. Three of
those five already reference `project_containers`, which does not change.

`gofmt`, `go vet`, `go build`, `go test -race`. Then
**`docker compose build hub`** — the hub runs from `vessel-hub:dev`
(`docker-compose.yml:235-236`), not from source, so until it is rebuilt it is
running yesterday's SQL. The views make that safe rather than fatal, which is the
whole reason step 2 is separate from step 1 and not merged into it.

Pinned by: `hub/internal/store/pg/store_test.go`, `locks/locks_test.go`,
`ws/lifecycle_test.go`.

### Step 3 — API route aliases

**Files: ~12. Lines: ~120.** Register routes 2–20 under `/workspaces` and keep
`/projects` as aliases; move the three barrels
(`project/routes/index.ts`, `apk/routes/index.ts`, `dbviewer/routes/index.ts`).
**Update `plugins/route-guard.ts` in the same commit** — `SELF_AUTH_PREFIXES`
and `PUBLIC_ROUTES` are string literals matched against
`request.routeOptions.url`.

Pinned by: `route-guard.test.ts` (7 `/projects` literals),
`tests/integration/generation.routes.test.ts`,
`tests/integration/sandbox.routes.test.ts`,
`tests/unit/workspace/workspace-internal.routes.test.ts`.

### Step 4 — web paths

**Files: 2 runtime + 1 test. Lines: ~10.** Only **6 runtime URL-building sites
exist in the whole frontend**, three of which already call `/workspaces`:
`use-workspace-socket.ts:479`, `use-preview.ts:147`, `leave-dialog.tsx:60`
(which is already broken — see §3(c)). Plus 7 fixture literals in
`api-client.test.ts`. Optionally move `app/project/[projectId]/` to
`app/workspace/[workspaceId]/`, which is a browser URL change, not an API one.

Next dev hot-reloads, so this is the only step with no deploy step at all —
and the only one where a mistake is visible in the browser within a second.

### Step 5 — drop the views

**Files: 1. Lines: ~10.** `migrations/0008_drop_project_views.sql`, once
`grep -rn 'FROM projects\|UPDATE projects\|project_messages'` over `apps/`
returns nothing. This is also where `workspaces.status`,
`termination_reason` and `astra_session_*` are dropped, and it is a separate
milestone, not a separate commit — every writer must be on `runs` first.

### Deliberately NOT in this sequence

`projectId → workspaceId` in TypeScript (2,484 occurrences) and
`generationId → runId` outside `services/run/**` (670 of 882). See §5.

### Risks

1. **The 14k-line pipeline was decomposed by T100 four days ago.** `generationId`
   now lives in `services/run/**` — 212 lines across 17 files, with `cancel.ts`
   holding 43 of them and also every generation-keyed Redis read and write. Any
   `run/` rename lands on code whose tests (`run-phases.test.ts`) are days old.
2. **The live database has tonight's rows.** 50 workspaces, 42 containers, 976
   `generation_events` from one real run, 3 `ledger_transactions`. The backfill
   is 50 threads and 1 run — small, but `runs.id` reuses the existing generation
   uuid, so a backfill that mints fresh ids instead orphans every telemetry row
   silently.
3. **The hub is an image.** Step 2's rebuild is a required action, not a
   consequence of the commit. A forgotten `docker compose build hub` looks like
   "the notepad stopped saving" — the exact silent-failure class
   `check-contract-sync.ts` was written to prevent for event names, with no
   equivalent gate for SQL.
4. **Another agent is running Playwright against this stack.** Step 1 takes an
   `ACCESS EXCLUSIVE` lock on `projects` for the duration of the rename. It is
   milliseconds on 50 rows, but it should not be run mid-scenario.
5. **`check:contract` does not check payload fields.** §3(e) means there is
   nothing to break, but the gate should not be mistaken for coverage if
   somebody decides to touch the contract anyway.
6. **`apps/api/tests/**` is not typechecked** (`memory.md`: `tsconfig` is
   `include: ["src/**/*"]`; enabling it surfaces 274 pre-existing errors). A
   rename that breaks a type in `tests/` will surface as a **runtime** test
   failure, not a compile error. Budget for reading failures, not `tsc` output.

---

## 5. Recommendation

**Do the whole schema. Do not do the whole rename.**

The two halves of T096 have wildly different cost profiles, and the row counts
say which is which.

| | Occurrences | Files | Test files | Deploy risk |
| --- | --- | --- | --- | --- |
| **Schema + SQL identifiers** (§3a) | **~644** | ~90 | ~40 | Hub image rebuild; views cover the skew |
| `projectId → workspaceId` in TS (§3b) | **2,484** | 209 | ~70 | None — pure refactor |
| `generationId → runId` in TS (§3b) | **882** | 101 | ~35 | None |
| `/projects/*` paths (§3c) | **123** | 51 | ~6 | Route-guard, one milestone of aliases |
| Redis keys (§3d) | 22 prefixes | ~15 | — | One cross-language key |
| Contract (§3e) | **0** | 0 | — | None |

### Do now

1. **All of §1 and §2** — the rename, `threads`, `runs`, `run_id`, the new
   workspace columns, the backfill, the views. **~644 occurrences, ~90 files,
   ~700 lines.** The backfill is **50 threads and 1 run**; there will never be a
   cheaper moment. Waiting does not reduce this number, it increases it — every
   run recorded between now and then is another row to migrate, and every new
   feature written against `projects.status` is another writer to repoint.
2. **`generationId → runId` inside `services/run/**` only** — 212 lines, 17
   files. `RunContext.ids.generationId` is one declaration; renaming it makes
   `tsc` enumerate the rest. This is where the concept already lives and where
   the contract's `StreamRunStartPayload` will be emitted from.
3. **HTTP aliases** for routes 2–20 (§3c), one milestone.

**Total: ~856 occurrences, ~110 files. 21 % of the 4,133-occurrence full sweep
(644 + 2,484 + 882 + 123), for 100 % of the data model T096 specifies.**

### Defer

* **`projectId → workspaceId` in TypeScript — 2,484 occurrences, 209 files.**
  T096 asks to "update every repository and service accordingly", which is the
  SQL, not the variable names. This rename has **zero runtime effect**, cannot
  be verified by any test beyond "it still compiles", and 31 of its occurrences
  are Neon's own API vocabulary that a blind sed would corrupt. Doing it in the
  same milestone as a schema reshape means a 3,000-line diff in which the
  twelve lines that actually matter are unreviewable.
* **`generationId → runId` outside `run/`** — 670 occurrences. Same argument,
  plus a live name collision in `apps/web` where `runId` already means a pty.
* **Redis key strings** (§3d) — 22 prefixes, no user-visible benefit, one
  cross-language hazard in `container:{id}`.
* **`GET /projects` vs `GET /workspaces`** — two incompatible list shapes.
  Reconciling them is a pagination task, not a rename.
* **`packages/contract`** — already correct. Touching it costs a
  `CONTRACT_VERSION` bump that disconnects every client for no wire change.

### The one thing that makes this recommendation safe

The compatibility views are a **deploy-skew shim with a scheduled death**, not a
permanent translation layer. They exist because the hub ships as an image and
cannot land in the same instant as the migration — and the measurements in §2.6
show they cover all four of its statements. They do **not** cover `TRUNCATE`,
foreign keys, the new columns, or any column that relocates, and each of those
gaps fails with a specific error naming the specific object. Step 5 drops them.

If they are still there two milestones from now, this design failed and the
right response is to finish §3(b), not to keep the views.
