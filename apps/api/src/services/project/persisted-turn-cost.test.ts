// The number the CHAT CARD shows must be the number the USAGE PANEL shows.
//
// THE BUG. `project_messages.content` is `buildAssembledContent(events)` — the
// raw `data` of the last SSE event. On an Astra turn that is routinely a
// `cost_update` frame, which the frontend formats into "Generation complete —
// 16k tokens · $0.0079" (messageContentFormat.ts). Which frame won was decided
// by wire ORDER, and a per-step frame from a verification/repair turn always
// arrived after the run-total one. Measured on generation feb1c2c2
// (2026-08-02): the card said "$0.0079 · 16k" for a run whose ledger holds
// $1.0422 and 2,197,571 tokens.
//
// The emission order is fixed in pipeline.service.ts. These tests pin the part
// that cannot regress with it: at WRITE TIME the roll-up is re-read from
// `llm_call_events` — the same query the usage panel runs — so no ordering,
// listener or frame can put a different number in front of the user afterwards.

/* eslint-disable @typescript-eslint/unbound-method --
   Standard vitest mock pattern — `expect(m.repo.fn)` reads the spy off the
   object intentionally; `this` is never invoked on it. */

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
import type { GenerationTotals } from '../usage/llm-usage.repository.js';

/** The real run-2 numbers: what the ledger held for generation feb1c2c2. */
const LEDGER: GenerationTotals = {
    generationId: 'gen-1',
    projectId: 'proj-1',
    hasData: true,
    isRefinement: false,
    numCalls: 61,
    inputTokens: 15_446,
    cachedInputTokens: 2_179_928,
    cacheCreationTokens: 0,
    promptTokens: 2_195_374,
    completionTokens: 2_197,
    totalTokens: 2_197_571,
    costUsd: '1.042200',
    firstCallAt: null,
    lastCallAt: null,
};

