// OnStreamEnd — unified termination handler.
//
// Every path that ends a generation stream (clean completion, user-initiated
// stop, client disconnect, Anton error, pipeline error) routes through this
// one class. It owns:
//
//   1. Reading the running cost from Redis (classifier + summary + main)
//   2. Calling billingSvc.deductCreditsForAction — skipping on our-side
//      failures only (failed_engine / failed_pipeline / timed_out)
//   3. Computing the final projects.status — `ready` only if the container
//      handoff completed; otherwise `failed`
//   4. Persisting the assistant message + collected SSE events
//   5. On clean completion: snapshotting the refinement artifact, generating
//      the LLM title + summary (both best-effort)
//   6. Clearing the Redis cost-buffer key
//
// Per spec section 7.2.

import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { BillingService } from '../billing/billing.service.js';
import type { ContainerService } from '../sandbox/container.service.js';
import type { StorageService } from '../sandbox/storage.service.js';
import type { ProjectsRepository } from './project.repository.js';
import type { CostBuffer } from './utils/cost-buffer.util.js';
import type { TitleGenerator } from './utils/title-generator.util.js';
import type {
    ProjectStatus,
    TerminationReason,
    StreamEvent,
} from './types/project.types.js';
import { generationsTerminatedTotal } from './metrics.js';
import { SideCallRecorder, SIDE_CALL_INDEX_BASE } from '../usage/side-call-recorder.js';
import type { LlmUsageRepository } from '../usage/llm-usage.repository.js';
import {
    parseCostUpdateFrame,
    renderCostUpdate,
    type RunTokenTotals,
} from '../sandbox/run-cost.js';

export interface OnStreamEndContext {
    generationId: string;
    projectId: string;
    userId: string;
    isRefinement: boolean;
    /** Assembled assistant text — empty string is acceptable. */
    assembledContent: string;
    /** Key SSE events captured during the stream (file_write, status, etc.). */
    collectedEvents: StreamEvent[];
    /** Already-uploaded artifact URL (set by the pipeline finaliser on initial generation). */
    artifactUrl?: string;
    /**
     * Skip the credit deduction in step 2. The warm-container path already bills
     * the pre-flight estimate via `deductInBackground` (it emits no Anton-style
     * cost.update events, so the cost-buffer here would read zero anyway) — set
     * this when routing that path through onStreamEnd so it isn't double-charged.
     */
    skipBilling?: boolean;
}

export interface OnStreamEndDeps {
    repo: ProjectsRepository;
    billingSvc: BillingService;
    containerSvc: ContainerService;
    storage: StorageService;
    costBuffer: CostBuffer;
    titleGen: TitleGenerator;
    log: FastifyBaseLogger;
    /**
     * Optional Redis-cache container-state lookup (wired from the sandbox
     * container service's getState at construction). Backstop for the
     * disconnect-status decision below: `repo.containerExistsForProject` reads
     * only the `project_containers` DB row, which can lag or be momentarily
     * absent (row not yet inserted, or a spurious reconcile cleared it) while
     * Docker is fine. When present, absence of the DB row is no longer
     * automatically 'failed' — the cache is consulted as a second source
     * before giving up. Absent (undefined) preserves the exact prior
     * behavior — backward compatible.
     */
    getContainerState?: (projectId: string) => Promise<{ status?: string; port?: number } | null>;
    /**
     * Optional Redis client used ONLY for the billing-idempotency guard below
     * (STREAM-5). Absent (undefined) preserves the exact prior behavior —
     * deduction proceeds unguarded, backward compatible.
     */
    redis?: Redis;
    /**
     * Does the MEASURED main-generation cost bill, or only get recorded?
     *
     * Absent/false — the default — keeps the charge exactly where it sat while
     * the cost-buffer listener was broken: `mainCents` was structurally 0, so
     * `main_gen_cost_cents` went to billing as null and the constant fallback
     * priced every refinement. Now that the listener works, `mainCents` is real,
     * and passing it through would silently change what users pay. Repairing a
     * measurement and changing a price are two different changes; this flag is
     * the seam. See CREDITS_METERED in config/env.ts.
     */
    creditsMetered?: boolean | undefined;
    /**
     * The ledger, for two jobs.
     *
     * WRITE — non-engine spend made inside this handler, currently only the
     * post-completion title-generation call (step 6 below).
     *
     * READ — the roll-up that the persisted assistant message quotes (step 5).
     * The chat card is rendered from `project_messages.content`, and that string
     * was whatever the LAST SSE event happened to carry. Reading the ledger here
     * makes the persisted number the same query the usage panel runs, so they
     * cannot disagree no matter what the stream did.
     *
     * Absent ⇒ both degrade to the pre-existing behaviour: the title call still
     * runs (untracked), and the message keeps the stream-derived content.
     */
    llmUsage?: Pick<LlmUsageRepository, 'insertCallEvents' | 'getGenerationTotals'>;
}

