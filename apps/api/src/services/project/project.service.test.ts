// Unit tests for ProjectsService — repository is mocked with vi.fn().
// No real DB required; pure DTO mapping / dispatch verification.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
// project.service.ts eagerly imports the real config (parseEnv), which throws
// without a full env. This is a pure unit test (deps are mocked), so stub the
// config module to the two docker fields ProjectsService actually reads.
vi.mock('../../config/index.js', () => ({
  config: {
    docker: {
      // Read live so tests that set process.env.PREVIEW_* are honored.
      get previewBaseUrl() { return process.env.PREVIEW_BASE_URL ?? ''; },
      get previewHost() { return process.env.PREVIEW_HOST ?? 'localhost'; },
    },
    // buildPreviewUrl now prefers a per-project subdomain when PREVIEW_HOST_SUFFIX
    // is set; read live so a test can exercise it, default '' keeps the legacy
    // PREVIEW_BASE_URL / direct-host behaviour these tests assert.
    preview: {
      get hostSuffix() { return process.env.PREVIEW_HOST_SUFFIX ?? ''; },
      get publicScheme() { return process.env.PREVIEW_PUBLIC_SCHEME ?? 'https'; },
    },
  },
}));
import { ProjectsService } from './project.service.js';
import type { ProjectsRepository } from './project.repository.js';
import type { ContainerService } from '../sandbox/container.service.js';
import type { StorageService } from '../sandbox/storage.service.js';
import type { ResumeService } from '../sandbox/resume.service.js';
import type {
    ProjectRow,
    ProjectMessageRow,
    ProjectContainerRow,
} from './types/project.types.js';