/** What the stream left behind: one opencode step out of dozens. */
const PER_STEP_FRAME = JSON.stringify({
    engine: 'astra',
    data: { tokens: { input: 15_800, output: 1_843, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.0079 },
});

function makeMocks(totals: GenerationTotals | Error = LEDGER): OnStreamEndDeps {
    const repo = {
        updateOnTermination: vi.fn().mockResolvedValue(undefined),
        insertMessage: vi.fn().mockResolvedValue({}),
        containerExistsForProject: vi.fn().mockResolvedValue(true),
        incrementRefinementCount: vi.fn().mockResolvedValue(undefined),
        updateArtifactUrl: vi.fn().mockResolvedValue(undefined),
    } as unknown as ProjectsRepository;

    const childLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    return {
        repo,
        billingSvc: {
            deductCreditsForAction: vi.fn().mockResolvedValue({ success: true }),
        } as unknown as BillingService,
        containerSvc: { snapshotArtifact: vi.fn() } as unknown as ContainerService,
        storage: { uploadZipBufferToSupabase: vi.fn() } as unknown as StorageService,
        costBuffer: {
            read: vi.fn().mockResolvedValue({ classifierCents: 0, summaryCents: 0, mainCents: 0 }),
            clear: vi.fn().mockResolvedValue(undefined),
        } as unknown as CostBuffer,
        titleGen: { generateAndPersist: vi.fn().mockResolvedValue(undefined) } as unknown as TitleGenerator,
        log: {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            child: vi.fn(() => childLog),
        } as unknown as FastifyBaseLogger,
        llmUsage: {
            insertCallEvents: vi.fn().mockResolvedValue(0),
            getGenerationTotals:
                totals instanceof Error
                    ? vi.fn().mockRejectedValue(totals)
                    : vi.fn().mockResolvedValue(totals),
        },
    };
}

function makeCtx(overrides: Partial<OnStreamEndContext> = {}): OnStreamEndContext {
    return {
        generationId: 'gen-1',
        projectId: 'proj-1',
        userId: 'user-1',
        isRefinement: false,
        assembledContent: PER_STEP_FRAME,
        collectedEvents: [{ type: 'status', value: 'ok', ts: '2026-08-02T00:00:00Z' }],
        ...overrides,
    };
}

/** The single insertMessage call's arguments. */
function persisted(m: OnStreamEndDeps): { content: string; streamEvents: unknown[] } {
    const call = (m.repo.insertMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
    return call![0] as { content: string; streamEvents: unknown[] };
}

describe('the persisted turn quotes the ledger', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('replaces a per-step cost frame with the ledger roll-up', async () => {
        const m = makeMocks();
        await new OnStreamEnd(m).handle(makeCtx(), 'completed');

        const body = JSON.parse(persisted(m).content) as {
            data: { cost: number; tokens: { billable: number; total: number }; calls: number };
        };
        // EXACTLY the ledger sum — not the $0.0079 the stream left behind.
        expect(body.data.cost).toBe(1.0422);
        expect(body.data.tokens.total).toBe(2_197_571);
        expect(body.data.tokens.billable).toBe(15_446 + 2_197);
        expect(body.data.calls).toBe(61);
    });

    it('keeps cache reads out of the billable figure but reports them', async () => {
        // Folding cache.read into "tokens" at full weight is what made the
        // headline simultaneously too big to be the billable input and too
        // small to be the context processed.
        const m = makeMocks();
        await new OnStreamEnd(m).handle(makeCtx(), 'completed');
        const body = JSON.parse(persisted(m).content) as {
            data: { tokens: { billable: number; cache: { read: number } } };
        };
        expect(body.data.tokens.cache.read).toBe(2_179_928);
        expect(body.data.tokens.billable).toBeLessThan(body.data.tokens.cache.read);
    });

    it('never overwrites real assistant prose', async () => {
        // A turn that ended on a message a user reads must keep it — the rewrite
        // is only for a row whose content is already telemetry.
        const m = makeMocks();
        await new OnStreamEnd(m).handle(
            makeCtx({ assembledContent: 'Built your landing page with a hero and pricing table.' }),
            'completed',
        );
        expect(persisted(m).content).toBe('Built your landing page with a hero and pricing table.');
    });

    it('puts exactly one ledger-derived cost_update on stream_events', async () => {
        const m = makeMocks();
        await new OnStreamEnd(m).handle(
            makeCtx({
                collectedEvents: [
                    { type: 'status', value: 'ok', ts: 't' },
                    { type: 'cost_update', costUsd: 0.0079, ts: 't' },
                    { type: 'cost_update', costUsd: 0.0031, ts: 't' },
                ],
            }),
            'completed',
        );
        const costs = persisted(m).streamEvents.filter(
            (e) => (e as { type: string }).type === 'cost_update',
        );
        expect(costs).toHaveLength(1);
        expect((costs[0] as { costUsd: number }).costUsd).toBe(1.0422);
        // The non-cost events survive untouched.
        expect(persisted(m).streamEvents).toHaveLength(2);
    });

    it('a generation with no ledger rows is not stamped with a fabricated $0', async () => {
        // "We recorded nothing" and "this cost nothing" are different claims and
        // only one of them is true.
        const m = makeMocks({ ...LEDGER, hasData: false, numCalls: 0, costUsd: null });
        await new OnStreamEnd(m).handle(makeCtx(), 'completed');
        expect(persisted(m).content).toBe(PER_STEP_FRAME);
    });

    it('a ledger read failure leaves the turn exactly as the stream produced it', async () => {
        const m = makeMocks(new Error('db down'));
        await new OnStreamEnd(m).handle(makeCtx(), 'completed');
        expect(persisted(m).content).toBe(PER_STEP_FRAME);
    });

    it('without a ledger wired the behaviour is unchanged', async () => {
        const m = makeMocks();
        delete (m as { llmUsage?: unknown }).llmUsage;
        await new OnStreamEnd(m).handle(makeCtx(), 'completed');
        expect(persisted(m).content).toBe(PER_STEP_FRAME);
    });

    it('marks a refinement as one on the persisted frame', async () => {
        // The frame carries `isRefinement` outright because the only signal a
        // chat client otherwise has is turn ORDER, which is wrong for a project
        // whose first generation was resumed.
        const m = makeMocks({ ...LEDGER, isRefinement: true });
        await new OnStreamEnd(m).handle(makeCtx({ isRefinement: true }), 'completed');
        const body = JSON.parse(persisted(m).content) as { data: { isRefinement: boolean; final: boolean } };
        expect(body.data.isRefinement).toBe(true);
        expect(body.data.final).toBe(true);
    });
});
