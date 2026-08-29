-- 0010_thread_attachments.sql — an attachment can belong to a CONVERSATION (T107)
--
-- `generation_attachments` was born owner-scoped and generation-scoped: a row
-- carried `user_id` (who uploaded it) and, once a generation consumed it,
-- `run_id` + `workspace_id`. That is the whole of what the composer's
-- image-to-app flow needed — one wizard, one user, one generation.
--
-- A thread turn is not that shape. The image is attached to a MESSAGE in a
-- conversation that a whole team can read, it is uploaded minutes before the
-- turn that consumes it, and between those two moments the panel has to be able
-- to show it back. Without a thread on the row there are three things nothing
-- can answer:
--
--   * WHICH uploads belong to the message being composed. `run_id IS NULL`
--     alone is "every pending upload this user has anywhere", so two threads
--     open in two tabs would each claim the other's images.
--   * WHO may see the bytes. Ownership is the wrong rule for a shared
--     workspace: a teammate reading the thread has to be able to render the
--     screenshot the turn was given, and `user_id` cannot express that. The
--     thread names the workspace, and the workspace names the team.
--   * WHERE an orphan belongs. The janitor sweeps `run_id IS NULL` rows past
--     the TTL; a thread-scoped row is swept the same way, and `ON DELETE
--     CASCADE` means deleting the thread takes its unconsumed uploads with it
--     rather than leaving them for the TTL.
--
-- NULLABLE, because the generation path still uploads without one. A row with
-- no thread is exactly what `POST /generate/attachments` has always made, and
-- `POST /threads/:id/attachments` is the only writer that fills this in.
--
-- Idempotent, matching 0003 through 0009.

ALTER TABLE public.generation_attachments
    ADD COLUMN IF NOT EXISTS thread_id uuid;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'generation_attachments_thread_id_fkey'
           AND conrelid = 'public.generation_attachments'::regclass
    ) THEN
        ALTER TABLE public.generation_attachments
            ADD CONSTRAINT generation_attachments_thread_id_fkey
            FOREIGN KEY (thread_id) REFERENCES public.threads(id) ON DELETE CASCADE;
    END IF;
END $$;

-- The composer's own question: "what is attached to the message I am typing?"
-- Partial on `run_id IS NULL` because a consumed attachment is never listed
-- again by that query, and the pending set is the small one.
CREATE INDEX IF NOT EXISTS idx_generation_attachments_thread_pending
    ON public.generation_attachments (thread_id, created_at)
    WHERE thread_id IS NOT NULL AND run_id IS NULL;