function makeContainerSvc(): ContainerService {
    return {
        stopProjectContainer: vi.fn(),
        destroyProjectContainer: vi.fn(),
        // toContainerDto reads the live Redis ContainerState for the DUAL project's
        // `mobilePreviewUrl` (the mobile lane's host port is Docker-assigned, so
        // there is no project_containers column to read it from). Default: no dual
        // lane registered.
        getState: vi.fn().mockResolvedValue(null),
        // T112 — getStatus reports whether the preview PROXY would resolve a
        // lane, so a client can wait for the lane rather than framing a 503 it
        // cannot read. Default: nothing registered.
        previewLanes: vi
            .fn()
            .mockResolvedValue({ registered: false, source: null, lanes: [] }),
        // ProjectsService.deleteProject removes the project's workspace volume
        // through containerSvc.volumes.removeProjectVolume (best-effort).
        volumes: { removeProjectVolume: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ContainerService;
}

function makeResumeSvc(): ResumeService {
    return {
        resume: vi.fn(),
    } as unknown as ResumeService;
}

function makeStorage(): StorageService {
    return {
        deleteArtifact: vi.fn(),
    } as unknown as StorageService;
}

function makeLogger(): FastifyBaseLogger {
    const log = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        trace: vi.fn(),
        fatal: vi.fn(),
        child: vi.fn(),
        level: 'info',
        silent: vi.fn(),
    };
    log.child.mockReturnValue(log);
    return log as unknown as FastifyBaseLogger;
}

function makeProjectRow(overrides: Partial<ProjectRow> = {}): ProjectRow {
    return {
        id: 'p1',
        user_id: 'u1',
        title: 'My app',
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

function makeContainerRow(
    overrides: Partial<ProjectContainerRow> = {},
): ProjectContainerRow {
    return {
        project_id: 'p1',
        user_id: 'u1',
        container_id: 'c1',
        image_id: null,
        preview_port: null,
        host: '',
        username: '',
        status: 'running',
        last_started_at: null,
        last_stopped_at: null,
        created_at: new Date('2026-05-13T09:00:00Z'),
        last_active_at: new Date('2026-05-13T10:00:00Z'),
        ...overrides,
    };
}

describe('ProjectsService.listForUser', () => {
    let listForUser: ReturnType<typeof vi.fn>;
    let svc: ProjectsService;

    beforeEach(() => {
        listForUser = vi.fn();
        const repo = { listForUser } as unknown as ProjectsRepository;
        svc = new ProjectsService(repo, makeContainerSvc(), makeStorage(), makeLogger(), makeResumeSvc());
    });

    it('maps DB rows to camelCase ProjectCard DTOs', async () => {
        listForUser.mockResolvedValue({
            items: [
                makeProjectRow({
                    id: 'abc',
                    title: 'My app',
                    status: 'ready',
                    is_starred: true,
                    refinement_count: 3,
                    last_activity_at: new Date('2026-05-13T10:00:00Z'),
                    created_at: new Date('2026-05-13T09:00:00Z'),
                }),
            ],
            nextCursor: null,
        });

        const result = await svc.listForUser('u1', { limit: 20 });

        expect(result.items[0]).toEqual({
            id: 'abc',
            title: 'My app',
            status: 'ready',
            isStarred: true,
            refinementCount: 3,
            lastActivityAt: '2026-05-13T10:00:00.000Z',
            createdAt: '2026-05-13T09:00:00.000Z',
            containerStatus: null,
            // makeProjectRow defaults: engine 'web' / platform 'web'.
            engine: 'web',
            platform: 'web',
        });
        expect(result.nextCursor).toBeNull();
    });

    it('surfaces the LEFT JOINed container_status as containerStatus on the card', async () => {
        listForUser.mockResolvedValue({
            items: [
                { ...makeProjectRow({ id: 'abc' }), container_status: 'stopped' },
            ],
            nextCursor: null,
        });

        const result = await svc.listForUser('u1', { limit: 20 });

        expect(result.items[0]?.containerStatus).toBe('stopped');
    });

    it('surfaces engine/platform on the card (dual + mobile-only rows)', async () => {
        listForUser.mockResolvedValue({
            items: [
                makeProjectRow({ id: 'dual', engine: 'both', platform: 'web' }),
                makeProjectRow({ id: 'mobile', engine: 'mobile', platform: 'mobile' }),
            ],
            nextCursor: null,
        });

        const result = await svc.listForUser('u1', { limit: 20 });

        expect(result.items[0]).toMatchObject({ engine: 'both', platform: 'web' });
        expect(result.items[1]).toMatchObject({ engine: 'mobile', platform: 'mobile' });
    });

    it('defaults engine/platform to null on a schema-drifted row missing them', async () => {
        listForUser.mockResolvedValue({
            items: [
                makeProjectRow({
                    id: 'legacy',
                    engine: undefined as unknown as ProjectRow['engine'],
                    platform: undefined as unknown as ProjectRow['platform'],
                }),
            ],
            nextCursor: null,
        });

        const result = await svc.listForUser('u1', { limit: 20 });

        expect(result.items[0]).toMatchObject({ engine: null, platform: null });
    });

    it('does not throw and falls back to created_at when last_activity_at is null', async () => {
        listForUser.mockResolvedValue({
            items: [
                makeProjectRow({
                    id: 'abc',
                    // Simulates a half-written / schema-drifted row.
                    last_activity_at: null as unknown as Date,
                    created_at: new Date('2026-05-13T09:00:00Z'),
                }),
            ],
            nextCursor: null,
        });

        const result = await svc.listForUser('u1', { limit: 20 });

        expect(result.items).toHaveLength(1);
        // last_activity_at was null → falls back to created_at.
        expect(result.items[0]?.lastActivityAt).toBe('2026-05-13T09:00:00.000Z');
        expect(result.items[0]?.createdAt).toBe('2026-05-13T09:00:00.000Z');
    });

    it('emits null dates (not a throw) when both timestamps are missing/invalid', async () => {
        listForUser.mockResolvedValue({
            items: [
                makeProjectRow({
                    id: 'abc',
                    last_activity_at: null as unknown as Date,
                    created_at: new Date('not-a-date'), // Invalid Date
                }),
            ],
            nextCursor: null,
        });

        const result = await svc.listForUser('u1', { limit: 20 });

        expect(result.items).toHaveLength(1);
        expect(result.items[0]?.lastActivityAt).toBeNull();
        expect(result.items[0]?.createdAt).toBeNull();
    });

    it('skips a corrupt row and still returns the valid rows', async () => {
        listForUser.mockResolvedValue({
            items: [
                makeProjectRow({ id: 'good-1' }),
                // A corrupt/null row that makes toCard throw inside .map().
                null as unknown as ProjectRow,
                makeProjectRow({ id: 'good-2' }),
            ],
            nextCursor: null,
        });

        const result = await svc.listForUser('u1', { limit: 20 });

        // The whole list does not 500 — only the bad row is dropped.
        expect(result.items.map((c) => c.id)).toEqual(['good-1', 'good-2']);
    });

    it('parses CSV status filter and passes statuses array to repo', async () => {
        listForUser.mockResolvedValue({ items: [], nextCursor: null });

        await svc.listForUser('u1', { status: 'ready,failed' });

        expect(listForUser).toHaveBeenCalledWith(
            expect.objectContaining({
                statuses: ['ready', 'failed'],
            }),
        );
    });

    it('parses CSV container filter and passes containerStatuses array to repo', async () => {
        listForUser.mockResolvedValue({ items: [], nextCursor: null });

        await svc.listForUser('u1', { container: 'running,stopped' });

        expect(listForUser).toHaveBeenCalledWith(
            expect.objectContaining({
                containerStatuses: ['running', 'stopped'],
            }),
        );
    });

    it('drops unknown statuses from the CSV', async () => {
        listForUser.mockResolvedValue({ items: [], nextCursor: null });

        await svc.listForUser('u1', { status: 'ready,bogus,failed' });

        expect(listForUser).toHaveBeenCalledWith(
            expect.objectContaining({
                statuses: ['ready', 'failed'],
            }),
        );
    });

    it('passes through cursor, starred, and default limit', async () => {
        listForUser.mockResolvedValue({ items: [], nextCursor: null });

        await svc.listForUser('u1', { cursor: '2026-05-13T08:00:00Z', starred: true });

        expect(listForUser).toHaveBeenCalledWith({
            userId: 'u1',
            limit: 20,
            cursor: '2026-05-13T08:00:00Z',
            starred: true,
        });
    });
});

describe('ProjectsService.getDetail', () => {
    let repo: {
        findByIdForMember: ReturnType<typeof vi.fn>;
        findByIdForUser: ReturnType<typeof vi.fn>;
        findMessages: ReturnType<typeof vi.fn>;
        findContainerByProject: ReturnType<typeof vi.fn>;
    };
    let svc: ProjectsService;

    beforeEach(() => {
        repo = {
            findByIdForMember: vi.fn(),
            findByIdForUser: vi.fn(),
            findMessages: vi.fn(),
            findContainerByProject: vi.fn(),
        };
        svc = new ProjectsService(
            repo as unknown as ProjectsRepository,
            makeContainerSvc(),
            makeStorage(),
            makeLogger(),
            makeResumeSvc(),
        );
    });

    it('throws PROJECT_NOT_FOUND when project does not exist or not owned', async () => {
        repo.findByIdForMember.mockResolvedValue(null);

        await expect(svc.getDetail('p1', 'u1')).rejects.toMatchObject({
            code: 'PROJECT_NOT_FOUND',
            statusCode: 404,
        });
    });

    // T077 — WHICH GATE, not just that there is one.
    //
    // getDetail is a READ, so it resolves through membership: the owner, or a
    // member of the team the project is attached to. Asserting the call is the
    // only way to pin that, because both methods return the same row shape and
    // a revert to the owner-only gate would leave every other test in this file
    // green while quietly making a shared workspace unreadable to the teammate
    // it was shared with.
    //
    // The negative half matters as much: `findByIdForUser` is still the gate for
    // patch, delete, resume and stop, and getDetail reaching for it would be the
    // regression, not a redundancy.
    it('resolves through the MEMBERSHIP gate, not the ownership one', async () => {
        repo.findByIdForMember.mockResolvedValue(makeProjectRow({ id: 'p1' }));
        repo.findMessages.mockResolvedValue([]);
        repo.findContainerByProject.mockResolvedValue(null);

        await svc.getDetail('p1', 'u1');

        expect(repo.findByIdForMember).toHaveBeenCalledWith('p1', 'u1');
        expect(repo.findByIdForUser).not.toHaveBeenCalled();
    });

    it('returns project + messages + container with preview URL when running', async () => {
        repo.findByIdForMember.mockResolvedValue(
            makeProjectRow({
                id: 'p1',
                title: 'X',
                status: 'ready',
                termination_reason: 'completed',
            }),
        );
        const msg: ProjectMessageRow = {
            id: 'm1',
            thread_id: 't1',
            workspace_id: 'p1',
            role: 'user',
            content: 'hello',
            stream_events: [],
            attachments: null,
            run_id: null,
            created_at: new Date('2026-05-13T09:30:00Z'),
        };
        repo.findMessages.mockResolvedValue([msg]);
        repo.findContainerByProject.mockResolvedValue(
            makeContainerRow({ status: 'running', preview_port: 8104 }),
        );

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.id).toBe('p1');
        expect(detail.summary).toBeNull();
        expect(detail.terminationReason).toBe('completed');
        expect(detail.container.status).toBe('running');
        // Local (PREVIEW_BASE_URL unset): direct host:port URL, mirroring the
        // pipeline's bootPreviewBestEffort — http://<PREVIEW_HOST||localhost>:<port>/.
        expect(detail.container.previewUrl).toBe('http://localhost:8104/');
        expect(detail.container.port).toBe(8104);
        expect(detail.messages).toEqual([
            {
                id: 'm1',
                role: 'user',
                content: 'hello',
                streamEvents: [],
                // Null, not [] — the column distinguishes "no images" from
                // "written before the column existed" (migration 049).
                attachments: null,
                createdAt: '2026-05-13T09:30:00.000Z',
            },
        ]);
    });

    it('returns null previewUrl when container stopped', async () => {
        repo.findByIdForMember.mockResolvedValue(makeProjectRow({ id: 'p1' }));
        repo.findMessages.mockResolvedValue([]);
        repo.findContainerByProject.mockResolvedValue(
            makeContainerRow({ status: 'stopped', preview_port: null }),
        );

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container.status).toBe('stopped');
        expect(detail.container.previewUrl).toBeNull();
        expect(detail.container.port).toBeNull();
    });

    it('returns null container fields when no container row exists', async () => {
        repo.findByIdForMember.mockResolvedValue(makeProjectRow({ id: 'p1' }));
        repo.findMessages.mockResolvedValue([]);
        repo.findContainerByProject.mockResolvedValue(null);

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container).toEqual({
            status: null,
            previewUrl: null,
            port: null,
            mobilePreviewUrl: null,
            mobileLane: null,
        });
    });

    it('does not throw on a row with a null last_activity_at (falls back to created_at)', async () => {
        repo.findByIdForMember.mockResolvedValue(
            makeProjectRow({
                id: 'p1',
                last_activity_at: null as unknown as Date,
                created_at: new Date('2026-05-13T09:00:00Z'),
            }),
        );
        repo.findMessages.mockResolvedValue([]);
        repo.findContainerByProject.mockResolvedValue(null);

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.lastActivityAt).toBe('2026-05-13T09:00:00.000Z');
        expect(detail.createdAt).toBe('2026-05-13T09:00:00.000Z');
    });

    it('does not 500 the whole detail when one message has a null/invalid created_at', async () => {
        repo.findByIdForMember.mockResolvedValue(makeProjectRow({ id: 'p1' }));
        const goodMsg: ProjectMessageRow = {
            id: 'm1',
            thread_id: 't1',
            workspace_id: 'p1',
            role: 'user',
            content: 'hello',
            stream_events: [],
            attachments: null,
            run_id: null,
            created_at: new Date('2026-05-13T09:30:00Z'),
        };
        // A half-written / schema-drifted message row: created_at is null. The
        // old `m.created_at.toISOString()` threw here and 500'd GET /projects/:id,
        // hiding every message. toIsoOrNull degrades it to null instead.
        const badMsg = {
            ...goodMsg,
            id: 'm2',
            content: 'world',
            created_at: null as unknown as Date,
        } as ProjectMessageRow;
        repo.findMessages.mockResolvedValue([goodMsg, badMsg]);
        repo.findContainerByProject.mockResolvedValue(null);

        const detail = await svc.getDetail('p1', 'u1');

        // The whole list survives — both messages are returned, the bad one with
        // createdAt:null rather than a thrown 500.
        expect(detail.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
        expect(detail.messages[0]?.createdAt).toBe('2026-05-13T09:30:00.000Z');
        expect(detail.messages[1]?.createdAt).toBeNull();
    });

    it('honors PREVIEW_BASE_URL env var (prod proxy prefix → `${base}/${projectId}`)', async () => {
        const original = process.env.PREVIEW_BASE_URL;
        process.env.PREVIEW_BASE_URL = 'https://preview.example.com/sandbox/proxy';
        try {
            repo.findByIdForMember.mockResolvedValue(makeProjectRow({ id: 'p1' }));
            repo.findMessages.mockResolvedValue([]);
            repo.findContainerByProject.mockResolvedValue(
                makeContainerRow({ status: 'running', preview_port: 9000 }),
            );

            const detail = await svc.getDetail('p1', 'u1');

            // Prod branch mirrors pipeline.service.ts: `${base}/${projectId}`
            // (no trailing slash; the port is irrelevant behind the proxy).
            expect(detail.container.previewUrl).toBe(
                'https://preview.example.com/sandbox/proxy/p1',
            );
        } finally {
            if (original === undefined) {
                delete process.env.PREVIEW_BASE_URL;
            } else {
                process.env.PREVIEW_BASE_URL = original;
            }
        }
    });
});