/** Best-effort de-dupe key TTL — long enough to outlive any retry window. */
const BILLING_DEDUPE_TTL_SECONDS = 60 * 60 * 48;

export class OnStreamEnd {
    constructor(private readonly deps: OnStreamEndDeps) {}

    async handle(
        ctx: OnStreamEndContext,
        reason: TerminationReason,
    ): Promise<void> {
        const { repo, billingSvc, containerSvc, storage, costBuffer, titleGen } = this.deps;
        // Child logger so every line emitted from this handler carries the
        // generation/project/user trio for ops correlation. Spec 12.4.
        const log = this.deps.log.child({
            generationId: ctx.generationId,
            projectId: ctx.projectId,
            userId: ctx.userId,
        });
        const logCtx = { reason };

        // Metrics: bump the termination counter immediately so even a thrown
        // error below still reflects the attempt.
        generationsTerminatedTotal.labels(reason).inc();

        // 1. Read final running cost. Missing fields read as zero — the
        //    deduction path tolerates all-zero cost (it just bills the
        //    fallback amount through the action-type table).
        const cost = await costBuffer.read(ctx.generationId).catch((err: unknown) => {
            log.warn({ err, ...logCtx }, 'on_stream_end_cost_read_failed');
            return { classifierCents: 0, summaryCents: 0, mainCents: 0 };
        });
        // What the run actually cost, whether or not it bills. This was 0 on
        // every generation until the cost-buffer listener was repaired, so every
        // charge fell through to the constant and logged `fallback_used`.
        if (cost.mainCents > 0) {
            log.info(
                {
                    ...logCtx,
                    main_cost_cents: cost.mainCents,
                    credits_metered: this.deps.creditsMetered === true,
                },
                'cost_metered_observed',
            );
        }

        // 2. Deduct credits — skip ONLY on our-side failures. User stops and
        //    client disconnects still bill (the user received partial value).
        const shouldDeduct =
            !ctx.skipBilling &&
            reason !== 'failed_engine' &&
            reason !== 'failed_pipeline' &&
            reason !== 'completed_no_preview' &&
            // An internal engine/proxy time-limit fired — not a user action.
            // The user got a stuck-then-killed run; never bill for that.
            reason !== 'timed_out';
        if (shouldDeduct) {
            // Billing-idempotency guard (STREAM-5): onStreamEnd.handle and the
            // warm path's deductInBackground can both fire for the same
            // generation (finally blocks racing a slow request, a retried
            // termination, etc.). Reserve the charge in Redis BEFORE calling out
            // to billing — only when reserved do we deduct. Placed INSIDE
            // `shouldDeduct` so a skipped deduction never consumes the key. Any
            // Redis failure (including no client wired) proceeds unguarded
            // rather than risk blocking a legitimate charge.
            let alreadyDeducted = false;
            if (this.deps.redis) {
                try {
                    const acquired = await this.deps.redis.set(
                        `billing:gen:${ctx.generationId}:deducted`,
                        '1',
                        'EX',
                        BILLING_DEDUPE_TTL_SECONDS,
                        'NX',
                    );
                    alreadyDeducted = acquired === null;
                } catch (err) {
                    log.warn({ err, ...logCtx }, 'billing_dedupe_check_failed');
                }
            }
            if (alreadyDeducted) {
                log.warn({ ...logCtx }, 'deduction_skipped_duplicate');
            } else {
                try {
                    const result = await billingSvc.deductCreditsForAction(ctx.userId, {
                        action_type: ctx.isRefinement ? 'revision' : 'full_web_app',
                        project_id: ctx.projectId,
                        // What this charge paid for. Makes the usage panel's
                        // credits figure an exact join instead of a project +
                        // time-window guess, and puts a reference on the ledger
                        // row (both columns used to be written NULL).
                        generation_id: ctx.generationId,
                        cost_inputs: {
                            // Gated: see `creditsMetered`. Off ⇒ null, which is
                            // what a structurally-zero mainCents produced before
                            // the listener was fixed, so the charge is unchanged.
                            main_gen_cost_cents:
                                this.deps.creditsMetered && cost.mainCents > 0
                                    ? cost.mainCents
                                    : null,
                            summary_cost_cents: cost.summaryCents > 0 ? cost.summaryCents : null,
                            classifier_cost_cents: cost.classifierCents > 0 ? cost.classifierCents : null,
                        },
                    });
                    if (!result.success) {
                        log.warn(
                            { ...logCtx, result },
                            'on_stream_end_deduction_returned_failure',
                        );
                    }
                } catch (err) {
                    log.error({ err, ...logCtx }, 'on_stream_end_deduction_failed');
                }
            }
        }

        // 3. Compute project status.
        //    - completed                                    → ready
        //    - failed_engine / failed_pipeline / timed_out   → failed
        //    - user stop / client disconnect                → ready iff container
        //      exists (DB row OR, when wired, the Redis container-state cache —
        //      see deps.getContainerState)
        let projectStatus: ProjectStatus;
        if (reason === 'completed') {
            projectStatus = 'ready';
        } else if (reason === 'completed_no_preview') {
            // Generated successfully but the live preview never became healthy
            // (an unhealable build error). Usable + refinable code; surfaced as a
            // warning rather than 'ready' so a broken preview isn't silently
            // reported as fully complete. This run's billing is skipped above.
            projectStatus = 'ready_with_warnings';
        } else if (
            (reason === 'failed_engine' || reason === 'failed_pipeline' || reason === 'timed_out') &&
            !ctx.isRefinement
        ) {
            projectStatus = 'failed';
        } else {
            // User stop / client disconnect — OR a FAILED REFINEMENT. A refine
            // that fails must NOT fail an already-generated project: the prior
            // generation's code is still intact and usable. Stay 'ready' as long
            // as the container still exists (else 'failed').
            let hasContainer = await repo
                .containerExistsForProject(ctx.projectId)
                .catch((err: unknown) => {
                    log.warn({ err, ...logCtx }, 'on_stream_end_container_check_failed');
                    return false;
                });
            // The DB row check alone can false-negative: a disconnect firing
            // before the project_containers row is inserted (or after a
            // spurious reconcile) reads no row while Docker is fine — landing
            // 'failed' on a perfectly healthy container. When available,
            // consult the Redis-cache container state as a second source
            // before giving up. 'running' / 'building' / 'queued' all mean the
            // container exists in some lifecycle stage (the cache has no
            // separate 'provisioning' value — 'building' is its equivalent);
            // only when BOTH sources say nothing do we call it 'failed'.
            if (!hasContainer && this.deps.getContainerState) {
                const cached = await this.deps.getContainerState(ctx.projectId).catch((err: unknown) => {
                    log.warn({ err, ...logCtx }, 'on_stream_end_container_state_lookup_failed');
                    return null;
                });
                if (cached?.status === 'running' || cached?.status === 'provisioning' || cached?.status === 'queued' || cached?.status === 'building') {
                    hasContainer = true;
                }
            }
            projectStatus = hasContainer ? 'ready' : 'failed';
        }

        // 4. Update the workspace row AND close the run. artifact_url is only
        //    written on clean completion (a refinement that completes will
        //    overwrite below). The generation id IS the run id — 0007's backfill
        //    reused the existing uuids so every telemetry row already keyed by
        //    one still points at the right run.
        const update: {
            status: ProjectStatus;
            termination_reason: TerminationReason;
            artifact_url?: string;
        } = {
            status: projectStatus,
            termination_reason: reason,
        };
        if (reason === 'completed' && ctx.artifactUrl) {
            update.artifact_url = ctx.artifactUrl;
        }
        try {
            await repo.updateOnTermination(ctx.projectId, update, ctx.generationId);
        } catch (err) {
            log.error({ err, ...logCtx }, 'on_stream_end_update_project_failed');
        }

        // 5. Persist the assistant message — only when we have at least some
        //    content or buffered events. Empty messages serve no purpose and
        //    would clutter the chat history.
        //
        //    THE COST ON THIS ROW COMES FROM THE LEDGER, NOT FROM THE STREAM.
        //    See `applyLedgerCost` for why.
        if (ctx.assembledContent.length > 0 || ctx.collectedEvents.length > 0) {
            const persisted = await this.applyLedgerCost(ctx, log, logCtx);
            try {
                await repo.insertMessage({
                    projectId: ctx.projectId,
                    role: 'assistant',
                    content: persisted.content,
                    streamEvents: persisted.streamEvents,
                    generationId: ctx.generationId,
                });
            } catch (err) {
                log.error({ err, ...logCtx }, 'on_stream_end_insert_message_failed');
            }
        }

        // 6. On clean completion only: refinement snapshot + LLM title.
        if (reason === 'completed') {
            if (ctx.isRefinement) {
                try {
                    await repo.incrementRefinementCount(ctx.projectId);
                } catch (err) {
                    log.warn({ err, ...logCtx }, 'on_stream_end_increment_refinement_failed');
                }
                try {
                    const zipBuffer = await containerSvc.snapshotArtifact(ctx.projectId);
                    const { zipKey } = await storage.uploadZipBufferToSupabase(
                        ctx.projectId,
                        ctx.userId,
                        ctx.generationId,
                        zipBuffer,
                    );
                    await repo.updateArtifactUrl(ctx.projectId, zipKey);
                } catch (err) {
                    log.warn({ err, ...logCtx }, 'on_stream_end_snapshot_failed');
                }
            }
            // generateAndPersist is best-effort by design (it catches internally),
            // but wrap in try anyway for defense-in-depth.
            //
            // The title call is a paid model call outside the engine turn — tag
            // and flush it to the same ledger the engine's own calls go to,
            // exactly like generation.routes.ts's warm path does for its own
            // pre-engine calls (see side-call-recorder.ts). Best-effort: a
            // ledger write must never affect a generation that already finished.
            const sideCalls = new SideCallRecorder({
                generationId: ctx.generationId,
                projectId: ctx.projectId,
                userId: ctx.userId,
                isRefinement: ctx.isRefinement,
                // ITS OWN BAND. This recorder is a SECOND one for the same
                // generation — the pipeline already wrote its own side calls
                // from -1 down. Both starting at -1 meant this one's rows hit
                // the (generation_id, call_index) unique index and were dropped
                // by ON CONFLICT DO NOTHING, silently: the title call has never
                // once reached the ledger.
                startIndex: SIDE_CALL_INDEX_BASE.postStream,
            });
            try {
                await titleGen.generateAndPersist(ctx.projectId, (u) => sideCalls.record('title_generation', u));
            } catch (err) {
                log.warn({ err, ...logCtx }, 'on_stream_end_title_failed');
            }
            if (this.deps.llmUsage) {
                const sideRows = sideCalls.drain();
                if (sideRows.length > 0) {
                    await this.deps.llmUsage.insertCallEvents(sideRows).catch((err: unknown) =>
                        log.warn({ err, ...logCtx }, 'side_call_ledger_write_failed'),
                    );
                }
            }
        }

        // 7. Drop the Redis cost-buffer key.
        try {
            await costBuffer.clear(ctx.generationId);
        } catch (err) {
            log.warn({ err, ...logCtx }, 'on_stream_end_cost_clear_failed');
        }
    }

