// Threads and runs — the two tables 0007 added, and the one statement that
// writes a run and the workspace's cache of it together.
//
// Split in two on purpose. The mocked-pool block pins the SHAPE of the SQL and
// the status translation, and runs everywhere. The DB-backed block pins the
// BEHAVIOUR against a real Postgres carrying migration 0007 — the NOT NULL on
// `thread_messages.thread_id`, the `runs_terminal_has_finished_at` equality, the
// upsert — and skips when no TEST_DATABASE_URL is configured, like every other
// repository test in this codebase.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Pool } from 'pg';

import { ThreadsRepository, DEFAULT_THREAD_CTE } from './thread.repository.js';
import { RunsRepository, runStatusFor } from './run.repository.js';
import { ProjectsRepository } from '../project/project.repository.js';
import { createTestDbPool, createTestUser, cleanup, TEST_DB_URL } from '../../test-helpers/db.js';

// ─── the status translation (no DB, no pool) ─────────────────────────────────
describe('runStatusFor', () => {
    it('maps the workspace vocabulary onto the run vocabulary', () => {
        expect(runStatusFor('generating', null)).toBe('running');
        expect(runStatusFor('ready', 'completed')).toBe('succeeded');
        expect(runStatusFor('ready_with_warnings', 'completed_no_preview')).toBe(
            'succeeded_with_warnings',
        );
        expect(runStatusFor('failed', 'failed_pipeline')).toBe('failed');
    });

    // THE CASE THAT MADE THIS A FUNCTION. `cancelEnginePipeline` writes
    // `{ status: 'ready', termination_reason: 'aborted_by_user' }` — the
    // workspace goes back to ready because a user's Stop is not a failure — and
    // a mapping that read the status alone would record the run as `succeeded`.
    it('reads a user abort off the REASON, not the status', () => {
        expect(runStatusFor('ready', 'aborted_by_user')).toBe('cancelled');
        expect(runStatusFor('failed', 'aborted_by_user')).toBe('cancelled');
        expect(runStatusFor('ready', 'client_disconnect')).toBe('cancelled');
    });

    it('never produces a value runs_status_check would reject', () => {
        const allowed = new Set([
            'queued', 'running', 'succeeded', 'succeeded_with_warnings', 'failed', 'cancelled',
        ]);
        const statuses = ['generating', 'ready', 'ready_with_warnings', 'failed'] as const;
        const reasons = [
            null, 'completed', 'completed_no_preview', 'aborted_by_user', 'client_disconnect',
            'failed_engine', 'failed_pipeline', 'timed_out',
            'workspace_not_bootable_generation_failed',
        ];
        for (const s of statuses) {
            for (const r of reasons) expect(allowed.has(runStatusFor(s, r))).toBe(true);
        }
    });
});