// toContainerDto derives `previewUrl` from the project_containers row, which is
// flipped to running+preview_port UNCONDITIONALLY at the end of a generation (the
// Code panel and the idle reaper both need that). So the row alone advertised a
// website preview for runs whose dev server never came up. The live Redis
// ContainerState is the only store that knows what is actually LISTENING, so it
// gets a narrow veto — these three rules and nothing more.
describe('ProjectsService.getDetail — the live container state vetoes a dead preview', () => {
    let repo: {
        findByIdForMember: ReturnType<typeof vi.fn>;
        findMessages: ReturnType<typeof vi.fn>;
        findContainerByProject: ReturnType<typeof vi.fn>;
    };
    let containerSvc: ContainerService & { getState: ReturnType<typeof vi.fn> };
    let svc: ProjectsService;

    beforeEach(() => {
        repo = {
            findByIdForMember: vi.fn(),
            findMessages: vi.fn(),
            findContainerByProject: vi.fn(),
        };
        repo.findByIdForMember.mockResolvedValue(makeProjectRow({ id: 'p1' }));
        repo.findMessages.mockResolvedValue([]);
        repo.findContainerByProject.mockResolvedValue(
            makeContainerRow({ status: 'running', preview_port: 8104 }),
        );
        containerSvc = makeContainerSvc() as ContainerService & {
            getState: ReturnType<typeof vi.fn>;
        };
        svc = new ProjectsService(
            repo as unknown as ProjectsRepository,
            containerSvc,
            makeStorage(),
            makeLogger(),
            makeResumeSvc(),
        );
    });

    // Rule 1 — no state at all.
    it('behaves exactly as before when there is NO container state (Redis miss / expired TTL)', async () => {
        containerSvc.getState.mockResolvedValue(null);

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container.status).toBe('running');
        expect(detail.container.previewUrl).toBe('http://localhost:8104/');
        expect(detail.container.port).toBe(8104);
        expect(detail.container.mobilePreviewUrl).toBeNull();
    });

    it('behaves exactly as before when the state read THROWS', async () => {
        containerSvc.getState.mockRejectedValue(new Error('redis unreachable'));

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container.status).toBe('running');
        expect(detail.container.previewUrl).toBe('http://localhost:8104/');
    });

    // Rule 2 — a 'failed' state is written only when NO lane came up, so it is a
    // safe terminal signal to surface over the row's (deliberately still-running) status.
    it("reports status 'failed' when the container state is failed, without touching the row", async () => {
        containerSvc.getState.mockResolvedValue({ status: 'failed' });

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container.status).toBe('failed');
        // The row itself is untouched — it stays 'running' for the reaper + Code panel.
        expect(repo.findContainerByProject).toHaveBeenCalledWith('p1');
        expect(detail.container.port).toBe(8104);
    });

    // Rule 3 — the known DUAL shape: mobile lane up, website lane dead.
    it('nulls previewUrl when the state has a mobilePort but NO web port', async () => {
        containerSvc.getState.mockResolvedValue({
            status: 'running',
            mobilePort: 51234,
            mobilePreviewUrl: 'https://mobile-p1.preview.test/',
        });

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container.previewUrl).toBeNull();
        // The Mobile tab still works, and `port` is untouched.
        expect(detail.container.mobilePreviewUrl).toBe('https://mobile-p1.preview.test/');
        expect(detail.container.status).toBe('running');
        expect(detail.container.port).toBe(8104);
    });

    // FIX-1c — mobileLane surfaces the dual mobile-lane lifecycle independent
    // of mobilePreviewUrl, so it must NOT be gated on state.mobilePort the way
    // mobilePreviewUrl is (that would hide 'starting'/'failed' exactly while
    // there is no URL yet either way — the only time the frontend needs them).
    it("surfaces mobileLane: 'starting' from the watcher even with no mobilePort/mobilePreviewUrl yet", async () => {
        containerSvc.getState.mockResolvedValue({
            status: 'running',
            port: 8104,
            mobileLane: 'starting',
        });

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container.mobileLane).toBe('starting');
        expect(detail.container.mobilePreviewUrl).toBeNull();
    });

    it("surfaces mobileLane: 'failed' the same way", async () => {
        containerSvc.getState.mockResolvedValue({
            status: 'running',
            port: 8104,
            mobileLane: 'failed',
        });

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container.mobileLane).toBe('failed');
    });

    it("surfaces mobileLane: 'ready' alongside a live mobilePreviewUrl", async () => {
        containerSvc.getState.mockResolvedValue({
            status: 'running',
            port: 8104,
            mobilePort: 51234,
            mobilePreviewUrl: 'https://mobile-p1.preview.test/',
            mobileLane: 'ready',
        });

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container.mobileLane).toBe('ready');
        expect(detail.container.mobilePreviewUrl).toBe('https://mobile-p1.preview.test/');
    });

    it('defaults mobileLane to null — backward compatible with a Redis miss / older state shape', async () => {
        containerSvc.getState.mockResolvedValue({ status: 'running', port: 8104 });

        const detail = await svc.getDetail('p1', 'u1');

        expect(detail.container.mobileLane).toBeNull();
    });

    it('keeps previewUrl in every OTHER shape (web port present, or no mobile lane)', async () => {
        // Web lane live, no mobile lane.
        containerSvc.getState.mockResolvedValue({ status: 'running', port: 8104 });
        expect((await svc.getDetail('p1', 'u1')).container.previewUrl).toBe(
            'http://localhost:8104/',
        );

        // Both lanes live — a dual project with a working website.
        containerSvc.getState.mockResolvedValue({
            status: 'running',
            port: 8104,
            mobilePort: 51234,
            mobilePreviewUrl: 'https://mobile-p1.preview.test/',
        });
        expect((await svc.getDetail('p1', 'u1')).container.previewUrl).toBe(
            'http://localhost:8104/',
        );

        // No web port AND no mobile lane: not the dual shape, so no veto — the row
        // stays authoritative (e.g. a state written before the port was registered).
        containerSvc.getState.mockResolvedValue({ status: 'running' });
        expect((await svc.getDetail('p1', 'u1')).container.previewUrl).toBe(
            'http://localhost:8104/',
        );
    });

    it('never reads the state for a non-running row', async () => {
        repo.findContainerByProject.mockResolvedValue(
            makeContainerRow({ status: 'stopped', preview_port: 8104 }),
        );

        const detail = await svc.getDetail('p1', 'u1');

        expect(containerSvc.getState).not.toHaveBeenCalled();
        expect(detail.container.status).toBe('stopped');
        expect(detail.container.previewUrl).toBeNull();
    });
});

