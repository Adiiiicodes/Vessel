// PartialGenRepository — DB-backed tests against a real Postgres.
//
// Mirrors project.repository.test.ts: fresh pool + user(s) per test, torn down in
// afterEach (cleanup TRUNCATEs projects/users CASCADE, which also clears
// partial_gen_sessions via its FKs). Skipped when no TEST_DATABASE_URL/DATABASE_URL.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Pool } from 'pg';
import { PartialGenRepository } from './partial-gen.repository.js';
import type {
    AnalysisResult,
    Question,
    Answer,
    SessionError,
} from './types/partial-gen.types.js';
import {
    createTestDbPool,
    createTestUser,
    cleanup,
    TEST_DB_URL,
} from '../../test-helpers/db.js';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

async function createProject(pool: Pool, userId: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO projects (user_id, title, status)
         VALUES ($1, 'partial-gen test', 'generating')
         RETURNING id`,
        [userId],
    );
    const id = rows[0]?.id;
    if (!id) throw new Error('failed to seed project');
    return id;
}

const sampleAnalysis: AnalysisResult = {
    stack: {
        languages: ['python'],
        frameworks: ['fastapi'],
        package_manager: 'pip',
        database: 'postgresql',
        styling: null,
        deploy_target: null,
        confidence: 0.8,
    },
    project_type: 'backend',
    workspaces: [{ path: '.', kind: 'backend', framework: 'fastapi' }],
    present: {
        routes: [{ method: 'GET', path: '/health', handler_ref: 'app.main:health' }],
        client_calls: [],
        db_schema: [{ table: 'users', columns: ['id', 'email'] }],
        auth: { scheme: 'jwt', ref: 'app.auth' },
        modules: ['auth'],
    },
    missing: [
        { kind: 'web_frontend', summary: 'No frontend', confidence: 0.9, rationale: 'no next.config' },
    ],
    runtime: { ran: false, reason: 'static-only (M1)', services_started: [], health: [] },
};

describe.skipIf(!TEST_DB_URL)('PartialGenRepository', () => {
    let pool: Pool;
    let userId: string;
    let otherUserId: string;
    let projectId: string;
    let repo: PartialGenRepository;

    beforeEach(async () => {
        pool = await createTestDbPool();
        userId = await createTestUser(pool);
        otherUserId = await createTestUser(pool);
        projectId = await createProject(pool, userId);
        repo = new PartialGenRepository(pool);
    });

    afterEach(async () => {
        await cleanup(pool);
    });

    async function newSession(): Promise<string> {
        const row = await repo.createSession({
            userId,
            projectId,
            sourceRepoFullName: 'octocat/hello-world',
            sourceBranch: 'main',
        });
        return row.id;
    }

    // ─── createSession ──────────────────────────────────────────────────────────

    describe('createSession', () => {
        it('inserts a session in the created state with null JSONB payloads', async () => {
            const row = await repo.createSession({
                userId,
                projectId,
                sourceRepoFullName: 'octocat/hello-world',
                sourceBranch: 'main',
            });

            expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
            expect(row.user_id).toBe(userId);
            expect(row.project_id).toBe(projectId);
            expect(row.source_repo_full_name).toBe('octocat/hello-world');
            expect(row.source_branch).toBe('main');
            expect(row.status).toBe('created');
            expect(row.base_commit_sha).toBeNull();
            expect(row.generation_id).toBeNull();
            expect(row.analysis_result).toBeNull();
            expect(row.gap_target).toBeNull();
            expect(row.confirmed_spec).toBeNull();
            expect(row.delivery).toBeNull();
            expect(row.error).toBeNull();
            expect(row.created_at).toBeInstanceOf(Date);
            expect(row.updated_at).toBeInstanceOf(Date);
        });
    });

    // ─── getByIdForUser ─────────────────────────────────────────────────────────

    describe('getByIdForUser', () => {
        it('returns the session for its owner', async () => {
            const id = await newSession();
            const found = await repo.getByIdForUser(id, userId);
            expect(found?.id).toBe(id);
        });

        it('returns null when accessed by another user', async () => {
            const id = await newSession();
            const found = await repo.getByIdForUser(id, otherUserId);
            expect(found).toBeNull();
        });

        it('returns null for a non-existent id', async () => {
            const found = await repo.getByIdForUser(NIL_UUID, userId);
            expect(found).toBeNull();
        });
    });

    // ─── updateStatus (from-state guard) ─────────────────────────────────────────

    describe('updateStatus', () => {
        it('allows a VALID transition (created → analyzing) and returns the updated row', async () => {
            const id = await newSession();
            const updated = await repo.updateStatus(id, userId, 'analyzing');
            expect(updated).not.toBeNull();
            expect(updated?.status).toBe('analyzing');
            const reread = await repo.getByIdForUser(id, userId);
            expect(reread?.status).toBe('analyzing');
        });

        it('rejects an INVALID transition (created → generated): returns null, status unchanged', async () => {
            const id = await newSession();
            const updated = await repo.updateStatus(id, userId, 'generated');
            expect(updated).toBeNull();
            const reread = await repo.getByIdForUser(id, userId);
            expect(reread?.status).toBe('created');
        });

        it('rejects a transition into a terminal target with no in-edges path from current', async () => {
            // delivered is only reachable from `delivering`; from `created` it's illegal.
            const id = await newSession();
            const updated = await repo.updateStatus(id, userId, 'delivered');
            expect(updated).toBeNull();
            const reread = await repo.getByIdForUser(id, userId);
            expect(reread?.status).toBe('created');
        });

        it('does not transition a session owned by another user', async () => {
            const id = await newSession();
            const updated = await repo.updateStatus(id, otherUserId, 'analyzing');
            expect(updated).toBeNull();
            const reread = await repo.getByIdForUser(id, userId);
            expect(reread?.status).toBe('created');
        });

        it('walks the happy path created → analyzing → analyzed → understanding_confirmed', async () => {
            const id = await newSession();
            expect((await repo.updateStatus(id, userId, 'analyzing'))?.status).toBe('analyzing');
            expect((await repo.updateStatus(id, userId, 'analyzed'))?.status).toBe('analyzed');
            expect(
                (await repo.updateStatus(id, userId, 'understanding_confirmed'))?.status,
            ).toBe('understanding_confirmed');
        });

        it('bumps updated_at on a successful transition (trigger)', async () => {
            const id = await newSession();
            const before = await repo.getByIdForUser(id, userId);
            await new Promise<void>((r) => setTimeout(r, 20));
            await repo.updateStatus(id, userId, 'analyzing');
            const after = await repo.getByIdForUser(id, userId);
            expect(after!.updated_at.getTime()).toBeGreaterThan(before!.updated_at.getTime());
        });
    });

    // ─── JSONB + scalar setters ──────────────────────────────────────────────────

    describe('JSONB / scalar setters', () => {
        it('round-trips analysis_result through JSONB', async () => {
            const id = await newSession();
            await repo.setAnalysisResult(id, userId, sampleAnalysis);
            const reread = await repo.getByIdForUser(id, userId);
            expect(reread?.analysis_result).toEqual(sampleAnalysis);
        });

        it('round-trips questions and answers arrays', async () => {
            const id = await newSession();
            const questions: Question[] = [
                {
                    slot_id: 'frontend_framework',
                    question: 'Use Next.js + Tailwind?',
                    why: 'FastAPI backend detected, no frontend present',
                    answer_type: 'boolean',
                    inferred_default: true,
                    required: true,
                    group_id: null,
                },
            ];
            const answers: Answer[] = [
                { slot_id: 'frontend_framework', value: true, skipped: false },
            ];
            await repo.setQuestions(id, userId, questions);
            await repo.setAnswers(id, userId, answers);
            const reread = await repo.getByIdForUser(id, userId);
            expect(reread?.questions).toEqual(questions);
            expect(reread?.answers).toEqual(answers);
        });

        it('round-trips an error object', async () => {
            const id = await newSession();
            const err: SessionError = {
                stage: 'analyzing',
                code: 'clone_failed',
                message: 'repository not found',
                retryable: true,
            };
            await repo.setError(id, userId, err);
            const reread = await repo.getByIdForUser(id, userId);
            expect(reread?.error).toEqual(err);
        });

        it('sets base_commit_sha and generation_id', async () => {
            const id = await newSession();
            await repo.setBaseCommitSha(id, userId, 'deadbeefcafebabe');
            await repo.setGenerationId(id, userId, 'gen-123');
            const reread = await repo.getByIdForUser(id, userId);
            expect(reread?.base_commit_sha).toBe('deadbeefcafebabe');
            expect(reread?.generation_id).toBe('gen-123');
        });

        it('does not mutate a session owned by another user', async () => {
            const id = await newSession();
            await repo.setBaseCommitSha(id, otherUserId, 'should-not-apply');
            const reread = await repo.getByIdForUser(id, userId);
            expect(reread?.base_commit_sha).toBeNull();
        });
    });
});