// ─── SQL shape (mocked pool) ─────────────────────────────────────────────────
describe('threads / runs SQL (mocked pool)', () => {
    function makeRepo(rows: unknown[] = [{ id: 't1' }]): {
        threads: ThreadsRepository;
        runs: RunsRepository;
        projects: ProjectsRepository;
        calls: Array<{ sql: string; params: unknown[] }>;
    } {
        const calls: Array<{ sql: string; params: unknown[] }> = [];
        const query = vi.fn(async (sql: string, params: unknown[] = []) => {
            calls.push({ sql, params });
            return { rows, rowCount: rows.length };
        });
        const db = { query } as unknown as Pool;
        return {
            threads: new ThreadsRepository(db),
            runs: new RunsRepository(db),
            projects: new ProjectsRepository(db),
            calls,
        };
    }

    const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();

    it('ensureDefault creates the thread only when the workspace has none', async () => {
        const { threads, calls } = makeRepo();
        await threads.ensureDefault('w1');
        const sql = flat(calls[0]!.sql);
        expect(sql).toContain('INSERT INTO threads');
        expect(sql).toContain('NOT EXISTS (SELECT 1 FROM threads t WHERE t.workspace_id = w.id)');
        expect(sql).toContain('ORDER BY created_at ASC LIMIT 1');
        expect(calls[0]!.params).toEqual(['w1']);
    });

    it('the active-thread list excludes archived rows by default', async () => {
        const { threads, calls } = makeRepo([]);
        await threads.listForWorkspace('w1');
        expect(flat(calls[0]!.sql)).toContain('AND NOT archived');
        await threads.listForWorkspace('w1', { includeArchived: true });
        expect(flat(calls[1]!.sql)).not.toContain('AND NOT archived');
    });

    // A late write for an older message must not drag the sidebar clock
    // backwards, which a bare assignment would do.
    it('touchLastMessageAt only ever moves the clock forward', async () => {
        const { threads, calls } = makeRepo([]);
        await threads.touchLastMessageAt('t1', new Date('2026-01-01T00:00:00Z'));
        expect(flat(calls[0]!.sql)).toContain('GREATEST(COALESCE(last_message_at');
    });

    // runs_terminal_has_finished_at is an EQUALITY: a terminal row without a
    // finish time and a running row with one are BOTH rejected. Deriving it from
    // the status is the only way a caller cannot get the pair wrong.
    it('finish() derives finished_at from the status rather than trusting a caller', async () => {
        const { runs, calls } = makeRepo([]);
        await runs.finish({ runId: 'r1', status: 'succeeded', terminationReason: 'completed' });
        expect(flat(calls[0]!.sql)).toContain(
            "finished_at = CASE WHEN $2 IN ('queued','running') THEN NULL ELSE NOW() END",
        );
    });

    it('updateOnTermination without a run id is the workspace UPDATE, unchanged', async () => {
        const { projects, calls } = makeRepo([]);
        await projects.updateOnTermination('w1', {
            status: 'failed',
            termination_reason: 'failed_pipeline',
        });
        expect(calls).toHaveLength(1);
        expect(flat(calls[0]!.sql)).toBe(
            'UPDATE workspaces SET status = $2, termination_reason = $3, last_activity_at = NOW() WHERE id = $1',
        );
        expect(calls[0]!.params).toEqual(['w1', 'failed', 'failed_pipeline']);
    });

    // ONE statement, not two. The run row and the workspace's cache of it cannot
    // be allowed to disagree, and this repository is handed a `{ query }` stub by
    // a dozen tests — there is no client to open a transaction on.
    it('updateOnTermination WITH a run id writes both in one statement', async () => {
        const { projects, calls } = makeRepo([]);
        await projects.updateOnTermination(
            'w1',
            { status: 'ready', termination_reason: 'aborted_by_user' },
            'run-1',
        );
        expect(calls).toHaveLength(1);
        const sql = flat(calls[0]!.sql);
        expect(sql).toContain('WITH ws AS ( UPDATE workspaces SET');
        expect(sql).toContain('INSERT INTO runs');
        expect(sql).toContain('ON CONFLICT (id) DO UPDATE');
        // The run's status is translated, not copied: a user's Stop is
        // `cancelled`, and 'ready' would be rejected by runs_status_check.
        expect(calls[0]!.params).toEqual(['w1', 'ready', 'aborted_by_user', 'run-1', 'cancelled']);
    });

    it('the artifact_url branch keeps the run parameters after it', async () => {
        const { projects, calls } = makeRepo([]);
        await projects.updateOnTermination(
            'w1',
            { status: 'ready', termination_reason: 'completed', artifact_url: 'u/p/g.zip' },
            'run-1',
        );
        expect(calls[0]!.params).toEqual([
            'w1', 'ready', 'completed', 'u/p/g.zip', 'run-1', 'succeeded',
        ]);
        expect(flat(calls[0]!.sql)).toContain('artifact_url = $4');
        expect(flat(calls[0]!.sql)).toContain('SELECT $5::uuid');
    });

    // `thread_messages.thread_id` is NOT NULL with no default, so the INSERT has
    // to resolve it. It does so in the same statement, which is also why an
    // INSERT through the `project_messages` compatibility view cannot work.
    it('insertMessage resolves the thread inside the INSERT', async () => {
        const { projects, calls } = makeRepo([{ id: 'm1' }]);
        await projects.insertMessage({
            projectId: 'w1', role: 'user', content: 'hi', streamEvents: [], generationId: null,
        });
        const sql = flat(calls[0]!.sql);
        expect(sql).toContain('INSERT INTO thread_messages');
        expect(sql).toContain('(thread_id, workspace_id, role, content, stream_events, run_id)');
        expect(sql).toContain('SELECT target_thread.id, $1, $2, $3, $4::jsonb, $5');
        expect(sql).toContain('UPDATE threads SET last_message_at = NOW()');
        // A message that names a run OPENS it — `thread_messages.run_id` has an
        // FK and the user's message is written long before anything closes the
        // run it names.
        expect(sql).toContain('INSERT INTO runs (id, thread_id, workspace_id, status)');
        expect(sql).toContain('ON CONFLICT (id) DO NOTHING');
        // content stays at index 2 — the reasoning-strip test reads it there.
        expect(calls[0]!.params[2]).toBe('hi');
    });

    it('listRecentMessages reads the NEWEST rows of one thread and hands them back oldest first', async () => {
        // `listMessages` limits ascending, so on a long thread it returns the
        // oldest rows — the wrong end for a recap of what was said last.
        const { threads, calls } = makeRepo([{ id: 'newest' }, { id: 'older' }]);
        const rows = await threads.listRecentMessages('t1', 5);
        expect(flat(calls[0]!.sql)).toContain('WHERE thread_id = $1 ORDER BY created_at DESC LIMIT $2');
        expect(calls[0]!.params).toEqual(['t1', 5]);
        expect(rows.map((r) => r.id)).toEqual(['older', 'newest']);
    });

    it('the shared thread CTE is spliced, not re-typed, at both call sites', async () => {
        const { projects, calls } = makeRepo([{ id: 'm1' }]);
        await projects.insertMessage({
            projectId: 'w1', role: 'user', content: 'hi', streamEvents: [], generationId: null,
        });
        await projects.updateOnTermination('w1', { status: 'ready', termination_reason: 'completed' }, 'r1');
        for (const c of calls) expect(c.sql).toContain(DEFAULT_THREAD_CTE);
    });
});