describe('ProjectsService.patch', () => {
    let repo: {
        findByIdForUser: ReturnType<typeof vi.fn>;
        renameProject: ReturnType<typeof vi.fn>;
        setStarred: ReturnType<typeof vi.fn>;
    };
    let svc: ProjectsService;

    beforeEach(() => {
        repo = {
            findByIdForUser: vi.fn(),
            renameProject: vi.fn(),
            setStarred: vi.fn(),
        };
        svc = new ProjectsService(
            repo as unknown as ProjectsRepository,
            makeContainerSvc(),
            makeStorage(),
            makeLogger(),
            makeResumeSvc(),
        );
    });

    it('throws PROJECT_NOT_FOUND when findByIdForUser returns null', async () => {
        repo.findByIdForUser.mockResolvedValue(null);

        await expect(
            svc.patch('p1', 'u1', { title: 'New title' }),
        ).rejects.toMatchObject({
            code: 'PROJECT_NOT_FOUND',
            statusCode: 404,
        });
        expect(repo.renameProject).not.toHaveBeenCalled();
        expect(repo.setStarred).not.toHaveBeenCalled();
    });

    it('performs ownership check via findByIdForUser(projectId, userId)', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));

        await svc.patch('p1', 'u1', { isStarred: true });

        expect(repo.findByIdForUser).toHaveBeenCalledWith('p1', 'u1');
    });

    it('updates star only — does not call renameProject', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));

        await svc.patch('p1', 'u1', { isStarred: true });

        expect(repo.setStarred).toHaveBeenCalledWith('p1', 'u1', true);
        expect(repo.renameProject).not.toHaveBeenCalled();
    });

    it('updates title only — does not call setStarred', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));

        await svc.patch('p1', 'u1', { title: 'Renamed' });

        expect(repo.renameProject).toHaveBeenCalledWith('p1', 'u1', 'Renamed');
        expect(repo.setStarred).not.toHaveBeenCalled();
    });

    it('updates both title and isStarred when both are provided', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));

        await svc.patch('p1', 'u1', { title: 'Renamed', isStarred: false });

        expect(repo.renameProject).toHaveBeenCalledWith('p1', 'u1', 'Renamed');
        expect(repo.setStarred).toHaveBeenCalledWith('p1', 'u1', false);
    });
});

