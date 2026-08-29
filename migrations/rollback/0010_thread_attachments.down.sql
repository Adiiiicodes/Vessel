-- Rollback for 0010_thread_attachments.sql (T107). MANUAL — the runner applies
-- forward only; this file exists so the reverse is written down rather than
-- improvised at the moment somebody needs it.
--
-- DROPPING THE COLUMN LOSES THE THREAD BINDING AND NOTHING ELSE. The bytes are
-- in object storage under `storage_key`, the owner is still on the row, and a
-- consumed attachment still carries its `run_id` + `workspace_id`. What goes is
-- the ability to answer "what is attached to the message I am composing" — so
-- any PENDING (`run_id IS NULL`) thread upload becomes an orphan the janitor
-- sweeps at the TTL, which is the same fate it would have had unsent.

DROP INDEX IF EXISTS public.idx_generation_attachments_thread_pending;

ALTER TABLE public.generation_attachments
    DROP CONSTRAINT IF EXISTS generation_attachments_thread_id_fkey;

ALTER TABLE public.generation_attachments
    DROP COLUMN IF EXISTS thread_id;
