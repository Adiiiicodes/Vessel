-- Rollback of 0008 — drop `unanswered_permission` from the runs CHECK.
--
-- NOT SAFE WHILE ANY ROW HOLDS THE VALUE, and it says so rather than silently
-- failing halfway: `ADD CONSTRAINT` validates existing rows, so a run already
-- recorded as `unanswered_permission` makes this error out with the constraint
-- named. That is the correct behaviour — the alternative is rewriting history to
-- fit a schema — so the rows are rewritten to `timed_out` FIRST and explicitly,
-- which is the value they would have carried before 0008 existed.

UPDATE public.runs
   SET termination_reason = 'timed_out'
 WHERE termination_reason = 'unanswered_permission';

ALTER TABLE public.runs
    DROP CONSTRAINT IF EXISTS runs_termination_reason_check;

ALTER TABLE public.runs
    ADD CONSTRAINT runs_termination_reason_check CHECK (
        termination_reason IS NULL OR termination_reason = ANY (ARRAY[
            'completed','completed_no_preview','aborted_by_user','client_disconnect',
            'failed_engine','failed_pipeline','timed_out',
            'workspace_not_bootable_generation_failed']));