describe('ProjectsService.deleteProject', () => {
    let repo: {
        findByIdForUser: ReturnType<typeof vi.fn>;
        deleteProject: ReturnType<typeof vi.fn>;
        findContainerByProject: ReturnType<typeof vi.fn>;
    };
    let containerSvc: ContainerService & {
        destroyProjectContainer: ReturnType<typeof vi.fn>;
    };
    let storage: StorageService & { deleteArtifact: ReturnType<typeof vi.fn> };
    let svc: ProjectsService;

    beforeEach(() => {
        repo = {
            findByIdForUser: vi.fn(),
            deleteProject: vi.fn(),
            findContainerByProject: vi.fn(),
        };
        repo.findContainerByProject.mockResolvedValue(null);
        containerSvc = makeContainerSvc() as ContainerService & {
            destroyProjectContainer: ReturnType<typeof vi.fn>;
        };
        storage = makeStorage() as StorageService & {
            deleteArtifact: ReturnType<typeof vi.fn>;
        };
        svc = new ProjectsService(
            repo as unknown as ProjectsRepository,
            containerSvc,
            storage,
            makeLogger(),
            makeResumeSvc(),
        );
    });

    it('throws PROJECT_NOT_FOUND when project is not owned by user', async () => {
        repo.findByIdForUser.mockResolvedValue(null);

        await expect(svc.deleteProject('p1', 'u1')).rejects.toMatchObject({
            code: 'PROJECT_NOT_FOUND',
            statusCode: 404,
        });
        expect(repo.deleteProject).not.toHaveBeenCalled();
        expect(containerSvc.destroyProjectContainer).not.toHaveBeenCalled();
        expect(storage.deleteArtifact).not.toHaveBeenCalled();
    });

    it('calls repo.deleteProject(projectId, userId) when owned', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));

        await svc.deleteProject('p1', 'u1');

        expect(repo.findByIdForUser).toHaveBeenCalledWith('p1', 'u1');
        expect(repo.deleteProject).toHaveBeenCalledWith('p1', 'u1');
    });

    it('destroys docker container + image when a container row exists', async () => {
        repo.findByIdForUser.mockResolvedValue(
            makeProjectRow({ id: 'p1', artifact_url: null }),
        );
        repo.findContainerByProject.mockResolvedValue(
            makeContainerRow({
                container_id: 'c1',
                image_id: 'img1',
            }),
        );

        await svc.deleteProject('p1', 'u1');

        expect(containerSvc.destroyProjectContainer).toHaveBeenCalledWith({
            containerId: 'c1',
            imageId: 'img1',
        });
    });

    it('does not call container destroy when no container row exists', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));
        repo.findContainerByProject.mockResolvedValue(null);

        await svc.deleteProject('p1', 'u1');

        expect(containerSvc.destroyProjectContainer).not.toHaveBeenCalled();
    });

    it('deletes the S3 artifact when artifact_url is set', async () => {
        repo.findByIdForUser.mockResolvedValue(
            makeProjectRow({ id: 'p1', artifact_url: 'u1/p1/g1.zip' }),
        );
        repo.findContainerByProject.mockResolvedValue(null);

        await svc.deleteProject('p1', 'u1');

        expect(storage.deleteArtifact).toHaveBeenCalledWith('u1/p1/g1.zip');
    });

    it('swallows container destroy errors (best-effort cleanup)', async () => {
        repo.findByIdForUser.mockResolvedValue(
            makeProjectRow({ id: 'p1', artifact_url: 'u1/p1/g1.zip' }),
        );
        repo.findContainerByProject.mockResolvedValue(
            makeContainerRow({ container_id: 'c1' }),
        );
        containerSvc.destroyProjectContainer.mockRejectedValueOnce(
            new Error('docker daemon unreachable'),
        );

        await expect(svc.deleteProject('p1', 'u1')).resolves.toBeUndefined();
        // Artifact cleanup still runs even when container cleanup failed.
        expect(storage.deleteArtifact).toHaveBeenCalledWith('u1/p1/g1.zip');
    });

    it('swallows artifact deletion errors (best-effort cleanup)', async () => {
        repo.findByIdForUser.mockResolvedValue(
            makeProjectRow({ id: 'p1', artifact_url: 'u1/p1/g1.zip' }),
        );
        repo.findContainerByProject.mockResolvedValue(null);
        storage.deleteArtifact.mockRejectedValueOnce(
            new Error('S3 unreachable'),
        );

        await expect(svc.deleteProject('p1', 'u1')).resolves.toBeUndefined();
        expect(repo.deleteProject).toHaveBeenCalled();
    });
});

