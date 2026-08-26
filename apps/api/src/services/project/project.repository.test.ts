// ProjectsRepository — DB-backed tests against a real Postgres.
//
// Each describe block constructs its own pool + fresh user(s) via the
// test-helpers and tears everything down in afterEach so tests are
// independent. Skipped when no TEST_DATABASE_URL / DATABASE_URL is set.

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import type { Pool } from 'pg';
import { ProjectsRepository } from './project.repository.js';
import type { ProjectRow, StreamEvent } from './types/project.types.js';
import {
    createTestDbPool,
    createTestUser,
    cleanup,
    TEST_DB_URL,
} from '../../test-helpers/db.js';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

// ─── listForUser cursor degradation (no DB required) ─────────────────────────
// The nextCursor is computed in the repository, BEFORE the service's protective
// per-row try/catch. An unguarded last.last_activity_at.toISOString() on a
// half-written / schema-drifted row would throw here and 500 the whole
// GET /projects page. These tests mock the pg Pool so they run without a DB.
describe('ProjectsRepository.listForUser cursor (mocked pool)', () => {
    function makeRow(overrides: Partial<ProjectRow> = {}): ProjectRow {
        return {
            id: 'p1',
            user_id: 'u1',
            title: 'X',
            summary: null,
            engine: 'web',
            platform: 'web',
            astra_session_id: null,
            status: 'ready',
            termination_reason: null,
            is_starred: false,
            refinement_count: 0,
            artifact_url: null,
            last_activity_at: new Date('2026-05-13T10:00:00Z'),
            created_at: new Date('2026-05-13T09:00:00Z'),
            updated_at: new Date('2026-05-13T10:00:00Z'),
            ...overrides,
        };
    }

    function makeRepoReturning(rows: ProjectRow[]): ProjectsRepository {
        const db = {
            query: vi.fn().mockResolvedValue({ rows, rowCount: rows.length }),
        } as unknown as Pool;
        return new ProjectsRepository(db);
    }

    it('returns an ISO nextCursor when the last row has a valid last_activity_at', async () => {
        // limit 1 + 2 rows → hasMore, kept row is rows[0].
        const repo = makeRepoReturning([
            makeRow({ id: 'a', last_activity_at: new Date('2026-05-13T10:00:00Z') }),
            makeRow({ id: 'b' }),
        ]);
        const { items, nextCursor } = await repo.listForUser({ userId: 'u1', limit: 1 });
        expect(items.map((p) => p.id)).toEqual(['a']);
        expect(nextCursor).toBe('2026-05-13T10:00:00.000Z');
    });

    it('degrades nextCursor to null (no throw) when last_activity_at is null', async () => {
        const repo = makeRepoReturning([
            makeRow({ id: 'a', last_activity_at: null as unknown as Date }),
            makeRow({ id: 'b' }),
        ]);
        const { items, nextCursor } = await repo.listForUser({ userId: 'u1', limit: 1 });
        // Every fetched item is still returned — only the cursor degrades.
        expect(items.map((p) => p.id)).toEqual(['a']);
        expect(nextCursor).toBeNull();
    });

    it('degrades nextCursor to null when last_activity_at is an Invalid Date', async () => {
        const repo = makeRepoReturning([
            makeRow({ id: 'a', last_activity_at: new Date('not-a-date') }),
            makeRow({ id: 'b' }),
        ]);
        const { nextCursor } = await repo.listForUser({ userId: 'u1', limit: 1 });
        expect(nextCursor).toBeNull();
    });
});

