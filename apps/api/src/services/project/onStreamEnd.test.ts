// OnStreamEnd — unit tests with every collaborator mocked.
//
// Per spec section 7.2 — verify that each termination reason routes through
// the correct combination of deduct / status / message-persist / snapshot /
// title-gen / clear actions.

/* eslint-disable @typescript-eslint/unbound-method --
   Standard vitest mock pattern — `expect(m.repo.fn)` reads the spy off
   the object intentionally; `this` is never invoked on it. */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { OnStreamEnd } from './onStreamEnd.js';
import type { OnStreamEndContext, OnStreamEndDeps } from './onStreamEnd.js';
import type { ProjectsRepository } from './project.repository.js';
import type { BillingService } from '../billing/billing.service.js';
import type { ContainerService } from '../sandbox/container.service.js';
import type { StorageService } from '../sandbox/storage.service.js';
import type { CostBuffer } from './utils/cost-buffer.util.js';
import type { TitleGenerator } from './utils/title-generator.util.js';

function makeMocks(): OnStreamEndDeps {
    const repo = {
        updateOnTermination: vi.fn().mockResolvedValue(undefined),
        insertMessage: vi.fn().mockResolvedValue({}),
        containerExistsForProject: vi.fn().mockResolvedValue(true),
        incrementRefinementCount: vi.fn().mockResolvedValue(undefined),
        updateArtifactUrl: vi.fn().mockResolvedValue(undefined),
    } as unknown as ProjectsRepository;

    const billingSvc = {
        deductCreditsForAction: vi.fn().mockResolvedValue({ success: true }),
    } as unknown as BillingService;

    const containerSvc = {
        snapshotArtifact: vi.fn().mockResolvedValue(Buffer.from('zipbytes')),
    } as unknown as ContainerService;

    const storage = {
        uploadZipBufferToSupabase: vi.fn().mockResolvedValue({ zipKey: 'u/p/g.zip' }),
    } as unknown as StorageService;

    const costBuffer = {
        read: vi.fn().mockResolvedValue({
            classifierCents: 5,
            summaryCents: 10,
            mainCents: 80,
        }),
        clear: vi.fn().mockResolvedValue(undefined),
    } as unknown as CostBuffer;

    const titleGen = {
        generateAndPersist: vi.fn().mockResolvedValue(undefined),
    } as unknown as TitleGenerator;

    const childLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const log = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        child: vi.fn(() => childLog),
    } as unknown as FastifyBaseLogger;

    return { repo, billingSvc, containerSvc, storage, costBuffer, titleGen, log };
}

function makeCtx(overrides: Partial<OnStreamEndContext> = {}): OnStreamEndContext {
    return {
        generationId: 'gen-1',
        projectId: 'proj-1',
        userId: 'user-1',
        isRefinement: false,
        assembledContent: 'assembled assistant text',
        collectedEvents: [{ type: 'status', value: 'ok', ts: '2026-05-14T00:00:00Z' }],
        ...overrides,
    };
}

