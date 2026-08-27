-- 0006_workspace_notes.sql — the workspace's shared notepad (T071)
--
-- THE COLUMNS GO ON `projects`, WHICH THE HUB DOES NOT OWN, and that is a
-- deliberate exception with a narrow boundary: the hub writes these three
-- columns and no others, and nothing else writes them at all. The alternative —
-- a `workspace_notes` table of the hub's own, matching `workspace_sessions` and
-- `file_locks` — was rejected because a workspace's notes are a property of the
-- workspace to every reader of it, the source kept them on the project row for
-- that reason, and a separate table makes every consumer that wants a project
-- and its notes join for a nullable string.
--
-- THE VERSION IS THE POINT. v1's `note-update` carried a bare `content`
-- string in both directions and wrote it to the project row behind a 2 s
-- debounce (src/sockets/collaborationHandlers.js). With no version, two people
-- typing is last-writer-wins with a two-second window in front of it and the
-- loser is never told they lost. socket-contract.md §5 made `version` part of
-- the payload in both directions; `notes_version` is where the server's copy of
-- it lives, and it is what makes an update based on a stale read refusable
-- rather than silently applied.
--
-- `notes_updated_by` is a USER ID, not a name. The wire carries a display name,
-- resolved by joining `users` at read time — the same rule 0005 states for a
-- lock holder, and for the same reason: a denormalised copy goes stale the
-- moment somebody changes their handle.
--
-- Idempotent throughout (IF NOT EXISTS), matching 0003, 0004 and 0005.

ALTER TABLE public.projects
    ADD COLUMN IF NOT EXISTS notes text;

-- DEFAULT 0, NOT NULL-able-by-accident. Version 0 means "never written", which
-- is the number the first update has to beat. A NULL here would compare as NULL
-- in `notes_version < $3` and the guard would silently never match, so the
-- default is set AND every read coalesces.
ALTER TABLE public.projects
    ADD COLUMN IF NOT EXISTS notes_version integer NOT NULL DEFAULT 0;

ALTER TABLE public.projects
    ADD COLUMN IF NOT EXISTS notes_updated_by uuid;

-- ON DELETE SET NULL, not CASCADE: deleting a user must not delete the team's
-- notes, only the attribution on them. (0005's file_locks cascade because a lock
-- held by a deleted account is meaningless; a note they typed is not.)
DO $$
BEGIN
    ALTER TABLE public.projects
        ADD CONSTRAINT projects_notes_updated_by_fkey
        FOREIGN KEY (notes_updated_by) REFERENCES public.users(id) ON DELETE SET NULL;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