// vitest's describe.skipIf keeps `pnpm test` green when no DB is configured.
describe.skipIf(!TEST_DB_URL)('ProjectsRepository', () => {
    // ─── createProject ────────────────────────────────────────────────────────

    describe('createProject', () => {
        let pool: Pool;
        let userId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('inserts a project with generating status and stores the title', async () => {
            const project = await repo.createProject({
                userId,
                title: 'Build me a todo app',
            });

            expect(project.id).toMatch(/^[0-9a-f-]{36}$/);
            expect(project.status).toBe('generating');
            expect(project.title).toBe('Build me a todo app');
            expect(project.is_starred).toBe(false);
            expect(project.refinement_count).toBe(0);
            expect(project.user_id).toBe(userId);
            expect(project.artifact_url).toBeNull();
            expect(project.summary).toBeNull();
            expect(project.termination_reason).toBeNull();
        });
    });

    // ─── findByIdForUser ──────────────────────────────────────────────────────

    describe('findByIdForUser', () => {
        let pool: Pool;
        let userId: string;
        let otherUserId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            otherUserId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('returns the project for its owner', async () => {
            const created = await repo.createProject({ userId, title: 'X' });
            const found = await repo.findByIdForUser(created.id, userId);
            expect(found?.id).toBe(created.id);
        });

        it('returns null when accessed by another user', async () => {
            const created = await repo.createProject({ userId, title: 'X' });
            const found = await repo.findByIdForUser(created.id, otherUserId);
            expect(found).toBeNull();
        });

        it('returns null for non-existent id', async () => {
            const found = await repo.findByIdForUser(NIL_UUID, userId);
            expect(found).toBeNull();
        });
    });

    // ─── listForUser ──────────────────────────────────────────────────────────

    describe('listForUser', () => {
        let pool: Pool;
        let userId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('lists projects ordered by last_activity_at desc', async () => {
            const a = await repo.createProject({ userId, title: 'A' });
            await new Promise<void>((r) => setTimeout(r, 20));
            const b = await repo.createProject({ userId, title: 'B' });

            const { items } = await repo.listForUser({ userId, limit: 10 });
            expect(items.map((p) => p.id)).toEqual([b.id, a.id]);
        });

        it('paginates by cursor', async () => {
            for (let i = 0; i < 5; i++) {
                await repo.createProject({ userId, title: `P${i}` });
                await new Promise<void>((r) => setTimeout(r, 5));
            }
            const page1 = await repo.listForUser({ userId, limit: 2 });
            expect(page1.items.length).toBe(2);
            expect(page1.nextCursor).not.toBeNull();

            const cursor = page1.nextCursor;
            if (cursor === null) throw new Error('expected non-null cursor');
            const page2 = await repo.listForUser({
                userId,
                limit: 2,
                cursor,
            });
            expect(page2.items.length).toBe(2);
            expect(page2.items[0]?.id).not.toBe(page1.items[1]?.id);
        });

        it('filters by starred=true using partial index', async () => {
            const a = await repo.createProject({ userId, title: 'A' });
            await repo.createProject({ userId, title: 'B' });
            await repo.setStarred(a.id, userId, true);

            const { items } = await repo.listForUser({ userId, starred: true });
            expect(items.length).toBe(1);
            expect(items[0]?.id).toBe(a.id);
        });

        it('filters by statuses', async () => {
            const a = await repo.createProject({ userId, title: 'A' });
            const b = await repo.createProject({ userId, title: 'B' });
            await repo.updateOnTermination(a.id, {
                status: 'ready',
                termination_reason: 'completed',
            });

            const ready = await repo.listForUser({
                userId,
                statuses: ['ready'],
            });
            expect(ready.items.map((p) => p.id)).toEqual([a.id]);

            const generating = await repo.listForUser({
                userId,
                statuses: ['generating'],
            });
            expect(generating.items.map((p) => p.id)).toEqual([b.id]);
        });

        it('returns null nextCursor when fewer than limit rows', async () => {
            await repo.createProject({ userId, title: 'A' });
            const { nextCursor } = await repo.listForUser({
                userId,
                limit: 10,
            });
            expect(nextCursor).toBeNull();
        });
    });

    // ─── setStarred ───────────────────────────────────────────────────────────

    describe('setStarred', () => {
        let pool: Pool;
        let userId: string;
        let otherUserId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            otherUserId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('flips is_starred for the owner', async () => {
            const p = await repo.createProject({ userId, title: 'X' });
            await repo.setStarred(p.id, userId, true);
            const reread = await repo.findByIdForUser(p.id, userId);
            expect(reread?.is_starred).toBe(true);

            await repo.setStarred(p.id, userId, false);
            const reread2 = await repo.findByIdForUser(p.id, userId);
            expect(reread2?.is_starred).toBe(false);
        });

        it('does not mutate rows owned by another user', async () => {
            const p = await repo.createProject({ userId, title: 'X' });
            await repo.setStarred(p.id, otherUserId, true);
            const reread = await repo.findByIdForUser(p.id, userId);
            expect(reread?.is_starred).toBe(false);
        });
    });

    // ─── insertMessage / findMessages ─────────────────────────────────────────

    describe('insertMessage + findMessages', () => {
        let pool: Pool;
        let userId: string;
        let projectId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
            const p = await repo.createProject({ userId, title: 'X' });
            projectId = p.id;
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('inserts a user message', async () => {
            const m = await repo.insertMessage({
                projectId,
                role: 'user',
                content: 'hi',
                streamEvents: [],
                generationId: null,
            });
            expect(m.role).toBe('user');
            expect(m.content).toBe('hi');
            expect(m.project_id).toBe(projectId);
            expect(m.generation_id).toBeNull();
            expect(m.stream_events).toEqual([]);
        });

        it('persists stream_events as JSONB and round-trips them', async () => {
            const events: StreamEvent[] = [
                { type: 'file_write', path: 'a.ts', ts: '2026-05-13T10:00:00.000Z' },
                { type: 'status',     value: 'running', ts: '2026-05-13T10:00:01.000Z' },
            ];
            await repo.insertMessage({
                projectId,
                role: 'assistant',
                content: 'done',
                streamEvents: events,
                generationId: '00000000-0000-0000-0000-000000000001',
            });
            const reread = await repo.findMessages(projectId);
            expect(reread).toHaveLength(1);
            expect(reread[0]?.stream_events).toEqual(events);
            expect(reread[0]?.generation_id).toBe(
                '00000000-0000-0000-0000-000000000001',
            );
        });

        it('returns messages ordered by created_at ASC', async () => {
            await repo.insertMessage({
                projectId, role: 'user',
                content: '1', streamEvents: [], generationId: null,
            });
            await new Promise<void>((r) => setTimeout(r, 10));
            await repo.insertMessage({
                projectId, role: 'assistant',
                content: '2', streamEvents: [], generationId: null,
            });
            const msgs = await repo.findMessages(projectId);
            expect(msgs.map((m) => m.content)).toEqual(['1', '2']);
        });
    });

    // ─── updateOnTermination ──────────────────────────────────────────────────

    describe('updateOnTermination', () => {
        let pool: Pool;
        let userId: string;
        let projectId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
            projectId = (await repo.createProject({ userId, title: 'X' })).id;
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('marks the project ready on completed (with artifact_url)', async () => {
            await repo.updateOnTermination(projectId, {
                status: 'ready',
                termination_reason: 'completed',
                artifact_url: 's3://bucket/key.zip',
            });
            const p = await repo.findByIdForUser(projectId, userId);
            expect(p?.status).toBe('ready');
            expect(p?.termination_reason).toBe('completed');
            expect(p?.artifact_url).toBe('s3://bucket/key.zip');
        });

        it('marks the project failed without artifact_url', async () => {
            await repo.updateOnTermination(projectId, {
                status: 'failed',
                termination_reason: 'failed_engine',
            });
            const p = await repo.findByIdForUser(projectId, userId);
            expect(p?.status).toBe('failed');
            expect(p?.termination_reason).toBe('failed_engine');
            expect(p?.artifact_url).toBeNull();
        });

        it('bumps last_activity_at', async () => {
            const before = await repo.findByIdForUser(projectId, userId);
            await new Promise<void>((r) => setTimeout(r, 20));
            await repo.updateOnTermination(projectId, {
                status: 'ready',
                termination_reason: 'completed',
            });
            const after = await repo.findByIdForUser(projectId, userId);
            expect(after!.last_activity_at.getTime())
                .toBeGreaterThan(before!.last_activity_at.getTime());
        });
    });

    // ─── incrementRefinementCount ─────────────────────────────────────────────

    describe('incrementRefinementCount', () => {
        let pool: Pool;
        let userId: string;
        let projectId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
            projectId = (await repo.createProject({ userId, title: 'X' })).id;
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('increments refinement_count atomically', async () => {
            await repo.incrementRefinementCount(projectId);
            await repo.incrementRefinementCount(projectId);
            const p = await repo.findByIdForUser(projectId, userId);
            expect(p?.refinement_count).toBe(2);
        });

        it('bumps last_activity_at', async () => {
            const before = await repo.findByIdForUser(projectId, userId);
            await new Promise<void>((r) => setTimeout(r, 20));
            await repo.incrementRefinementCount(projectId);
            const after = await repo.findByIdForUser(projectId, userId);
            expect(after!.last_activity_at.getTime())
                .toBeGreaterThan(before!.last_activity_at.getTime());
        });
    });

    // ─── updateTitleAndSummary ────────────────────────────────────────────────

    describe('updateTitleAndSummary', () => {
        let pool: Pool;
        let userId: string;
        let projectId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
            projectId = (await repo.createProject({ userId, title: 'X' })).id;
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('sets title and summary', async () => {
            await repo.updateTitleAndSummary(projectId, 'Todo App', 'A short summary');
            const p = await repo.findByIdForUser(projectId, userId);
            expect(p?.title).toBe('Todo App');
            expect(p?.summary).toBe('A short summary');
        });
    });

    // ─── updateArtifactUrl ────────────────────────────────────────────────────

    describe('updateArtifactUrl', () => {
        let pool: Pool;
        let userId: string;
        let projectId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
            projectId = (await repo.createProject({ userId, title: 'X' })).id;
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('sets the artifact_url', async () => {
            await repo.updateArtifactUrl(projectId, 's3://bucket/k.zip');
            const p = await repo.findByIdForUser(projectId, userId);
            expect(p?.artifact_url).toBe('s3://bucket/k.zip');
        });
    });

    // ─── findContainerByProject ───────────────────────────────────────────────

    describe('findContainerByProject + containerExistsForProject', () => {
        let pool: Pool;
        let userId: string;
        let projectId: string;
        let repo: ProjectsRepository;

        async function insertContainer(args: {
            projectId: string;
            userId?: string;
            status?: string;
            containerId?: string;
            previewPort?: number | null;
        }): Promise<void> {
            await pool.query(
                `INSERT INTO project_containers
                   (project_id, user_id, container_id, preview_port, status)
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                    args.projectId,
                    args.userId ?? null,
                    args.containerId ?? 'docker-' + Math.random().toString(16).slice(2),
                    args.previewPort ?? null,
                    args.status ?? 'running',
                ] as unknown[],
            );
        }

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
            projectId = (await repo.createProject({ userId, title: 'X' })).id;
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('returns null when no container exists', async () => {
            const found = await repo.findContainerByProject(projectId);
            expect(found).toBeNull();
            expect(await repo.containerExistsForProject(projectId)).toBe(false);
        });

        it('returns the running container row', async () => {
            await insertContainer({
                projectId, userId,
                status: 'running',
                previewPort: 8104,
            });
            const found = await repo.findContainerByProject(projectId);
            expect(found?.project_id).toBe(projectId);
            expect(found?.status).toBe('running');
            expect(found?.preview_port).toBe(8104);
            expect(await repo.containerExistsForProject(projectId)).toBe(true);
        });

        it('skips destroyed containers', async () => {
            await insertContainer({ projectId, userId, status: 'destroyed' });
            const found = await repo.findContainerByProject(projectId);
            expect(found).toBeNull();
        });

        it('containerExistsForProject is true for stopped/provisioning rows', async () => {
            await insertContainer({ projectId, userId, status: 'stopped' });
            expect(await repo.containerExistsForProject(projectId)).toBe(true);
        });

        it('containerExistsForProject is false for failed rows', async () => {
            await insertContainer({ projectId, userId, status: 'failed' });
            expect(await repo.containerExistsForProject(projectId)).toBe(false);
        });
    });

    // ─── deleteProject ────────────────────────────────────────────────────────

    describe('deleteProject', () => {
        let pool: Pool;
        let userId: string;
        let otherUserId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            otherUserId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('removes the row for the owner and returns true', async () => {
            const p = await repo.createProject({ userId, title: 'X' });
            const deleted = await repo.deleteProject(p.id, userId);
            expect(deleted).toBe(true);
            expect(await repo.findByIdForUser(p.id, userId)).toBeNull();
        });

        it('returns false for non-owner', async () => {
            const p = await repo.createProject({ userId, title: 'X' });
            const deleted = await repo.deleteProject(p.id, otherUserId);
            expect(deleted).toBe(false);
            expect(await repo.findByIdForUser(p.id, userId)).not.toBeNull();
        });

        it('returns false for non-existent id', async () => {
            const deleted = await repo.deleteProject(NIL_UUID, userId);
            expect(deleted).toBe(false);
        });
    });

    // ─── renameProject ────────────────────────────────────────────────────────

    describe('renameProject', () => {
        let pool: Pool;
        let userId: string;
        let otherUserId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            otherUserId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('updates the title for the owner', async () => {
            const p = await repo.createProject({ userId, title: 'old' });
            await repo.renameProject(p.id, userId, 'new');
            const r = await repo.findByIdForUser(p.id, userId);
            expect(r?.title).toBe('new');
        });

        it('does not update the title for a non-owner', async () => {
            const p = await repo.createProject({ userId, title: 'old' });
            await repo.renameProject(p.id, otherUserId, 'new');
            const r = await repo.findByIdForUser(p.id, userId);
            expect(r?.title).toBe('old');
        });
    });

    // ─── findStuckGenerating ──────────────────────────────────────────────────

    describe('findStuckGenerating', () => {
        let pool: Pool;
        let userId: string;
        let repo: ProjectsRepository;

        beforeEach(async () => {
            pool = await createTestDbPool();
            userId = await createTestUser(pool);
            repo = new ProjectsRepository(pool);
        });

        afterEach(async () => {
            await cleanup(pool);
        });

        it('returns only generating projects older than the threshold', async () => {
            // Insert an old generating project directly so we can fix created_at.
            const oldId = (await pool.query<{ id: string }>(
                `INSERT INTO projects (user_id, title, status, created_at)
                 VALUES ($1, 'old', 'generating', NOW() - INTERVAL '10 minutes')
                 RETURNING id`,
                [userId],
            )).rows[0]?.id;
            if (!oldId) throw new Error('failed to seed old project');

            // A fresh generating project — should be excluded.
            await repo.createProject({ userId, title: 'fresh' });

            // A ready project that is old — should be excluded (wrong status).
            const ready = await repo.createProject({ userId, title: 'ready-old' });
            await pool.query(
                `UPDATE projects SET status = 'ready', termination_reason = 'completed',
                                     created_at = NOW() - INTERVAL '10 minutes'
                  WHERE id = $1`,
                [ready.id],
            );

            const stuck = await repo.findStuckGenerating(5 * 60_000); // 5 min
            expect(stuck.map((p) => p.id)).toEqual([oldId]);
        });

        it('returns empty when nothing is stuck', async () => {
            await repo.createProject({ userId, title: 'fresh' });
            const stuck = await repo.findStuckGenerating(60_000);
            expect(stuck).toEqual([]);
        });
    });
});

// ─── per-engine Astra sessions (no DB required) ──────────────────────────────
// `target: 'both'` drives anton and dax CONCURRENTLY against ONE project row, so
// the two onSessionId callbacks used to race on the single scalar
// `astra_session_id` (+ `platform`) column: last write won, one half's pointer was
// lost, and the project's platform flip-flopped so a later resume regenerated an
// arbitrary half. Sessions are now keyed per platform in `astra_sessions`, and only
// the PRIMARY (web) engine of a dual run touches the scalar columns.
describe('ProjectsRepository Astra sessions (mocked pool)', () => {
    function makeRepo(row?: Record<string, unknown>): {
        repo: ProjectsRepository;
        query: Mock;
    } {
        const query = vi.fn().mockResolvedValue({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
        return { repo: new ProjectsRepository({ query } as unknown as Pool), query };
    }

    /** The SQL of the last query, whitespace-collapsed so assertions stay readable. */
    const sql = (query: Mock): string =>
        String((query.mock.calls.at(-1) as [string, unknown[]])[0]).replace(/\s+/g, ' ');
    const params = (query: Mock): unknown[] =>
        (query.mock.calls.at(-1) as [string, unknown[]])[1];

    it('the PRIMARY engine writes the scalar pointer AND its own map key', async () => {
        const { repo, query } = makeRepo();
        await repo.setAstraSession('p1', 'ses_web', 'web');
        expect(sql(query)).toContain('astra_session_id = $2');
        expect(sql(query)).toContain('platform = $3');
        expect(sql(query)).toContain('jsonb_build_object($3::text, $2::text)');
        expect(params(query)).toEqual(['p1', 'ses_web', 'web']);
    });

    it('a NON-primary engine writes ONLY its map key — it cannot clobber the other half', async () => {
        const { repo, query } = makeRepo();
        await repo.setAstraSession('p1', 'ses_mobile', 'mobile', { primary: false });
        expect(sql(query)).toContain('jsonb_build_object($3::text, $2::text)');
        expect(sql(query)).not.toContain('astra_session_id = $2');
        expect(sql(query)).not.toContain('platform = $3');
    });

    it('merges rather than replaces, so a concurrent writer cannot drop the sibling key', async () => {
        const { repo, query } = makeRepo();
        await repo.setAstraSession('p1', 'ses_mobile', 'mobile', { primary: false });
        expect(sql(query)).toContain("COALESCE(astra_sessions, '{}'::jsonb) || jsonb_build_object");
    });

    it('falls back to the scalar-only update when the platform is unknown', async () => {
        const { repo, query } = makeRepo();
        await repo.setAstraSession('p1', 'ses_x');
        expect(sql(query)).toBe('UPDATE projects SET astra_session_id = $2 WHERE id = $1');
    });

    it('exposes the per-platform map alongside the pre-existing scalar fields', async () => {
        const { repo } = makeRepo({
            astra_session_id: 'ses_web',
            platform: 'web',
            astra_sessions: { web: 'ses_web', mobile: 'ses_mobile' },
        });
        await expect(repo.getAstraSession('p1')).resolves.toEqual({
            astraSessionId: 'ses_web',
            platform: 'web',
            sessions: { web: 'ses_web', mobile: 'ses_mobile' },
        });
    });

    it('reads the map first so each half of a dual project gets its OWN session', async () => {
        const { repo } = makeRepo({
            astra_session_id: 'ses_web',
            platform: 'web',
            astra_sessions: { web: 'ses_web', mobile: 'ses_mobile' },
        });
        await expect(repo.getAstraSessionFor('p1', 'mobile')).resolves.toBe('ses_mobile');
        await expect(repo.getAstraSessionFor('p1', 'web')).resolves.toBe('ses_web');
    });

    it('falls back to the scalar for a row written BEFORE migration 041', async () => {
        const { repo } = makeRepo({
            astra_session_id: 'ses_legacy',
            platform: 'web',
            astra_sessions: null,
        });
        expect(await repo.getAstraSessionFor('p1', 'web')).toBe('ses_legacy');
        // …but never hands the web session to the mobile half.
        expect(await repo.getAstraSessionFor('p1', 'mobile')).toBeNull();
    });

    it('returns null for a missing project row', async () => {
        const { repo } = makeRepo();
        expect(await repo.getAstraSession('nope')).toBeNull();
        expect(await repo.getAstraSessionFor('nope', 'web')).toBeNull();
    });
});
