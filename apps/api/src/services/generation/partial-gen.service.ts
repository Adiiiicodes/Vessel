// Partial App Generation service — session orchestration for the /generate/partial
// flow. M1 skeleton: createSession + getSession are real; the analyze/interview/
// confirm/generate/deliver operations land in later M1 tasks and currently throw.
//
// DTO ⇄ row translation and HTTP concerns stay in partial-gen.routes.ts; this
// layer owns orchestration over the repository + (later) pipeline/github/billing.

import { randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { AppError } from '@vessel/shared';
import type { PartialGenRepository } from './partial-gen.repository.js';
import type {
    AnalysisResult,
    Answer,
    ConfirmedSpec,
    Delivery,
    GapTarget,
    PartialGenSessionRow,
    PartialGenStatus,
    Question,
    SpecSummary,
    UnderstandingOverrides,
} from './types/partial-gen.types.js';
import { planQuestions, assembleSpec, type QuestionPhraser } from './partial/planner.js';
import { slotsForGap, type SlotDefinition } from './partial/slots.js';
import { collectChangeSet } from './partial/change-set.js';
import { MAX_LOGGED_EXCLUSIONS, platformArtifactRuleFor } from './partial/platform-artifacts.js';
import {
    buildConversionSpec,
    resolveConversionGeneration,
    type ConversionLlmDeps,
} from '../conversion/index.js';
import type { FileMap } from '../github/types/github.types.js';

/** Merge a prior answer set with a new round — last write wins per slot. */
function mergeAnswers(prior: Answer[], incoming: Answer[]): Answer[] {
    const byId = new Map<string, Answer>();
    for (const a of prior) byId.set(a.slot_id, a);
    for (const a of incoming) byId.set(a.slot_id, a);
    return [...byId.values()];
}

/** Validate a round of answers against the gap's slot catalog. Returns an error
 *  message, or null when every answer is well-formed. */
function validateAnswers(answers: Answer[], defById: Map<string, SlotDefinition>): string | null {
    for (const a of answers) {
        const def = defById.get(a.slot_id);
        if (!def) return `Unknown slot '${a.slot_id}' for this gap`;
        if (a.skipped) continue;
        if (a.value === null) return `Answer for '${a.slot_id}' has no value and is not marked skipped`;
        const v = a.value;
        if (def.answer_type === 'boolean' && typeof v !== 'boolean') {
            return `Answer for '${a.slot_id}' must be a boolean`;
        }
        if (def.answer_type === 'multi_select' && !Array.isArray(v)) {
            return `Answer for '${a.slot_id}' must be an array`;
        }
        if ((def.answer_type === 'single_select' || def.answer_type === 'text') && typeof v !== 'string') {
            return `Answer for '${a.slot_id}' must be a string`;
        }
    }
    return null;
}
import type { FastifyBaseLogger } from 'fastify';
import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';
import { partialNeedsCompanionBackend } from '../sandbox/pipeline.service.js';
import type { Lane } from '../sandbox/pipeline.service.js';
import type { GitHubService } from '../github/github.service.js';
import type { BillingService } from '../billing/billing.service.js';
import type { ProjectsRepository } from '../project/project.repository.js';
import { SideCallRecorder } from '../usage/side-call-recorder.js';
import type { LlmUsageRepository } from '../usage/llm-usage.repository.js';

/** A phase label emitted to the analyze SSE stream as it progresses. */
export type AnalyzePhase =
    | 'cloning'
    | 'detecting'
    | 'mapping'
    | 'summarizing'
    // B-M2-05 runtime-introspection phases (emitted only when the cloned repo is runnable).
    | 'installing'
    | 'booting'
    | 'probing';

export interface AnalyzeResult {
    baseCommitSha: string;
    analysis: AnalysisResult;
}

/** One step of the requirements dialogue: the next questions OR the spec summary. */
export interface InterviewStep {
    status: PartialGenStatus;
    questions: Question[];
    specSummary: SpecSummary | null;
    /** True when there are no more questions (jump to the confirm gate). */
    done: boolean;
}

/** The frozen confirm-gate result: spec summary + the preflighted credit estimate. */
export interface ConfirmResult {
    status: PartialGenStatus;
    specSummary: SpecSummary;
    estimatedCredits: number;
}

/** Caller-supplied generation hooks: the LLM env + SSE relays + cancel signal. */
export interface GenerateCallbacks {
    llmEnv: Record<string, string>;
    onChunk?: (engine: Lane, text: string) => void;
    onEvent?: (engine: Lane, eventName: string, data: string) => void;
    onEnginesResolved?: (engines: Lane[], reason: string) => void;
    abortSignal?: AbortSignal;
    /**
     * Astra clarifying questions (CONTRACT.md) — the plain-language "USER
     * PREFERENCES" block resolved by the route's pre-build gate, appended to
     * the CONVERT prompt only. Import/extend keeps its own existing interview
     * untouched (CONTRACT.md scope), so this has no effect on that branch.
     */
    promptSuffix?: string;
}

/** Result of a partial generation run (mirrors the warm-container pipeline result). */
export interface GenerateResult {
    ok: boolean;
    cancelled: boolean;
    previewUrl: string | null;
    previewPort: number;
    zipKey: string | null;
    containerId: string | null;
    generationId: string;
    status: PartialGenStatus;
}

/** A prompt for Anton (its ProjectRequest requires ≥10 chars). The real work is
 *  in existing_code_context; this is a short human-readable framing. */
function buildGenPrompt(spec: ConfirmedSpec): string {
    const parts = [
        `Build the missing ${spec.partial_scope.replace(/_/g, ' ')} for this existing app.`,
        spec.gap_target.summary,
        ...spec.summary.will_build,
    ]
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    const prompt = parts.join(' ');
    return prompt.length >= 10 ? prompt : `Build the missing ${spec.partial_scope} for this app.`;
}

/** Default PR body for a partial-gen delivery (used when none is supplied). */
function buildPrBody(spec: ConfirmedSpec, filesNew: number, filesModified: number, filesDeleted: number): string {
    const lines = [
        `Generated by microdolphin — builds the missing **${spec.partial_scope.replace(/_/g, ' ')}**.`,
        '',
        spec.gap_target.summary,
        '',
        '### What was built',
        ...spec.summary.will_build.map((w) => `- ${w}`),
    ];
    if (spec.summary.will_modify.length > 0) {
        lines.push('', '### Integrates with', ...spec.summary.will_modify.map((w) => `- ${w}`));
    }
    if (spec.summary.assumptions.length > 0) {
        lines.push('', '### Assumptions', ...spec.summary.assumptions.map((a) => `- ${a}`));
    }
    lines.push('', `_${filesNew} new, ${filesModified} modified, ${filesDeleted} deleted._`);
    return lines.join('\n');
}

/** A plain-language description of the work, fed to the cost classifier. */
function synthesizeSpecPrompt(spec: ConfirmedSpec): string {
    return [spec.gap_target.summary, ...spec.summary.will_build, ...spec.summary.will_modify]
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .join(' ');
}

// ── Convert-mode delivery: snapshot → FileMap ─────────────────────────────────
// A converted tree is a whole different-stack project, so it's pushed IN FULL to
// a NEW repo (not a seam-scoped PR). The exclusion/binary-sniff logic mirrors the
// /github/push-project route (github.routes.ts) so the two "push a full tree"
// paths behave identically.
const CONVERT_PUSH_EXCLUDE_PREFIXES = ['.git/', 'node_modules/', '.next/', 'dist/', 'build/'];
const CONVERT_PUSH_FILE_SIZE_CAP_BYTES = 1_048_576; // 1 MiB — GitHub blob practical ceiling
const CONVERT_PUSH_TOTAL_FILE_CAP = 2000;

/**
 * Unpack an artifact snapshot zip into a GitHub FileMap (text vs base64).
 *
 * Also reports the platform artifacts it dropped, for the caller to log — the
 * convert push is a WHOLE-TREE push, so it carries every `.agent*`,
 * `.dev-server.*` and `AGENTS.md` the pipeline provisioned unless they are
 * filtered here. Same policy object as the import/extend change-set, so the two
 * delivery paths cannot drift.
 */
function buildConvertFileMap(zipBuffer: Buffer): {
    fileMap: FileMap;
    droppedPlatform: string[];
    droppedByRule: Record<string, number>;
} {
    const zip = new AdmZip(zipBuffer);
    const fileMap: FileMap = new Map();
    const droppedPlatform: string[] = [];
    const droppedByRule: Record<string, number> = {};
    let totalFiles = 0;
    for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const path = entry.entryName.replace(/^\.\//, '');
        if (CONVERT_PUSH_EXCLUDE_PREFIXES.some((p) => path.startsWith(p))) continue;
        const rule = platformArtifactRuleFor(path);
        if (rule !== null) {
            droppedPlatform.push(path);
            droppedByRule[rule] = (droppedByRule[rule] ?? 0) + 1;
            continue;
        }
        if (entry.header.size > CONVERT_PUSH_FILE_SIZE_CAP_BYTES) continue;
        if (totalFiles >= CONVERT_PUSH_TOTAL_FILE_CAP) break;
        const raw = entry.getData();
        // Null byte in the first 8 KiB ⇒ treat as binary and base64-encode.
        const sniff = raw.subarray(0, Math.min(raw.length, 8192));
        const isBinary = sniff.includes(0);
        fileMap.set(
            path,
            isBinary
                ? { content: raw.toString('base64'), encoding: 'base64' }
                : { content: raw.toString('utf-8'), encoding: 'utf-8' },
        );
        totalFiles += 1;
    }
    return { fileMap, droppedPlatform, droppedByRule };
}

/**
 * Collaborators wired progressively as the M1 endpoints land (analyze needs
 * pipeline + github; confirm needs billing; deliver needs github). They are
 * optional placeholders on the skeleton — createSession/getSession need none.
 */
export interface PartialGenServiceDeps {
    pipeline?: SandboxPipelineService;
    github?: GitHubService;
    billing?: BillingService;
    /**
     * Owning-`projects`-row writer. The partial/convert flow only ever advanced
     * its own `partial_gen_sessions` row, so a finished convert left
     * `projects.status = 'generating'` forever and the dashboard badge read
     * "Generating" until the 30-minute janitor forced it. This mirrors the
     * composer's terminal write (generation.routes.ts warm path → the same
     * `updateOnTermination`). Optional: absent ⇒ the pre-fix behavior.
     */
    projects?: Pick<ProjectsRepository, 'updateOnTermination'>;
    /** Used only to report a failed best-effort project-status write. */
    log?: FastifyBaseLogger;
    /**
     * Ledger writer for non-engine spend made inside this service — currently
     * only the convert-mode ConversionSpec brief extraction in `analyze()`.
     * Absent ⇒ that call still runs (buildConversionSpec doesn't need this),
     * its cost is just not attributed to `llm_call_events` — the pre-existing
     * behaviour.
     */
    llmUsage?: Pick<LlmUsageRepository, 'insertCallEvents'>;
}

/** Result shape of the wallet preflight (billing.service.estimateAndCheckWallet). */
type WalletPreflight = Awaited<
    ReturnType<NonNullable<PartialGenServiceDeps['billing']>['estimateAndCheckWallet']>
>;

export class PartialGenService {
    constructor(
        private readonly repo: PartialGenRepository,
        private readonly deps: PartialGenServiceDeps = {},
    ) {}

    /**
     * Create a partial-generation session row for an already-created project.
     * The owning `projects` row + GitHub repo link are created by the route
     * (B-M1-07) before this is called.
     */
    async createSession(args: {
        userId: string;
        projectId: string;
        sourceRepoFullName: string;
        sourceBranch: string;
        /** 'extend' (default) or 'convert'. */
        mode?: PartialGenSessionRow['mode'];
        /** Convert mode: optional extra user intent for the conversion. */
        userPrompt?: string | null;
    }): Promise<PartialGenSessionRow> {
        return this.repo.createSession(args);
    }

    /** Rehydrate a session for its owner. Returns null when missing / not owned. */
    async getSession(id: string, userId: string): Promise<PartialGenSessionRow | null> {
        return this.repo.getByIdForUser(id, userId);
    }

    /**
     * Flip a session to `cancelled` from any active state. Returns the updated
     * row, or null when the session was already terminal (no-op) / not owned.
     * The transition table (partial-gen.repository.ts) allows `cancelled` from
     * every non-terminal status, so this is the single status mutation for the
     * cancel endpoint; container teardown is orchestrated by the route.
     */
    async markCancelled(sessionId: string, userId: string): Promise<PartialGenSessionRow | null> {
        return this.repo.updateStatus(sessionId, userId, 'cancelled');
    }

    /**
     * Cancellation gate at an analyze phase boundary. Once aborted, tear down the
     * project's (now-registered) container so it doesn't leak, then throw. Runs
     * only after prepareForGeneration has returned, so the project_containers row
     * is guaranteed to exist here — no race with the cancel endpoint's own
     * best-effort teardown.
     */
    private async cancelGate(
        signal: AbortSignal | undefined,
        projectId: string,
    ): Promise<void> {
        if (!signal?.aborted) return;
        if (this.deps.pipeline) {
            await this.deps.pipeline.releaseProjectContainer(projectId).catch(() => undefined);
        }
        throw new AppError('Analysis cancelled', {
            code: 'PARTIAL_GEN_CANCELLED',
            statusCode: 409,
            details: { retryable: false, cancelled: true },
        });
    }

    /**
     * Convert sessions have no extend Q&A (no understanding step, no slots, no
     * interview). The extend interview endpoints reject them with 409 so a convert
     * session can only advance via analyze → convert-confirm → generate → deliver.
     */
    private assertNotConvert(session: PartialGenSessionRow, what: string): void {
        if (session.mode === 'convert') {
            throw new AppError(`${what} is not applicable in convert mode`, {
                code: 'PARTIAL_GEN_NOT_APPLICABLE_IN_CONVERT',
                statusCode: 409,
                details: { retryable: false },
            });
        }
    }

    // ─── Not yet implemented (later M1 tasks) ─────────────────────────────────
    // These land in B-M1-12 (analyze), B-M1-15 (understanding), B-M1-16 (answers),
    // B-M1-17 (confirm), B-M1-26 (generate), B-M1-30 (deliver) and will draw on
    // the placeholder deps above.

    /**
     * Clone + statically analyze the session's repo. Drives the partial-mode
     * `prepareForGeneration` (B-M1-11) which claims a warm container, clones /app,
     * and produces an AnalysisResult; persists analysis_result + base_commit_sha
     * and advances the session to `analyzed`. `onPhase` streams progress to the SSE
     * route. Throws an AppError (with `details.retryable`) on a guarded failure.
     */
    async analyze(
        sessionId: string,
        userId: string,
        onPhase: (phase: AnalyzePhase) => void,
        abortSignal?: AbortSignal,
        /**
         * Convert mode only: the LLM deps used to summarize the sampled source
         * files into a ConversionSpec (built from config by the route). Ignored
         * for extend sessions. When a convert session is analyzed without deps
         * wired, the spec is still built (the summarizer degrades to a static
         * brief), so this stays optional.
         */
        convertLlmDeps?: ConversionLlmDeps,
    ): Promise<AnalyzeResult> {
        const session = await this.repo.getByIdForUser(sessionId, userId);
        if (!session) {
            throw new AppError('Partial-gen session not found', {
                code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                statusCode: 404,
                details: { retryable: false },
            });
        }
        if (!session.source_repo_full_name || !session.source_branch) {
            throw new AppError('Session has no source repo/branch to analyze', {
                code: 'PARTIAL_GEN_SESSION_INCOMPLETE',
                statusCode: 400,
                details: { retryable: false },
            });
        }
        if (!this.deps.pipeline) {
            throw new Error('PartialGenService.analyze: pipeline dependency not wired');
        }
        const repoFullName = session.source_repo_full_name;
        const branch = session.source_branch;

        // State guard: only created / analyzed / analysis_failed may (re)analyze.
        const moved = await this.repo.updateStatus(sessionId, userId, 'analyzing');
        if (!moved) {
            throw new AppError(`Cannot analyze a session in status '${session.status}'`, {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        onPhase('cloning');

        // Resolve a GitHub installation token when the user is connected; otherwise
        // fall back to an unauthenticated (public-repo) clone. A private repo with
        // no token fails the clone clearly.
        let token: string | null = null;
        if (this.deps.github) {
            try {
                token = await this.deps.github.getTokenForUser(userId);
            } catch {
                token = null;
            }
        }
        const generationId = randomUUID();
        // const so the non-null narrowing is preserved inside the resolver closure;
        // spread the resolver only when present (exactOptionalPropertyTypes).
        const installationToken = token;

        let prepared: Awaited<ReturnType<SandboxPipelineService['prepareForGeneration']>>;
        try {
            prepared = await this.deps.pipeline.prepareForGeneration({
                projectId: session.workspace_id,
                userId,
                runId: generationId,
                partial: {
                    repoFullName,
                    branch,
                    isPublic: installationToken === null,
                    ...(installationToken !== null
                        ? { getInstallationToken: (): Promise<string> => Promise.resolve(installationToken) }
                        : {}),
                    // Convert mode: also sample the source's design/purpose files so
                    // we can summarize them into a ConversionSpec below.
                    sampleDesign: session.mode === 'convert',
                },
            });
        } catch (err) {
            await this.failAnalysis(sessionId, userId, 'clone_failed', err, true);
            throw err;
        }

        // Cooperative cancel: the clone holds a warm container now, so a cancel
        // arriving here tears it down (it is registered) before the expensive
        // introspection run.
        await this.cancelGate(abortSignal, session.workspace_id);

        onPhase('detecting');
        onPhase('mapping');

        const partialAnalysis = prepared.partialAnalysis;
        if (!partialAnalysis) {
            const err = new Error('analyze produced no AnalysisResult');
            await this.failAnalysis(sessionId, userId, 'analyze_failed', err, true);
            throw err;
        }

        onPhase('summarizing');

        // Cancel gate before the runtime introspection (install → boot → probe),
        // the longest leg of analyze — skip it entirely once aborted.
        await this.cancelGate(abortSignal, session.workspace_id);

        // B-M2-05 — runtime augmentation: while the analyze container is still
        // warm and holds the cloned /app, RUN the repo to confirm reality
        // (install → boot → probe health + routes). Best-effort: the introspector
        // is degraded-safe and the call is guarded, so a non-runnable repo (or any
        // failure) simply keeps the static-only runtime ({ran:false}).
        // introspectClonedRuntime is degraded-safe (never throws — returns a
        // static-only RuntimeInfo on any failure), so a direct assignment is safe.
        // Skipped for convert: conversion rebuilds greenfield from the design brief,
        // so RUNNING the source app (the longest leg of analyze) buys nothing.
        if (prepared.containerId && session.mode !== 'convert') {
            partialAnalysis.analysis.runtime = await this.deps.pipeline.introspectClonedRuntime(
                prepared.containerId,
                partialAnalysis.analysis,
                { onPhase },
            );
        }

        await this.repo.setBaseCommitSha(sessionId, userId, partialAnalysis.baseCommitSha);
        await this.repo.setAnalysisResult(sessionId, userId, partialAnalysis.analysis);
        await this.repo.setGenerationId(sessionId, userId, generationId);

        // Convert mode: summarize the sampled source into a ConversionSpec (purpose
        // + design philosophy + screens + target platform/scaffold) and persist it.
        // buildConversionSpec is degraded-safe (LLM failure ⇒ static brief), so this
        // never blocks the analyze from reaching 'analyzed'.
        if (session.mode === 'convert') {
            // buildConversionSpec is degraded-safe even with empty deps (the LLM call
            // fails inside its own try/catch → static brief), so an unwired caller
            // still gets a usable spec rather than a crash.
            const llmDeps: ConversionLlmDeps =
                convertLlmDeps ?? { apiKey: '', model: '', appUrl: '', timeoutMs: 1000 };
            // `generationId` was just persisted onto the session (setGenerationId
            // above) — safe to attribute this call's spend to it now. This is the
            // ONLY correct place to build the recorder: buildConversionSpec's LLM
            // call happens before the route ever learns which generationId this
            // analyze() run minted (it isn't part of AnalyzeResult), so the route
            // cannot construct this itself.
            const sideCalls = new SideCallRecorder({
                generationId,
                projectId: session.workspace_id,
                userId,
                isRefinement: false,
            });
            // try/finally around the call, not a straight-line flush after it.
            // buildConversionSpec makes the paid call and can THROW afterwards
            // (a malformed spec, a failed persist), and a flush placed after it
            // is skipped on exactly those runs — losing money that was already
            // spent, on the runs most likely to be investigated.
            try {
            const spec = await buildConversionSpec(
                { ...llmDeps, onUsage: (u) => sideCalls.record('conversion_brief', u) },
                {
                    analysis: partialAnalysis.analysis,
                    sampledFiles: partialAnalysis.sampledFiles,
                    // FIX-H2 — the source's DATA files, whole. This is the ONLY moment
                    // they exist: the clone is torn down here and the convert generate
                    // runs greenfield in a fresh /app, so anything not persisted onto
                    // the spec now is gone by the time the agent could use it.
                    sourceDataFiles: partialAnalysis.sourceDataFiles,
                    userPrompt: session.user_prompt,
                },
            );
            await this.repo.setConversionSpec(sessionId, userId, spec);
            } finally {
                // Best-effort — the spec is already persisted either way; a ledger
                // write must never be why an analyze that already succeeded fails.
                if (this.deps.llmUsage) {
                    const sideRows = sideCalls.drain();
                    if (sideRows.length > 0) {
                        await this.deps.llmUsage.insertCallEvents(sideRows).catch((err: unknown) =>
                            this.deps.log?.error(
                                { err, sessionId, generationId },
                                'partial_gen_side_call_ledger_write_failed',
                            ),
                        );
                    }
                }
            }
        }

        await this.repo.updateStatus(sessionId, userId, 'analyzed');

        return { baseCommitSha: partialAnalysis.baseCommitSha, analysis: partialAnalysis.analysis };
    }

    /** Record an analyze failure: persist the error + flip status to analysis_failed. */
    private async failAnalysis(
        sessionId: string,
        userId: string,
        code: string,
        err: unknown,
        retryable: boolean,
    ): Promise<void> {
        await this.repo
            .setError(sessionId, userId, {
                stage: 'analyzing',
                code,
                message: err instanceof Error ? err.message : String(err),
                retryable,
            })
            .catch(() => undefined);
        await this.repo.updateStatus(sessionId, userId, 'analysis_failed').catch(() => undefined);
    }

    /**
     * Confirm/edit the detected understanding + choose the gap, then plan the
     * first interview round. Persists `understanding_overrides` + `gap_target`,
     * advances analyzed → understanding_confirmed → interviewing, and returns the
     * grounded questions (or, on early-exit, a preview spec summary). The optional
     * `phraser` (an LLM-backed question phraser) is injected by the route; when
     * omitted the planner uses its deterministic template phrasing.
     */
    async submitUnderstanding(
        sessionId: string,
        userId: string,
        input: { gap: GapTarget; overrides: UnderstandingOverrides | null },
        phraser?: QuestionPhraser,
    ): Promise<InterviewStep> {
        const session = await this.repo.getByIdForUser(sessionId, userId);
        if (!session) {
            throw new AppError('Partial-gen session not found', {
                code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                statusCode: 404,
                details: { retryable: false },
            });
        }
        this.assertNotConvert(session, 'Understanding');
        const analysis = session.analysis_result;
        if (!analysis) {
            throw new AppError('Session must be analyzed before confirming understanding', {
                code: 'PARTIAL_GEN_NOT_ANALYZED',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        // State guard: only `analyzed` (or a re-opened `interviewing`) may confirm
        // understanding. Optimistic — rejects any other status.
        const moved = await this.repo.updateStatus(sessionId, userId, 'understanding_confirmed');
        if (!moved) {
            throw new AppError(`Cannot confirm understanding for a session in status '${session.status}'`, {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        // Persist the user's gap choice + any understanding corrections.
        if (input.overrides) {
            await this.repo.setUnderstandingOverrides(sessionId, userId, input.overrides);
        }
        await this.repo.setGapTarget(sessionId, userId, input.gap);

        // Plan the first interview round from the (override-folded) analysis.
        const questions = await planQuestions(analysis, input.overrides, [], {
            gap: input.gap,
            ...(phraser ? { phraser } : {}),
        });
        await this.repo.setQuestions(sessionId, userId, questions);
        await this.repo.updateStatus(sessionId, userId, 'interviewing');

        if (questions.length === 0) {
            // Early-exit: every required slot was high-confidence. Surface a preview
            // summary so the client can jump straight to the confirm gate. Persist it
            // too — a reload before confirm must see the same converged state, not a
            // broken-looking "0 questions" (BACKEND.md entry 17). The estimate is
            // stamped HERE as well, not just at confirm: the wizard only renders the
            // credit row when the value is > 0, so a summary carrying 0 meant the
            // user was asked to commit without ever being shown a price.
            const base = assembleSpec({ analysis, overrides: input.overrides, gap: input.gap, answers: [] });
            const check = await this.estimateSpecCredits(userId, session.workspace_id, base);
            const spec = PartialGenService.withEstimate(base, check);
            await this.repo.setConvergedSummary(sessionId, userId, spec.summary);
            return { status: 'interviewing', questions: [], specSummary: spec.summary, done: true };
        }
        await this.repo.setConvergedSummary(sessionId, userId, null);
        return { status: 'interviewing', questions, specSummary: null, done: false };
    }

    /**
     * Submit a round of answers, merge them with prior rounds, and re-plan. Returns
     * the next question set, or — when the planner is satisfied (no askable slots
     * remain) — the assembled spec summary with `done: true`. The session stays in
     * `interviewing`; the spec is only frozen by the confirm endpoint (B-M1-17).
     */
    async submitAnswers(
        sessionId: string,
        userId: string,
        newAnswers: Answer[],
        phraser?: QuestionPhraser,
    ): Promise<InterviewStep> {
        const session = await this.repo.getByIdForUser(sessionId, userId);
        if (!session) {
            throw new AppError('Partial-gen session not found', {
                code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                statusCode: 404,
                details: { retryable: false },
            });
        }
        this.assertNotConvert(session, 'Answers');
        const analysis = session.analysis_result;
        const gap = session.gap_target;
        if (!analysis || !gap) {
            throw new AppError('Confirm the understanding (gap) before submitting answers', {
                code: 'PARTIAL_GEN_UNDERSTANDING_REQUIRED',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        // Validate the incoming answers against the gap's slot catalog.
        const defById = new Map(slotsForGap(gap.kind).map((d) => [d.id, d]));
        const invalid = validateAnswers(newAnswers, defById);
        if (invalid) {
            throw new AppError(invalid, {
                code: 'PARTIAL_GEN_INVALID_ANSWER',
                statusCode: 400,
                details: { retryable: false },
            });
        }

        // State guard: only an interviewing (or revisable scope_confirmed) session
        // may take answers. Re-entering from scope_confirmed un-freezes the spec.
        const moved = await this.repo.updateStatus(sessionId, userId, 'interviewing');
        if (!moved) {
            throw new AppError(`Cannot submit answers for a session in status '${session.status}'`, {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        // Merge with prior rounds (skip flags included) and persist.
        const merged = mergeAnswers(session.answers ?? [], newAnswers);
        await this.repo.setAnswers(sessionId, userId, merged);

        const overrides = session.understanding_overrides;
        const questions = await planQuestions(analysis, overrides, merged, {
            gap,
            ...(phraser ? { phraser } : {}),
        });
        await this.repo.setQuestions(sessionId, userId, questions);

        if (questions.length === 0) {
            // Converged: every required slot is answered or confidently inferred.
            // Persist the summary now (not just in this transient response) — a
            // reload or the 402 top-up round trip must resume straight into the
            // converged confirm view, not "Round 1 · 0 questions" (BACKEND.md
            // entry 17 / UX-AUDIT P1-35).
            // Same as the early-exit path: stamp the credit estimate so the confirm
            // view can show a price BEFORE the user commits, not only after.
            const base = assembleSpec({ analysis, overrides, gap, answers: merged });
            const check = await this.estimateSpecCredits(userId, session.workspace_id, base);
            const spec = PartialGenService.withEstimate(base, check);
            await this.repo.setConvergedSummary(sessionId, userId, spec.summary);
            return { status: 'interviewing', questions: [], specSummary: spec.summary, done: true };
        }
        // A fresh round reopened the interview (e.g. the user asked to revise) —
        // clear any stale convergence marker so a resumed session doesn't show a
        // confirm view alongside brand-new, unanswered questions.
        await this.repo.setConvergedSummary(sessionId, userId, null);
        return { status: 'interviewing', questions, specSummary: null, done: false };
    }

    /**
     * The ONE place a partial-gen credit estimate is derived.
     *
     * The interview's converged preview and the confirm gate used to compute this
     * independently — except the interview path never computed it at all
     * (`assembleSpec` defaulted `estimated_credits` to 0, and no caller passed a
     * value), so the persisted `converged_summary` always carried 0 and the wizard's
     * Confirm step, which only renders the row when the value is > 0, could never
     * show a price before the user committed. Both paths now call this, with the
     * same synthesized prompt, so they cannot quote different numbers.
     *
     * Returns null when billing is unwired or errored — an estimate is a courtesy,
     * and the wallet lock at deduction time is the authoritative gate. Costs one
     * extra classifier call (~$0.0001, only for low-history projects) per converged
     * interview round; that one is absorbed rather than billed on, since only the
     * confirm-time call's `classifier_cost_cents` is forwarded to deduction.
     */
    private async estimateSpecCredits(
        userId: string,
        projectId: string,
        spec: ConfirmedSpec,
    ): Promise<WalletPreflight | null> {
        if (!this.deps.billing) return null;
        const prompt = synthesizeSpecPrompt(spec);
        try {
            return await this.deps.billing.estimateAndCheckWallet({
                userId,
                projectId,
                ...(prompt.length > 0 ? { prompt } : {}),
            });
        } catch {
            return null;
        }
    }

    /** Stamp a preflight's estimate into an assembled spec's summary. */
    private static withEstimate(spec: ConfirmedSpec, check: WalletPreflight | null): ConfirmedSpec {
        return { ...spec, summary: { ...spec.summary, estimated_credits: check?.estimated_credits ?? 0 } };
    }

    /**
     * Freeze the dialogue into a confirmed_spec and run the billing preflight.
     * Assembles the spec server-side from the persisted analysis + answers (never
     * trusts a client spec), estimates credits via the wallet preflight, and — when
     * the balance is short — throws a 402 INSUFFICIENT_CREDITS (mirrors the
     * greenfield shape) WITHOUT advancing state. On success persists the spec and
     * advances interviewing → scope_confirmed. A billing outage is non-fatal (a
     * zero estimate, never a block) — the authoritative charge happens at deduction.
     */
    async confirmScope(sessionId: string, userId: string): Promise<ConfirmResult> {
        const session = await this.repo.getByIdForUser(sessionId, userId);
        if (!session) {
            throw new AppError('Partial-gen session not found', {
                code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                statusCode: 404,
                details: { retryable: false },
            });
        }
        this.assertNotConvert(session, 'Confirm scope');
        const analysis = session.analysis_result;
        const gap = session.gap_target;
        if (!analysis || !gap) {
            throw new AppError('Confirm the understanding (gap) before confirming scope', {
                code: 'PARTIAL_GEN_UNDERSTANDING_REQUIRED',
                statusCode: 409,
                details: { retryable: false },
            });
        }
        // Only an interviewing (or already scope_confirmed → re-confirm) session may freeze.
        if (session.status !== 'interviewing' && session.status !== 'scope_confirmed') {
            throw new AppError(`Cannot confirm a session in status '${session.status}'`, {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        // Assemble the spec from the persisted dialogue (server-authoritative).
        const overrides = session.understanding_overrides;
        const baseSpec = assembleSpec({ analysis, overrides, gap, answers: session.answers ?? [] });

        // Billing preflight — courtesy gate mirroring the greenfield path. On a
        // genuine shortfall: 402 (no state change). On a billing hiccup: proceed
        // with a zero estimate (the wallet lock at deduction is authoritative).
        // A billing outage must not block confirm — a null preflight falls through
        // with a zero estimate; the wallet lock at deduction time is the real gate.
        const check = await this.estimateSpecCredits(userId, session.workspace_id, baseSpec);
        if (check && !check.has_enough_balance) {
            throw new AppError('Insufficient credits to start this generation. Please top up.', {
                code: 'INSUFFICIENT_CREDITS',
                statusCode: 402,
                details: {
                    estimated_credits: check.estimated_credits,
                    wallet_total_credits: check.wallet_total_credits,
                    payg_enabled: check.payg_enabled,
                },
            });
        }
        const estimatedCredits = check?.estimated_credits ?? 0;

        // Freeze: stamp the estimate into the summary, persist, advance.
        const spec = PartialGenService.withEstimate(baseSpec, check);
        // Atomically freeze the spec AND advance to scope_confirmed in one guarded
        // UPDATE — no partial commit if the status changed concurrently. Allowed
        // from interviewing (fresh confirm) or scope_confirmed (idempotent re-confirm).
        const frozen = await this.repo.freezeConfirmedSpec(sessionId, userId, spec, [
            'interviewing',
            'scope_confirmed',
        ]);
        if (!frozen) {
            throw new AppError('Session status changed before scope could be confirmed; please retry', {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: true },
            });
        }
        return { status: 'scope_confirmed', specSummary: spec.summary, estimatedCredits };
    }

    /**
     * Convert-mode confirm gate. The conversion is fully derived (analysis + the
     * sampled design brief + the create-time user_prompt) — there is no Q&A spec to
     * freeze — so this thin gate just runs the billing preflight (402 on a genuine
     * shortfall, mirroring confirmScope) and advances analyzed → scope_confirmed.
     * Re-confirmable from scope_confirmed (idempotent). 409 on a non-convert session.
     */
    async convertConfirm(
        sessionId: string,
        userId: string,
        userPrompt?: string,
    ): Promise<{ status: PartialGenStatus; estimatedCredits: number }> {
        const session = await this.repo.getByIdForUser(sessionId, userId);
        if (!session) {
            throw new AppError('Partial-gen session not found', {
                code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                statusCode: 404,
                details: { retryable: false },
            });
        }
        if (session.mode !== 'convert') {
            throw new AppError('convert-confirm is only valid for convert sessions; use /confirm', {
                code: 'PARTIAL_GEN_NOT_CONVERT',
                statusCode: 409,
                details: { retryable: false },
            });
        }
        const spec = session.conversion_spec;
        if (!spec) {
            throw new AppError('Analyze the session before confirming the conversion', {
                code: 'PARTIAL_GEN_NOT_ANALYZED',
                statusCode: 409,
                details: { retryable: false },
            });
        }
        // Only analyzed (fresh confirm) or scope_confirmed (idempotent re-confirm) may confirm.
        if (session.status !== 'analyzed' && session.status !== 'scope_confirmed') {
            throw new AppError(`Cannot confirm a session in status '${session.status}'`, {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        // Convert mode captures the OPTIONAL user prompt at this step (the FE only
        // knows the target platform after analyze, so it labels the prompt
        // contextually here). Fold it into the stored conversion spec so generate —
        // and the billing estimate below — use it. Re-persist only when it changed.
        let effectiveSpec = spec;
        if (userPrompt !== undefined) {
            const trimmed = userPrompt.trim();
            const next = trimmed.length > 0 ? trimmed : null;
            if (next !== spec.userPrompt) {
                effectiveSpec = { ...spec, userPrompt: next };
                await this.repo.setConversionSpec(sessionId, userId, effectiveSpec);
            }
        }

        // Billing preflight — same courtesy gate as confirmScope. The conversion
        // prompt is the cost prompt. 402 on a genuine shortfall (no state change);
        // a billing hiccup proceeds with a zero estimate (deduction is authoritative).
        let estimatedCredits = 0;
        if (this.deps.billing) {
            const prompt = resolveConversionGeneration(effectiveSpec).prompt;
            let check: Awaited<ReturnType<NonNullable<PartialGenServiceDeps['billing']>['estimateAndCheckWallet']>> | null;
            try {
                check = await this.deps.billing.estimateAndCheckWallet({
                    userId,
                    projectId: session.workspace_id,
                    ...(prompt.length > 0 ? { prompt } : {}),
                });
            } catch {
                check = null;
            }
            if (check) {
                if (!check.has_enough_balance) {
                    throw new AppError('Insufficient credits to start this generation. Please top up.', {
                        code: 'INSUFFICIENT_CREDITS',
                        statusCode: 402,
                        details: {
                            estimated_credits: check.estimated_credits,
                            wallet_total_credits: check.wallet_total_credits,
                            payg_enabled: check.payg_enabled,
                        },
                    });
                }
                estimatedCredits = check.estimated_credits;
            }
        }

        // Already confirmed → idempotent (re-ran the preflight, no transition needed).
        if (session.status === 'scope_confirmed') {
            return { status: 'scope_confirmed', estimatedCredits };
        }
        const moved = await this.repo.updateStatus(sessionId, userId, 'scope_confirmed');
        if (!moved) {
            throw new AppError('Session status changed before scope could be confirmed; please retry', {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: true },
            });
        }
        return { status: 'scope_confirmed', estimatedCredits };
    }

    /**
     * Run the partial generation from a scope_confirmed session: drive the
     * B-M1-25 warm-container partial path (clone repo → Anton extends /app →
     * finalize), advancing scope_confirmed → generating → generated (or
     * generation_failed). The route owns the SSE relay + preview cookie.
     */
    async generate(
        sessionId: string,
        userId: string,
        cb: GenerateCallbacks,
    ): Promise<GenerateResult> {
        const session = await this.repo.getByIdForUser(sessionId, userId);
        if (!session) {
            throw new AppError('Partial-gen session not found', {
                code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                statusCode: 404,
                details: { retryable: false },
            });
        }
        if (!this.deps.pipeline) {
            throw new Error('PartialGenService.generate: pipeline dependency not wired');
        }
        const pipeline = this.deps.pipeline;

        // Mode-specific readiness — resolved BEFORE the status transition so a
        // not-ready session never leaves scope_confirmed.
        const isConvert = session.mode === 'convert';
        let convertGen: {
            platform: 'web' | 'mobile';
            prompt: string;
            sourceDataFiles: { path: string; content: string }[];
        } | null = null;
        let extendCtx:
            | { analysis: AnalysisResult; confirmedSpec: ConfirmedSpec; repoFullName: string; branch: string }
            | null = null;

        if (isConvert) {
            const spec = session.conversion_spec;
            if (!spec) {
                throw new AppError('Confirm the conversion before generating', {
                    code: 'PARTIAL_GEN_SCOPE_REQUIRED',
                    statusCode: 409,
                    details: { retryable: false },
                });
            }
            const { platform, prompt, sourceDataFiles } = resolveConversionGeneration(spec);
            convertGen = { platform, prompt, sourceDataFiles };
        } else {
            const analysis = session.analysis_result;
            const confirmedSpec = session.confirmed_spec;
            if (!analysis || !confirmedSpec) {
                throw new AppError('Confirm the scope before generating', {
                    code: 'PARTIAL_GEN_SCOPE_REQUIRED',
                    statusCode: 409,
                    details: { retryable: false },
                });
            }
            if (!session.source_repo_full_name || !session.source_branch) {
                throw new AppError('Session has no source repo/branch to generate from', {
                    code: 'PARTIAL_GEN_SESSION_INCOMPLETE',
                    statusCode: 400,
                    details: { retryable: false },
                });
            }
            extendCtx = {
                analysis,
                confirmedSpec,
                repoFullName: session.source_repo_full_name,
                branch: session.source_branch,
            };
        }

        // State guard: only scope_confirmed (or a retry of generation_failed) may run.
        const moved = await this.repo.updateStatus(sessionId, userId, 'generating');
        if (!moved) {
            throw new AppError(`Cannot generate a session in status '${session.status}'`, {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        const generationId = session.run_id ?? randomUUID();
        // Shared SSE relay + cancel spread for both modes.
        const cbSpread = {
            ...(cb.onChunk ? { onChunk: cb.onChunk } : {}),
            ...(cb.onEvent ? { onEvent: cb.onEvent } : {}),
            ...(cb.onEnginesResolved ? { onEnginesResolved: cb.onEnginesResolved } : {}),
            ...(cb.abortSignal ? { abortSignal: cb.abortSignal } : {}),
        };

        let result: Awaited<ReturnType<SandboxPipelineService['runGenerationInWarmContainer']>>;
        try {
            if (convertGen) {
                // Convert: a GREENFIELD generation in the TARGET stack — pass
                // platform + prompt and NO `partial` field, so the pipeline takes the
                // greenfield branch (fresh /app, target scaffold staged, and
                // promptNeedsDatabase picks web vs web-db). The source clone is not
                // needed at generate time — the ConversionSpec carries everything.
                result = await pipeline.runGenerationInWarmContainer({
                    projectId: session.workspace_id,
                    userId,
                    runId: generationId,
                    platform: convertGen.platform,
                    prompt: convertGen.prompt + (cb.promptSuffix ?? ''),
                    llmEnv: cb.llmEnv,
                    // A converted app is on-device: the conversion prompt seeds
                    // local sample data and states "no backend in this build", so
                    // its always-present "persist on-device"/"sign in" phrasing must
                    // NOT trip promptNeedsDatabase into staging a companion backend.
                    mobileBackend: false,
                    // FIX-H2 — the source's own data files, staged read-only at
                    // /app/.source so the agent transforms real rows instead of
                    // re-imagining their bodies. Carried on the persisted spec
                    // because the source clone is long gone by now.
                    conversionSourceFiles: convertGen.sourceDataFiles,
                    ...cbSpread,
                });
            } else {
                // Extend: unchanged — clone the source into /app and run in extend mode.
                const ctx = extendCtx!;
                let token: string | null = null;
                if (this.deps.github) {
                    try {
                        token = await this.deps.github.getTokenForUser(userId);
                    } catch {
                        token = null;
                    }
                }
                const installationToken = token;
                result = await pipeline.runGenerationInWarmContainer({
                    projectId: session.workspace_id,
                    userId,
                    runId: generationId,
                    prompt: buildGenPrompt(ctx.confirmedSpec),
                    llmEnv: cb.llmEnv,
                    // D1 — a backend gap (pairing A `web_backend` / pairing C
                    // `mobile_backend`) always gets the companion Fastify+Drizzle+Neon
                    // `server/` workspace staged into the cloned repo. Passed
                    // explicitly rather than left to the pipeline's greenfield
                    // prompt heuristic, which never fires for an extend run.
                    mobileBackend: partialNeedsCompanionBackend(ctx.confirmedSpec),
                    partial: {
                        analysis: ctx.analysis,
                        confirmedSpec: ctx.confirmedSpec,
                        repoFullName: ctx.repoFullName,
                        branch: ctx.branch,
                        isPublic: installationToken === null,
                        ...(installationToken !== null
                            ? { getInstallationToken: (): Promise<string> => Promise.resolve(installationToken) }
                            : {}),
                    },
                    ...cbSpread,
                });
            }
        } catch (err) {
            await this.failGeneration(sessionId, userId, session.workspace_id, err);
            throw err;
        }

        return this.finalizeGenerateResult(sessionId, userId, session.workspace_id, generationId, result);
    }

    /**
     * Flip the owning `projects` row out of 'generating', mirroring what the
     * composer path writes for the same outcome (see generation.routes.ts warm
     * path): success → 'ready'/'completed' (+ artifact_url so download works),
     * cancel → 'ready'/'aborted_by_user' (a user cancel is not a failure),
     * failure → 'failed'/'failed_pipeline'. Best-effort by design — the
     * generation already happened, so a status-write hiccup must never turn a
     * successful run into a thrown error. `last_activity_at` is set by the
     * repository and `updated_at` by the table's BEFORE UPDATE trigger.
     */
    private async finalizeProjectStatus(
        projectId: string,
        update: {
            status: 'ready' | 'failed';
            termination_reason: 'completed' | 'aborted_by_user' | 'failed_pipeline';
            artifact_url?: string;
        },
    ): Promise<void> {
        const projects = this.deps.projects;
        if (!projects) return;
        try {
            await projects.updateOnTermination(projectId, update);
        } catch (err) {
            this.deps.log?.error(
                { err, projectId, status: update.status },
                'partial_gen_project_status_update_failed',
            );
        }
    }

    /** Map a pipeline run result to the session's next status + the GenerateResult. */
    private async finalizeGenerateResult(
        sessionId: string,
        userId: string,
        projectId: string,
        generationId: string,
        result: Awaited<ReturnType<SandboxPipelineService['runGenerationInWarmContainer']>>,
    ): Promise<GenerateResult> {
        let status: PartialGenStatus;
        if (result.cancelled) {
            status = (await this.repo.updateStatus(sessionId, userId, 'generation_failed'))?.status
                ?? 'generation_failed';
            await this.finalizeProjectStatus(projectId, {
                status: 'ready',
                termination_reason: 'aborted_by_user',
            });
        } else if (result.ok) {
            await this.repo.setGenerationId(sessionId, userId, generationId);
            status = (await this.repo.updateStatus(sessionId, userId, 'generated'))?.status ?? 'generated';
            await this.finalizeProjectStatus(projectId, {
                status: 'ready',
                termination_reason: 'completed',
                ...(result.zipKey ? { artifact_url: result.zipKey } : {}),
            });
        } else {
            await this.failGeneration(
                sessionId,
                userId,
                projectId,
                new Error('partial generation pipeline failed'),
            );
            status = 'generation_failed';
        }

        return {
            ok: result.ok,
            cancelled: result.cancelled,
            previewUrl: result.previewUrl,
            previewPort: result.previewPort,
            zipKey: result.zipKey,
            containerId: result.containerId,
            generationId,
            status,
        };
    }

    /** Record a generation failure: persist the error, flip the session to
     *  generation_failed, and flip the owning project out of 'generating'. */
    private async failGeneration(
        sessionId: string,
        userId: string,
        projectId: string,
        err: unknown,
    ): Promise<void> {
        await this.repo
            .setError(sessionId, userId, {
                stage: 'generating',
                code: 'GENERATION_FAILED',
                message: err instanceof Error ? err.message : String(err),
                retryable: true,
            })
            .catch(() => undefined);
        await this.repo.updateStatus(sessionId, userId, 'generation_failed').catch(() => undefined);
        await this.finalizeProjectStatus(projectId, {
            status: 'failed',
            termination_reason: 'failed_pipeline',
        });
    }

    /**
     * A delivery failure is only worth offering a retry for when a second attempt
     * could plausibly go the other way. A pre-push secret-scan BLOCK cannot: the
     * same change-set scans identically every time, so `retryable: true` sent the
     * user round a loop that could never terminate. Any domain error that declares
     * `details.retryable` is trusted; everything else (network, GitHub 5xx,
     * container hiccups) stays retryable as before.
     */
    private static deliveryErrorIsRetryable(err: unknown): boolean {
        if (err instanceof AppError) {
            const declared = (err.details as { retryable?: unknown } | undefined)?.retryable;
            if (typeof declared === 'boolean') return declared;
        }
        return true;
    }

    /**
     * Deliver a generated session: collect the change-set from the still-warm
     * container (B-M1-29), push it to a new branch (B-M1-27), open a PR or fall
     * back to branch-only (B-M1-28), persist the `delivery`, and advance generated
     * → delivering → delivered. Idempotent — a session that already has a delivery
     * returns it without re-pushing (the route also holds a Redis push-lock).
     */
    async deliver(
        sessionId: string,
        userId: string,
        args: {
            prTitle?: string;
            prBody?: string;
            exec: (cmd: string) => Promise<{ stdout: string }>;
            snapshot: () => Promise<Buffer>;
        },
    ): Promise<{ status: PartialGenStatus; delivery: Delivery }> {
        const session = await this.repo.getByIdForUser(sessionId, userId);
        if (!session) {
            throw new AppError('Partial-gen session not found', {
                code: 'PARTIAL_GEN_SESSION_NOT_FOUND',
                statusCode: 404,
                details: { retryable: false },
            });
        }
        // Idempotency: an existing delivery short-circuits (safe double-tap).
        if (session.delivery && (session.delivery.pr_url || session.delivery.branch)) {
            return { status: session.status, delivery: session.delivery };
        }

        // Convert mode: the generated tree is a whole different-stack project, so
        // it goes to a NEW repo (createRepository + a full pushCode), not a seam PR
        // onto the source. The extend PR path below is untouched.
        if (session.mode === 'convert') {
            return this.deliverConvert(session, userId, args);
        }

        const spec = session.confirmed_spec;
        const baseSha = session.base_commit_sha;
        if (!spec || !baseSha) {
            throw new AppError('Session is not ready to deliver (missing confirmed spec / base commit)', {
                code: 'PARTIAL_GEN_NOT_DELIVERABLE',
                statusCode: 409,
                details: { retryable: false },
            });
        }
        if (!this.deps.github) {
            throw new Error('PartialGenService.deliver: github dependency not wired');
        }
        const github = this.deps.github;

        // State guard: only generated (or a retry of delivery_failed) may deliver.
        const moved = await this.repo.updateStatus(sessionId, userId, 'delivering');
        if (!moved) {
            throw new AppError(`Cannot deliver a session in status '${session.status}'`, {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        try {
            // `log` is wired so the platform-artifact drops are REPORTED. Without a
            // logger the change-set still filters correctly, it just filters
            // silently — and a delivery that quietly loses files is exactly what
            // this event exists to make visible.
            const cs = await collectChangeSet(baseSha, {
                exec: args.exec,
                snapshot: args.snapshot,
                ...(this.deps.log
                    ? {
                          log: this.deps.log.child({
                              sessionId,
                              projectId: session.workspace_id,
                              mode: 'partial',
                          }),
                      }
                    : {}),
            });
            if (cs.files.size === 0 && cs.deletions.length === 0) {
                throw new AppError('No changes to deliver', {
                    code: 'PARTIAL_GEN_EMPTY_CHANGESET',
                    statusCode: 422,
                    details: { retryable: false },
                });
            }

            const slug = session.source_repo_full_name?.split('/')[1] ?? 'app';
            const title =
                args.prTitle ??
                `Add ${spec.partial_scope.replace(/_/g, ' ')}: ${spec.gap_target.summary}`.slice(0, 250);
            const body = args.prBody ?? buildPrBody(spec, cs.filesNew, cs.filesModified, cs.filesDeleted);

            const pushed = await github.pushToBranch({
                userId,
                projectId: session.workspace_id,
                baseSha,
                gap: spec.partial_scope,
                slug,
                files: cs.files,
                deletions: cs.deletions,
                commitMessage: title,
            });

            const delivery = await github.openPullRequest({
                userId,
                projectId: session.workspace_id,
                head: pushed.branch,
                base: session.source_branch ?? 'main',
                title,
                body,
                commitSha: pushed.sha,
                filesNew: cs.filesNew,
                filesModified: cs.filesModified,
                filesDeleted: cs.filesDeleted,
            });

            await this.repo.setDelivery(sessionId, userId, delivery);
            await this.repo.updateStatus(sessionId, userId, 'delivered');
            return { status: 'delivered', delivery };
        } catch (err) {
            await this.repo
                .setError(sessionId, userId, {
                    stage: 'delivering',
                    code: 'DELIVERY_FAILED',
                    message: err instanceof Error ? err.message : String(err),
                    retryable: PartialGenService.deliveryErrorIsRetryable(err),
                })
                .catch(() => undefined);
            await this.repo.updateStatus(sessionId, userId, 'delivery_failed').catch(() => undefined);
            throw err;
        }
    }

    /**
     * Convert-mode delivery: create a NEW private repo named `<source>-<app|web>`
     * (auto-init so the default branch + tree exist) and push the FULL generated
     * tree onto it — a converted, different-stack project cannot be a sane PR onto
     * the source. Persists a branch_only Delivery carrying the new repo's URL and
     * advances generated → delivering → delivered. Reuses the /github push-project
     * snapshot→FileMap logic (buildConvertFileMap). Only `snapshot` is used from args.
     */
    private async deliverConvert(
        session: PartialGenSessionRow,
        userId: string,
        args: { snapshot: () => Promise<Buffer> },
    ): Promise<{ status: PartialGenStatus; delivery: Delivery }> {
        const sessionId = session.id;
        const spec = session.conversion_spec;
        if (!spec) {
            throw new AppError('Session is not ready to deliver (missing conversion spec)', {
                code: 'PARTIAL_GEN_NOT_DELIVERABLE',
                statusCode: 409,
                details: { retryable: false },
            });
        }
        if (!this.deps.github) {
            throw new Error('PartialGenService.deliver: github dependency not wired');
        }
        const github = this.deps.github;

        // State guard: only generated (or a retry of delivery_failed) may deliver.
        const moved = await this.repo.updateStatus(sessionId, userId, 'delivering');
        if (!moved) {
            throw new AppError(`Cannot deliver a session in status '${session.status}'`, {
                code: 'PARTIAL_GEN_INVALID_STATE',
                statusCode: 409,
                details: { retryable: false },
            });
        }

        try {
            // Snapshot the still-warm container's /app → FileMap (full tree).
            const zipBuffer = await args.snapshot();
            const { fileMap, droppedPlatform, droppedByRule } = buildConvertFileMap(zipBuffer);
            if (droppedPlatform.length > 0) {
                this.deps.log?.info(
                    {
                        sessionId,
                        projectId: session.workspace_id,
                        mode: 'convert',
                        count: droppedPlatform.length,
                        byRule: droppedByRule,
                        paths: droppedPlatform.slice(0, MAX_LOGGED_EXCLUSIONS).sort(),
                        truncated: droppedPlatform.length > MAX_LOGGED_EXCLUSIONS,
                    },
                    'delivery_excluded_platform_files',
                );
            }
            if (fileMap.size === 0) {
                throw new AppError('No files to deliver', {
                    code: 'PARTIAL_GEN_EMPTY_CHANGESET',
                    statusCode: 422,
                    details: { retryable: false },
                });
            }

            const sourceLabel = session.source_repo_full_name ?? 'source';
            const sourceName = session.source_repo_full_name?.split('/')[1] ?? 'app';
            const targetSuffix = spec.targetPlatform === 'mobile' ? 'app' : 'web';
            const targetLabel = spec.targetPlatform === 'mobile' ? 'React Native app' : 'website';
            const description = `Converted from ${sourceLabel} to a ${targetLabel} by microdolphin`.slice(0, 250);

            // Create the target repo (createRepository links it to the project — for
            // a convert session it is the ONLY repo linked, since the route skips the
            // source-repo link, so the subsequent pushCode resolves it unambiguously).
            const repo = await github.createRepository(userId, session.workspace_id, {
                name: `${sourceName}-${targetSuffix}`,
                description,
                isPrivate: true,
                autoInit: true,
            });

            const pushed = await github.pushCode(
                userId,
                session.workspace_id,
                fileMap,
                `Initial commit — converted from ${sourceLabel}`,
            );

            const delivery: Delivery = {
                mode: 'branch_only',
                branch: repo.defaultBranch,
                commit_sha: pushed.sha,
                pr_url: null,
                pr_number: null,
                compare_url: null,
                files_new: fileMap.size,
                files_modified: 0,
                files_deleted: 0,
                new_repo_url: repo.htmlUrl,
            };
            await this.repo.setDelivery(sessionId, userId, delivery);
            await this.repo.updateStatus(sessionId, userId, 'delivered');
            return { status: 'delivered', delivery };
        } catch (err) {
            await this.repo
                .setError(sessionId, userId, {
                    stage: 'delivering',
                    code: 'DELIVERY_FAILED',
                    message: err instanceof Error ? err.message : String(err),
                    retryable: PartialGenService.deliveryErrorIsRetryable(err),
                })
                .catch(() => undefined);
            await this.repo.updateStatus(sessionId, userId, 'delivery_failed').catch(() => undefined);
            throw err;
        }
    }
}
