// Unit tests for ProjectsJanitor (spec 12.4).
//
// Pure unit: ProjectsRepository is mocked, no DB needed. We assert the
// outcome shape only — repo state machine assertions live next to the
// repository tests.

/* eslint-disable @typescript-eslint/unbound-method --
   Standard vitest mock pattern — `expect(m.repo.fn)` reads the spy off
   the object intentionally; `this` is never invoked on it. */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { ProjectsJanitor } from './janitor.job.js';
import type { ProjectsRepository } from '../project.repository.js';
import type { ProjectRow } from '../types/project.types.js';

interface JanitorMocks {
    repo: ProjectsRepository;
    log: FastifyBaseLogger;
    logInternals: {
        info: ReturnType<typeof vi.fn>;
        warn: ReturnType<typeof vi.fn>;
        error: ReturnType<typeof vi.fn>;
        child: ReturnType<typeof vi.fn>;
    };
    childLog: {
        info: ReturnType<typeof vi.fn>;
        warn: ReturnType<typeof vi.fn>;
        error: ReturnType<typeof vi.fn>;
    };
}

function makeRow(over: Partial<ProjectRow> = {}): ProjectRow {
    return {
        id: 'proj-stuck',
        user_id: 'user-1',
        title: 'Stuck project',
        summary: null,
        engine: 'anton',
        platform: 'web',
        astra_session_id: null,
        status: 'generating',
        termination_reason: null,
        is_starred: false,
        refinement_count: 0,
        artifact_url: null,
        last_activity_at: new Date('2026-05-14T00:00:00Z'),
        created_at: new Date('2026-05-13T23:00:00Z'),
        updated_at: new Date('2026-05-13T23:00:00Z'),
        ...over,
    };
}

function makeMocks(): JanitorMocks {
    const childLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logInternals = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        child: vi.fn(() => childLog),
    };
    // Cast through unknown so we can still read .error in assertions without
    // losing the FastifyBaseLogger surface the production code needs.
    const log = logInternals as unknown as FastifyBaseLogger;
    const repo = {
        findStuckGenerating: vi.fn().mockResolvedValue([]),
        updateOnTermination: vi.fn().mockResolvedValue(undefined),
    } as unknown as ProjectsRepository;
    return {
        repo,
        log,
        logInternals: logInternals as unknown as JanitorMocks['logInternals'],
        childLog,
    };
}

describe('ProjectsJanitor', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('marks stuck generating projects as failed / failed_pipeline', async () => {
        const m = makeMocks();
        (m.repo.findStuckGenerating as ReturnType<typeof vi.fn>).mockResolvedValue([
            makeRow({ id: 'p1', user_id: 'u1' }),
            makeRow({ id: 'p2', user_id: 'u2' }),
        ]);

        const janitor = new ProjectsJanitor(m.repo, m.log);
        await janitor.runOnce();

        expect(m.repo.findStuckGenerating).toHaveBeenCalledTimes(1);
        // 60 minutes in milliseconds — matches the default in janitor.job.ts
        // (env PROJECTS_JANITOR_STUCK_MIN overrides it; unset in tests).
        expect(m.repo.findStuckGenerating).toHaveBeenCalledWith(60 * 60 * 1000);

        expect(m.repo.updateOnTermination).toHaveBeenCalledTimes(2);
        expect(m.repo.updateOnTermination).toHaveBeenNthCalledWith(1, 'p1', {
            status: 'failed',
            termination_reason: 'failed_pipeline',
        });
        expect(m.repo.updateOnTermination).toHaveBeenNthCalledWith(2, 'p2', {
            status: 'failed',
            termination_reason: 'failed_pipeline',
        });
    });

    it('is a no-op when nothing is stuck', async () => {
        const m = makeMocks();
        (m.repo.findStuckGenerating as ReturnType<typeof vi.fn>).mockResolvedValue([]);

        const janitor = new ProjectsJanitor(m.repo, m.log);
        await janitor.runOnce();

        expect(m.repo.findStuckGenerating).toHaveBeenCalledTimes(1);
        expect(m.repo.updateOnTermination).not.toHaveBeenCalled();
    });

    it('continues past a per-row update failure without throwing', async () => {
        const m = makeMocks();
        (m.repo.findStuckGenerating as ReturnType<typeof vi.fn>).mockResolvedValue([
            makeRow({ id: 'p1' }),
            makeRow({ id: 'p2' }),
        ]);
        (m.repo.updateOnTermination as ReturnType<typeof vi.fn>)
            .mockRejectedValueOnce(new Error('boom'))
            .mockResolvedValueOnce(undefined);

        const janitor = new ProjectsJanitor(m.repo, m.log);
        await expect(janitor.runOnce()).resolves.toBeUndefined();

        // Both rows were attempted.
        expect(m.repo.updateOnTermination).toHaveBeenCalledTimes(2);
        // The first failure was logged on the per-row child logger.
        expect(m.childLog.error).toHaveBeenCalled();
    });

    it('swallows query errors without throwing', async () => {
        const m = makeMocks();
        (m.repo.findStuckGenerating as ReturnType<typeof vi.fn>).mockRejectedValue(
            new Error('db is down'),
        );

        const janitor = new ProjectsJanitor(m.repo, m.log);
        await expect(janitor.runOnce()).resolves.toBeUndefined();

        expect(m.repo.updateOnTermination).not.toHaveBeenCalled();
        expect(m.logInternals.error).toHaveBeenCalled();
    });
});