describe('ProjectsService.resume', () => {
    let repo: {
        findByIdForUser: ReturnType<typeof vi.fn>;
    };
    let resumeSvc: ResumeService & {
        resume: ReturnType<typeof vi.fn>;
    };
    let svc: ProjectsService;

    beforeEach(() => {
        repo = { findByIdForUser: vi.fn() };
        resumeSvc = makeResumeSvc() as ResumeService & {
            resume: ReturnType<typeof vi.fn>;
        };
        svc = new ProjectsService(
            repo as unknown as ProjectsRepository,
            makeContainerSvc(),
            makeStorage(),
            makeLogger(),
            resumeSvc,
        );
    });

    it('throws PROJECT_NOT_FOUND when project is not owned by user', async () => {
        repo.findByIdForUser.mockResolvedValue(null);

        await expect(svc.resume('p1', 'u1')).rejects.toMatchObject({
            code: 'PROJECT_NOT_FOUND',
            statusCode: 404,
        });
        expect(resumeSvc.resume).not.toHaveBeenCalled();
    });

    it('returns previewUrl + port from resumeSvc.resume', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));
        resumeSvc.resume.mockResolvedValue({
            previewPort: 8123,
            backendPort: 5123,
            alreadyRunning: false,
        });

        const result = await svc.resume('p1', 'u1');

        expect(resumeSvc.resume).toHaveBeenCalledWith('p1');
        expect(result.port).toBe(8123);
        // Local: direct host:port URL using the resumed preview port.
        expect(result.previewUrl).toBe('http://localhost:8123/');
    });

    it('returns alreadyRunning ports unchanged', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));
        resumeSvc.resume.mockResolvedValue({
            previewPort: 9000,
            backendPort: 5000,
            alreadyRunning: true,
        });

        const result = await svc.resume('p1', 'u1');

        expect(result.port).toBe(9000);
    });

    it('propagates RESUME_TIMEOUT / RESUME_IN_PROGRESS errors from ResumeService', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));
        resumeSvc.resume.mockRejectedValue(
            Object.assign(new Error('Resume in progress'), {
                code: 'RESUME_IN_PROGRESS',
                statusCode: 409,
            }),
        );

        await expect(svc.resume('p1', 'u1')).rejects.toMatchObject({
            code: 'RESUME_IN_PROGRESS',
            statusCode: 409,
        });
    });
});

