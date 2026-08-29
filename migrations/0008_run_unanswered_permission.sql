-- 0008_run_unanswered_permission.sql — a ninth way for a run to end (T098)
--
-- WHY A NEW VALUE RATHER THAN REUSING `timed_out`. Until T098 nothing could
-- answer opencode's permission asks, so an ask that went unanswered was, without
-- exception, a BUG: the reply never landed, or the route did not exist, or the
-- harness changed shape. `timed_out` said that accurately, because a wait nobody
-- could end is a stall by any definition.
--
-- T098 makes the ask reach a person. A person not answering is now an ORDINARY
-- outcome — they read the diff and closed the tab, they went to lunch, they
-- decided later — and it is not a defect in anything. Recording it as
-- `timed_out` would put it in the same bucket as a model that stopped emitting
-- for three minutes and a tool that wedged for fifteen, which is exactly the
-- bucket anyone asking "how often does the agent break" counts. Those two
-- questions have to be answerable separately or neither is answerable at all.
--
-- SCOPE: `runs` ONLY, deliberately.
--
-- 0007 wrote that `runs.termination_reason` "REUSES the workspace vocabulary
-- verbatim — all eight values, read off the live constraint — so
-- `updateOnTermination` and `clearUnbootableTermination` write the same strings
-- to `runs` that they write to the workspace cache, with no mapping table
-- anywhere". That property is preserved, not broken: this value is written by
-- exactly one writer, `RunsRepository.finish`, on the thread-turn path, which
-- does not touch the workspace cache at all. `updateOnTermination` cannot
-- produce it, so `workspaces_termination_reason_check` has nothing to widen for.
-- Adding it there anyway would make the workspace cache claim a state no code
-- can put it in, which is a worse kind of untrue than a narrow constraint.
--
-- Idempotent, matching 0003 through 0007: the constraint is dropped by name and
-- recreated, so re-running the migration converges rather than failing on a
-- duplicate.

ALTER TABLE public.runs
    DROP CONSTRAINT IF EXISTS runs_termination_reason_check;

ALTER TABLE public.runs
    ADD CONSTRAINT runs_termination_reason_check CHECK (
        termination_reason IS NULL OR termination_reason = ANY (ARRAY[
            'completed','completed_no_preview','aborted_by_user','client_disconnect',
            'failed_engine','failed_pipeline','timed_out',
            'workspace_not_bootable_generation_failed',
            -- T098. A permission ask or an agent question that reached a human
            -- and ran out its fuse (VESSEL_AGENT_USER_PERMISSION_ASK_TIMEOUT_MS)
            -- with no answer. The run is `failed` — the work did not happen —
            -- but it failed for a reason no engineer needs to look at.
            'unanswered_permission']));
