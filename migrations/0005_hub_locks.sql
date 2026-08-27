-- 0005_hub_locks.sql — the exclusive editing lock on one path (T068)
--
-- ONE UNIQUE INDEX, DELIBERATELY. The source shipped TWO, created by two
-- different bootstrap paths that both ran at boot:
--
--   v1/src/models/index.js      { projectId: 1, filename: 1 } unique
--   v1/src/config/database.js   { teamId:    1, filename: 1 } unique
--
-- The second one is a bug with a scope nobody noticed: it makes a filename
-- unique per TEAM, so once Alice locked `src/index.ts` in project A, nobody on
-- her team could lock `src/index.ts` in project B — the insert failed the unique
-- index and the handler reported "Failed to open file". Every team hits it,
-- because every project has a `src/index.ts`. The two indexes also disagree
-- about what a lock IS (per project, or per team), and code was written against
-- both readings: `fileLockHandlers.js` queries `{teamId, projectId, filename}`
-- while `sessionHandlers.js` deletes by `{socketId}` alone.
--
-- Here the lock is scoped to (workspace, path) and that scope is the PRIMARY
-- KEY. There is no second unique index and no team dimension: a workspace
-- belongs to at most one team, so "one lock per path per workspace" already
-- implies everything the team-scoped index was reaching for, without forbidding
-- two workspaces from having a file with the same name.
--
-- Idempotent throughout (IF NOT EXISTS), matching 0003 and 0004.

CREATE TABLE IF NOT EXISTS public.file_locks (
    -- The workspace the lock lives in. `projects` is the table; "workspace" is
    -- the wire name (see 0003's note on the rejected rename).
    --
    -- ON DELETE CASCADE: a deleted workspace has no locks, by definition, and
    -- v1 had to remember to wipe them by hand on project delete
    -- (project.routes.js, "AUDIT-025: also wipe fileLocks") — a cleanup that is
    -- one forgotten call site away from leaking rows forever.
    workspace_id uuid NOT NULL,

    -- Workspace-relative, cleaned, never absolute: `app/page.tsx`, not
    -- `/app/app/page.tsx`. internal/fs.CleanPath is the one validator, and it
    -- runs BEFORE anything reaches this table or the container.
    path text NOT NULL,

    -- WHO holds it. The wire carries the holder's HANDLE, resolved by joining
    -- `users` at read time rather than denormalised here: a handle change would
    -- otherwise leave a stale label on a live lock, and the source's frontend
    -- rendered the raw id precisely because the id was the only thing the lock
    -- row carried.
    user_id uuid NOT NULL,

    -- WHICH CONNECTION holds it — the contract's `connectionId`, matching
    -- workspace_sessions.connection_id. Two things need it:
    --   * disconnect releases every lock a connection held, by this column;
    --   * a lock is STEALABLE when no workspace_sessions row carries this id,
    --     which is how a lock left behind by a hub that was SIGKILLed stops
    --     blocking the room forever.
    -- text, not uuid, for the same reason as workspace_sessions.connection_id.
    connection_id text NOT NULL,

    acquired_at timestamptz DEFAULT now() NOT NULL,

    -- The TTL, as an absolute instant rather than a duration the reader has to
    -- add. Pushed forward by the holder's own activity (open, re-open, explicit
    -- lock, write). A lock past this instant is STEALABLE — not silently gone:
    -- v1 used a Mongo TTL index (expireAfterSeconds: 3600) which DELETES
    -- the document, so a lock could vanish under an editor with no event sent to
    -- anybody. The hub's sweep deletes expired rows too, but broadcasts
    -- `file:unlocked` for each one, so a client learns.
    expires_at timestamptz NOT NULL,

    CONSTRAINT file_locks_pkey PRIMARY KEY (workspace_id, path)
);

DO $$
BEGIN
    ALTER TABLE public.file_locks
        ADD CONSTRAINT file_locks_workspace_id_fkey
        FOREIGN KEY (workspace_id) REFERENCES public.projects(id) ON DELETE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
    ALTER TABLE public.file_locks
        ADD CONSTRAINT file_locks_user_id_fkey
        FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- ONE LOCK PER USER PER WORKSPACE. Opening a second file MOVES the lock, which
-- is a delete of this user's other rows in this workspace on every acquire —
-- the hottest write in the table.
CREATE INDEX IF NOT EXISTS file_locks_workspace_user_idx
    ON public.file_locks (workspace_id, user_id);

-- Disconnect: DELETE ... WHERE connection_id = $1, once per closed socket.
CREATE INDEX IF NOT EXISTS file_locks_connection_id_idx
    ON public.file_locks (connection_id);

-- The TTL sweep: DELETE ... WHERE expires_at <= now().
CREATE INDEX IF NOT EXISTS file_locks_expires_at_idx
    ON public.file_locks (expires_at);