// ─── against a real Postgres carrying 0007 ───────────────────────────────────
describe.skipIf(!TEST_DB_URL)('threads / runs (DB-backed)', () => {
    let pool: Pool;
    let userId: string;
    let projects: ProjectsRepository;
    let threads: ThreadsRepository;
    let runs: RunsRepository;

    beforeEach(async () => {
        pool = await createTestDbPool();
        userId = await createTestUser(pool);
        projects = new ProjectsRepository(pool);
        threads = new ThreadsRepository(pool);
        runs = new RunsRepository(pool);
    });

    afterEach(async () => {
        await cleanup(pool);
    });

    it('creating a workspace creates its first thread, in the same statement', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const list = await threads.listForWorkspace(w.id);
        expect(list).toHaveLength(1);
        expect(list[0]?.title).toBe('X');
        expect(list[0]?.created_by).toBe(userId);
        expect(list[0]?.archived).toBe(false);
    });

    it('ensureDefault heals a workspace that somehow has no thread', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        await pool.query(`DELETE FROM threads WHERE workspace_id = $1`, [w.id]);
        const id = await threads.ensureDefault(w.id);
        expect(id).toBeTruthy();
        // Idempotent: a second call returns the same thread, not a second one.
        expect(await threads.ensureDefault(w.id)).toBe(id);
        expect(await threads.listForWorkspace(w.id)).toHaveLength(1);
    });

    it('ensureDefault answers null for a workspace that does not exist', async () => {
        expect(await threads.ensureDefault('00000000-0000-0000-0000-000000000000')).toBeNull();
    });

    // The FK on `thread_messages.run_id` points at a row nothing had created
     // yet: the user's message is written at the START of a turn and the run was
     // only closed at the end of one.
    it('a message that names a run opens it, and a second one does not reopen it', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const runId = '66666666-6666-4666-8666-666666666666';
        const first = await projects.insertMessage({
            projectId: w.id, role: 'user', content: 'go', streamEvents: [], generationId: runId,
        });
        expect(first.run_id).toBe(runId);
        const opened = await runs.findById(runId);
        expect(opened?.status).toBe('running');
        expect(opened?.finished_at).toBeNull();

        await projects.updateOnTermination(
            w.id, { status: 'ready', termination_reason: 'completed' }, runId,
        );
        await projects.insertMessage({
            projectId: w.id, role: 'assistant', content: 'done', streamEvents: [], generationId: runId,
        });
        // The assistant message arrives AFTER the run was closed; it must not
        // drag it back to `running`.
        expect((await runs.findById(runId))?.status).toBe('succeeded');
        expect(await runs.listForWorkspace(w.id)).toHaveLength(1);
    });

    it('a message lands on the workspace default thread and moves its clock', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const before = (await threads.listForWorkspace(w.id))[0]!;
        expect(before.last_message_at).toBeNull();

        const m = await projects.insertMessage({
            projectId: w.id, role: 'user', content: 'hi', streamEvents: [], generationId: null,
        });
        expect(m.thread_id).toBe(before.id);
        expect(m.workspace_id).toBe(w.id);

        const after = (await threads.listForWorkspace(w.id))[0]!;
        expect(after.last_message_at).not.toBeNull();
    });

    it('updateOnTermination with a run id creates the run AND the cache', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const runId = '11111111-1111-4111-8111-111111111111';
        await projects.updateOnTermination(
            w.id,
            { status: 'ready', termination_reason: 'completed' },
            runId,
        );

        const run = await runs.findById(runId);
        expect(run?.status).toBe('succeeded');
        expect(run?.termination_reason).toBe('completed');
        expect(run?.workspace_id).toBe(w.id);
        expect(run?.finished_at).not.toBeNull();

        const cached = await projects.findByIdForUser(w.id, userId);
        expect(cached?.status).toBe('ready');
        expect(cached?.termination_reason).toBe('completed');
    });

    it('a second terminal write for the same run updates it rather than colliding', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const runId = '22222222-2222-4222-8222-222222222222';
        await projects.updateOnTermination(w.id, { status: 'ready', termination_reason: 'completed' }, runId);
        await projects.updateOnTermination(w.id, { status: 'failed', termination_reason: 'timed_out' }, runId);

        expect(await runs.listForWorkspace(w.id)).toHaveLength(1);
        expect((await runs.findById(runId))?.status).toBe('failed');
    });

    // A user's Stop leaves the WORKSPACE ready (it is not a failure) while the
    // RUN is cancelled. Storing 'ready' on the run would be rejected outright.
    it('a user abort is cancelled on the run and ready on the workspace', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const runId = '33333333-3333-4333-8333-333333333333';
        await projects.updateOnTermination(
            w.id, { status: 'ready', termination_reason: 'aborted_by_user' }, runId,
        );
        expect((await runs.findById(runId))?.status).toBe('cancelled');
        expect((await projects.findByIdForUser(w.id, userId))?.status).toBe('ready');
    });

    it('runs_terminal_has_finished_at rejects a finished run with no finish time', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const t = (await threads.listForWorkspace(w.id))[0]!;
        await expect(
            pool.query(
                `INSERT INTO runs (thread_id, workspace_id, status) VALUES ($1, $2, 'succeeded')`,
                [t.id, w.id],
            ),
        ).rejects.toThrow(/runs_terminal_has_finished_at/);
    });

    it('start() then finish() carries the cost and the token breakdown', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const t = (await threads.listForWorkspace(w.id))[0]!;
        const run = await runs.start({ threadId: t.id, workspaceId: w.id, intent: { lanes: ['web'] } });
        expect(run.status).toBe('running');
        expect(run.finished_at).toBeNull();
        expect(await runs.findInflight(-1)).toHaveLength(1);

        await runs.finish({
            runId: run.id,
            status: 'succeeded_with_warnings',
            terminationReason: 'completed_no_preview',
            costUsd: '1.234567',
            creditsCharged: 40,
            tokens: { input: 10, output: 20, reasoning: 5 },
        });
        const done = await runs.findById(run.id);
        expect(done?.status).toBe('succeeded_with_warnings');
        expect(done?.cost_usd).toBe('1.234567');
        expect(done?.credits_charged).toBe(40);
        expect(done?.tokens).toEqual({ input: 10, output: 20, reasoning: 5 });
        expect(done?.finished_at).not.toBeNull();
        expect(await runs.findInflight(-1)).toHaveLength(0);
    });

    // The latch reversal has to reach `runs` too, or the source of truth and the
    // cache disagree about the same run.
    it('clearUnbootableTermination corrects the run as well as the workspace', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const runId = '44444444-4444-4444-8444-444444444444';
        await projects.updateOnTermination(
            w.id,
            { status: 'failed', termination_reason: 'workspace_not_bootable_generation_failed' },
            runId,
        );
        expect((await runs.findById(runId))?.status).toBe('failed');

        expect(await projects.clearUnbootableTermination(w.id)).toBe(true);
        expect((await projects.findByIdForUser(w.id, userId))?.status).toBe('ready');
        const run = await runs.findById(runId);
        expect(run?.status).toBe('succeeded');
        expect(run?.termination_reason).toBe('completed');
    });

    it('deleting a workspace takes its threads, runs and messages with it', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        await projects.insertMessage({
            projectId: w.id, role: 'user', content: 'hi', streamEvents: [], generationId: null,
        });
        await projects.updateOnTermination(
            w.id, { status: 'ready', termination_reason: 'completed' },
            '55555555-5555-4555-8555-555555555555',
        );
        expect(await projects.deleteProject(w.id, userId)).toBe(true);
        for (const table of ['threads', 'runs', 'thread_messages']) {
            const { rows } = await pool.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE workspace_id = $1`, [w.id],
            );
            expect(rows[0]?.n).toBe('0');
        }
    });

    // The compatibility layer, from the hub's side of it.
    it('the `projects` view still reads and updates like the table did', async () => {
        const w = await projects.createProject({ userId, title: 'X' });
        const { rows } = await pool.query<{ id: string; status: string; notes_version: number }>(
            `SELECT id, status, notes_version FROM projects WHERE id = $1`, [w.id],
        );
        expect(rows[0]?.status).toBe('generating');
        const upd = await pool.query(
            `UPDATE projects SET notes = $2, notes_version = notes_version + 1 WHERE id = $1`,
            [w.id, 'hub wrote this'],
        );
        expect(upd.rowCount).toBe(1);
    });
});
