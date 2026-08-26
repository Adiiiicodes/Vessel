// Measuring the cost and charging it are two different changes.
//
// THE DEAD WIRING. `generation.routes.ts` listened for SSE event `cost.update`
// carrying a top-level `costUsd`. Astra emits `cost_update` carrying
// `{engine, data:{cost}}`. Neither the name nor the key matched, so
// `costBuffer.mainCents` was 0 on every generation ever run — which means
// `main_gen_cost_cents` reached billing as null, `computeCreditsFromCost` took
// the `antonFallbackCostCents` branch, and every single charge carried the
// `fallback_used` reason.
//
// Repairing the listener makes a real number available. Letting that number
// BILL is a pricing decision with a blast radius in both directions, so it sits
// behind CREDITS_METERED (default false). These tests pin both sides: with the
// flag off the charge is byte-identical to the broken-listener behaviour, and
// with it on the measured cost is what prices the run.

/* eslint-disable @typescript-eslint/unbound-method --
   Standard vitest mock pattern — the spy is read off the object intentionally. */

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
import { pickRunCostFrame, renderCostUpdate, COST_UPDATE_EVENT } from '../sandbox/run-cost.js';
import { usdToCents } from '../billing/utils/cost-pricing.util.js';

function makeMocks(creditsMetered: boolean): OnStreamEndDeps {
    const childLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    return {
        repo: {
            updateOnTermination: vi.fn().mockResolvedValue(undefined),
            insertMessage: vi.fn().mockResolvedValue({}),
            containerExistsForProject: vi.fn().mockResolvedValue(true),
            incrementRefinementCount: vi.fn().mockResolvedValue(undefined),
            updateArtifactUrl: vi.fn().mockResolvedValue(undefined),
        } as unknown as ProjectsRepository,
        billingSvc: {
            deductCreditsForAction: vi.fn().mockResolvedValue({ success: true }),
        } as unknown as BillingService,
        containerSvc: { snapshotArtifact: vi.fn() } as unknown as ContainerService,
        storage: { uploadZipBufferToSupabase: vi.fn() } as unknown as StorageService,
        costBuffer: {
            // 104 cents = $1.0422, the real run-2 figure, now that the listener
            // can actually put it here.
            read: vi.fn().mockResolvedValue({ classifierCents: 2, summaryCents: 1, mainCents: 104 }),
            clear: vi.fn().mockResolvedValue(undefined),
        } as unknown as CostBuffer,
        titleGen: { generateAndPersist: vi.fn().mockResolvedValue(undefined) } as unknown as TitleGenerator,
        log: {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            child: vi.fn(() => childLog),
        } as unknown as FastifyBaseLogger,
        creditsMetered,
    };
}

const ctx: OnStreamEndContext = {
    generationId: 'gen-1',
    projectId: 'proj-1',
    userId: 'user-1',
    isRefinement: true,
    assembledContent: 'done',
    collectedEvents: [],
};

function costInputs(m: OnStreamEndDeps): Record<string, number | null> {
    const call = (m.billingSvc.deductCreditsForAction as unknown as { mock: { calls: unknown[][] } })
        .mock.calls[0];
    return (call![1] as { cost_inputs: Record<string, number | null> }).cost_inputs;
}

describe('CREDITS_METERED gates the charge, not the measurement', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('off (the default): the charge stays on the constant fallback path', async () => {
        const m = makeMocks(false);
        await new OnStreamEnd(m).handle(ctx, 'completed');
        // Null is what a structurally-zero mainCents produced before the
        // listener was repaired — so nothing about the price changes.
        expect(costInputs(m).main_gen_cost_cents).toBeNull();
    });

    it('off: the measured cost is still recorded and logged', async () => {
        // The whole point of separating the two: an operator has to be able to
        // SEE what metering would charge before switching it on.
        const m = makeMocks(false);
        await new OnStreamEnd(m).handle(ctx, 'completed');
        const childLog = (m.log.child as unknown as { mock: { results: Array<{ value: { info: ReturnType<typeof vi.fn> } }> } })
            .mock.results[0]!.value;
        const observed = childLog.info.mock.calls.find((c) => c[1] === 'cost_metered_observed');
        expect(observed).toBeDefined();
        expect((observed![0] as { main_cost_cents: number }).main_cost_cents).toBe(104);
        expect((observed![0] as { credits_metered: boolean }).credits_metered).toBe(false);
    });

    it('on: the measured cost is what prices the run', async () => {
        const m = makeMocks(true);
        await new OnStreamEnd(m).handle(ctx, 'completed');
        expect(costInputs(m)).toEqual({
            main_gen_cost_cents: 104,
            summary_cost_cents: 1,
            classifier_cost_cents: 2,
        });
    });

    it('on, but nothing measured: still the constant, never a fabricated zero', async () => {
        const m = makeMocks(true);
        (m.costBuffer.read as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
            classifierCents: 0,
            summaryCents: 0,
            mainCents: 0,
        });
        await new OnStreamEnd(m).handle(ctx, 'completed');
        expect(costInputs(m).main_gen_cost_cents).toBeNull();
    });
});

describe('mainCents is populated from a real cost_update frame', () => {
    it('reads the run total out of the frame the engine emits', () => {
        // This is the end-to-end shape of what the routes now do: take the
        // stream's frames, pick the run total, convert to integer cents, and
        // hand that to costBuffer.recordMain.
        const events = [
            { event: 'agent_progress', data: JSON.stringify({ engine: 'astra', data: {} }) },
            // A per-step frame — one opencode step of many.
            {
                event: COST_UPDATE_EVENT,
                data: JSON.stringify({
                    engine: 'astra',
                    data: { tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.0079 },
                }),
            },
            // The run total.
            {
                event: COST_UPDATE_EVENT,
                data: renderCostUpdate('anton', {
                    tokens: {
                        input: 15_446, output: 2_197, reasoning: 0,
                        cache: { read: 2_179_928, write: 0 },
                        billable: 17_643, total: 2_197_571,
                    },
                    llmUsd: 1.0422, mediaUsd: 0, cost: 1.0422, calls: 61,
                }),
            },
        ];

        const frame = pickRunCostFrame(events);
        expect(frame?.costUsd).toBe(1.0422);
        expect(usdToCents(frame?.costUsd)).toBe(104);
    });

    it('the run total wins even when a per-step frame arrives after it', () => {
        // The exact ordering that produced the bug: verification/repair turns
        // stream their own per-step frames after the total was emitted.
        const total = {
            event: COST_UPDATE_EVENT,
            data: renderCostUpdate('anton', {
                tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 }, billable: 2, total: 2 },
                llmUsd: 1.0422, mediaUsd: 0, cost: 1.0422, calls: 61,
            }),
        };
        const step = {
            event: COST_UPDATE_EVENT,
            data: JSON.stringify({ engine: 'astra', data: { tokens: { input: 1, output: 1 }, cost: 0.0079 } }),
        };
        expect(pickRunCostFrame([total, step])?.costUsd).toBe(1.0422);
    });

    it('a stream with no cost frame yields null, so the charge falls back', () => {
        expect(pickRunCostFrame([{ event: 'log', data: '{}' }])).toBeNull();
    });
});