describe('OnStreamEnd', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('on completed: deducts, marks ready, persists message, clears buffer, generates title', async () => {
        const m = makeMocks();
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx({ artifactUrl: 'u/p/g.zip' }), 'completed');

        expect(m.billingSvc.deductCreditsForAction).toHaveBeenCalledWith(
            'user-1',
            expect.objectContaining({
                action_type: 'full_web_app',
                project_id: 'proj-1',
                cost_inputs: {
                    // NULL, not the buffer's 80 — see `creditsMetered`. The
                    // measured cost is recorded and logged, but the charge stays
                    // on the constant-fallback path until an operator flips
                    // CREDITS_METERED. See the metered-charge tests.
                    main_gen_cost_cents: null,
                    summary_cost_cents: 10,
                    classifier_cost_cents: 5,
                },
            }),
        );
        // The third argument is the RUN. `updateOnTermination` writes the run
        // row and the workspace's cache of it in one statement since 0007, and
        // the generation id IS the run id.
        expect(m.repo.updateOnTermination).toHaveBeenCalledWith(
            'proj-1',
            {
                status: 'ready',
                termination_reason: 'completed',
                artifact_url: 'u/p/g.zip',
            },
            'gen-1',
        );
        expect(m.repo.insertMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                projectId: 'proj-1',
                role: 'assistant',
                generationId: 'gen-1',
            }),
        );
        expect(m.titleGen.generateAndPersist).toHaveBeenCalledWith('proj-1', expect.any(Function));
        expect(m.costBuffer.clear).toHaveBeenCalledWith('gen-1');
        // Not a refinement → no snapshot
        expect(m.containerSvc.snapshotArtifact).not.toHaveBeenCalled();
        expect(m.repo.incrementRefinementCount).not.toHaveBeenCalled();
    });

    it('on failed_engine: does NOT deduct, marks failed', async () => {
        const m = makeMocks();
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx(), 'failed_engine');

        expect(m.billingSvc.deductCreditsForAction).not.toHaveBeenCalled();
        expect(m.repo.updateOnTermination).toHaveBeenCalledWith('proj-1', {
            status: 'failed',
            termination_reason: 'failed_engine',
        }, 'gen-1');
        expect(m.titleGen.generateAndPersist).not.toHaveBeenCalled();
        expect(m.costBuffer.clear).toHaveBeenCalledWith('gen-1');
    });

    it('on failed_pipeline: does NOT deduct, marks failed, no title gen', async () => {
        const m = makeMocks();
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx(), 'failed_pipeline');

        expect(m.billingSvc.deductCreditsForAction).not.toHaveBeenCalled();
        expect(m.repo.updateOnTermination).toHaveBeenCalledWith(
            'proj-1',
            expect.objectContaining({ status: 'failed', termination_reason: 'failed_pipeline' }),
            'gen-1',
        );
        expect(m.titleGen.generateAndPersist).not.toHaveBeenCalled();
    });

    it('on aborted_by_user with container: deducts, marks ready', async () => {
        const m = makeMocks();
        (m.repo.containerExistsForProject as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx(), 'aborted_by_user');

        expect(m.billingSvc.deductCreditsForAction).toHaveBeenCalled();
        expect(m.repo.updateOnTermination).toHaveBeenCalledWith('proj-1', {
            status: 'ready',
            termination_reason: 'aborted_by_user',
        }, 'gen-1');
        // No title-gen for non-completed termination
        expect(m.titleGen.generateAndPersist).not.toHaveBeenCalled();
    });

    it('on aborted_by_user WITHOUT container: deducts, marks failed', async () => {
        const m = makeMocks();
        (m.repo.containerExistsForProject as ReturnType<typeof vi.fn>).mockResolvedValueOnce(false);
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx(), 'aborted_by_user');

        expect(m.billingSvc.deductCreditsForAction).toHaveBeenCalled();
        expect(m.repo.updateOnTermination).toHaveBeenCalledWith('proj-1', {
            status: 'failed',
            termination_reason: 'aborted_by_user',
        }, 'gen-1');
    });

    it('on client_disconnect with container: deducts, marks ready', async () => {
        const m = makeMocks();
        (m.repo.containerExistsForProject as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx(), 'client_disconnect');

        expect(m.billingSvc.deductCreditsForAction).toHaveBeenCalled();
        expect(m.repo.updateOnTermination).toHaveBeenCalledWith(
            'proj-1',
            expect.objectContaining({ status: 'ready', termination_reason: 'client_disconnect' }),
            'gen-1',
        );
    });

    it('on client_disconnect WITHOUT container: deducts, marks failed', async () => {
        const m = makeMocks();
        (m.repo.containerExistsForProject as ReturnType<typeof vi.fn>).mockResolvedValueOnce(false);
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx(), 'client_disconnect');

        expect(m.repo.updateOnTermination).toHaveBeenCalledWith(
            'proj-1',
            expect.objectContaining({ status: 'failed', termination_reason: 'client_disconnect' }),
            'gen-1',
        );
    });

    it('on refinement completed: increments refinement count, snapshots, uploads, updates artifact', async () => {
        const m = makeMocks();
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx({ isRefinement: true }), 'completed');

        expect(m.repo.incrementRefinementCount).toHaveBeenCalledWith('proj-1');
        expect(m.containerSvc.snapshotArtifact).toHaveBeenCalledWith('proj-1');
        expect(m.storage.uploadZipBufferToSupabase).toHaveBeenCalledWith(
            'proj-1',
            'user-1',
            'gen-1',
            expect.any(Buffer),
        );
        expect(m.repo.updateArtifactUrl).toHaveBeenCalledWith('proj-1', 'u/p/g.zip');
        expect(m.titleGen.generateAndPersist).toHaveBeenCalled();
    });

    it('action_type is "revision" for refinements', async () => {
        const m = makeMocks();
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx({ isRefinement: true }), 'completed');

        expect(m.billingSvc.deductCreditsForAction).toHaveBeenCalledWith(
            'user-1',
            expect.objectContaining({ action_type: 'revision' }),
        );
    });

    it('skips message insert when assembledContent is empty AND no events captured', async () => {
        const m = makeMocks();
        const handler = new OnStreamEnd(m);

        await handler.handle(
            makeCtx({ assembledContent: '', collectedEvents: [] }),
            'completed',
        );

        expect(m.repo.insertMessage).not.toHaveBeenCalled();
        // Other steps still happen
        expect(m.billingSvc.deductCreditsForAction).toHaveBeenCalled();
        expect(m.repo.updateOnTermination).toHaveBeenCalled();
        expect(m.costBuffer.clear).toHaveBeenCalled();
    });

    it('inserts message when content is empty but events are present', async () => {
        const m = makeMocks();
        const handler = new OnStreamEnd(m);

        await handler.handle(
            makeCtx({
                assembledContent: '',
                collectedEvents: [{ type: 'file_write', path: 'a.ts', ts: 'x' }],
            }),
            'completed',
        );

        expect(m.repo.insertMessage).toHaveBeenCalled();
    });

    it('cost = 0 maps to null cost_inputs so billing falls back to action-type pricing', async () => {
        const m = makeMocks();
        (m.costBuffer.read as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
            classifierCents: 0,
            summaryCents: 0,
            mainCents: 0,
        });
        const handler = new OnStreamEnd(m);

        await handler.handle(makeCtx(), 'completed');

        expect(m.billingSvc.deductCreditsForAction).toHaveBeenCalledWith(
            'user-1',
            expect.objectContaining({
                cost_inputs: {
                    main_gen_cost_cents: null,
                    summary_cost_cents: null,
                    classifier_cost_cents: null,
                },
            }),
        );
    });

    it('does not throw if deduct rejects', async () => {
        const m = makeMocks();
        (m.billingSvc.deductCreditsForAction as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error('wallet down'),
        );
        const handler = new OnStreamEnd(m);

        await expect(handler.handle(makeCtx(), 'completed')).resolves.toBeUndefined();
        // Subsequent steps still happen
        expect(m.repo.updateOnTermination).toHaveBeenCalled();
        expect(m.costBuffer.clear).toHaveBeenCalled();
    });

    it('does not throw if snapshot upload fails on refinement', async () => {
        const m = makeMocks();
        (m.storage.uploadZipBufferToSupabase as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error('s3 down'),
        );
        const handler = new OnStreamEnd(m);

        await expect(
            handler.handle(makeCtx({ isRefinement: true }), 'completed'),
        ).resolves.toBeUndefined();
        expect(m.repo.updateArtifactUrl).not.toHaveBeenCalled();
        // Title-gen still runs
        expect(m.titleGen.generateAndPersist).toHaveBeenCalled();
        expect(m.costBuffer.clear).toHaveBeenCalled();
    });
});