    /**
     * Make the PERSISTED turn quote the ledger, not the last frame that happened
     * to arrive.
     *
     * THE BUG. The chat card is rendered from `project_messages.content`, and
     * that string is `buildAssembledContent(events)` — i.e. the raw `data` of the
     * last SSE event, whatever it was. On an Astra turn the last event is
     * routinely a `cost_update`, so the persisted content is a telemetry frame
     * and the frontend formats it into "Generation complete — 16k tokens ·
     * $0.0079" (`messageContentFormat.ts`). Which frame won was decided by wire
     * ORDER: a per-step frame from a verification/repair turn always followed the
     * run-total frame, so the card quoted ONE opencode step. Measured on
     * generation feb1c2c2 (2026-08-02): card "$0.0079 · 16k", ledger $1.0422 /
     * 2,197,571 tokens — the usage panel and the chat bubble describing the same
     * run by two orders of magnitude apart.
     *
     * The emission order is fixed separately (pipeline.service.ts now emits the
     * run total after the gates). This is the part that cannot regress: at WRITE
     * TIME the roll-up is re-read from `llm_call_events` — the same query the
     * usage panel runs — and stamped onto the row. No ordering, no listener, no
     * frame can put a different number in front of the user afterwards.
     *
     * Two edits, both conservative:
     *   * `content` is replaced ONLY when it already IS a cost frame. A turn that
     *     ended on real prose or a `pipeline_complete` payload keeps it — this
     *     must not overwrite a message a user reads.
     *   * `stream_events` gets exactly one `cost_update` entry carrying the
     *     ledger total, replacing any the stream produced.
     *
     * Best-effort throughout: a generation that has already finished must never
     * fail on a reporting read.
     */
    private async applyLedgerCost(
        ctx: OnStreamEndContext,
        log: FastifyBaseLogger,
        logCtx: Record<string, unknown>,
    ): Promise<{ content: string; streamEvents: StreamEvent[] }> {
        const fallback = { content: ctx.assembledContent, streamEvents: ctx.collectedEvents };
        if (!this.deps.llmUsage) return fallback;

        let totals: Awaited<ReturnType<LlmUsageRepository['getGenerationTotals']>>;
        try {
            totals = await this.deps.llmUsage.getGenerationTotals(ctx.generationId);
        } catch (err) {
            log.warn({ err, ...logCtx }, 'on_stream_end_ledger_read_failed');
            return fallback;
        }
        // No rows at all is not "this cost $0" — it is "we recorded nothing".
        // Stamping a zero here would be a false claim on the user's chat history.
        if (!totals.hasData) return fallback;

        const tokens: RunTokenTotals = {
            input: totals.inputTokens,
            // `completion_tokens` already carries output + reasoning, so
            // reasoning is counted there and must not be added again.
            output: totals.completionTokens,
            reasoning: 0,
            cache: { read: totals.cachedInputTokens, write: totals.cacheCreationTokens },
            billable: totals.inputTokens + totals.completionTokens,
            total: totals.totalTokens,
        };
        const llmUsd = Number(totals.costUsd ?? 0);
        if (!Number.isFinite(llmUsd)) return fallback;

        // fal media rows live in the SAME ledger (see side-call-recorder), so
        // they are already inside `llmUsd` — reporting mediaUsd separately here
        // would double it.
        const frame = renderCostUpdate(
            'astra',
            { tokens, llmUsd, mediaUsd: 0, cost: llmUsd, calls: totals.numCalls },
            ctx.isRefinement,
        );

        const wasCostFrame = parseCostUpdateFrame(ctx.assembledContent) !== null;
        const streamEvents: StreamEvent[] = [
            ...ctx.collectedEvents.filter((e) => e.type !== 'cost_update'),
            { type: 'cost_update', costUsd: llmUsd, ts: new Date().toISOString() },
        ];

        log.info(
            {
                ...logCtx,
                ledger_cost_usd: llmUsd,
                ledger_billable_tokens: tokens.billable,
                ledger_calls: totals.numCalls,
                content_replaced: wasCostFrame,
            },
            'persisted_turn_cost_from_ledger',
        );

        return { content: wasCostFrame ? frame : ctx.assembledContent, streamEvents };
    }
}
