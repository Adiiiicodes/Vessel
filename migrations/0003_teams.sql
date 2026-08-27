-- 0003_teams.sql — teams, roles, and membership-scoped workspace access (T077)
--
-- WHAT THIS ADDS, AND WHAT IT DELIBERATELY DOES NOT.
--
-- A workspace (the `projects` row — the rename to "workspace" was rejected;
-- "workspace" is the WIRE name only) has always been owned by exactly one user
-- via `projects.user_id`, and every read gate in the API is
-- `WHERE id = $1 AND user_id = $2`. That is the whole authorization model, and
-- it makes collaboration impossible: there is no way to let a second person
-- open a workspace short of sharing a password.
--
-- This migration adds the smallest thing that fixes it: a team, a role per
-- member, and an OPTIONAL `projects.team_id`.
--
--   * `projects.team_id` is NULLABLE and stays NULL for every existing row.
--     A project with `team_id IS NULL` is reachable by its owner and nobody
--     else — byte-for-byte the behaviour that exists today. Nothing is
--     backfilled, and there is NO personal/default team: inventing one would
--     mean every existing project silently acquires a sharing surface it never
--     had, and a bug in the membership join would then be a data leak rather
--     than a 404.
--
--   * `owner_id` is denormalised onto `teams` AND materialised as a
--     `team_members` row with role 'owner'. Both are needed and neither is
--     redundant: the column is the single source of truth for "who may never
--     be removed", and the row is what makes membership ONE query
--     (`team_members` alone) instead of a union with `teams`. The
--     `team_members_role_check` allows 'owner' precisely so that row can exist.
--
--   * ON DELETE SET NULL on `projects.team_id`, not CASCADE. Deleting a team
--     must never delete anybody's work; it returns each attached workspace to
--     the sole-owner state it started in.
--
-- Idempotent throughout (IF NOT EXISTS / DROP CONSTRAINT IF EXISTS) so a
-- half-applied run — the migration runner commits per file, but a manual psql
-- session might not — can be replayed without hand-editing.

CREATE TABLE IF NOT EXISTS public.teams (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    owner_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT teams_pkey PRIMARY KEY (id),
    CONSTRAINT teams_owner_id_fkey FOREIGN KEY (owner_id)
        REFERENCES public.users(id) ON DELETE CASCADE
);

-- Same trigger every other mutable table in the baseline uses, so `updated_at`
-- is maintained by the database rather than by whichever UPDATE remembered to
-- set it.
DROP TRIGGER IF EXISTS trg_teams_updated_at ON public.teams;
CREATE TRIGGER trg_teams_updated_at BEFORE UPDATE ON public.teams
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE IF NOT EXISTS public.team_members (
    team_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT team_members_pkey PRIMARY KEY (team_id, user_id),
    CONSTRAINT team_members_role_check
        CHECK (role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])),
    CONSTRAINT team_members_team_id_fkey FOREIGN KEY (team_id)
        REFERENCES public.teams(id) ON DELETE CASCADE,
    CONSTRAINT team_members_user_id_fkey FOREIGN KEY (user_id)
        REFERENCES public.users(id) ON DELETE CASCADE
);

-- The primary key already indexes (team_id, user_id), which serves every
-- "is this user in this team" lookup. This index serves the OTHER direction —
-- "which teams is this user in" — which is on the hot path of GET /workspaces
-- and of every membership-scoped project read.
CREATE INDEX IF NOT EXISTS team_members_user_id_idx
    ON public.team_members (user_id);

CREATE INDEX IF NOT EXISTS teams_owner_id_idx
    ON public.teams (owner_id);

ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS team_id uuid;

ALTER TABLE public.projects DROP CONSTRAINT IF EXISTS projects_team_id_fkey;
ALTER TABLE public.projects ADD CONSTRAINT projects_team_id_fkey
    FOREIGN KEY (team_id) REFERENCES public.teams(id) ON DELETE SET NULL;

-- Partial: the overwhelming majority of rows are and will stay NULL (a personal
-- workspace never joins a team), and a NULL team_id is never a search key —
-- the access predicate short-circuits on `team_id IS NOT NULL`.
CREATE INDEX IF NOT EXISTS projects_team_id_idx
    ON public.projects (team_id) WHERE team_id IS NOT NULL;