describe('ProjectsService.stop', () => {
    let repo: { findByIdForUser: ReturnType<typeof vi.fn> };
    let containerSvc: ContainerService & {
        stopProjectContainer: ReturnType<typeof vi.fn>;
    };
    let svc: ProjectsService;

    beforeEach(() => {
        repo = { findByIdForUser: vi.fn() };
        containerSvc = makeContainerSvc() as ContainerService & {
            stopProjectContainer: ReturnType<typeof vi.fn>;
        };
        svc = new ProjectsService(
            repo as unknown as ProjectsRepository,
            containerSvc,
            makeStorage(),
            makeLogger(),
            makeResumeSvc(),
        );
    });

    it('throws PROJECT_NOT_FOUND when project is not owned by user', async () => {
        repo.findByIdForUser.mockResolvedValue(null);

        await expect(svc.stop('p1', 'u1')).rejects.toMatchObject({
            code: 'PROJECT_NOT_FOUND',
            statusCode: 404,
        });
        expect(containerSvc.stopProjectContainer).not.toHaveBeenCalled();
    });

    it('calls containerSvc.stopProjectContainer(projectId) when owned', async () => {
        repo.findByIdForUser.mockResolvedValue(makeProjectRow({ id: 'p1' }));

        await svc.stop('p1', 'u1');

        expect(containerSvc.stopProjectContainer).toHaveBeenCalledWith('p1');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// getStatus — the 2.5s poll behind the preview pane's interstitial (T112)
// ─────────────────────────────────────────────────────────────────────────────

describe('ProjectsService.getStatus', () => {
    type LaneAnswer = { registered: boolean; source: 'registry' | 'container' | null; lanes: string[] };

    function build(previewLanes: (projectId: string) => Promise<LaneAnswer>): ProjectsService {
        const repo = {
            findByIdForMember: vi.fn().mockResolvedValue(makeProjectRow({ id: 'p1' })),
            findContainerByProject: vi
                .fn()
                .mockResolvedValue(makeContainerRow({ status: 'running', preview_port: 3000 })),
        };
        const containerSvc = makeContainerSvc();
        (containerSvc as unknown as { previewLanes: unknown }).previewLanes = previewLanes;
        return new ProjectsService(
            repo as unknown as ProjectsRepository,
            containerSvc,
            makeStorage(),
            makeLogger(),
            makeResumeSvc(),
        );
    }

    it('reports the lane the preview proxy would resolve', async () => {
        const svc = build(
            vi.fn().mockResolvedValue({ registered: true, source: 'container', lanes: ['web'] }),
        );

        await expect(svc.getStatus('p1', 'u1')).resolves.toMatchObject({
            preview: { registered: true, source: 'container', lanes: ['web'] },
        });
    });

    it('reports NOT registered while the container is up and the lane is not', async () => {
        // The window this exists for: `container.status` is `running` and the
        // readiness probe answers yes, and the proxy would still 503.
        const svc = build(
            vi.fn().mockResolvedValue({ registered: false, source: null, lanes: [] }),
        );

        const status = await svc.getStatus('p1', 'u1');
        expect(status.container.status).toBe('running');
        expect(status.preview).toEqual({ registered: false, source: null, lanes: [] });
    });

    it('does NOT 500 the poll when the lane lookup fails', async () => {
        // This is the status route the boot interstitial reads its own reason
        // from. Losing the whole answer because Redis blinked would replace a
        // sentence saying what is happening with a request that failed.
        const svc = build(vi.fn().mockRejectedValue(new Error('redis down')));

        await expect(svc.getStatus('p1', 'u1')).resolves.toMatchObject({
            preview: { registered: false, source: null, lanes: [] },
        });
    });
});
