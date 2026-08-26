// Partial App Generation routes — the /generate/partial/* flow (all authenticated).
// M1 skeleton: POST /session (create) + GET /session/:id (rehydrate) are live; the
// analyze/interview/confirm/generate/deliver endpoints are registered but return 501
// until their owning M1 tasks land. Registered under the /generate/partial prefix.

import type { FastifyInstance } from 'fastify';
import { AppError } from '@vessel/shared';
import { PartialGenContract } from '../../../contracts/v1/partial-gen.contract.js';
import { ProjectsRepository } from '../../project/project.repository.js';
import { GitHubService } from '../../github/github.service.js';
import { allowedFromStates } from '../partial-gen.repository.js';
import type {
    CreateSessionBody,
    SessionResponse,
    AnalyzeStreamBody,
    UnderstandingBody,
    AnswersBody,
    ConfirmBody,
    ConvertConfirmBody,
    GenerateStreamBody,
    DeliverBody,
    InterviewStepResponse,
    ConfirmResponse,
    ConvertConfirmResponse,
} from '../types/partial-gen.dto.js';
import type { PartialGenSessionRow } from '../types/partial-gen.types.js';
import { withPersistedSpecDefaults, type ConversionLlmDeps } from '../../conversion/index.js';
import { createLlmPhraser } from '../partial/planner.js';
import { signPreviewToken, previewCookieName } from '../../../utils/preview-token.util.js';
import {
    createSseRecorder,
    createReplayBridge,
    replayBufferedSse,
    type PartialSseKind,
} from './partial-sse-buffer.js';
import { GenerationReplayBuffer } from '../utils/generation-replay-buffer.util.js';
import { GenerationEventStore } from '../utils/generation-event-store.js';
import { runPreBuildQuestionGate } from '../questions/pre-build-gate.js';
import { SideCallRecorder } from '../../usage/side-call-recorder.js';
import { LlmUsageRepository } from '../../usage/llm-usage.repository.js';
import { writeSseHeaders, startSseHeartbeat } from '../utils/sse-persist.util.js';

/** Map a DB row (Date timestamps) to the JSON response shape (ISO strings). */
function rowToSessionResponse(row: PartialGenSessionRow): SessionResponse {
    return {
        id: row.id,
        project_id: row.project_id,
        mode: row.mode,
        user_prompt: row.user_prompt,
        // Backfill fields a spec persisted before `sourceData` / `ItemColor.textColor`
        // existed cannot have. The TypeBox mirror marks them required, and a required
        // key missing from an `anyOf` branch is a hard fast-json-stringify error — so
        // without this a historical convert session 500s on re-read instead of
        // rendering. See withPersistedSpecDefaults.
        conversion_spec: withPersistedSpecDefaults(row.conversion_spec),
        source_repo_full_name: row.source_repo_full_name,
        source_branch: row.source_branch,
        base_commit_sha: row.base_commit_sha,
        status: row.status,
        analysis_result: row.analysis_result,
        understanding_overrides: row.understanding_overrides,
        gap_target: row.gap_target,
        questions: row.questions,
        answers: row.answers,
        confirmed_spec: row.confirmed_spec,
        delivery: row.delivery,
        error: row.error,
        generation_id: row.generation_id,
        // Non-null exactly when interviewing has converged but scope isn't
        // confirmed yet — masked once the session moves past 'interviewing'
        // (e.g. scope_confirmed) so a stale marker from an earlier round never
        // outlives its relevance (BACKEND.md entry 17).
        converged_summary: row.status === 'interviewing' ? row.converged_spec_summary : null,
        created_at: row.created_at.toISOString(),
        updated_at: row.updated_at.toISOString(),
    };
}


