-- 0004_hub_sessions.sql — who is connected to which workspace, right now (T067)
--
-- WHY A TABLE AT ALL, when the hub already holds its rooms in memory.
--
-- Because the in-memory map is per-process and dies with it. Three things need
-- an answer the process cannot give:
--
--   * A SECOND REPLICA. Room membership fans out over Redis pub/sub (see
--     apps/hub/internal/bus), which is at-most-once and holds no state, so
--     "who is in workspace X" is not answerable from any one hub. This table is.
--   * THE REST API AND ANYTHING ELSE THAT ASKS. "Is anyone in this workspace"
--     is a question the reaper, an admin view and a future presence-in-the-
--     dashboard all want, and none of them speaks WebSocket.
--   * OPERATIONS. A hub that was SIGKILLed leaves its rows behind; that is a
--     feature, not a leak, because the rows are then the only evidence of what
--     it was serving. The sweep below (and at boot) reclaims them.
--
-- IT IS A CACHE OF LIVE STATE, NOT A LEDGER. Rows are deleted on disconnect,
-- not tombstoned, and nothing downstream may treat this table as a history of
-- who worked where — that is what `generation_events` and the audit trail are
-- for. A row that outlives its connection is expected (a killed process) and is
-- reclaimed by `hub_instance` at boot and by `last_seen_at` staleness.
--
-- Idempotent throughout (IF NOT EXISTS), matching 0003.

CREATE TABLE IF NOT EXISTS public.workspace_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,

    -- The workspace being collaborated in. `projects` is the table; "workspace"
    -- is the wire name (see 0003's note on the rejected rename).
    --
    -- ON DELETE CASCADE: a deleted workspace has no sessions, by definition, and
    -- keeping the row would hold a foreign key to something that is gone.
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,

    -- The hub's per-socket id — the contract's `connectionId`, the replacement
    -- for Socket.io's `socket.id`. TEXT, not uuid: it is minted by the hub and
    -- appears on the wire, so the column must not constrain a future format
    -- (a replica-prefixed id, say) into a type the hub then has to work around.
    --
    -- UNIQUE, which is what makes the insert idempotent: a retried join updates
    -- rather than duplicating, and a stale row for a reused id cannot shadow the
    -- live one.
    connection_id text NOT NULL,

    connected_at timestamptz DEFAULT now() NOT NULL,

    -- Re-stamped on the hub's heartbeat tick (~30 s). This is the ONLY thing
    -- that distinguishes a live row from one left behind by a process that
    -- died, so the staleness threshold used to sweep it must comfortably exceed
    -- the tick — a threshold near 30 s would delete healthy rows on a slow tick.
    -- The hub defaults to 10 minutes (HUB_SESSION_STALE_AFTER).
    last_seen_at timestamptz DEFAULT now() NOT NULL,

    -- Which hub process owns this row (HUB_INSTANCE_ID, the hostname by
    -- default). Load-bearing: at boot a hub deletes every row carrying its own
    -- id, because by definition it owns none of them yet, and anything wearing
    -- its name is debris from the process it replaced.
    hub_instance text NOT NULL,

    CONSTRAINT workspace_sessions_pkey PRIMARY KEY (id),
    CONSTRAINT workspace_sessions_connection_id_key UNIQUE (connection_id)
);

DO $$
BEGIN
    ALTER TABLE public.workspace_sessions
        ADD CONSTRAINT workspace_sessions_workspace_id_fkey
        FOREIGN KEY (workspace_id) REFERENCES public.projects(id) ON DELETE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
    ALTER TABLE public.workspace_sessions
        ADD CONSTRAINT workspace_sessions_user_id_fkey
        FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- "Who is in this workspace" — the presence query, and the hot one.
CREATE INDEX IF NOT EXISTS workspace_sessions_workspace_id_idx
    ON public.workspace_sessions (workspace_id);

-- "Which workspaces is this user in" — used to close a user's sessions when
-- their account is revoked, and by the dashboard's own-presence view.
CREATE INDEX IF NOT EXISTS workspace_sessions_user_id_idx
    ON public.workspace_sessions (user_id);

-- The boot sweep: DELETE ... WHERE hub_instance = $1. Without this it is a seq
-- scan on a table that is, in the worst case, every connection in the fleet.
CREATE INDEX IF NOT EXISTS workspace_sessions_hub_instance_idx
    ON public.workspace_sessions (hub_instance);

-- The staleness sweep: DELETE ... WHERE last_seen_at < now() - interval.
CREATE INDEX IF NOT EXISTS workspace_sessions_last_seen_at_idx
    ON public.workspace_sessions (last_seen_at);
