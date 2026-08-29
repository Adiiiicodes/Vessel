// Project route handlers — GET list, GET detail, PATCH, DELETE, POST
// resume/stop, and POST /:id/prompt (Astra refinement; container-aware SSE).

import { randomUUID, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { AppError } from '@vessel/shared';
import { ProjectsService } from '../project.service.js';
import { ProjectsRepository } from '../project.repository.js';
import {
    ListQuerySchema,
    ListResponseSchema,
    ProjectDetailSchema,
    ProjectStatusResponseSchema,
    PatchBodySchema,
    MessageResponseSchema,
    ResumeResponseSchema,
    PromptBodySchema,
    IdParamsSchema,
} from '../types/project.dto.js';
import type { ListQuery, PatchBody, PromptBody } from '../types/project.dto.js';
import type { TerminationReason } from '../types/project.types.js';
import type { AttachmentRecord } from '../../generation/attachment.repository.js';
import { BillingService } from '../../billing/billing.service.js';
import { CostBuffer } from '../utils/cost-buffer.util.js';
import { OnStreamEnd } from '../onStreamEnd.js';
import { TitleGenerator } from '../utils/title-generator.util.js';
import { LlmUsageRepository } from '../../usage/llm-usage.repository.js';
import { GenerationReplayBuffer } from '../../generation/utils/generation-replay-buffer.util.js';
import { GenerationEventStore } from '../../generation/utils/generation-event-store.js';
import {
    writeSseHeaders,
    startSseHeartbeat,
    mapToStreamEvents,
    buildAssembledContent,
} from '../../generation/utils/sse-persist.util.js';
import type { SseEvent } from '../../generation/summary.util.js';
import { terminalReasonForTermination } from '../../sandbox/pipeline.service.js';
import { pickRunCostFrame } from '../../sandbox/run-cost.js';
import { usdToCents } from '../../billing/utils/cost-pricing.util.js';
import { runPreBuildQuestionGate } from '../../generation/questions/pre-build-gate.js';

export interface ProjectRoutesOptions {
    /**
     * Register `GET /` — the paginated, filtered, container-joined list.
     *
     * FALSE under `/workspaces`, and not because the list is unwanted there.
     * `GET /workspaces` ALREADY EXISTS with different semantics: a bare array of
     * everything the caller can reach, capped at 200, with no pagination and no
     * container state, and its own header says it is not a replacement for this
     * one. Two incompatible list shapes cannot share a URL, and reconciling them
     * is a pagination task rather than a rename — so the other nine routes move
     * to `/workspaces/:id/*` and this one stays where it is.
     */
    readonly includeList?: boolean;
}

export async function projectRoutes(
    fastify: FastifyInstance,
    opts: ProjectRoutesOptions = {},
): Promise<void> {
    // The frontend's apiRequest always sets Content-Type: application/json,
    // even on POST routes that send no body (e.g. /resume, /stop). Fastify's
    // built-in JSON parser rejects an empty body with that content type → 400.
    // Override the parser inside this plugin scope to tolerate empty bodies
    // and handle both string and Buffer inputs (xior/fetch may deliver either).
    fastify.removeContentTypeParser('application/json');
    fastify.addContentTypeParser(
        'application/json',
        { parseAs: 'buffer' },
        (_req: { headers: Record<string, unknown> }, body: Buffer, done: (err: Error | null, result?: unknown) => void) => {
            const str = (body instanceof Buffer) ? body.toString('utf8') : String(body ?? '');
            if (!str.trim()) {
                done(null, undefined);
                return;
            }
            try {
                done(null, JSON.parse(str));
            } catch (err) {
                done(err as Error, undefined);
            }
        },
    );

    const repo = new ProjectsRepository(fastify.db);
    const svc = new ProjectsService(
        repo,
        fastify.containerService,
        fastify.storageService,
        fastify.log,
        fastify.resumeService,
    );

    // Refinement dependencies — the same objects generation.routes wires for the
    // initial-generation streaming path, so a refine turn persists + bills
    // identically through OnStreamEnd (isRefinement: true).
    const billingSvc = new BillingService(fastify.db, fastify.log, fastify.redis);
    const costBuffer = new CostBuffer(fastify.redis);
    // Durable event log — same tee as the initial-generation path, so a refine
    // turn's transcript survives the Redis TTL too.
    const eventStore = new GenerationEventStore(fastify.db, fastify.log);
    const replayBuffer = new GenerationReplayBuffer(
        fastify.redis,
        fastify.config.docker.containerTtlMinutes * 60,
        eventStore,
    );
    const titleGen = new TitleGenerator({
        repo,
        log: fastify.log,
        apiKey: fastify.config.openrouter.apiKey,
        model: fastify.config.openrouter.model,
        timeoutMs: fastify.config.openrouter.timeoutMs,
        appUrl: fastify.config.github.frontendUrl,
    });
    const onStreamEnd = new OnStreamEnd({
        repo,
        billingSvc,
        containerSvc: fastify.containerService,
        storage: fastify.storageService,
        costBuffer,
        titleGen,
        log: fastify.log,
        // Backstop for the disconnect-status decision: the DB row check alone
        // can false-negative on a disconnect that races the
        // project_containers INSERT. See onStreamEnd.ts step 3.
        getContainerState: (projectId: string) => fastify.containerService.getState(projectId),
        // Billing-idempotency guard (STREAM-5) — see onStreamEnd.ts step 2.
        redis: fastify.redis,
        // Attributes the post-refinement title-generation call to the ledger,
        // and supplies the roll-up the persisted turn quotes (onStreamEnd step 5).
        llmUsage: new LlmUsageRepository(fastify.db),
        // Off by default — the measured cost is recorded and logged either way;
        // this decides whether it charges. See CREDITS_METERED in config/env.ts.
        creditsMetered: fastify.config.billing.creditsMetered,
    });

    // ─── GET /projects ───────────────────────────────────────────────────────
    // Registered only under the deprecated prefix — see ProjectRoutesOptions.
    if (opts.includeList !== false) {
        fastify.get<{ Querystring: ListQuery }>(
            '/',
            {
                preHandler: [fastify.authenticate],
                schema: {
                    querystring: ListQuerySchema,
                    response: { 200: ListResponseSchema },
                },
            },
            async (request, reply) => {
                const result = await svc.listForUser(request.userId!, request.query);
                return reply.send(result);
            },
        );
    }

    // ─── GET /projects/:id ───────────────────────────────────────────────────
    fastify.get<{ Params: { id: string } }>(
        '/:id',
        {
            preHandler: [fastify.authenticate],
            schema: { response: { 200: ProjectDetailSchema } },
        },
        async (request, reply) => {
            const detail = await svc.getDetail(request.params.id, request.userId!);
            return reply.send(detail);
        },
    );

    // ─── GET /projects/:id/status ────────────────────────────────────────────
    // Slim counterpart to GET /projects/:id for the 5s workspace poll — project
    // row + container row only, no message history/stream events (BACKEND.md
    // entry 10). Same ownership-404 behavior as the sibling routes.
    fastify.get<{ Params: { id: string } }>(
        '/:id/status',
        {
            preHandler: [fastify.authenticate],
            schema: { response: { 200: ProjectStatusResponseSchema } },
        },
        async (request, reply) => {
            const status = await svc.getStatus(request.params.id, request.userId!);
            return reply.send(status);
        },
    );

    // ─── PATCH /projects/:id ─────────────────────────────────────────────────
    fastify.patch<{ Params: { id: string }; Body: PatchBody }>(
        '/:id',
        {
            preHandler: [fastify.authenticate],
            schema: {
                body: PatchBodySchema,
                response: { 200: MessageResponseSchema },
            },
        },
        async (request, reply) => {
            await svc.patch(
                request.params.id,
                request.userId!,
                request.body,
            );
            return reply.send({ message: 'ok' });
        },
    );

    // ─── DELETE /projects/:id ────────────────────────────────────────────────
    fastify.delete<{ Params: { id: string } }>(
        '/:id',
        {
            schema: { params: IdParamsSchema },
            preHandler: [fastify.authenticate],
        },
        async (request, reply) => {
            await svc.deleteProject(request.params.id, request.userId!);
            return reply.status(204).send();
        },
    );

    // ─── POST /projects/:id/resume ───────────────────────────────────────────
    // Routes through ProjectsService.resume (ownership check + ResumeService +
    // ResumeResponseSchema-shaped result). Service AppErrors carry their real
    // status + code — map them through the same way sandbox.routes.ts does so
    // CONTAINER_NOT_RESUMABLE (409), RESUME_IN_PROGRESS (202), RESUME_LOCK_BUSY
    // (503), READINESS_TIMEOUT (504), WARM_POOL_EXHAUSTED (503) surface as
    // themselves instead of collapsing to a generic 500.
    fastify.post<{ Params: { id: string } }>(
        '/:id/resume',
        {
            preHandler: [fastify.authenticate],
            schema: { response: { 200: ResumeResponseSchema } },
        },
        async (request, reply) => {
            try {
                const result = await svc.resume(request.params.id, request.userId!);
                return reply.status(200).send(result);
            } catch (err) {
                const e = err as { code?: string; statusCode?: number; message?: string };
                return reply
                    .status(e.statusCode ?? 500)
                    .send({ error: { code: e.code ?? 'INTERNAL', message: e.message ?? 'resume failed' } });
            }
        },
    );

    // ─── POST /projects/:id/stop ─────────────────────────────────────────────
    fastify.post<{ Params: { id: string } }>(
        '/:id/stop',
        {
            preHandler: [fastify.authenticate],
        },
        async (request, reply) => {
            await svc.stop(request.params.id, request.userId!);
            return reply.status(204).send();
        },
    );

    // ─── POST /projects/:id/cancel ───────────────────────────────────────────
    // Cancel a project's CURRENTLY-RUNNING generation by projectId. The frontend
    // can't always know the generationId (e.g. a first-generation handed off
    // from the home page), so this resolves the project's active generationId
    // and delegates to the same cancel mechanism as
    // POST /generate/plan/:generationId/cancel. Idempotent: returns 200 with
    // cancelled:false when no generation is in flight.
    fastify.post<{ Params: { id: string } }>(
        '/:id/cancel',
        {
            preHandler: [fastify.authenticate],
        },
        async (request, reply) => {
            const userId = request.userId!;
            const projectId = request.params.id;

            // Ownership gate — 404 (not 403) so a caller can't probe which
            // project ids exist, mirroring /prompt and /prompt/events.
            const project = await repo.findByIdForUser(projectId, userId);
            if (!project) {
                throw new AppError('Project not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
            }

            // Resolve the project's active generation (inverse of the
            // gen:<gid>:project binding, written at prepare). None in flight is a
            // valid, idempotent outcome — not an error.
            const generationId = await fastify.sandboxPipeline.getActiveGenerationForProject(projectId);
            if (!generationId) {
                return reply.status(200).send({ cancelled: false, reason: 'no_active_generation' });
            }

            // NOTE: the in-process inFlight AbortController map lives in the
            // generation-routes closure and is not reachable from here. The
            // engine-side cancel + container-state flip below are what actually
            // stop the work (the agent's task survives a dropped SSE socket and
            // is stopped by the container-state flip), so they suffice without
            // the local abort. The streaming handler still
            // observes the 'cancelled' container state and emits the terminal
            // pipeline_cancelled + done to the live stream.
            await fastify.sandboxPipeline.cancelEnginePipeline(projectId, generationId);
            return reply.status(200).send({ cancelled: true, generationId });
        },
    );

    // ─── POST /projects/:id/prompt ───────────────────────────────────────────
    // Astra refinement (web + mobile) — container-aware SSE. Resume the container
    // if stopped, await the in-container opencode (Astra) health, then drive one
    // refinement turn over HTTP via runRefinementAstra — which continues the
    // project's opencode session when it is provably still live in the running
    // engine (probed, then gated on context headroom — see sandbox/session-reuse.ts)
    // and otherwise opens a fresh one primed with a deterministic workspace index.
    // Either way the change is applied to /app and dehydrated back to the project
    // volume so it survives the next resume. Relay
    // events to the browser + tee them to the replay buffer, then unify
    // termination through OnStreamEnd (isRefinement: true) so the prompt + agent
    // log persist and survive reload. Reconnect/replay via GET /:id/prompt/events.
    fastify.post<{ Params: { id: string }; Body: PromptBody }>(
        '/:id/prompt',
        {
            preHandler: [fastify.authenticate],
            // SSE is written raw via reply.raw — no response schema (it would try
            // to validate/serialize the streamed body).
            schema: { body: PromptBodySchema },
        },
        async (request, reply) => {
            const userId = request.userId!;
            const projectId = request.params.id;
            const { prompt } = request.body;

            const project = await repo.findByIdForUser(projectId, userId);
            if (!project) {
                throw new AppError('Project not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
            }

            // Wave C — image-context refine. Resolve + ownership-validate any
            // attached reference images BEFORE the lock/SSE start so a foreign or
            // unknown attachment_id fails fast as a clean JSON 4xx instead of
            // surfacing mid-stream (mirrors generation.routes.ts). The resolved
            // records are staged + transcribed + folded into the refine prompt
            // inside runRefinementAstra (best-effort there).
            let resolvedAttachments: AttachmentRecord[] = [];
            if (request.body.attachment_ids && request.body.attachment_ids.length > 0) {
                try {
                    resolvedAttachments = await fastify.attachmentService.resolveForGeneration(
                        userId,
                        request.body.attachment_ids,
                    );
                } catch (err) {
                    if (err instanceof AppError) {
                        return reply.status(err.statusCode).send(err.toJSON());
                    }
                    throw err;
                }
            }
            // Web AND mobile refine through the same in-container Astra (opencode)
            // path below — there is no separate engine anymore. The old
            // REFINE_ENGINE_MISMATCH guard (which rejected engine==='mobile' and
            // pointed at a Python Dax refine pipeline) is gone: that pipeline
            // never existed under Astra, and mobile refine is identical to web
            // refine here, just driven with platform 'mobile'.

            // Concurrency lock — a refine can run for minutes, so widen the TTL
            // beyond the old 30s stub value.
            const lockKey = `prompt:${projectId}`;
            const lockToken = randomBytes(16).toString('hex');
            const acquired = await fastify.redis.set(lockKey, lockToken, 'PX', 30 * 60_000, 'NX');
            if (acquired !== 'OK') {
                throw new AppError('Another prompt is already streaming', {
                    code: 'PROMPT_IN_FLIGHT',
                    statusCode: 409,
                });
            }
            const releaseLock = async (): Promise<void> => {
                const lua = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
                try {
                    await fastify.redis.eval(lua, 1, lockKey, lockToken);
                } catch (err) {
                    request.log.warn({ err, lockKey }, 'refinement_lock_release_failed');
                }
            };

            const generationId = randomUUID();
            const abort = new AbortController();
            // The comment further down used to claim POST /projects/:id/cancel
            // was "the only caller of abort.abort() for this generationId" — it
            // never could be: `abort` is a local in this closure and that route
            // is a different handler. Registering it centrally makes the claim
            // true (and survives the cancel landing on another PM2 worker, via
            // the registry's durable-marker poll). Released in `finally`.
            fastify.sandboxPipeline.registerInFlightGeneration(generationId, projectId, abort);
            let sseStarted = false;
            const collectedSseEvents: SseEvent[] = [];
            // Monotonic per-turn SSE `id:` counter (Phase 5 / T6) — see the
            // matching comment in generation.routes.ts for why a request-local
            // counter is safe across PM2 workers here.
            let sseSeq = 0;

            // Persist the user's prompt up-front so the chat history is correct
            // even if the stream dies mid-flight.
            try {
                await repo.insertMessage({ projectId, role: 'user', content: prompt, streamEvents: [], generationId });
            } catch (err) {
                request.log.warn({ err, projectId, generationId }, 'refine_user_message_failed');
            }

            // Reset the replay buffer for THIS turn before the first event.
            await replayBuffer.begin(projectId, generationId);

            const writeSse = (event: string, data: unknown): void => {
                sseSeq += 1;
                const record = `id: ${sseSeq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
                if (!reply.raw.writableEnded) reply.raw.write(record);
                void replayBuffer.append(projectId, event, record);
            };
            const startSse = (): void => {
                if (sseStarted) return;
                sseStarted = true;
                writeSseHeaders(reply);
                writeSse('project', { projectId, engine: 'WEB' });
                writeSse('pipeline_start', { data: { project_id: projectId } });
            };
            // Relay each engine event to the browser AND accumulate it for DB
            // persistence (the left-panel agent log). The terminal `done` is
            // emitted by the route itself below, so skip the engine's.
            const REFINE_SKIP = new Set(['done']);
            const forwardEngineEvent = (eventName: string, data: string): void => {
                collectedSseEvents.push({ event: eventName, data });
                if (REFINE_SKIP.has(eventName)) return;
                const body = data.length ? data.split('\n').map((l) => `data: ${l}`).join('\n') : 'data:';
                sseSeq += 1;
                const record = `id: ${sseSeq}\nevent: ${eventName}\n${body}\n\n`;
                if (!reply.raw.writableEnded) reply.raw.write(record);
                void replayBuffer.append(projectId, eventName, record);
            };

            // Phase 3 / T1 (disconnect ≠ cancel): a mid-run socket close must
            // NOT abort the refine — reloading the project page mid-refine
            // used to kill a paid revision server-side. runRefinementAstra
            // keeps driving to completion regardless of socket state (writeSse
            // above already no-ops on a dead socket and keeps teeing to the
            // replay buffer), and GET /:id/prompt/events tails it to `done` on
            // reconnect. POST /projects/:id/cancel (above) remains the only
            // caller of abort.abort() for this generationId.
            let clientDisconnected = false;
            const onClientClose = (): void => {
                // A close firing after the response has fully ended is the
                // OS-level teardown of a finished stream (reply.raw.end()
                // below re-fires 'close'), not a real disconnect.
                if (reply.raw.writableEnded) return;
                // Logging/metrics only — must never gate billing or the
                // termination outcome.
                clientDisconnected = true;
            };
            request.raw.on('close', onClientClose);

            let terminationReason: TerminationReason = 'failed_pipeline';
            /** Wall clock for the terminal-event safety net in `finally`. */
            const refineStartedAt = Date.now();

            // OPEN THE STREAM BEFORE THE RESUME, NOT AFTER.
            //
            // startSse() used to sit after steps 1+2 below. On a project whose
            // container had been reaped, those two steps are a cold resume —
            // hydrate + engine boot, ~153s measured — during which this response
            // wrote ZERO bytes. Cloudflare cuts an origin that has been idle
            // ~100s and serves the browser its own error page, which has no
            // CORS headers: the tab logged `No 'Access-Control-Allow-Origin'` +
            // net::ERR_FAILED, nginx logged the POST as 499, and the user sat on
            // a dead UI for the whole refine (the work completed fine and only
            // appeared after a manual reload; the backend never even noticed,
            // logging clientDisconnected:false).
            //
            // Headers + the intro frames now go out at t=0, and the keep-alive
            // runs for the WHOLE turn — the resume is not the only silent
            // stretch, the verification build and dehydrateWorkspace at the end
            // of a refine are too.
            startSse();
            const stopHeartbeat = startSseHeartbeat(reply);
            try {
                // 1. Ensure the container is running (idempotent; resumes if stopped).
                //    Minutes on a cold resume — say so, rather than showing an
                //    open-but-empty feed.
                writeSse('status', { phase: 'resuming', text: 'Preparing your project…' });
                await svc.resume(projectId, userId);

                // 2. Resolve the live container address + await the in-container
                //    Astra service (the only thing actually running there now).
                const row = await fastify.containerService.getProjectContainerRow(projectId);
                if (!row?.container_id) throw new Error('no live container after resume');
                const endpoints = await fastify.containerService.getContainerEndpoints(row.container_id);
                if (!endpoints?.host) throw new Error('could not resolve container engine endpoints');
                await fastify.sandboxPipeline.waitForEngineServices(endpoints.host, endpoints.ports);

                // 3. Drive the refinement against the in-container Astra
                //    (opencode). No conversation history is threaded through here,
                //    because runRefinementAstra decides for itself whether the
                //    engine still HAS that history: a persisted session id is only
                //    resumable while the process that created it holds it open, so
                //    it is probed rather than assumed (sandbox/session-reuse.ts).
                //    Live and under the context ceiling ⇒ the turn continues the
                //    build conversation; otherwise it opens a fresh session with a
                //    deterministic workspace index (sandbox/project-context.ts) so
                //    it still does not re-read the tree. The change is applied to
                //    /app and dehydrated back to the project volume so it survives
                //    the next stop/resume.
                // Astra clarifying questions — pre-build gate (CONTRACT.md), refine
                // scope. Runs before the refinement is driven. Fail-open: any
                // failure resolves to the original prompt. The ambiguous-prompt
                // wait it can block on is covered by the route-wide heartbeat
                // started above — it used to start a temporary one of its own,
                // which was the only keep-alive this route ever had.
                let enginePrompt = prompt;
                try {
                    const gate = await runPreBuildQuestionGate(prompt, projectId, generationId, {
                        redis: fastify.redis,
                        log: request.log,
                        openrouter: {
                            apiKey: fastify.config.openrouter.apiKey,
                            model: fastify.config.openrouter.questionsModel,
                            timeoutMs: fastify.config.openrouter.questionsTimeoutMs,
                            appUrl: fastify.config.github.frontendUrl,
                        },
                        emitter: { emit: (wireEvent, durableEvent, payload) => {
                            // Capture for DB persistence too — mirrors forwardEngineEvent
                            // above. Without this, project_messages.stream_events never
                            // saw astra_question/astra_question_resolved, so a completed
                            // refine turn's chat history silently dropped the question
                            // summary that the live feed (fed from generation_events)
                            // rendered.
                            collectedSseEvents.push({ event: wireEvent, data: JSON.stringify(payload) });
                            sseSeq += 1;
                            const record = `id: ${sseSeq}\nevent: ${wireEvent}\ndata: ${JSON.stringify(payload)}\n\n`;
                            if (!reply.raw.writableEnded) reply.raw.write(record);
                            void replayBuffer.append(projectId, durableEvent, record);
                        } },
                        isCancelled: () => abort.signal.aborted,
                    });
                    if (gate.promptSuffix) enginePrompt = prompt + gate.promptSuffix;
                } catch (err) {
                    request.log.warn({ err, projectId, generationId }, 'astra_questions_pre_build_gate_failed_open');
                }

                const result = await fastify.sandboxPipeline.runRefinementAstra({
                    containerId: row.container_id,
                    bridgeIp: endpoints.host,
                    port: endpoints.ports.agent,
                    // P1 — the refine turn runs a verification build against the LIVE
                    // preview. Hand the dev-server port down so the pipeline can probe
                    // it afterwards and restart it if the build took it down.
                    previewPort: row.preview_port ?? undefined,
                    // 'mobile' → mobile, 'web'/'both' → web (matches the initial
                    // gen's platform mapping so the session's persisted platform
                    // isn't clobbered on the onSessionId re-persist).
                    platform: project.engine === 'mobile' ? 'mobile' : 'web',
                    projectId,
                    runId: generationId,
                    userId,
                    prompt: enginePrompt,
                    // Wave C — reference images staged + transcribed + Unsplash-sourced
                    // and folded into the engine prompt inside runRefinementAstra.
                    attachments: resolvedAttachments,
                    onEvent: forwardEngineEvent,
                    abortSignal: abort.signal,
                });

                if (result.outcome === 'completed') {
                    terminationReason = 'completed';
                    writeSse('pipeline_complete', { ok: true, engines: ['astra'] });
                    await fastify.containerService.touchActivity(projectId).catch(() => undefined);
                } else if (result.outcome === 'cancelled') {
                    terminationReason = 'aborted_by_user';
                    writeSse('pipeline_cancelled', { engine: 'WEB' });
                } else {
                    terminationReason = 'failed_pipeline';
                    writeSse('pipeline_error', { error: 'refine_failed', reason: 'Astra refine produced no clean terminal' });
                }
            } catch (err) {
                request.log.error({ err, projectId, generationId }, 'refine_failed');
                terminationReason = 'failed_pipeline';
                // Belt-and-braces: startSse now runs before this try, so the
                // stream is always open by here.
                if (!sseStarted) startSse();
                writeSse('pipeline_error', {
                    error: 'refine_failed',
                    reason: err instanceof Error ? err.message : String(err),
                });
            } finally {
                // Stop BEFORE the terminal `done` + end(), so no keep-alive can
                // race a write onto a closing socket.
                stopHeartbeat();
                fastify.sandboxPipeline.releaseInFlightGeneration(generationId);
                // EXACTLY ONE generation_terminal, on EVERY exit — see the
                // matching call in generation.routes.ts. `runRefinementAstra`
                // emits its terminal event straight-line at the end of the
                // method, so anything that throws first leaves the run with no
                // terminal record and an undrained side-call recorder.
                await fastify.sandboxPipeline.ensureGenerationTerminal({
                    projectId,
                    runId: generationId,
                    userId,
                    reason: terminalReasonForTermination(terminationReason),
                    startedAt: refineStartedAt,
                });
                if (sseStarted) {
                    writeSse('done', {});
                    if (!reply.raw.writableEnded) reply.raw.end();
                }
                // WHAT THIS REFINEMENT ACTUALLY COST, from its own stream.
                //
                // Nothing has ever written `mainCents` for a refinement, so
                // onStreamEnd read 0 and every revision billed the fallback
                // constant. The engine emits a run-total `cost_update`
                // (renderCostUpdate, read back from `llm_call_events`) among the
                // per-step ones; `pickRunCostFrame` takes the one that claims to
                // be the total rather than whichever arrived last.
                //
                // Recorded unconditionally; whether it CHARGES is the
                // CREDITS_METERED decision, gated inside onStreamEnd.
                const observed = pickRunCostFrame(collectedSseEvents);
                if (observed?.costUsd != null) {
                    const cents = usdToCents(observed.costUsd);
                    if (cents !== null) {
                        await costBuffer.recordMain(generationId, cents).catch((err: unknown) => {
                            request.log.warn({ err, generationId }, 'cost_buffer_main_record_failed');
                        });
                    }
                }
                // Unified termination: persist the assistant message + stream_events,
                // set status (a FAILED refine keeps the project 'ready' — see
                // onStreamEnd), bill the revision + increment the refinement count +
                // regenerate the title on a clean completion only. No skipBilling:
                // OnStreamEnd bills 'revision' on completion and never on failure.
                try {
                    await onStreamEnd.handle(
                        {
                            generationId,
                            projectId,
                            userId,
                            isRefinement: true,
                            assembledContent: buildAssembledContent(collectedSseEvents),
                            collectedEvents: mapToStreamEvents(collectedSseEvents),
                        },
                        terminationReason,
                    );
                } catch (err) {
                    request.log.error({ err, generationId }, 'refine_on_stream_end_failed');
                }
                // Metrics: surface whether the socket dropped mid-refine. Per
                // Phase 3 / T1 a disconnect must not change the outcome, so this
                // is observability only — terminationReason is decided above.
                request.log.info(
                    { projectId, generationId, terminationReason, clientDisconnected },
                    'refine_completed',
                );
                request.raw.off('close', onClientClose);
                await releaseLock();
            }
            return;
        },
    );

    // ─── GET /projects/:id/prompt/events ─────────────────────────────────────
    // Replay/tail the buffered refine SSE for a reconnecting client (mirrors
    // /generate/plan/events/:projectId). Stops at the terminal `done` event.
    fastify.get<{ Params: { id: string } }>(
        '/:id/prompt/events',
        { preHandler: [fastify.authenticate] },
        async (request, reply) => {
            const projectId = request.params.id;
            const project = await repo.findByIdForUser(projectId, request.userId!);
            if (!project) {
                throw new AppError('Project not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
            }
            // Phase 5 / T6: honor Last-Event-ID so a reconnect only gets events
            // it hasn't already seen. No header → 0 → full replay (back-compat).
            // Parsed before the buffer check because the durable fallback needs
            // the same cursor.
            const lastEventIdRaw = request.headers['last-event-id'] ?? '0';
            const parsedLastEventId = Number(
                Array.isArray(lastEventIdRaw) ? lastEventIdRaw[0] : lastEventIdRaw,
            );
            const lastEventId =
                Number.isFinite(parsedLastEventId) && parsedLastEventId > 0
                    ? Math.floor(parsedLastEventId)
                    : 0;

            if (!(await replayBuffer.exists(projectId))) {
                // Redis buffer gone — serve the durable log so a reload still
                // renders the turn instead of an empty feed. Finite by
                // definition (nothing live to tail), so emit and terminate.
                let persisted: string[] = [];
                try {
                    persisted = await eventStore.recordsForReplay(projectId, lastEventId);
                } catch (err) {
                    request.log.warn({ err, projectId }, 'refine_events_replay_fallback_failed');
                }

                if (persisted.length === 0) {
                    return reply.status(404).send({ detail: 'No buffered events found for this project' });
                }

                writeSseHeaders(reply);
                for (const record of persisted) {
                    if (reply.raw.writableEnded) break;
                    reply.raw.write(record);
                }
                if (!reply.raw.writableEnded) {
                    // The client stops reconnecting only on the terminal `done`.
                    if (!persisted.some((r) => /^event: done$/m.test(r))) {
                        reply.raw.write('event: done\ndata: {"source":"persisted"}\n\n');
                    }
                    reply.raw.end();
                }
                return;
            }

            writeSseHeaders(reply);
            // The tail below blocks on XREAD and writes nothing while the
            // engine is quiet, so a proxy idle timeout severed this connection
            // and the client reconnected in a loop. Mirrors the live path.
            const stopReplayHeartbeat = startSseHeartbeat(reply);
            const replayAbort = new AbortController();
            request.raw.on('close', () => replayAbort.abort());

            try {
                await replayBuffer.replay(
                    projectId,
                    lastEventId,
                    (_event, record) => {
                        if (reply.raw.writableEnded) return false;
                        reply.raw.write(record);
                        return true;
                    },
                    replayAbort.signal,
                );
            } finally {
                stopReplayHeartbeat();
            }
            if (!reply.raw.writableEnded) reply.raw.end();
            return;
        },
    );
}