export async function partialGenRoutes(fastify: FastifyInstance): Promise<void> {
    const projectsRepo = new ProjectsRepository(fastify.db);
    const githubService = new GitHubService(
        fastify.db,
        fastify.redis,
        fastify.config,
        fastify.log,
    );
    const svc = fastify.partialGenService;
    // In-flight SSE streams by session id, for cancellation (full mid-clone abort
    // wiring lands in B-M5-02; the registry + client-disconnect hook are here now).
    const inFlight = new Map<string, AbortController>();
    // The project-keyed replay pipeline the GENERATE phase is bridged into, wired
    // exactly as generation.routes.ts / project.routes.ts wire it (same Redis
    // Stream keys, same durable tee) so /generate/plan/events/:projectId and
    // /generate/plan/history/:projectId serve a convert run identically to a
    // composer run. See createReplayBridge in ./partial-sse-buffer.ts for why a
    // partial run needs this at all.
    const eventStore = new GenerationEventStore(fastify.db, fastify.log);
    const replayBuffer = new GenerationReplayBuffer(
        fastify.redis,
        fastify.config.docker.containerTtlMinutes * 60,
        eventStore,
    );
    // Ledger writer for the interview phraser's spend (partial_planner) — see
    // the /session/:id/understanding and /session/:id/answers handlers below.
    const llmUsageRepo = new LlmUsageRepository(fastify.db);

    // ─── POST /generate/partial/session ──────────────────────────────────────
    fastify.post<{ Body: CreateSessionBody }>(
        '/session',
        {
            preHandler: [fastify.authenticate],
            schema: {
                body: PartialGenContract.createSession.body,
                response: { 201: PartialGenContract.createSession.response[201] },
            },
        },
        async (request, reply) => {
            const userId = request.userId!;
            const { source_repo_full_name, source_branch, mode, user_prompt } = request.body;
            const sessionMode = mode ?? 'extend';

            // Create the owning project up front so existing container / preview /
            // billing machinery keys off project_id from the start.
            const project = await projectsRepo.createProject({
                userId,
                title: source_repo_full_name,
            });

            // Best-effort repo↔project link. The session row independently stores
            // the repo + branch, and the clone (B-M1-09) resolves its own token via
            // getTokenForUser — so a GitHub hiccup here must NOT abort session
            // creation; the analyze/clone step surfaces a clear error if the repo is
            // genuinely inaccessible.
            //
            // Convert mode: do NOT link the source repo to the project. Convert
            // delivers to a NEW repo (createRepository at deliver, which links the
            // TARGET repo to this project). Since findRepoByProjectId is LIMIT 1 with
            // no ordering, a source link here would make pushCode ambiguous and could
            // push the converted tree onto the SOURCE — so the source stays unlinked
            // (it is still recorded on the session row + cloned via getTokenForUser).
            if (sessionMode !== 'convert') {
                try {
                    await githubService.linkExistingRepo(userId, project.id, source_repo_full_name);
                } catch (err) {
                    fastify.log.warn(
                        { err, projectId: project.id, repo: source_repo_full_name },
                        'partial_gen_link_repo_failed',
                    );
                }
            }

            const session = await svc.createSession({
                userId,
                projectId: project.id,
                sourceRepoFullName: source_repo_full_name,
                sourceBranch: source_branch,
                mode: sessionMode,
                userPrompt: user_prompt ?? null,
            });

            return reply.status(201).send({
                session_id: session.id,
                project_id: session.project_id,
                status: session.status,
            });
        },
    );

    // ─── GET /generate/partial/session/:id ───────────────────────────────────
    fastify.get<{ Params: { id: string } }>(
        '/session/:id',
        {
            preHandler: [fastify.authenticate],
            schema: {
                response: { 200: PartialGenContract.getSession.response[200] },
            },
        },
        async (request, reply) => {
            const session = await svc.getSession(request.params.id, request.userId!);
            if (!session) {
                throw new AppError('Partial-gen session not found', {
                    code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                    statusCode: 404,
                });
            }
            return reply.send(rowToSessionResponse(session));
        },
    );

    // ─── Registered, not-yet-implemented (later M1 tasks) ─────────────────────
    // ─── POST /generate/partial/analyze/stream (SSE) ──────────────────────────
    fastify.post<{ Body: AnalyzeStreamBody }>(
        '/analyze/stream',
        {
            preHandler: [fastify.authenticate],
            schema: { body: PartialGenContract.analyzeStream.body },
        },
        async (request, reply) => {
            const userId = request.userId!;
            const { session_id } = request.body;

            // Status guard BEFORE the recorder is created — createSseRecorder wipes
            // the Redis replay buffer on construction, and a duplicate/late stream
            // POST for a session already 'analyzing' must not clobber the buffer the
            // surviving original stream (and its replay clients) depend on.
            const guardSession = await svc.getSession(session_id, userId);
            if (!guardSession) {
                throw new AppError('Partial-gen session not found', {
                    code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                    statusCode: 404,
                });
            }
            if (!allowedFromStates('analyzing').includes(guardSession.status)) {
                throw new AppError(`Cannot analyze a session in status '${guardSession.status}'`, {
                    code: 'PARTIAL_GEN_INVALID_STATE',
                    statusCode: 409,
                });
            }

            writeSseHeaders(reply);
            const stopHeartbeat = startSseHeartbeat(reply);
            // Buffer every frame (with a monotonic id) for Last-Event-ID replay.
            const recorder = createSseRecorder(fastify.redis, 'analyze', session_id, reply);
            const writeSse = (event: string, data: unknown): void => recorder.write(event, data);

            const abort = new AbortController();
            inFlight.set(session_id, abort);
            // Phase 3 / T1 (disconnect ≠ cancel): reload/navigate-away/tab-close
            // during analyze must NOT cancel the session — that used to leave it
            // terminally `cancelled` with no way out (P0-5). svc.analyze's
            // cancelGate only throws PARTIAL_GEN_CANCELLED when abort.signal is
            // actually aborted, so the run now keeps going to completion on a
            // mere disconnect; the recorder buffers to Redis regardless of
            // socket state and GET /generate/partial/analyze/events/:sessionId
            // replays + tails it. POST /generate/partial/session/:id/cancel
            // (above) remains the only caller of abort.abort() via `inFlight`.
            let clientDisconnected = false;
            const onClose = (): void => {
                if (reply.raw.writableEnded) return;
                clientDisconnected = true;
            };
            request.raw.on('close', onClose);

            // Convert mode: LLM deps for summarizing the sampled source into a
            // ConversionSpec (analyze uses them only when the session is convert;
            // extend ignores them). Mirrors createLlmPhraser's config wiring.
            const convertLlmDeps: ConversionLlmDeps = {
                apiKey: fastify.config.openrouter.apiKey,
                model: fastify.config.openrouter.model,
                appUrl: fastify.config.github.frontendUrl,
                timeoutMs: fastify.config.openrouter.timeoutMs,
                log: request.log,
            };

            try {
                const result = await svc.analyze(
                    session_id,
                    userId,
                    (phase) => writeSse('status', { phase }),
                    abort.signal,
                    convertLlmDeps,
                );
                writeSse('analysis_complete', {
                    status: 'analyzed',
                    base_commit_sha: result.baseCommitSha,
                    analysis: result.analysis,
                });
            } catch (err) {
                // A cooperative cancel (only the explicit cancel endpoint aborts
                // this stream now) surfaces as PARTIAL_GEN_CANCELLED — report it
                // as a clean cancellation, not a failure, and flip the session.
                if (err instanceof AppError && err.code === 'PARTIAL_GEN_CANCELLED') {
                    await svc.markCancelled(session_id, userId).catch(() => undefined);
                    writeSse('analysis_cancelled', { status: 'cancelled' });
                } else {
                    const code = err instanceof AppError ? err.code : 'ANALYSIS_FAILED';
                    const message = err instanceof Error ? err.message : 'analysis failed';
                    const details =
                        err instanceof AppError ? (err.details as { retryable?: boolean } | undefined) : undefined;
                    writeSse('analysis_error', { code, message, retryable: details?.retryable ?? false });
                    request.log.error({ err, sessionId: session_id }, 'partial_gen_analyze_failed');
                }
            } finally {
                stopHeartbeat();
                if (clientDisconnected) {
                    // Logging/metrics only — did not affect the outcome above.
                    request.log.info({ sessionId: session_id }, 'partial_gen_analyze_client_disconnected_mid_run');
                }
                inFlight.delete(session_id);
                request.raw.off('close', onClose);
                if (!reply.raw.writableEnded) reply.raw.end();
            }
            return reply;
        },
    );
    // ─── POST /generate/partial/session/:id/understanding ─────────────────────
    fastify.post<{ Params: { id: string }; Body: UnderstandingBody }>(
        '/session/:id/understanding',
        {
            preHandler: [fastify.authenticate],
            schema: {
                body: PartialGenContract.understanding.body,
                response: { 200: PartialGenContract.understanding.response[200] },
            },
        },
        async (request, reply) => {
            const userId = request.userId!;
            const { gap_target, understanding_overrides } = request.body;

            // Look up the session first so the phraser call can be attributed to
            // its generation — submitUnderstanding loads the session again
            // internally, but the recorder needs generation_id before the
            // phraser runs. analyze() always sets generation_id before a session
            // can reach 'analyzed' (required to get here), but guard anyway
            // rather than ever attribute to an invented id.
            const guardSession = await svc.getSession(request.params.id, userId);
            const sideCalls = guardSession?.generation_id
                ? new SideCallRecorder({
                      generationId: guardSession.generation_id,
                      projectId: guardSession.project_id,
                      userId,
                      isRefinement: false,
                  })
                : null;

            // The LLM phraser grounds each question in real codebase facts; it
            // falls back to deterministic template phrasing on any failure.
            const phraser = createLlmPhraser({
                apiKey: fastify.config.openrouter.apiKey,
                model: fastify.config.openrouter.model,
                appUrl: fastify.config.github.frontendUrl,
                timeoutMs: fastify.config.openrouter.timeoutMs,
                log: request.log,
                onUsage: sideCalls ? (u) => sideCalls.record('partial_planner', u) : undefined,
            });

            try {
                const step = await svc.submitUnderstanding(
                    request.params.id,
                    userId,
                    { gap: gap_target, overrides: understanding_overrides ?? null },
                    phraser,
                );

                const body: InterviewStepResponse = {
                    status: step.status,
                    done: step.done,
                    ...(step.questions.length > 0 ? { questions: step.questions } : {}),
                    ...(step.specSummary ? { spec_summary: step.specSummary } : {}),
                };
                return await reply.send(body);
            } finally {
                // Best-effort — the interview step already succeeded or failed on
                // its own merits; a ledger write must never change that outcome.
                if (sideCalls && sideCalls.count > 0) {
                    const rows = sideCalls.drain();
                    await llmUsageRepo.insertCallEvents(rows).catch((err: unknown) =>
                        request.log.warn(
                            { err, sessionId: request.params.id },
                            'side_call_ledger_write_failed',
                        ),
                    );
                }
            }
        },
    );
    // ─── POST /generate/partial/session/:id/answers ──────────────────────────
    fastify.post<{ Params: { id: string }; Body: AnswersBody }>(
        '/session/:id/answers',
        {
            preHandler: [fastify.authenticate],
            schema: {
                body: PartialGenContract.answers.body,
                response: { 200: PartialGenContract.answers.response[200] },
            },
        },
        async (request, reply) => {
            const userId = request.userId!;

            // Same attribution as /understanding above.
            const guardSession = await svc.getSession(request.params.id, userId);
            const sideCalls = guardSession?.generation_id
                ? new SideCallRecorder({
                      generationId: guardSession.generation_id,
                      projectId: guardSession.project_id,
                      userId,
                      isRefinement: false,
                  })
                : null;

            const phraser = createLlmPhraser({
                apiKey: fastify.config.openrouter.apiKey,
                model: fastify.config.openrouter.model,
                appUrl: fastify.config.github.frontendUrl,
                timeoutMs: fastify.config.openrouter.timeoutMs,
                log: request.log,
                onUsage: sideCalls ? (u) => sideCalls.record('partial_planner', u) : undefined,
            });

            try {
                const step = await svc.submitAnswers(request.params.id, userId, request.body.answers, phraser);

                const body: InterviewStepResponse = {
                    status: step.status,
                    done: step.done,
                    ...(step.questions.length > 0 ? { questions: step.questions } : {}),
                    ...(step.specSummary ? { spec_summary: step.specSummary } : {}),
                };
                return await reply.send(body);
            } finally {
                if (sideCalls && sideCalls.count > 0) {
                    const rows = sideCalls.drain();
                    await llmUsageRepo.insertCallEvents(rows).catch((err: unknown) =>
                        request.log.warn(
                            { err, sessionId: request.params.id },
                            'side_call_ledger_write_failed',
                        ),
                    );
                }
            }
        },
    );
    // ─── POST /generate/partial/session/:id/confirm ──────────────────────────
    fastify.post<{ Params: { id: string }; Body: ConfirmBody }>(
        '/session/:id/confirm',
        {
            preHandler: [fastify.authenticate],
            schema: {
                body: PartialGenContract.confirm.body,
                response: { 200: PartialGenContract.confirm.response[200] },
            },
        },
        async (request, reply) => {
            const result = await svc.confirmScope(request.params.id, request.userId!);
            const body: ConfirmResponse = {
                status: result.status,
                spec_summary: result.specSummary,
                estimated_credits: result.estimatedCredits,
            };
            return reply.send(body);
        },
    );
    // ─── POST /generate/partial/session/:id/convert-confirm ───────────────────
    // Convert-mode confirm gate: billing preflight, then analyzed → scope_confirmed
    // (convert has no Q&A spec to freeze — the conversion is fully derived).
    fastify.post<{ Params: { id: string }; Body: ConvertConfirmBody }>(
        '/session/:id/convert-confirm',
        {
            preHandler: [fastify.authenticate],
            schema: {
                body: PartialGenContract.convertConfirm.body,
                response: { 200: PartialGenContract.convertConfirm.response[200] },
            },
        },
        async (request, reply) => {
            const result = await svc.convertConfirm(request.params.id, request.userId!, request.body.user_prompt);
            const body: ConvertConfirmResponse = {
                status: result.status,
                estimated_credits: result.estimatedCredits,
            };
            return reply.send(body);
        },
    );
    // ─── POST /generate/partial/session/:id/cancel ───────────────────────────
    // Cancel at any active state: signal the in-flight analyze/generate stream,
    // flip the session to `cancelled`, mark the container state cancelled, and
    // actively stop the project container so no warm container is leaked.
    fastify.post<{ Params: { id: string } }>(
        '/session/:id/cancel',
        { preHandler: [fastify.authenticate] },
        async (request, reply) => {
            const userId = request.userId!;
            const session = await svc.getSession(request.params.id, userId);
            if (!session) {
                throw new AppError('Partial-gen session not found', {
                    code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                    statusCode: 404,
                });
            }

            // 1. Signal any in-flight stream (analyze cooperative-aborts at the next
            //    phase boundary; generate force-kills the in-container engine).
            inFlight.get(session.id)?.abort();

            // 2. Flip the session to cancelled (no-op if already terminal).
            const moved = await svc.markCancelled(session.id, userId);

            // 3. Mark container state cancelled (so a late Kafka finalizer skips) and
            //    tear the project container down. We DELETE rather than stop: an
            //    analyze container mid-clone is recorded as 'provisioning' (not
            //    'running'), and stopProjectContainer only acts on 'running' rows —
            //    so it would leave the container running. deleteProjectContainer
            //    stops+removes regardless of status, guaranteeing no leak. The warm
            //    pool already refilled on claim, so the target is maintained.
            if (session.generation_id) {
                await fastify.sandboxPipeline
                    .cancelGeneration(session.project_id, session.generation_id)
                    .catch((err: unknown) =>
                        request.log.warn({ err, sessionId: session.id }, 'partial_gen_cancel_state_failed'),
                    );
            }
            await fastify.containerService
                .deleteProjectContainer(session.project_id)
                .catch((err: unknown) =>
                    request.log.warn({ err, sessionId: session.id }, 'partial_gen_cancel_delete_failed'),
                );

            return reply.send({
                status: 'cancelled',
                session_id: session.id,
                was_active: moved !== null,
            });
        },
    );
    // ─── POST /generate/partial/generate/stream (SSE) ─────────────────────────
    fastify.post<{ Body: GenerateStreamBody }>(
        '/generate/stream',
        {
            preHandler: [fastify.authenticate],
            schema: { body: PartialGenContract.generateStream.body },
        },
        async (request, reply) => {
            const userId = request.userId!;
            const { session_id } = request.body;

            const session = await svc.getSession(session_id, userId);
            if (!session) {
                throw new AppError('Partial-gen session not found', {
                    code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                    statusCode: 404,
                });
            }
            // Status guard BEFORE the recorder is created — see the matching comment
            // on the analyze route above for why this must precede createSseRecorder.
            if (!allowedFromStates('generating').includes(session.status)) {
                throw new AppError(`Cannot generate a session in status '${session.status}'`, {
                    code: 'PARTIAL_GEN_INVALID_STATE',
                    statusCode: 409,
                });
            }

            // Preview cookie — set BEFORE the SSE headers so writeSseHeaders copies it
            // onto the raw response (the SSE writeHead bypasses Fastify's onSend, so a
            // queued setCookie would never reach the browser). Keyed by project_id.
            const ttlSeconds = fastify.config.docker.containerTtlMinutes * 60;
            const previewToken = signPreviewToken(
                session.project_id,
                userId,
                Date.now() + ttlSeconds * 1000,
                fastify.config.docker.previewTokenSecret,
            );
            void reply.header(
                'Set-Cookie',
                `${previewCookieName(session.project_id)}=${previewToken}; Domain=.microdolphin.com; Path=/; Max-Age=${ttlSeconds}; HttpOnly; Secure; SameSite=None`,
            );

            const llmEnv: Record<string, string> = {};
            if (fastify.config.generation.anthropicApiKey) {
                llmEnv['ANTHROPIC_API_KEY'] = fastify.config.generation.anthropicApiKey;
            }
            if (fastify.config.generation.openrouterApiKey) {
                llmEnv['OPENROUTER_API_KEY'] = fastify.config.generation.openrouterApiKey;
            }

            let sseStarted = false;
            // The engine label in the 'project' frame reflects the TARGET stack: a
            // convert-to-mobile session runs Dax (Expo); everything else runs Anton.
            const projectEngine =
                session.mode === 'convert' && session.conversion_spec?.targetPlatform === 'mobile'
                    ? 'dax'
                    : 'anton';
            // Tee every generate frame into the project-keyed durable pipeline so
            // the /projects/[id] page's live feed + timeline see a convert run.
            // The generation id was minted by analyze and persisted on the session
            // row (setGenerationId), and svc.generate reuses it verbatim
            // (`session.generation_id ?? randomUUID()`), so reading it here needs
            // no service change — and generate is only reachable from
            // scope_confirmed/generated/generation_failed, all of which are past
            // analyze. It stays null-tolerant anyway: a null just leaves the
            // durable rows untagged rather than breaking the run.
            const replayBridge = createReplayBridge(
                replayBuffer,
                session.project_id,
                session.generation_id,
            );
            // Buffer every frame (with a monotonic id) for Last-Event-ID replay.
            const recorder = createSseRecorder(
                fastify.redis,
                'generate',
                session_id,
                reply,
                replayBridge,
            );
            const writeSse = (event: string, data: unknown): void => recorder.write(event, data);
            const startSse = (): void => {
                if (sseStarted) return;
                sseStarted = true;
                writeSseHeaders(reply);
                writeSse('project', { projectId: session.project_id, engine: projectEngine });
            };
            // Forward Anton's real structured events verbatim (one data: line per
            // source line) so the live agent feed renders; skip terminal lifecycle
            // events the route re-emits authoritatively below.
            const FORWARD_SKIP_EVENTS = new Set([
                'pipeline_complete',
                'pipeline_cancelled',
                'pipeline_error',
                'pipeline_timeout',
                'done',
                'artifacts_ready',
            ]);
            const forwardEngineEvent = (eventName: string, data: string): void => {
                if (FORWARD_SKIP_EVENTS.has(eventName) || reply.raw.writableEnded) return;
                const body = data.length ? data.split('\n').map((l) => `data: ${l}`).join('\n') : 'data:';
                recorder.writeRaw(eventName, body);
            };

            const abort = new AbortController();
            inFlight.set(session_id, abort);
            // Phase 3 / T1 (disconnect ≠ cancel): reload mid-generate must NOT
            // abort the run — that used to end it as `generation_failed`, which
            // the FE then silently retried as a second paid run (P0-6). The
            // pipeline now keeps driving to completion on a mere disconnect;
            // the recorder buffers to Redis regardless of socket state and
            // GET /generate/partial/generate/events/:sessionId replays + tails
            // it. POST /generate/partial/session/:id/cancel remains the only
            // caller of abort.abort() via `inFlight`.
            let clientDisconnected = false;
            const onClose = (): void => {
                if (reply.raw.writableEnded) return;
                clientDisconnected = true;
            };
            request.raw.on('close', onClose);

            // Flush SSE headers + the `project` frame now, before the (possibly
            // slow) warm-pool claim/hydrate inside svc.generate — otherwise nginx's
            // time-to-first-byte window can 504 a cold-start generate. The heartbeat
            // then keeps the stream open through long silent build/audit phases.
            startSse();
            const stopHeartbeat = startSseHeartbeat(reply);

            // Astra clarifying questions — pre-build gate (CONTRACT.md), CONVERT
            // scope only. Import/extend keeps its existing interview untouched.
            // Runs on the user's own typed intent (conversion_spec.userPrompt);
            // when that's empty there is nothing to disambiguate, so the gate is
            // skipped entirely (zero friction, same as "clear").
            let questionsPromptSuffix = '';
            const convertUserPrompt =
                session.mode === 'convert' ? session.conversion_spec?.userPrompt ?? '' : '';
            if (convertUserPrompt.trim()) {
                try {
                    const gate = await runPreBuildQuestionGate(
                        convertUserPrompt,
                        session.project_id,
                        session.generation_id,
                        {
                            redis: fastify.redis,
                            log: request.log,
                            openrouter: {
                                apiKey: fastify.config.openrouter.apiKey,
                                model: fastify.config.openrouter.questionsModel,
                                timeoutMs: fastify.config.openrouter.questionsTimeoutMs,
                                appUrl: fastify.config.github.frontendUrl,
                            },
                            emitter: {
                                emit: (wireEvent, durableEvent, payload) =>
                                    recorder.writeRaw(wireEvent, `data: ${JSON.stringify(payload)}\n`, durableEvent),
                            },
                            isCancelled: () => abort.signal.aborted,
                        },
                    );
                    questionsPromptSuffix = gate.promptSuffix;
                } catch (err) {
                    request.log.warn(
                        { err, sessionId: session_id },
                        'astra_questions_pre_build_gate_failed_open',
                    );
                }
            }

            try {
                const result = await svc.generate(session_id, userId, {
                    llmEnv,
                    ...(questionsPromptSuffix ? { promptSuffix: questionsPromptSuffix } : {}),
                    onEnginesResolved: () => startSse(),
                    onChunk: (engine, text) => {
                        startSse();
                        writeSse('log', { engine, text });
                    },
                    onEvent: (_engine, eventName, data) => {
                        startSse();
                        forwardEngineEvent(eventName, data);
                    },
                    abortSignal: abort.signal,
                });
                startSse(); // ensure headers even if nothing streamed
                if (result.cancelled) {
                    writeSse('generation_cancelled', { status: result.status });
                } else if (result.ok) {
                    if (result.previewUrl) writeSse('preview', { url: result.previewUrl });
                    writeSse('generation_complete', {
                        status: result.status,
                        preview_url: result.previewUrl,
                        zip_key: result.zipKey,
                    });
                } else {
                    writeSse('generation_error', {
                        code: 'GENERATION_FAILED',
                        message: 'partial generation failed',
                        retryable: true,
                    });
                }
            } catch (err) {
                startSse();
                const code = err instanceof AppError ? err.code : 'GENERATION_FAILED';
                const message = err instanceof Error ? err.message : 'generation failed';
                writeSse('generation_error', { code, message, retryable: true });
                request.log.error({ err, sessionId: session_id }, 'partial_gen_generate_failed');
            } finally {
                stopHeartbeat();
                if (clientDisconnected) {
                    // Logging/metrics only — did not affect the outcome above.
                    request.log.info({ sessionId: session_id }, 'partial_gen_generate_client_disconnected_mid_run');
                }
                // Close the bridged run: append the terminal `done` the
                // project-keyed replay tails for, then commit the id counter for
                // the next turn. In the `finally` so it fires on success, error
                // AND client disconnect — without it the project page's replay
                // never stops tailing. Deliberately NOT awaited: the bridge never
                // touches `reply`, so there is nothing to order against, and a
                // Redis stall must not hold this socket open (it can't reject).
                void replayBridge.finish();
                inFlight.delete(session_id);
                request.raw.off('close', onClose);
                if (!reply.raw.writableEnded) reply.raw.end();
            }
            return reply;
        },
    );
    // ─── GET /generate/partial/{analyze,generate}/events/:sessionId (replay) ──
    // Reconnect after a dropped SSE stream: replay buffered frames after the
    // client's Last-Event-ID, then tail until the run reaches a terminal event.
    const registerReplay = (kind: PartialSseKind): void => {
        fastify.get<{ Params: { sessionId: string } }>(
            `/${kind}/events/:sessionId`,
            { preHandler: [fastify.authenticate] },
            async (request, reply) => {
                const { sessionId } = request.params;
                const userId = request.userId!;

                // Ownership gate — getSession returns null for someone else's session.
                const session = await svc.getSession(sessionId, userId);
                if (!session) {
                    return reply
                        .status(404)
                        .send({ detail: 'No buffered events found for this session' });
                }

                const lastEventIdRaw = request.headers['last-event-id'] ?? '0';
                const parsed = Number(Array.isArray(lastEventIdRaw) ? lastEventIdRaw[0] : lastEventIdRaw);
                const lastEventId = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;

                writeSseHeaders(reply);
                const stopHeartbeat = startSseHeartbeat(reply);

                let aborted = false;
                const onClose = (): void => {
                    aborted = true;
                };
                request.raw.on('close', onClose);
                try {
                    await replayBufferedSse(fastify.redis, kind, sessionId, lastEventId, reply, {
                        timeoutMs: fastify.config.docker.containerTtlMinutes * 60 * 1000,
                        isAborted: () => aborted,
                    });
                } finally {
                    stopHeartbeat();
                    request.raw.off('close', onClose);
                    if (!reply.raw.writableEnded) reply.raw.end();
                }
                return reply;
            },
        );
    };
    registerReplay('analyze');
    registerReplay('generate');

    // ─── POST /generate/partial/deliver ──────────────────────────────────────
    fastify.post<{ Body: DeliverBody }>(
        '/deliver',
        {
            preHandler: [fastify.authenticate],
            schema: {
                body: PartialGenContract.deliver.body,
                response: { 200: PartialGenContract.deliver.response[200] },
            },
        },
        async (request, reply) => {
            const userId = request.userId!;
            const { session_id, pr_title, pr_body } = request.body;

            const session = await svc.getSession(session_id, userId);
            if (!session) {
                throw new AppError('Partial-gen session not found', {
                    code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                    statusCode: 404,
                });
            }

            // Redis push-lock — one delivery per session at a time (mirrors the
            // /push-project github:push:<id> lock). A concurrent tap gets 409.
            const lockKey = `github:push:${session_id}`;
            const acquired = await fastify.redis.set(lockKey, '1', 'EX', 120, 'NX');
            if (!acquired) {
                throw new AppError('A delivery is already in progress for this session', {
                    code: 'PARTIAL_GEN_DELIVERY_IN_PROGRESS',
                    statusCode: 409,
                });
            }
            try {
                // Resolve the still-warm container holding /app (+ .git) for the diff.
                const containerRow = await fastify.containerService.getProjectContainerRow(session.project_id);
                if (!containerRow) {
                    throw new AppError('No live container for this project — the generated workspace is no longer warm', {
                        code: 'PARTIAL_GEN_CONTAINER_GONE',
                        statusCode: 409,
                    });
                }
                const containerId = containerRow.container_id;
                const exec = (cmd: string): Promise<{ stdout: string }> =>
                    fastify.containerService.execCapture(containerId, cmd).then((r) => ({ stdout: r.stdout }));
                const snapshot = (): Promise<Buffer> =>
                    fastify.containerService.snapshotArtifact(session.project_id);

                const result = await svc.deliver(session_id, userId, {
                    ...(pr_title ? { prTitle: pr_title } : {}),
                    ...(pr_body ? { prBody: pr_body } : {}),
                    exec,
                    snapshot,
                });
                return reply.send({ status: result.status, delivery: result.delivery });
            } finally {
                await fastify.redis.del(lockKey).catch(() => undefined);
            }
        },
    );
}
