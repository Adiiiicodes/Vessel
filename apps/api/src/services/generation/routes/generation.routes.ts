// Generation route handlers — proxy to Anton (authenticated)
// POST /generate/plan/stream (+ /plan, /plan/resume, /plan/:id/cancel, /attachments)

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply, FastifyBaseLogger } from 'fastify';
import multipart from '@fastify/multipart';
import { GenerationContract } from '../../../contracts/v1/generation.contract.js';
import type { PlanBody, StreamBody, ResumeBody } from '../types/generation.dto.js';
import { AttachmentsUploadResponseSchema, UUID_RE } from '../types/generation.dto.js';
import { MAX_ATTACHMENT_BYTES, type UploadedAttachmentFile } from '../attachment.service.js';
import type { AttachmentRecord } from '../attachment.repository.js';
import {
  isAttachmentStorageFailure,
  attachmentStorageErrorResponse,
} from '../attachment-storage-error.util.js';
import { AppError } from '@vessel/shared';
import { PLAN_FEATURE_REQUIRED } from '../../../plugins/plan-feature.js';
import { signPreviewToken, previewCookieName } from '../../../utils/preview-token.util.js';
import { generateSummary, OpenRouterError, type SummaryErrorCode } from '../openrouter.client.js';
import { parseSseBuffer, pickFinalEvent, truncateForSummary, extractCostFromFinalEvent, type SseEvent } from '../summary.util.js';
import { BillingService } from '../../billing/billing.service.js';
import { usdToCents } from '../../billing/utils/cost-pricing.util.js';
import type { ActionType } from '../../billing/types/billing.types.js';
import { buildGitHubPayload } from '../github-payload.util.js';
import { getCommitMessage } from '../types/generation.dto.js';
import { ProjectsRepository } from '../../project/project.repository.js';
import { CostBuffer } from '../../project/utils/cost-buffer.util.js';
import { OnStreamEnd } from '../../project/onStreamEnd.js';
import { TitleGenerator } from '../../project/utils/title-generator.util.js';
import type { TerminationReason, StreamEvent } from '../../project/types/project.types.js';
import type { Engine } from '../../sandbox/pipeline-launcher.js';
import { parseFigmaUrl } from '../../figma/utils/figma-client.util.js';
import { FigmaRepository } from '../../figma/figma.repository.js';
import { GenerationReplayBuffer } from '../utils/generation-replay-buffer.util.js';
import { GenerationEventStore } from '../utils/generation-event-store.js';
import { evaluatePromptSafety } from '../../controller/index.js';
import { runPreBuildQuestionGate, type QuestionEmitter } from '../questions/pre-build-gate.js';
import type { DataIntentMode } from '../questions/data-intent.js';
import { expandBrief, renderExpandedBrief } from '../questions/brief-expander.js';
import { researchDomain, renderDomainResearch } from '../questions/domain-research.js';
import { SideCallRecorder } from '../../usage/side-call-recorder.js';
import { LlmUsageRepository } from '../../usage/llm-usage.repository.js';
import {
  promptNeedsDatabase,
  terminalReasonForTermination,
} from '../../sandbox/pipeline.service.js';
import { isCostUpdateEvent, parseCostUpdateFrame, pickRunCostFrame } from '../../sandbox/run-cost.js';
import {
  WIRE_EVENT_ASKED,
  WIRE_EVENT_RESOLVED,
  type AstraQuestionPayload,
  type AstraQuestionResolvedPayload,
} from '../questions/questions.types.js';
import {
  generateBuildSummaryText,
  buildPostGenerationMessage,
  type PostGenerationAppCredentials,
  type DeliveryGroundingFacts,
} from '../utils/post-generation-summary.util.js';
import { writeSseHeaders, startSseHeartbeat } from '../utils/sse-persist.util.js';

const SSE_BUFFER_MAX_BYTES = 2 * 1024 * 1024;
const SUMMARY_PAYLOAD_MAX_BYTES = 8 * 1024;
/** Billing-idempotency guard (STREAM-5) key TTL — long enough to outlive any retry window. */
const BILLING_DEDUPE_TTL_SECONDS = 60 * 60 * 48;

/**
 * Map the resolved engine list back to the IC routing label used on the
 * `project` / `routing` SSE events (preserves the original wire contract:
 * ANTON | DAX | BOTH).
 */
function enginesToIcLabel(engines: Engine[]): 'ANTON' | 'DAX' | 'BOTH' {
  if (engines.length > 1) return 'BOTH';
  return engines[0] === 'dax' ? 'DAX' : 'ANTON';
}

/**
 * Stamp the producing engine onto a forwarded engine SSE payload.
 *
 * A one-shot `target: 'both'` run interleaves two concurrent engines into a
 * SINGLE stream; the engine identity used to be dropped at the route boundary,
 * so the two halves were indistinguishable downstream. This adds an `engine`
 * field to the payload and nothing else:
 *   - non-JSON payloads, JSON arrays/primitives, and payloads that ALREADY carry
 *     an `engine` field are returned byte-identical,
 *   - a plain JSON object gains `engine` and keeps every existing key.
 * Consumers that never read `engine` (today's frontend) are unaffected.
 * Exported for unit testing.
 */
export function tagEventEngine(data: string, engine: Engine): string {
  if (!data) return data;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return data;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return data;
  const obj = parsed as Record<string, unknown>;
  if ('engine' in obj) return data;
  return JSON.stringify({ ...obj, engine });
}

/** Outcome of the last terminal SSE event Anton emitted on the legacy proxy. */
export type EngineTerminalOutcome = 'completed' | 'failed_anton' | 'timed_out' | 'aborted_by_user';

/**
 * Classify Anton's terminal SSE lifecycle for the legacy (non-warm) proxy
 * (STREAM-1). Anton emits exactly ONE of four terminal events per run —
 * confirmed against Anton-v2/server/routes/stream.py:
 *   - `pipeline_complete` (~line 293) — parse its `status` field:
 *     failure/partial_failure → 'failed_anton', else 'completed'.
 *   - `pipeline_error` (~line 422) → 'failed_anton'.
 *   - `pipeline_timeout` (~lines 210-214) — Anton's own wall-clock pipeline
 *     cap fired → 'timed_out'.
 *   - `pipeline_cancelled` (~line 407) — Anton's server-side ack of an
 *     external cancel → 'aborted_by_user'.
 *
 * Scans backwards so the LAST terminal event found wins (a healthy run only
 * ever emits one, but this is robust to any that slip through). Returns null
 * when NONE of the four appear — a healthy Anton run ALWAYS emits
 * `pipeline_complete` as its terminator, so a clean transport close with no
 * terminal event means the pipeline died silently server-side; the caller
 * must NOT default that to 'completed' (that is how dead runs got billed as
 * successes — see the termination mapping in generationRoutes below).
 *
 * Previously named `detectPipelineFailure` (booleans only, pipeline_complete
 * only) — generalized to cover pipeline_error/pipeline_timeout/
 * pipeline_cancelled too. Only one call site existed at the time of this
 * change, so no back-compat wrapper was kept.
 */
export function classifyEngineTerminal(events: SseEvent[]): EngineTerminalOutcome | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]!;
    if (e.event === 'pipeline_complete') {
      try {
        const outer = JSON.parse(e.data) as Record<string, unknown>;
        // Anton wraps payload under `data` (StreamEvent envelope).
        const inner = (typeof outer.data === 'object' && outer.data !== null)
          ? outer.data as Record<string, unknown>
          : outer;
        const status = inner.status ?? outer.status;
        // Only a hard 'failure' blocks delivery — 'partial_failure' means
        // Anton published a USABLE artifact with non-fatal issues, matching
        // engine-http.client.ts's terminalOutcomeForEvent on the warm path.
        if (typeof status === 'string' && status === 'failure') {
          return 'failed_anton';
        }
      } catch {
        // Malformed — can't determine, assume success (existing behavior).
      }
      return 'completed';
    }
    if (e.event === 'pipeline_error') return 'failed_anton';
    if (e.event === 'pipeline_timeout') return 'timed_out';
    if (e.event === 'pipeline_cancelled') return 'aborted_by_user';
  }
  return null;
}

type SummaryDataErrorCode = SummaryErrorCode | 'buffer_overflow' | 'no_final_event';

interface SummarySuccessPayload { text: string; }
interface SummaryErrorPayload {
  error: { code: SummaryDataErrorCode; message: string; status: number };
}
type SummaryPayload = SummarySuccessPayload | SummaryErrorPayload;

export async function generationRoutes(fastify: FastifyInstance): Promise<void> {
  const { url: antonUrl, internalSecret } = fastify.config.anton;
  const billingSvc = new BillingService(fastify.db, fastify.log, fastify.redis);

  // Multipart support for POST /generate/attachments (image uploads). Scoped
  // to this plugin's encapsulation context only — every other route here
  // keeps parsing application/json bodies as before. `files` is a generous
  // DoS backstop (well above the product limit); the precise "at most N
  // images" 4xx comes from AttachmentService.upload, not this limit.
  await fastify.register(multipart, {
    limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 20 },
  });

  // Projects-domain wiring — the streaming flow now creates a project row,
  // persists user/assistant messages, buffers running cost in Redis, and
  // routes every termination path through onStreamEnd. The non-streaming
  // /plan and /refine endpoints keep using deductInBackground because there
  // is no SSE termination to unify.
  const projectsRepo = new ProjectsRepository(fastify.db);
  const costBuffer = new CostBuffer(fastify.redis);
  // Buffers the warm-path live SSE stream into Redis so /plan/events/:projectId
  // can reconstruct + tail the turn for the project page (the legacy Anton-proxy
  // replay is dead on the warm-container path). TTL tracks the container lifetime.
  // Durable full-fidelity event log. Teed off the replay buffer's append funnel
  // (batched + non-blocking), so it survives the Redis TTL and powers both the
  // replay fallback below and GET /generate/plan/history/:projectId.
  const eventStore = new GenerationEventStore(fastify.db, fastify.log);
  const replayBuffer = new GenerationReplayBuffer(
    fastify.redis,
    fastify.config.docker.containerTtlMinutes * 60,
    eventStore,
  );
  const titleGen = new TitleGenerator({
    repo: projectsRepo,
    log: fastify.log,
    apiKey: fastify.config.openrouter.apiKey,
    model: fastify.config.openrouter.model,
    timeoutMs: fastify.config.openrouter.timeoutMs,
    appUrl: fastify.config.github.frontendUrl,
  });
  const onStreamEnd = new OnStreamEnd({
    repo: projectsRepo,
    billingSvc,
    containerSvc: fastify.containerService,
    storage: fastify.storageService,
    costBuffer,
    titleGen,
    log: fastify.log,
    // Backstop for the disconnect-status decision: the DB row check alone can
    // false-negative on a disconnect that races the project_containers
    // INSERT. See onStreamEnd.ts step 3.
    getContainerState: (projectId: string) => fastify.containerService.getState(projectId),
    // Billing-idempotency guard (STREAM-5) — see onStreamEnd.ts step 2.
    redis: fastify.redis,
    // The title generator is a paid model call made at end-of-stream. Without a
    // ledger here it reported to a log line and nothing else, so every
    // generation's cost quietly excluded it. The refine path's OnStreamEnd
    // (project.routes.ts) already has this; the composer/warm path is the other
    // half.
    llmUsage: new LlmUsageRepository(fastify.db),
    // Off by default — the measured cost is recorded and logged either way;
    // this decides whether it charges. See CREDITS_METERED in config/env.ts.
    creditsMetered: fastify.config.billing.creditsMetered,
  });

  /** LLM credentials forwarded into the generation container. */
  function generationEnv(): Record<string, string> {
    const e: Record<string, string> = {};
    if (fastify.config.generation.anthropicApiKey) {
      e.ANTHROPIC_API_KEY = fastify.config.generation.anthropicApiKey;
    }
    if (fastify.config.generation.openrouterApiKey) {
      e.OPENROUTER_API_KEY = fastify.config.generation.openrouterApiKey;
    }
    return e;
  }

  /**
   * Pre-flight balance check used by every generation endpoint.
   *
   * Returns the wallet-check result alongside a "rejection" object the caller
   * can early-return when the user can't afford the generation. The check
   * itself is best-effort — when it crashes (DB hiccup, classifier provider
   * outage that bubbles up despite the in-method catch), we let the request
   * proceed rather than block the user, and rely on the post-deduction wallet
   * lock as the authoritative gate.
   */
  async function preFlightBalanceCheck(
    request: FastifyRequest,
    projectId: string | null,
    prompt?: string,
  ): Promise<
    | { allowed: true; check: Awaited<ReturnType<typeof billingSvc.estimateAndCheckWallet>> }
    | { allowed: false; status: number; body: unknown }
  > {
    try {
      // Lab test mode: bypass wallet check so the test user can generate freely.
      if (process.env.TEST_MODE === 'true' && request.headers['x-lab-token']) {
        return {
          allowed: true,
          check: {
            has_enough_balance: true,
            estimated_credits: 0,
            estimated_cost_cents: 0,
            estimate_source: 'lab_bypass',
            sample_size: 0,
            wallet_total_credits: 0,
            payg_enabled: false,
            classifier_cost_cents: 0,
          },
        };
      }
      const check = await billingSvc.estimateAndCheckWallet({
        userId: request.userId!,
        projectId,
        ...(prompt ? { prompt } : {}),
      });
      if (!check.has_enough_balance) {
        return {
          allowed: false,
          status: 402,
          body: {
            error: {
              code: 'INSUFFICIENT_CREDITS',
              message: 'Insufficient credits to start this generation. Please top up.',
              details: {
                estimated_credits: check.estimated_credits,
                wallet_total_credits: check.wallet_total_credits,
                payg_enabled: check.payg_enabled,
              },
            },
          },
        };
      }
      return { allowed: true, check };
    } catch (err) {
      // The fail-open below exists for INFRASTRUCTURE faults (DB hiccup,
      // classifier outage) — blocking a paying user for those is worse than
      // letting one generation through, because the post-generation wallet lock
      // is still authoritative.
      //
      // It must NOT extend to bad input. A malformed `project_id` used to raise
      // Postgres 22P02 (invalid_text_representation) here, land in this catch,
      // and return `allowed: true, estimated_credits: 0` — and the matching
      // 22P02 in the deduction path then rolled the debit back, so the
      // generation was delivered free. That was a repeatable unmetered-spend
      // bug, not a hiccup. Data-exception errors mean the request is wrong;
      // fail CLOSED on them so the caller gets a 400 instead of a free run.
      const pgCode = (err as { code?: unknown } | null)?.code;
      if (typeof pgCode === 'string' && pgCode.startsWith('22')) {
        request.log.warn({ err, pgCode }, 'preflight_balance_check_invalid_input');
        throw err;
      }

      request.log.error({ err }, 'preflight_balance_check_failed_proceeding');
      return {
        allowed: true,
        check: {
          has_enough_balance: true,
          estimated_credits: 0,
          estimated_cost_cents: 0,
          estimate_source: 'fallback',
          sample_size: 0,
          wallet_total_credits: 0,
          payg_enabled: false,
          classifier_cost_cents: 0,
        },
      };
    }
  }

  /**
   * The run's main-generation cost in integer cents, from its SSE frames.
   *
   * Null when the stream carried no usable `cost_update` — which is the honest
   * answer, and keeps the charge on the constant fallback rather than inventing
   * a zero. See `pickRunCostFrame` for why the run-total frame is preferred over
   * "the last one".
   */
  function pickMainCostCents(
    events: ReadonlyArray<{ event: string | null; data: string }>,
  ): number | null {
    const frame = pickRunCostFrame(events);
    if (!frame || frame.costUsd === null) return null;
    return usdToCents(frame.costUsd);
  }

  /**
   * Does the measured cost BILL, or only get recorded?
   *
   * False (the default) keeps the charge exactly where it was while the listener
   * was broken — on BILLING_ANTON_FALLBACK_COST_CENTS via the null main cost.
   * Repairing the measurement and changing the price are two different changes
   * and only one of them is a bug fix; this flag is the seam between them.
   * See CREDITS_METERED in config/env.ts.
   */
  const creditsMetered = fastify.config.billing.creditsMetered;

  /** The main cost to BILL with — the measurement, or null when metering is off. */
  function billableMainCostCents(observed: number | null): number | null {
    return creditsMetered ? observed : null;
  }

  /**
   * Fire-and-forget post-generation deduction. Cost capture is best-effort:
   * the user already received their generation, so a deduction failure is
   * logged for reconciliation but does not affect the user-facing response.
   */
  function deductInBackground(args: {
    request: FastifyRequest;
    actionType: ActionType;
    projectId: string | null;
    appId: string | null;
    mainCostCents: number | null;
    summaryCostCents: number | null;
    classifierCostCents: number | null;
    estimateCents: number;
    estimateSource: string;
    /**
     * Billing-idempotency guard (STREAM-5): when present, reserves a
     * generation-scoped Redis key BEFORE deducting so this call and
     * onStreamEnd.handle's own deduction (which can both fire for the same
     * generation across finally blocks) can't double-charge. Absent →
     * proceeds unguarded, exactly as before.
     */
    generationId?: string | null;
  }): void {
    // Lab test mode: skip credit deduction (llm_call_events are still written by Anton).
    if (process.env.TEST_MODE === 'true' && args.request.headers['x-lab-token']) return;

    const runDeduction = async (): Promise<void> => {
      if (args.generationId) {
        let alreadyDeducted = false;
        try {
          const acquired = await fastify.redis.set(
            `billing:gen:${args.generationId}:deducted`,
            '1',
            'EX',
            BILLING_DEDUPE_TTL_SECONDS,
            'NX',
          );
          alreadyDeducted = acquired === null;
        } catch (err) {
          // ANY redis error → proceed unguarded rather than risk blocking a
          // legitimate charge.
          args.request.log.warn(
            { err, generationId: args.generationId },
            'billing_dedupe_check_failed',
          );
        }
        if (alreadyDeducted) {
          args.request.log.warn(
            { generationId: args.generationId, project_id: args.projectId },
            'deduction_skipped_duplicate',
          );
          return;
        }
      }
      const result = await billingSvc.deductCreditsForAction(args.request.userId!, {
        action_type: args.actionType,
        ...(args.appId ? { app_id: args.appId } : {}),
        ...(args.projectId ? { project_id: args.projectId } : {}),
        // What this charge paid for — see DeductCreditsBody.generation_id.
        ...(args.generationId ? { generation_id: args.generationId } : {}),
        cost_inputs: {
          main_gen_cost_cents: args.mainCostCents,
          summary_cost_cents: args.summaryCostCents,
          classifier_cost_cents: args.classifierCostCents,
        },
        estimate_cents: args.estimateCents,
        estimate_source: args.estimateSource,
      });
      if (!result.success) {
        args.request.log.warn(
          { result, project_id: args.projectId },
          'post_generation_deduction_returned_failure',
        );
      }
    };

    void runDeduction().catch((err: unknown) => {
      args.request.log.error(
        { err, project_id: args.projectId },
        'post_generation_deduction_failed',
      );
    });
  }

  /**
   * Fire-and-forget charge for ONE generated AI scroll-video clip.
   *
   * Wired as `onMediaClipGenerated` on the warm-container run below and invoked
   * from the media job the moment fal has actually returned a clip. Four
   * deliberate properties, in the order they bite:
   *
   *  1. NEVER fails or stalls the generation. Same posture as
   *     deductInBackground: the whole body is async + caught, and the caller
   *     (pipeline.service's meterScrollVideoClip) also swallows a throw.
   *  2. NO cost_inputs. That field switches billing.service to the metered
   *     cost→credits formula, which is calibrated on LLM spend; a clip is
   *     priced flat from SCROLL_VIDEO_CREDIT_COST via the action table
   *     (credit-calculator.util.ts), which is exactly what omitting it selects.
   *  3. Its OWN idempotency key, distinct from the generation's. One clip per
   *     generation is already structural (a single call site holding a single
   *     promise — see prepareScrollVideoHero), so this is the belt to that
   *     braces: a retried/duplicated hook cannot double-charge.
   *  4. NOT reversed when the generation later fails. The clip is provider
   *     money already spent, and this hook can fire after the request's
   *     termination gate has run (the media job outlives the finalize grace),
   *     so deferring it to that gate would race the charge away.
   */
  function deductForMediaClipInBackground(args: {
    request: FastifyRequest;
    projectId: string | null;
    generationId: string;
  }): void {
    // Lab test mode: same skip as deductInBackground.
    if (process.env.TEST_MODE === 'true' && args.request.headers['x-lab-token']) return;

    const runDeduction = async (): Promise<void> => {
      let alreadyDeducted = false;
      try {
        const acquired = await fastify.redis.set(
          `billing:gen:${args.generationId}:media_clip_deducted`,
          '1',
          'EX',
          BILLING_DEDUPE_TTL_SECONDS,
          'NX',
        );
        alreadyDeducted = acquired === null;
      } catch (err) {
        // ANY redis error → proceed unguarded rather than lose a real charge.
        args.request.log.warn(
          { err, generationId: args.generationId },
          'media_clip_dedupe_check_failed',
        );
      }
      if (alreadyDeducted) {
        args.request.log.warn(
          { generationId: args.generationId, project_id: args.projectId },
          'media_clip_deduction_skipped_duplicate',
        );
        return;
      }

      const actionType: ActionType = 'scroll_video_clip';
      const result = await billingSvc.deductCreditsForAction(args.request.userId!, {
        action_type: actionType,
        ...(args.projectId ? { project_id: args.projectId } : {}),
        // DELIBERATELY no generation_id. A clip is bought DURING a generation,
        // and it is charged BEFORE the generation charge lands at stream end —
        // so tagging it would make the panel's exact lookup (earliest row for
        // the generation) return the clip instead of the generation charge.
        // `BilledCredits` describes ONE row, so the id has to identify one. The
        // clip is still counted in the project-level total, which is an exact
        // SUM over every usage_events row and needs no correlation at all.
      });
      if (!result.success) {
        args.request.log.warn(
          { result, project_id: args.projectId, generationId: args.generationId },
          'media_clip_deduction_returned_failure',
        );
        return;
      }
      args.request.log.info(
        {
          project_id: args.projectId,
          generationId: args.generationId,
          credits: result.credits_deducted,
          billed_via: result.billed_via,
        },
        'media_clip_deducted',
      );
    };

    void runDeduction().catch((err: unknown) => {
      args.request.log.error(
        { err, project_id: args.projectId, generationId: args.generationId },
        'media_clip_deduction_failed',
      );
    });
  }


  // In-flight generation registry — maps generationId → AbortController.
  // Lets POST /plan/:generationId/cancel signal an active stream/resume/refine
  // handler even when the (generationId → projectId) mapping isn't registered
  // yet (the race window inside provisionForGeneration). Single-instance only;
  // for multi-instance deployments, replace with a Redis-backed marker.
  const inFlight = new Map<string, AbortController>();

  /** Build headers forwarded to Anton on every proxied request. */
  function antonHeaders(userId: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'X-Internal-Secret': internalSecret,
      'X-User-Id': userId,
    };
  }

  /** Append a single `event: summary` SSE block to the open response. */
  function writeSummaryEvent(reply: FastifyReply, payload: SummaryPayload): void {
    if (reply.raw.writableEnded) return;
    reply.raw.write(`event: summary\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  /**
   * Proxy Anton's SSE response to the client while buffering it for an LLM
   * summary. After the upstream stream ends cleanly, append exactly one
   * `event: summary` event (success or error) before closing the connection.
   *
   * The caller is responsible for installing/removing any `request.raw.on('close', ...)`
   * cancel hooks. This helper handles header write, the read/decode/write loop,
   * the buffer cap, the LLM call, and the final reply.raw.end().
   */
  async function streamWithSummary(args: {
    upstream: Response;
    reply: FastifyReply;
    userPrompt: string | null;
    log: FastifyBaseLogger;
    logContext: Record<string, unknown>;
    /**
     * When provided, the helper writes the running main-cost into the buffer
     * after the stream finishes (parsed from the latest `cost.update` event)
     * and the caller can pass the returned `events` to `onStreamEnd`.
     */
    generationId?: string;
  }): Promise<{
    /** True when the stream completed cleanly and the user got their generation. */
    shouldDeduct: boolean;
    /** Main-gen cost in cents extracted from the final event. Null when not available. */
    mainCostCents: number | null;
    /** Summary cost in cents from the OpenRouter call. Null on summary error / no cost field. */
    summaryCostCents: number | null;
    /** True iff client disconnected mid-stream (AbortError on the reader). */
    abortSeen: boolean;
    /** True iff the upstream connection errored (network / Anton crash). */
    proxyErrored: boolean;
    /**
     * True iff the semantic stall watchdog fired (STREAM-4) — no non-heartbeat
     * upstream SSE frame arrived for `config.generation.stallTimeoutMinutes`.
     * The caller maps this to termination reason 'timed_out' (not billed,
     * status 'failed') — Anton's own SSE heartbeat keeps the transport alive
     * even when the pipeline itself is stuck, so nothing else bounds this.
     */
    stalled: boolean;
    /** Parsed SSE events from the buffered stream (empty on overflow). */
    events: SseEvent[];
  }> {
    const { upstream, reply, userPrompt, log, logContext, generationId } = args;

    if (!upstream.body) {
      reply.raw.end();
      return {
        shouldDeduct: false,
        mainCostCents: null,
        summaryCostCents: null,
        abortSeen: false,
        proxyErrored: true,
        stalled: false,
        events: [],
      };
    }

    writeSseHeaders(reply);

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let overflow = false;
    let abortSeen = false;
    let proxyErrored = false;

    // STREAM-4 — semantic stall watchdog. Anton's 15s SSE heartbeat
    // (`: keepalive`, a comment line ignored by EventSource per the SSE spec)
    // keeps nginx/undici's idle timer from ever firing on a stuck-but-noisy
    // run, so nothing else bounds "no meaningful progress". Reset on every
    // complete upstream SSE block EXCEPT one that is purely that heartbeat
    // comment; expiry aborts the upstream read (which tears down the fetch)
    // and the run is reported `stalled` — the route maps that to termination
    // 'timed_out' (not billed, status 'failed'), never the docker-exec
    // fallback / a user cancel.
    const stallTimeoutMs = fastify.config.generation.stallTimeoutMinutes * 60_000;
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let lastActivityAt = Date.now();
    const resetStallTimer = (): void => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        const minutesSinceLastEvent = (Date.now() - lastActivityAt) / 60_000;
        log.error({ ...logContext, minutesSinceLastEvent }, 'anton_stream_stalled');
        void reader.cancel(new Error('generation_stall_timeout')).catch(() => {});
      }, stallTimeoutMs);
    };
    resetStallTimer();
    let stallParseBuffer = '';
    /** true when every line in the block is blank or an SSE comment (`:...`). */
    const isHeartbeatOnlyBlock = (block: string): boolean =>
      block.split('\n').every((line) => line === '' || line.startsWith(':'));

    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        reply.raw.write(chunk);
        if (!overflow) {
          if (sseBuffer.length + chunk.length > SSE_BUFFER_MAX_BYTES) {
            overflow = true;
          } else {
            sseBuffer += chunk;
          }
        }
        // Stall detection runs independent of the overflow-capped summary
        // buffer above — it must keep resetting for the lifetime of the
        // stream, not just until the cap is hit.
        stallParseBuffer += chunk;
        const stallNormalized = stallParseBuffer.replace(/\r\n/g, '\n');
        const stallBlocks = stallNormalized.split(/\n\n+/);
        stallParseBuffer = stallBlocks.pop() ?? '';
        for (const block of stallBlocks) {
          if (block.trim().length > 0 && !isHeartbeatOnlyBlock(block)) {
            lastActivityAt = Date.now();
            resetStallTimer();
            break;
          }
        }
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        abortSeen = true;
        log.info(logContext, 'client_disconnected_during_stream');
      } else {
        proxyErrored = true;
        log.error({ ...logContext, err }, 'sse_proxy_error');
      }
    } finally {
      reader.releaseLock();
      // Clean end (or any exit path) — always clear the watchdog so it can
      // never fire after the stream has already finished (no timer leak).
      if (stallTimer) clearTimeout(stallTimer);
    }

    let mainCostCents: number | null = null;
    let summaryCostCents: number | null = null;
    let parsedEvents: SseEvent[] = [];

    // Parse the buffer up-front so we can both feed the summary path AND
    // expose the events to the caller (used by onStreamEnd to persist the
    // assembled assistant message + collected SSE events).
    if (!overflow) {
      parsedEvents = parseSseBuffer(sseBuffer);
    }

    // Push the run's main-generation cost into the cost-buffer.
    //
    // THIS LISTENER MATCHED NOTHING FOR THE WHOLE LIFE OF THE WARM PATH. It
    // looked for event `cost.update` carrying a top-level `costUsd`; what is
    // emitted is `cost_update` carrying `{engine, data:{tokens, cost}}`. Neither
    // the name nor the key lined up, so `costBuffer.mainCents` was 0 on every
    // generation, every charge fell through to BILLING_ANTON_FALLBACK_COST_CENTS
    // and every one logged `fallback_used`. `pickMainCostCents` now uses the same
    // parser the emitter's own module exports, so the two cannot drift again.
    if (generationId && parsedEvents.length > 0) {
      const cents = pickMainCostCents(parsedEvents);
      if (cents !== null) {
        await costBuffer.recordMain(generationId, cents);
        log.info({ ...logContext, main_cost_cents: cents }, 'cost_metered_observed');
      }
    }

    // Skip summary if the client bailed, the upstream errored mid-flight, or
    // the stall watchdog gave up on the run.
    if (!abortSeen && !proxyErrored && !stalled && !reply.raw.writableEnded) {
      if (overflow) {
        writeSummaryEvent(reply, {
          error: { code: 'buffer_overflow', message: 'SSE buffer exceeded the cap', status: 413 },
        });
      } else {
        const events = parsedEvents;
        const finalEvent = pickFinalEvent(events);
        if (!finalEvent) {
          writeSummaryEvent(reply, {
            error: { code: 'no_final_event', message: 'Could not extract a final event from the stream', status: 422 },
          });
        } else {
          // Try to extract cost from the final event before summarising.
          // Falls through silently when the data isn't JSON or has no cost
          // field — billing falls back to ANTON_FALLBACK_COST_CENTS.
          const cost = extractCostFromFinalEvent(finalEvent);
          if (cost?.costUsd != null) {
            mainCostCents = usdToCents(cost.costUsd);
          }

          const payload = truncateForSummary(finalEvent.data, SUMMARY_PAYLOAD_MAX_BYTES);
          try {
            const result = await generateSummary({
              userPrompt,
              finalEventPayload: payload,
              apiKey: fastify.config.openrouter.apiKey,
              model: fastify.config.openrouter.model,
              timeoutMs: fastify.config.openrouter.timeoutMs,
              appUrl: fastify.config.github.frontendUrl,
              log,
            });
            writeSummaryEvent(reply, { text: result.text });
            summaryCostCents = usdToCents(result.costUsd);
          } catch (err) {
            if (err instanceof OpenRouterError) {
              writeSummaryEvent(reply, {
                error: { code: err.code, message: err.message, status: err.status },
              });
            } else {
              log.error({ ...logContext, err }, 'summary_unexpected_error');
              writeSummaryEvent(reply, {
                error: { code: 'bad_response', message: 'Unexpected summarizer error', status: 502 },
              });
            }
          }
        }
      }
    }

    if (!reply.raw.writableEnded) reply.raw.end();

    // Record the post-stream summary cost into the buffer too — onStreamEnd
    // reads it back at termination. Best-effort; failures are logged but not
    // bubbled because the user already saw their summary.
    if (generationId && summaryCostCents !== null) {
      try {
        await costBuffer.recordSummary(generationId, summaryCostCents);
      } catch (err) {
        log.warn({ ...logContext, err }, 'cost_buffer_summary_record_failed');
      }
    }

    // Deduct only on clean completion. On abort/proxy-error/stall we don't
    // bill — user didn't get their full generation (a stalled run is a
    // stuck-then-killed run, same as any other internal timeout). On
    // overflow + no_final_event we still deduct (user did receive the
    // stream) but main cost falls back to the constant since we couldn't
    // read the final event.
    const shouldDeduct = !abortSeen && !proxyErrored && !stalled;
    return {
      shouldDeduct,
      mainCostCents,
      summaryCostCents,
      abortSeen,
      proxyErrored,
      stalled,
      events: parsedEvents,
    };
  }

  /**
   * Compose the persisted assistant content from the parsed SSE buffer.
   *
   * The detail page renders this string verbatim in the chat log, so we
   * MUST NOT persist machine-only handoff envelopes (artifacts_ready,
   * publish_complete, etc.) that contain internal URLs, MinIO credentials,
   * or presigned download links. Those belong in `projects.artifact_url`,
   * not in a user-visible message.
   *
   * See: BUG-projects-api-leaks-pipeline-payload.md
   */
  function buildAssembledContent(events: SseEvent[]): string {
    if (events.length === 0) return '';
    const final = pickFinalEvent(events);
    if (!final) return '';

    // Drop machine-only handoff envelopes — they leak internal URLs +
    // MinIO credentials into the chat transcript.
    const MACHINE_EVENTS = new Set([
      'artifacts_ready',
      'artifacts_published',
      'publish_complete',
    ]);
    if (final.event && MACHINE_EVENTS.has(final.event)) return '';

    // STREAM-1: a terminal-lifecycle event (Anton's own error/timeout/cancel)
    // carries no user-facing prose — persisting its raw `{event_type, data}`
    // envelope verbatim as the chat bubble is how a run that died mid-flight
    // ended up showing the user a wall of internal JSON. Synthesize a short
    // human-readable line instead; the pipeline_complete / code-event paths
    // below are untouched.
    if (final.event === 'pipeline_error') {
      let detail = '';
      try {
        const parsed = JSON.parse(final.data) as {
          error?: unknown;
          message?: unknown;
          data?: { error?: unknown; message?: unknown };
        };
        if (typeof parsed.error === 'string') detail = parsed.error;
        else if (typeof parsed.message === 'string') detail = parsed.message;
        else if (typeof parsed.data?.error === 'string') detail = parsed.data.error;
        else if (typeof parsed.data?.message === 'string') detail = parsed.data.message;
      } catch {
        // Not JSON — no detail to surface.
      }
      return detail ? `Generation failed: ${detail}` : 'Generation failed.';
    }
    if (final.event === 'pipeline_timeout') {
      return 'Generation timed out before completing.';
    }
    if (final.event === 'pipeline_cancelled') {
      return 'Generation was cancelled.';
    }

    // Defensive: even if the event name doesn't match, reject any payload
    // that looks like the artifact handoff JSON (contains downloadUrl with
    // credentials). Belt-and-suspenders against Anton renaming the event.
    try {
      const parsed = JSON.parse(final.data) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && 'downloadUrl' in parsed) return '';
    } catch {
      // Not JSON — fall through to use as content.
    }

    return final.data;
  }

  /**
   * Reshape SSE events into the typed StreamEvent[] persisted in
   * project_messages.stream_events. Anton emits these wire event names —
   * we translate them into the four UI-facing types (file_write, status,
   * error, cost_update). The DB column is JSONB so a future widening is
   * forward-compatible.
   *
   * Anton wire-event mapping (per Anton/server/routes/stream.py and
   * orchestrator/engine/nodes.py):
   *   - pipeline_start / agent_start / agent_progress / agent_complete /
   *     pipeline_complete  → status (UI: progress label)
   *   - file_generated / file_write                                → file_write
   *   - agent_error / pipeline_error                                → error
   *   - pipeline_cancelled → status, NOT error. A cancel (user stop / client
   *     disconnect) is benign, not a failure — classifying it as
   *     type:'error' persisted a permanent red error chip into the chat
   *     history for what is often just a closed tab. Synthesizes a neutral
   *     "Generation cancelled" label rather than extracting from the
   *     payload, since the cancel event carries no user-facing message.
   *   - cost.update                                                → cost_update
   *   - done / artifacts_ready                                     → dropped
   *     (sentinels — payload is empty / not user-facing)
   */
  function mapToStreamEvents(events: SseEvent[]): StreamEvent[] {
    const out: StreamEvent[] = [];
    const STATUS_EVENTS = new Set([
      'pipeline_start',
      'agent_start',
      'agent_progress',
      'agent_complete',
      'pipeline_complete',
      'status',
    ]);
    // ponytail: kept as its own inline Set rather than importing the sibling
    // copy in sse-persist.util.ts (that file's header already flags the two
    // as due for unification) — dedupe risks changing this route's other
    // status/error handling, which the sibling copy doesn't mirror exactly.
    const ERROR_EVENTS = new Set(['agent_error', 'pipeline_error', 'pipeline_timeout']);
    const FILE_EVENTS = new Set(['file_generated', 'file_write']);

    for (const e of events) {
      if (!e.event) continue;
      const ts = new Date().toISOString();

      if (FILE_EVENTS.has(e.event)) {
        try {
          const data = JSON.parse(e.data) as { path?: unknown; data?: { path?: unknown } };
          // Anton wraps the payload under data.data (StreamEvent envelope).
          // Plain `path` at top level works too.
          const path =
            typeof data.path === 'string' ? data.path :
            typeof data.data?.path === 'string' ? data.data.path :
            null;
          if (path) {
            out.push({ type: 'file_write', path, ts });
          }
        } catch {
          // ignore malformed event
        }
      } else if (STATUS_EVENTS.has(e.event)) {
        // Status events: prefer a "value" or "agent_name" string; fall back
        // to the event type itself so the UI gets *something* to show.
        let value: string = e.event;
        try {
          const data = JSON.parse(e.data) as {
            value?: unknown;
            agent_name?: unknown;
            data?: { agent_name?: unknown; status?: unknown };
          };
          if (typeof data.value === 'string') value = data.value;
          else if (typeof data.agent_name === 'string') value = `${e.event}: ${data.agent_name}`;
          else if (typeof data.data?.agent_name === 'string') value = `${e.event}: ${data.data.agent_name}`;
          else if (typeof data.data?.status === 'string') value = `${e.event}: ${data.data.status}`;
        } catch {
          // not JSON — use event name as the label
        }
        out.push({ type: 'status', value, ts });
      } else if (e.event === 'pipeline_cancelled') {
        // Benign cancellation (user stop / client disconnect) — a STATUS
        // event, not an error. Synthesize a neutral label rather than reusing
        // the STATUS_EVENTS extraction above: the cancel payload has no
        // user-facing message field worth surfacing.
        out.push({ type: 'status', value: 'Generation cancelled', ts });
      } else if (ERROR_EVENTS.has(e.event)) {
        let message: string = e.event;
        try {
          const data = JSON.parse(e.data) as {
            error?: unknown;
            message?: unknown;
            data?: { error?: unknown; message?: unknown };
          };
          if (typeof data.error === 'string') message = data.error;
          else if (typeof data.message === 'string') message = data.message;
          else if (typeof data.data?.error === 'string') message = data.data.error;
          else if (typeof data.data?.message === 'string') message = data.data.message;
        } catch {
          // not JSON — use event name
        }
        out.push({ type: 'error', message, ts });
      } else if (isCostUpdateEvent(e.event)) {
        // Was `e.event === 'cost.update'` reading a top-level `costUsd`. The
        // engine emits `cost_update` with `{engine, data:{tokens, cost}}`, so
        // neither the name nor the key ever matched and no cost_update entry
        // reached stream_events. Shared parser — see run-cost.ts.
        const frame = parseCostUpdateFrame(e.data);
        if (frame !== null && frame.costUsd !== null) {
          out.push({ type: 'cost_update', costUsd: frame.costUsd, ts });
        }
      } else if (e.event === WIRE_EVENT_ASKED) {
        try {
          const data = JSON.parse(e.data) as AstraQuestionPayload;
          out.push({
            type: 'question_asked',
            questionSetId: data.questionSetId,
            phase: data.phase,
            deadlineAt: data.deadlineAt,
            questions: data.questions,
            ts,
          });
        } catch {
          // ignore malformed event
        }
      } else if (e.event === WIRE_EVENT_RESOLVED) {
        try {
          const data = JSON.parse(e.data) as AstraQuestionResolvedPayload;
          out.push({
            type: 'question_resolved',
            questionSetId: data.questionSetId,
            source: data.source,
            answers: data.answers,
            ts,
          });
        } catch {
          // ignore malformed event
        }
      }
      // All other event types (done, artifacts_ready, summary) are dropped.
    }
    return out;
  }

  // --- POST /generate/plan ---
  fastify.post<{ Body: PlanBody }>(
    '/plan',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: GenerationContract.plan.body,
        response: {
          200: GenerationContract.plan.response[200],
          400: GenerationContract.plan.response[400],
          401: GenerationContract.plan.response[401],
          500: GenerationContract.plan.response[500],
        },
      },
    },
    async (request: FastifyRequest<{ Body: PlanBody }>, reply: FastifyReply) => {
      // Pre-flight: reject before burning Anton's LLM cost when wallet is short.
      const preflight = await preFlightBalanceCheck(
        request,
        null, // sync /plan has no project_id in the body
        request.body.prompt,
      );
      if (!preflight.allowed) {
        return reply.status(preflight.status).send(preflight.body);
      }

      const githubPayload = await buildGitHubPayload(
        request.userId!,
        (request.body as { project_id?: string }).project_id ?? '',
        getCommitMessage(request.body),
        { db: fastify.db, redis: fastify.redis, config: fastify.config, log: request.log },
      );

      const bodyPayload = {
        ...request.body,
        stream: false,
        ...(githubPayload ? { github: githubPayload } : {}),
      };

      const antonResponse = await fetch(`${antonUrl}/api/v1/plan`, {
        method: 'POST',
        headers: antonHeaders(request.userId!),
        body: JSON.stringify(bodyPayload),
      });

      if (!antonResponse.ok) {
        const error = (await antonResponse.json().catch(() => ({ detail: 'Anton service error' }))) as unknown;
        return reply.status(antonResponse.status).send(error);
      }

      const antonResult = (await antonResponse.json()) as unknown;

      // Post-deduct (fire-and-forget): bill the actual LLM cost reported by
      // Anton, plus the classifier cost paid up-front in pre-flight. Optional
      // chaining defends against Anton returning a null/undefined body — in
      // that case both fields end up undefined and billing falls back to the
      // ANTON_FALLBACK_COST_CENTS constant.
      const antonCostUsd =
        (antonResult as { total_cost_estimate_usd?: number } | null)?.total_cost_estimate_usd;
      const projectIdFromAnton =
        (antonResult as { project_id?: string } | null)?.project_id ?? null;
      deductInBackground({
        request,
        actionType: 'full_web_app',
        projectId: projectIdFromAnton,
        appId: null,
        mainCostCents: usdToCents(antonCostUsd),
        summaryCostCents: null,
        classifierCostCents:
          preflight.check.classifier_cost_cents > 0 ? preflight.check.classifier_cost_cents : null,
        estimateCents: preflight.check.estimated_cost_cents,
        estimateSource: preflight.check.estimate_source,
      });

      return reply.send(antonResult);
    },
  );

  // --- POST /generate/attachments ---
  // Upload path for the composer's image attachments (BACKEND.md entry 8 /
  // UX-AUDIT P0-7). Returns ids the caller passes back as `attachment_ids`
  // on /plan/stream; uploads never referenced by a generation are GC'd by
  // the orphan janitor (see attachment-janitor.job.ts) after the TTL.
  fastify.post(
    '/attachments',
    {
      preHandler: [fastify.authenticate],
      schema: {
        response: { 200: AttachmentsUploadResponseSchema },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.userId!;
      const files: UploadedAttachmentFile[] = [];
      for await (const part of request.files()) {
        const buffer = await part.toBuffer();
        if (part.file.truncated) {
          return reply.status(413).send({
            error: {
              code: 'ATTACHMENT_TOO_LARGE',
              message: `Image exceeds the ${MAX_ATTACHMENT_BYTES}-byte limit`,
            },
          });
        }
        files.push({ contentType: part.mimetype, buffer });
      }
      // Count/type/size-beyond-limit and per-user quota are all enforced by
      // AttachmentService.upload, which throws AppError (4xx) — caught by the
      // global error handler, so those propagate unchanged (rethrown below).
      //
      // FIX-5: anything else reaching here is a STORAGE (or its DB row) write
      // failure — e.g. the active artifact backend being unreachable (dead
      // Supabase project, MinIO down). The global handler would still turn
      // that into clean JSON, but it read as a generic 500 INTERNAL_ERROR
      // indistinguishable from an actual bug. Surface it as a distinguishable
      // upstream-dependency failure instead, with its own log line.
      let attachments;
      try {
        attachments = await fastify.attachmentService.upload(userId, files);
      } catch (err) {
        if (!isAttachmentStorageFailure(err)) throw err;
        request.log.error({ err, userId }, 'attachment_upload_storage_failed');
        const { status, body } = attachmentStorageErrorResponse();
        return reply.status(status).send(body);
      }
      return reply.status(200).send({ attachments });
    },
  );

  // --- GET /generate/attachments/:id/content ---
  // Serve an uploaded image back to the chat that references it (migration 049
  // stores ids on the user message, never URLs).
  //
  // Bytes are STREAMED through this authenticated route rather than handed out
  // as a presigned URL, for the reason StorageService.getPresignedDownloadUrl
  // documents: on the MinIO backend that URL points at MINIO_ENDPOINT, which a
  // real user's browser cannot reach. Streaming works on both backends and
  // keeps the object store off the public path entirely.
  //
  // OWNERSHIP: findByIdsForUser is scoped to userId, so another user's id
  // simply does not come back — indistinguishable from "doesn't exist", which
  // is the point. Never widen this to an unscoped lookup.
  fastify.get<{ Params: { id: string } }>(
    '/attachments/:id/content',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const userId = request.userId!;
      const { id } = request.params;
      // A malformed id must 404, not reach the DB as a bad uuid cast and 500.
      if (!id || !UUID_RE.test(id)) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Attachment not found' } });
      }

      const [record] = await fastify.attachmentService
        .getRepository()
        .findByIdsForUser([id], userId);
      if (!record) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Attachment not found' } });
      }

      let buffer: Buffer;
      try {
        buffer = await fastify.storageService.downloadAssetBuffer(record.storageKey);
      } catch (err) {
        // The row outlived its object (a swept bucket, a backend swap). Treat as
        // gone rather than a server fault — the chat renders a placeholder.
        request.log.warn({ err, userId, attachmentId: id }, 'attachment_content_fetch_failed');
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Attachment not found' } });
      }

      return reply
        .header('content-type', record.contentType)
        .header('content-length', String(buffer.length))
        // Immutable: an attachment's bytes never change, and the id is already
        // unguessable. `private` keeps it out of any shared cache.
        .header('cache-control', 'private, max-age=31536000, immutable')
        .status(200)
        .send(buffer);
    },
  );

  // --- POST /generate/plan/stream ---
  fastify.post<{ Body: StreamBody }>(
    '/plan/stream',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: GenerationContract.stream.body,
      },
    },
    async (request: FastifyRequest<{ Body: StreamBody }>, reply: FastifyReply) => {
      // Assign project_id and generation_id here so core-services owns them.
      // Anton receives these IDs and uses them for the SSH session and Kafka event.
      const generationId = (request.body as { generation_id?: string }).generation_id ?? randomUUID();
      const userId = request.userId!;

      // Astra safety gate — PRE-CLAIM, fail-closed. Runs before any container is
      // claimed and before the IC classify/routing call below, so a BLOCK never
      // burns a warm-pool slot or engine LLM cost. Mirrors BLOCKED_BY_IC's 403
      // shape below (kept as its own error code — IC's classify() below still
      // runs its own MALICIOUS-prompt BLOCK as belt-and-suspenders until it is
      // removed in the routing collapse).
      const safety = await evaluatePromptSafety(request.body.prompt);
      if (safety.block) {
        // Log it. Without this line a BLOCK is a silent 403 — the pm2 log shows
        // `incoming request` then `request completed 403` with nothing between,
        // which is indistinguishable from an auth/CORS/CSRF rejection and cost
        // a full debugging session to tell apart. Never let this path be quiet.
        request.log.warn(
          {
            userId,
            generationId,
            categories: safety.categories,
            via: safety.via,
            reason: safety.reason,
            promptLength: request.body.prompt.length,
          },
          'prompt_blocked_by_safety_gate',
        );
        return reply.status(403).send({
          error: {
            code: 'BLOCKED_BY_SAFETY',
            message: 'This prompt was blocked by the safety gate.',
            details: { reason: safety.reason, categories: safety.categories },
          },
        });
      }

      // ADMIN PANEL toggle — authorize BEFORE anything is created. Two
      // independent gates, in the same order the admin routes use them:
      //   1. the kill switch (`ADMIN_PANEL_ENABLED`). Off ⇒ the feature does not
      //      exist on this deployment, so the request is malformed, not
      //      unauthorized ⇒ 400 ADMIN_PANEL_DISABLED.
      //   2. the plan entitlement (`has_admin_panel`) ⇒ 403 PLAN_FEATURE_REQUIRED
      //      with the SAME error shape the admin routes and the APK feature
      //      already return, so the frontend keys on one code everywhere.
      // The flag is additive: absent/false skips both gates entirely.
      const adminPanelRequested = (request.body as { admin_panel?: boolean | null }).admin_panel === true;
      if (adminPanelRequested) {
        if (!fastify.config.adminPanel.enabled) {
          return reply.status(400).send({
            error: {
              code: 'ADMIN_PANEL_DISABLED',
              message: 'The admin panel is not enabled on this deployment.',
            },
          });
        }
        const plan = await fastify.planFeatures.forUser(userId);
        if (!plan.features.has_admin_panel) {
          return reply.status(403).send({
            error: {
              code: PLAN_FEATURE_REQUIRED,
              message: 'This feature is not available on your plan',
              details: { feature: 'has_admin_panel', tier: plan.tier },
            },
          });
        }
      }

      // Pre-flight: reject BEFORE provisioning a container or calling Anton.
      // This keeps us from burning warm-pool slots + Anton LLM cost on a user
      // who can't afford the result.
      const preflight = await preFlightBalanceCheck(
        request,
        request.body.project_id ?? null,
        request.body.prompt,
      );
      if (!preflight.allowed) {
        return reply.status(preflight.status).send(preflight.body);
      }

      // Create the projects row up-front so the user gets a permalink
      // immediately. The placeholder title is the first 50 chars of the
      // prompt; onStreamEnd replaces it with an LLM-generated title on clean
      // completion. If the caller supplied a project_id (existing project),
      // re-use it; otherwise mint one.
      let projectId: string;
      if (request.body.project_id) {
        projectId = request.body.project_id;
      } else {
        const placeholderTitle = request.body.prompt.slice(0, 50) || 'Untitled';
        try {
          const project = await projectsRepo.createProject({
            userId,
            title: placeholderTitle,
          });
          projectId = project.id;
        } catch (err) {
          request.log.error({ err }, 'project_create_failed');
          return reply.status(500).send({ detail: 'Failed to create project record' });
        }
      }

      // Persist the user message before kicking off the stream so the chat
      // history is always populated, even if Anton/the pipeline crash before
      // emitting anything.
      try {
        await projectsRepo.insertMessage({
          projectId,
          role: 'user',
          content: request.body.prompt,
          streamEvents: [],
          generationId,
        });
      } catch (err) {
        request.log.warn({ err, projectId, generationId }, 'user_message_insert_failed');
      }

      // Seed the cost buffer with the classifier cost so onStreamEnd's final
      // deduction includes pre-flight overhead. Best-effort.
      if (preflight.check.classifier_cost_cents > 0) {
        try {
          await costBuffer.recordClassifier(
            generationId,
            preflight.check.classifier_cost_cents,
          );
        } catch (err) {
          request.log.warn(
            { err, generationId },
            'cost_buffer_classifier_record_failed',
          );
        }
      }

      // Track client disconnect separately from the abort flag so we can
      // map it to the correct TerminationReason at the end of the handler.
      let clientDisconnected = false;

      // Register the AbortController BEFORE provisioning so the cancel route
      // can signal us during the provisionForGeneration await window.
      const abort = new AbortController();
      inFlight.set(generationId, abort);
      // ALSO register centrally. The closure map above can only be reached by
      // the cancel route in THIS file and only in THIS process; the pipeline's
      // registry is what the project-keyed Stop uses, and it polls the durable
      // `gen:<id>:cancelled` marker so a cancel served by another PM2 worker
      // still aborts this run. Released in the `finally` alongside the map.
      fastify.sandboxPipeline.registerInFlightGeneration(generationId, projectId, abort);

      // --- warm-container dispatch: claim a container, resolve the Astra
      //     platform, HTTP-drive opencode, then finalize. The old IC-routing
      //     flag and the non-warm legacy Anton-HTTP proxy fallback (P4, Astra
      //     migration) are gone — this is now the only path. ---
      {
        // Figma frame attachment (optional). Validate the URL and the user's
        // Figma connection HERE — BEFORE a warm container is claimed and BEFORE
        // any SSE byte is written — so a bad link / missing connection fails fast
        // as a clean JSON 4xx (and so a BLOCK can still answer 403). No figma_url
        // → zero new work. A connection-check INFRA error degrades to "continue
        // without figma" (the generation must never hard-fail on figma plumbing).
        let figmaFileKey: string | undefined;
        let figmaNodeId: string | undefined;
        let figmaDegradedWarning = false;
        if (request.body.figma_url) {
          try {
            const parsedFigma = parseFigmaUrl(request.body.figma_url);
            figmaFileKey = parsedFigma.fileKey;
            figmaNodeId = parsedFigma.nodeId;
          } catch (err) {
            inFlight.delete(generationId);
            return reply.status(400).send({
              error: {
                code: 'FIGMA_INVALID_URL',
                message: err instanceof Error ? err.message : 'Invalid Figma URL',
              },
            });
          }
          try {
            const figmaConn = await new FigmaRepository(fastify.db).getConnectionByUserId(userId);
            if (!figmaConn || figmaConn.status !== 'active') {
              inFlight.delete(generationId);
              return reply.status(409).send({
                error: {
                  code: 'FIGMA_NOT_CONNECTED',
                  message: 'Figma not connected — connect your Figma account first',
                },
              });
            }
          } catch (err) {
            // Connection-check infra error → degrade: continue WITHOUT figma.
            request.log.warn({ err, generationId }, 'figma_connection_check_failed_continuing');
            figmaFileKey = undefined;
            figmaNodeId = undefined;
            figmaDegradedWarning = true;
          }
        }

        // Attachment resolution (optional). Same rationale as the figma
        // validation above: resolve + validate ownership BEFORE a warm
        // container is claimed and BEFORE any SSE byte is written, so a
        // foreign/unknown attachment_id fails fast as a clean JSON 4xx
        // instead of surfacing mid-stream.
        let resolvedAttachments: AttachmentRecord[] = [];
        if (request.body.attachment_ids && request.body.attachment_ids.length > 0) {
          try {
            resolvedAttachments = await fastify.attachmentService.resolveForGeneration(
              userId,
              request.body.attachment_ids,
            );
          } catch (err) {
            inFlight.delete(generationId);
            if (err instanceof AppError) {
              return reply.status(err.statusCode).send(err.toJSON());
            }
            throw err;
          }

          // Tie the images to the message the user sent them with, so the chat
          // still shows what was asked when they come back to the project.
          // References only — the URL is minted on demand (see migration 049).
          // Best-effort: an image missing from the transcript must never cost a
          // generation.
          try {
            await projectsRepo.attachMessageAttachments({
              generationId,
              attachments: resolvedAttachments.map((a) => ({
                id: a.id,
                content_type: a.contentType,
                bytes: a.bytes,
              })),
            });
          } catch (err) {
            request.log.warn(
              { err, projectId, generationId },
              'user_message_attachments_update_failed',
            );
          }
        }

        const onClientCloseGen = (): void => {
          // A close that fires AFTER the response has fully ended is the
          // OS-level teardown of a finished stream (Node re-fires 'close' once
          // reply.raw.end() drains) — bail before touching anything either way.
          if (reply.raw.writableEnded) return;
          // Phase 3 / T1 (disconnect ≠ cancel): a mid-run socket close (reload,
          // tab close, laptop sleep) must NOT abort the pipeline anymore — that
          // is what was killing perfectly healthy runs and still billing them.
          // The engine drive keeps running to completion regardless of socket
          // state: SSE writes above already no-op on a dead socket and keep
          // teeing to the Redis replay buffer, so a reconnect via
          // GET /generate/plan/events/:projectId replays + tails to `done`.
          // The ONLY remaining caller of abort.abort() / cancelGeneration() for
          // this generationId is the explicit POST
          // /generate/plan/:generationId/cancel endpoint below (same
          // `inFlight` map) — cancellation is now explicit-only.
          // `clientDisconnected` is kept purely for logging/metrics; it must
          // never gate billing or the termination outcome again.
          clientDisconnected = true;
        };
        request.raw.on('close', onClientCloseGen);

        // SSE HEADERS OPEN EARLY; THE INTRO FRAMES STILL WAIT FOR THE ENGINES.
        //
        // Headers used to stay unwritten until `onEnginesResolved` fired, to keep
        // a BLOCK answerable as a real 403 JSON. That gate has moved: the only
        // moderation BLOCK left is `evaluatePromptSafety`, which runs at the very
        // top of this handler and returns its 403 long before here, and the
        // pipeline's `result.blocked` is hard-wired false since the IC routing
        // collapse. Meanwhile `onEnginesResolved` fires INSIDE
        // runGenerationInWarmContainer, after prepareForGeneration — i.e. after
        // the warm-pool claim + hydrate, which is minutes on a cold pool. That
        // left the response with zero bytes on the socket for the whole claim,
        // and Cloudflare cuts an origin idle ~100s (see the matching fix on the
        // refine route in project.routes.ts, where it was reproduced).
        //
        // So `ensureSseOpen()` is called below as soon as every JSON-4xx path is
        // behind us: headers + keep-alive from t=0, while `project`/
        // `pipeline_start`/`routing` still wait for the real engine list so the
        // client's hand-off to /projects/:id is unchanged.
        let sseStarted = false;
        let sseIntroEmitted = false;
        // Called in the finally. Replaced (from the no-op default) when the SSE
        // headers are first written in ensureSseOpen — keeps a long silent
        // generation from being dropped by an intermediary idle timeout.
        let stopHeartbeat: () => void = () => {};
        // Reset the replay buffer for THIS generation (drop any prior turn's
        // events) before the first event is written.
        await replayBuffer.begin(projectId, generationId);
        // Accumulate the engine's wire events so the COMPLETED turn can be
        // persisted to project_messages.stream_events (the left-panel agent log).
        // The warm path previously passed collectedEvents:[] to onStreamEnd, so
        // the log vanished the instant generation finished and was blank on
        // reload/revisit — the DB row had nothing to render. The replay buffer is
        // Redis-only + TTL-bounded, so it is NOT a durable source. We reshape
        // these via mapToStreamEvents/buildAssembledContent below, exactly like
        // the legacy (non-warm) path does with streamResult.events.
        const collectedSseEvents: SseEvent[] = [];
        // Monotonic per-turn SSE `id:` counter (Phase 5 / T6). Local to this
        // request closure — only one worker ever produces a given turn's live
        // frames, so this needs no cross-worker coordination; replay filters
        // on the id embedded here, not the Redis Stream's own auto-id (see
        // generation-replay-buffer.util.ts). P2-9: seeded from the PREVIOUS
        // turn's last id (not 0) so a reconnecting EventSource's Last-Event-ID
        // cursor — which persists across turns, not just reconnects — never
        // aliases this turn's ids as "already seen"; committed back to Redis
        // in the finally below.
        let sseSeq = await replayBuffer.currentSeq(projectId);
        const writeSse = (event: string, data: unknown): void => {
          // Build the exact wire record once, write it live, and tee it to the
          // replay buffer so the project page can reconstruct the turn. Buffer
          // even after the client disconnects so the terminal `done` is captured.
          sseSeq += 1;
          const record = `id: ${sseSeq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
          if (!reply.raw.writableEnded) {
            reply.raw.write(record);
          }
          void replayBuffer.append(projectId, event, record);
        };

        // Forward an engine's RAW SSE event (Anton/Dax agent_start, tool_call,
        // agent_complete, verifier, file_write, …) straight to the browser so
        // the live agent feed populates — the warm-container path used to relay
        // these only as opaque `log` events the UI can't render, so the feed
        // looked empty. We skip the terminal lifecycle events the route emits
        // itself (below) with the authoritative result, to avoid duplicates.
        const FORWARD_SKIP_EVENTS = new Set([
          'pipeline_complete',
          'pipeline_cancelled',
          'pipeline_error',
          'pipeline_timeout',
          'done',
          'artifacts_ready',
        ]);
        const forwardEngineEvent = (eventName: string, data: string, engine?: Engine): void => {
          // ENGINE TAG. A one-shot `target: 'both'` run drives two engines
          // CONCURRENTLY into this one stream, so without a tag the two halves
          // interleave indistinguishably and the UI cannot attribute a row to the
          // web or the mobile build. `tagEventEngine` adds an ADDITIVE `engine`
          // field to the JSON payload (and leaves non-JSON / already-tagged
          // payloads byte-identical), so today's frontend can keep ignoring it.
          data = engine ? tagEventEngine(data, engine) : data;
          // Capture EVERY engine event (including the terminal lifecycle events
          // the browser-forward skips below) for DB persistence — mirrors the
          // legacy path's streamResult.events so the persisted log is identical.
          collectedSseEvents.push({ event: eventName, data });
          if (FORWARD_SKIP_EVENTS.has(eventName)) return;
          // Re-frame as SSE: one `data:` field per source line, matching how the
          // engine emits it on the wire (the legacy path proxied this verbatim).
          const body = data.length
            ? data.split('\n').map((l) => `data: ${l}`).join('\n')
            : 'data:';
          sseSeq += 1;
          const record = `id: ${sseSeq}\nevent: ${eventName}\n${body}\n\n`;
          if (!reply.raw.writableEnded) {
            reply.raw.write(record);
          }
          // Tee to the replay buffer so the project page's feed reconstructs.
          void replayBuffer.append(projectId, eventName, record);
        };
        /** Open SSE headers + heartbeat, idempotently. Split out of startSse so the
         *  questions gate can open the stream BEFORE engines are resolved (to emit
         *  astra_question) without also emitting the engine-specific intro frames
         *  below (those still wait for the real engines/reason). */
        const ensureSseOpen = (): void => {
          if (sseStarted) return;
          sseStarted = true;
          writeSseHeaders(reply);
          stopHeartbeat = startSseHeartbeat(reply);
        };
        const startSse = (engines: Engine[], reason: string): void => {
          ensureSseOpen();
          if (sseIntroEmitted) return;
          sseIntroEmitted = true;
          const engineLabel = enginesToIcLabel(engines);
          // Emit the server-assigned projectId so the client can wire the code
          // panel, the DAX mobile-preview QR, and the /projects/<id> hand-off.
          writeSse('project', { projectId, engine: engineLabel });
          // The home stream hook hands off to /projects/:id ONLY on
          // `pipeline_start` (reading payload.data.project_id) — the warm path
          // previously never emitted it, leaving the user pinned on "Working…".
          // Emit it here so the client navigates to the persistent workspace.
          writeSse('pipeline_start', { data: { project_id: projectId } });
          writeSse('routing', { engine: engineLabel, reason });
          if (figmaDegradedWarning) {
            writeSse('status', {
              phase: 'figma_warning',
              text: 'Could not verify the Figma connection — continuing without the design.',
            });
          }
        };

        // Put the 200 + the first byte on the socket NOW. Everything above this
        // line that can answer with a JSON 4xx has already run (safety gate,
        // admin-panel entitlement, balance pre-flight, attachment ownership), and
        // everything below — questions gate, brief expander, domain research, the
        // warm-pool claim + hydrate — is slow and silent. See the block comment
        // where `sseStarted` is declared.
        ensureSseOpen();

        // Astra clarifying questions — pre-build gate (CONTRACT.md). Runs after
        // the prompt is known and BEFORE the engine is claimed/driven. Fail-open:
        // any failure here resolves to an empty suffix and the original prompt is
        // used unchanged.
        let enginePrompt = request.body.prompt;
        // ONE emitter for every blocking question this request may ask. Built as
        // a named const (rather than inline) because the pipeline needs the very
        // same one: the media pipeline's image-choice question is asked from
        // INSIDE the generation, after the container is claimed, and it must land
        // on this request's live SSE stream and in this project's durable event
        // log exactly like the pre-build gate's questions do.
        const questionEmitter: QuestionEmitter = {
          emit: (wireEvent, durableEvent, payload) => {
            ensureSseOpen();
            // Capture for DB persistence too — mirrors forwardEngineEvent
            // below. Without this, project_messages.stream_events never
            // saw astra_question/astra_question_resolved, so a completed
            // turn's chat history silently dropped the question summary
            // that the live feed (fed from generation_events) rendered.
            collectedSseEvents.push({ event: wireEvent, data: JSON.stringify(payload) });
            sseSeq += 1;
            const record = `id: ${sseSeq}\nevent: ${wireEvent}\ndata: ${JSON.stringify(payload)}\n\n`;
            if (!reply.raw.writableEnded) reply.raw.write(record);
            void replayBuffer.append(projectId, durableEvent, record);
          },
        };
        // Read BEFORE the questions gate, not just before the pipeline: the gate
        // asks better questions when it knows the user picked the 3D build type
        // and whether they already switched the film on. See AmbiguityGateContext.
          // Motion level derived by the composer from the build type
          // (StreamBody.style). Web-only, applied by the pipeline: it picks the
          // `web-experience` scaffold + the motion prompt directives. Absent →
          // 'standard' → the generation is byte-for-byte unchanged.
          const explicitStyle =
            (request.body as { style?: 'standard' | 'animated' | '3d' | null }).style ?? null;
          // "3D" build-type sub-options. Only meaningful alongside style '3d',
          // so they are read through it — a stale `scroll_film: true` on a
          // non-3D body must not authorise a paid clip.
          const is3dRun = explicitStyle === '3d';
          const body3d = request.body as {
            interactive_3d?: boolean | null;
            scroll_film?: boolean | null;
          };
          // Absent ⇒ true: a bare 3D run builds interactive scenes. Genuinely
          // 3D-only — there is nothing to make interactive on an animated build.
          const interactive3dRequested = is3dRun && body3d.interactive_3d !== false;
          // Absent ⇒ false: a film is a spend, and spends are opted into.
          //
          // NOT gated on `is3dRun`, and that was a real defect: `scrollVideoEligible`
          // accepts BOTH 'animated' and '3d', so a user who picked the animated
          // build type and switched the film on had their switch silently thrown
          // away here — the toggle did nothing, no film was made, and nothing said
          // why. The stale-flag worry the 3D gate existed for is handled by
          // requiring a motion build at all: a 'standard' or absent style still
          // cannot authorise a clip, because eligibility rejects it downstream.
          const scrollFilmRequested =
            (explicitStyle === '3d' || explicitStyle === 'animated') &&
            body3d.scroll_film === true;

        // What the user said should happen to form submissions, when we asked.
        // Null ⇒ not asked (or no usable answer), and the pipeline infers from
        // the prompt exactly as it always did.
        let dataIntentMode: DataIntentMode | null = null;
        // SPEND MADE BEFORE THE ENGINE RUNS.
        //
        // The gate, the brief expander and the research pass are real paid model
        // calls, and until now each emitted a usage log line and nothing else — so
        // every per-generation cost the product reported excluded all of them, with
        // no indication that it did. Collect them here and write them to the same
        // ledger the engine's own calls go to, tagged by stage.
        const sideCalls = new SideCallRecorder({
          generationId,
          projectId,
          userId,
          isRefinement: false,
        });

        // The resolved clarifying answers, reused to steer the brief expansion.
        let questionsSuffix = '';
        // The expanded brief, persisted into the workspace so every later
        // refinement knows what this product is without re-deriving it.
        let expandedBrief: string | null = null;
        try {
          const gate = await runPreBuildQuestionGate(request.body.prompt, projectId, generationId, {
            redis: fastify.redis,
            log: request.log,
            openrouter: {
              apiKey: fastify.config.openrouter.apiKey,
              model: fastify.config.openrouter.questionsModel,
              timeoutMs: fastify.config.openrouter.questionsTimeoutMs,
              appUrl: fastify.config.github.frontendUrl,
              onUsage: (u) => sideCalls.record('questions_gate', u),
            },
            emitter: questionEmitter,
            isCancelled: () => abort.signal.aborted,
            context: {
              ...(explicitStyle ? { motionLevel: explicitStyle } : {}),
              filmAlreadyRequested: scrollFilmRequested,
            },
            dataIntent: {
              // Already decided if they said so in the prompt or turned the
              // admin panel on — asking again would be asking them to repeat
              // themselves.
              alreadyDeclared: adminPanelRequested || promptNeedsDatabase(request.body.prompt),
            },
          });
          if (gate.promptSuffix) enginePrompt = request.body.prompt + gate.promptSuffix;
          dataIntentMode = gate.dataIntentMode ?? null;
          questionsSuffix = gate.promptSuffix;
        } catch (err) {
          request.log.warn({ err, projectId, generationId }, 'astra_questions_pre_build_gate_failed_open');
        }

        // A thin request ("make me a 3D website") leaves the model inventing the
        // subject, the audience and the content while it is also writing code,
        // and what comes back is generic. Expand it ONCE, up front, into prose
        // the build can be held to — strictly elaborating what was asked for,
        // never adding features. Runs after the questions gate so the user's
        // answers are already decided and the expansion is built around them.
        // Free no-op on a detailed prompt; fail-open on everything else.
        try {
          const expansion = await expandBrief(
            request.body.prompt,
            {
              apiKey: fastify.config.openrouter.apiKey,
              model: fastify.config.openrouter.questionsModel,
              timeoutMs: fastify.config.openrouter.questionsTimeoutMs,
              appUrl: fastify.config.github.frontendUrl,
              onUsage: (u) => sideCalls.record('brief_expander', u),
            },
            request.log,
            {
              ...(explicitStyle ? { motionLevel: explicitStyle } : {}),
              ...(questionsSuffix ? { answersSuffix: questionsSuffix } : {}),
            },
          );
          if (expansion.brief) {
            expandedBrief = expansion.brief;
            enginePrompt += renderExpandedBrief(expansion.brief);
            request.log.info(
              { projectId, generationId, words: expansion.thinness.words, signals: expansion.thinness.signals },
              'astra_brief_expanded',
            );
          }
        } catch (err) {
          request.log.warn({ err, projectId, generationId }, 'astra_brief_expander_threw_failing_open');
        }

        // GROUND THE BUILD IN THE REAL DOMAIN.
        //
        // The expansion above makes a thin brief specific, but it invents that
        // specificity out of the model's own priors — which is exactly why the
        // copy on a generated site reads like it could belong to any company in
        // the sector. This adds the other half: what a credible site in THIS
        // domain actually says, in the terms practitioners actually use.
        //
        // Same discipline as the expander and for the same reason: it grounds,
        // it never scope-creeps. Off by default (ASTRA_RESEARCH_ENABLED), free
        // when the brief is already specific, and fail-open everywhere — a
        // research pass must never be the reason a build does not start.
        try {
          const research = await researchDomain(
            request.body.prompt,
            {
              apiKey: fastify.config.openrouter.apiKey,
              model: fastify.config.astra.researchModel,
              timeoutMs: fastify.config.openrouter.questionsTimeoutMs,
              appUrl: fastify.config.github.frontendUrl,
              enabled: fastify.config.astra.researchEnabled,
              onUsage: (u) => sideCalls.record('domain_research', u),
            },
            request.log,
            {
              ...(explicitStyle ? { motionLevel: explicitStyle } : {}),
              ...(questionsSuffix ? { answersSuffix: questionsSuffix } : {}),
            },
          );
          if (research.research) {
            enginePrompt += renderDomainResearch(research.research);
            request.log.info({ projectId, generationId }, 'astra_domain_research_applied');
          }
        } catch (err) {
          request.log.warn({ err, projectId, generationId }, 'astra_domain_research_threw_failing_open');
        }

        let resolvedEngines: Engine[] = [];
        // Termination bookkeeping for the warm path's onStreamEnd call (in the
        // finally below): defaults to failure; the success/cancel branches override.
        // (artifact_url is owned by the pipeline finaliser on initial generation,
        // so it is intentionally not passed to onStreamEnd here — matching the
        // legacy initial-gen path.)
        let warmTerminationReason: TerminationReason = 'failed_pipeline';
        // Sign-in credentials for the post-generation summary message, when the
        // pipeline generated any (app-credentials.ts). Captured here — rather
        // than read directly in the `finally` below — because `result` is
        // scoped to this `try` block and the message is written after
        // onStreamEnd's own insert, in `finally`, so it reads as the last word
        // in the turn.
        let postGenAppCredentials: PostGenerationAppCredentials | undefined;
        // DELIVERY GROUNDING (night3/admin-db-precedence, 2026-08-05) — same
        // capture-in-try/read-in-finally reason as `postGenAppCredentials` above.
        // Both null until the try block below sets them from `result`; the
        // `finally` block's summary-message branch treats a null exactly like
        // "the signal never applied to this run" (never as a negative finding).
        let adminDbProvisioned: boolean | null = null;
        let cleanBuildVerified: boolean | null = null;
        // Wall clock for the terminal-event safety net in `finally`. The
        // pipeline keeps its own `runStartedAt`, but on the throw path it never
        // gets to use it — this one is reachable from every exit.
        const warmRunStartedAt = Date.now();
        try {
          // Explicit build target from the composer's website/mobile selector
          // (StreamBody.target) is the Astra platform override — 'web' or
          // 'mobile'. Absent → the pipeline falls back to the project's
          // persisted platform (resume flow), else defaults to 'web'. IC
          // classify/routing is gone (Astra migration, D3: a project targets
          // exactly one platform) — the only moderation gate now is the
          // pre-claim safety gate above (evaluatePromptSafety), which already
          // ran before any container was touched.
          // 'both' is an ENGINE SET, not a platform (AstraPlatform is
          // 'web' | 'mobile'), so it is threaded as `engines` and the platform
          // override is left unset — the pipeline derives each engine's platform
          // itself (anton⇒web, dax⇒mobile).
          const explicitTarget =
            (request.body as { target?: 'web' | 'mobile' | 'both' | null }).target ?? null;
          const explicitEngines: Engine[] | null =
            explicitTarget === 'both' ? ['anton', 'dax'] : null;
          const explicitPlatform: 'web' | 'mobile' | null =
            explicitTarget === 'web' || explicitTarget === 'mobile' ? explicitTarget : null;
          if (explicitTarget || explicitStyle) {
            request.log.info(
              {
                projectId,
                generationId,
                target: explicitTarget,
                style: explicitStyle,
                ...(is3dRun
                  ? {
                      interactive3d: interactive3dRequested,
                      scrollFilm: scrollFilmRequested,
                    }
                  : {}),
              },
              'explicit_target_routing',
            );
          }

          // Claim -> readiness -> HTTP-drive Astra (opencode) -> finalize.
          // The operator's own address becomes ADMIN_EMAIL for any sign-in the
          // generated app ships (sandbox/app-credentials.ts). Looked up here
          // because the pipeline has only a userId: without it every generated
          // app fell back to the neutral admin@yourapp.local, which is one more
          // thing the user has to be told rather than one they already know.
          // Best-effort — a failed lookup just restores that fallback.
          // try/catch around the await, NOT a .catch() on the promise: a `db`
          // without a `query` method (older wiring, and several test fixtures)
          // throws SYNCHRONOUSLY on the call itself, before there is a promise
          // to attach a handler to — which would take down the whole generation
          // over an optional nicety.
          let operatorEmail: string | undefined;
          try {
            const rows = await fastify.db.query<{ email: string }>(
              'SELECT email FROM users WHERE id = $1',
              [userId],
            );
            operatorEmail = rows?.rows?.[0]?.email ?? undefined;
          } catch (err) {
            request.log.warn({ err, userId }, 'operator_email_lookup_failed');
          }

          const result = await fastify.sandboxPipeline.runGenerationInWarmContainer({
            projectId,
            userId,
            ...(operatorEmail ? { userEmail: operatorEmail } : {}),
            generationId,
            // Enriched with the "USER PREFERENCES" block when the pre-build
            // questions gate resolved a set above; identical to the original
            // prompt otherwise. The ORIGINAL prompt (request.body.prompt) is what
            // was persisted to chat history, deliberately.
            prompt: enginePrompt,
            llmEnv: generationEnv(),
            figmaFileKey,
            figmaNodeId,
            attachments: resolvedAttachments,
            ...(explicitPlatform ? { platform: explicitPlatform } : {}),
            ...(explicitEngines ? { engines: explicitEngines } : {}),
            ...(explicitStyle ? { motionLevel: explicitStyle } : {}),
            // Sent as a pair on a 3D run so the pipeline can tell "the user
            // turned the film off" from "this isn't a 3D run at all".
            ...(is3dRun
              ? {
                  interactive3d: interactive3dRequested,
                  scrollFilmRequested,
                }
              : {}),
            ...(adminPanelRequested ? { adminPanel: true } : {}),
            // The answer to "what should happen to form submissions". It has to
            // reach the SCAFFOLD decision, not just the prompt text — telling
            // the model to store submissions while handing it a template with
            // no database in it is the same bug in a new place.
            ...(dataIntentMode ? { dataIntent: dataIntentMode } : {}),
            // Written into the workspace so every later refinement can read what
            // this product is, instead of re-deriving it from the code.
            ...(expandedBrief ? { expandedBrief } : {}),
            // Lets the pipeline ask the image-choice question for a scroll-video
            // hero on THIS stream. Absent ⇒ the pipeline auto-picks; never fails.
            questionEmitter,
            // …and lets it tell us when a clip was actually bought, so the fal
            // spend lands on the user's wallet instead of ours. Fires at most
            // once per generation (the pipeline caps clips at 1) and only after
            // fal succeeded — see deductForMediaClipInBackground.
            onMediaClipGenerated: () =>
              deductForMediaClipInBackground({ request, projectId, generationId }),
            // Engines decided → open the SSE stream + emit project/routing.
            onEnginesResolved: (engines, reason) => {
              resolvedEngines = engines;
              startSse(engines, reason);
            },
            onChunk: (engine, text) => writeSse('log', { engine, text }),
            // Forward the engine's REAL structured events so the live agent feed
            // (agent rows, tool/file chips, verifier pills) renders — not just
            // the opaque `log` channel the UI ignores.
            onEvent: (engine, eventName, data) => forwardEngineEvent(eventName, data, engine),
            // Client disconnect → abort → stop the in-container engine HTTP call.
            abortSignal: abort.signal,
          });

          if (result.blocked) {
            inFlight.delete(generationId);
            request.raw.off('close', onClientCloseGen);
            if (sseStarted) {
              // The stream is open by the time the pipeline returns (it is opened
              // before the claim now), so a clean 403 JSON is not possible here —
              // emit the block as a terminal SSE event. The reachable BLOCK is the
              // pre-claim `evaluatePromptSafety` 403 at the top of this handler;
              // `result.blocked` is hard-wired false since the IC routing collapse.
              writeSse('pipeline_error', {
                error: 'blocked_by_ic',
                reason: result.blockReason ?? 'blocked',
              });
              stopHeartbeat();
              if (!reply.raw.writableEnded) reply.raw.end();
              return reply;
            }
            // Safety BLOCK — nothing ran and no SSE was written, so answer 403.
            return reply.status(403).send({
              error: {
                code: 'BLOCKED_BY_IC',
                message: 'This prompt was blocked by the safety classifier.',
                details: { reason: result.blockReason },
              },
            });
          }

          if (result.timedOut) {
            // The INTERNAL total-duration timeout (engine-http.client's
            // timeoutCtl) killed a wedged engine — NOT a user cancel. Must be
            // checked BEFORE result.cancelled: a stuck-then-killed run is
            // never billed and marks the project 'failed', not 'ready'.
            writeSse('pipeline_error', {
              error: 'generation_timeout',
              reason: 'Generation exceeded the engine time limit',
            });
            warmTerminationReason = 'timed_out';
            await projectsRepo
              .updateOnTermination(projectId, { status: 'failed', termination_reason: 'timed_out' })
              .catch((e: unknown) => {
                request.log.error({ err: e, projectId, generationId }, 'warm_project_status_update_failed');
              });
          } else if (result.cancelled) {
            // Deliberate client cancellation — not a failure. Container state is
            // already flipped to 'cancelled' in onClientCloseGen.
            writeSse('pipeline_cancelled', { engines: resolvedEngines });
            await projectsRepo
              .updateOnTermination(projectId, { status: 'ready', termination_reason: 'aborted_by_user' })
              .catch((e: unknown) => {
                request.log.error({ err: e, projectId, generationId }, 'warm_project_status_update_failed');
              });
          } else {
            // Decide the termination reason from the ACTUAL outcome up front —
            // BEFORE the SSE writes below — so a write that throws on a
            // half-closed socket can't leave a good run at the 'failed_pipeline'
            // default. A WEB run that finished but whose preview never became
            // healthy (an unhealable build error the import/Tailwind heals
            // couldn't fix) is 'completed_no_preview' → ready_with_warnings + NOT
            // billed (the user refines/regenerates for free). A Dax-only mobile
            // run has no web preview by design (webExpected=false) → 'completed'.
            const webExpected = resolvedEngines.includes('anton');
            warmTerminationReason = !result.ok
              ? 'failed_pipeline'
              : webExpected && !result.previewUrl
                ? 'completed_no_preview'
                : 'completed';
            if (result.previewUrl) writeSse('preview', { url: result.previewUrl });
            writeSse('pipeline_complete', {
              ok: result.ok,
              engines: resolvedEngines,
              zipKey: result.zipKey,
              previewUrl: result.previewUrl,
              // DUAL web+mobile only — the second preview host
              // (`mobile-<projectId>`), so the client can render its Mobile tab
              // straight off the completion event instead of waiting for the next
              // status poll. null/absent for every single-engine project, which is
              // exactly how the client detects "no mobile tab".
              mobilePreviewUrl: result.mobilePreviewUrl,
            });
            // The warm-container hot path does NOT route through onStreamEnd (that
            // wires the direct-Anton path), so the project would otherwise stay
            // 'generating' forever. Flip its terminal status here; billing stays on
            // deductInBackground in the finally below. Persist artifact_url from the
            // uploaded zip so the download/Code-tab (which read projects.artifact_url)
            // work — the warm path sets zipKey on container state + the SSE, but
            // that row column was never written, so downloads 404'd.
            // Written from `warmTerminationReason`, the same value the billing
            // decision and onStreamEnd already use — not re-derived from
            // `result.ok`. Re-deriving it made this row disagree with both: a
            // 'completed_no_preview' run (ok true, no preview, deliberately NOT
            // billed) was recorded here as status 'ready' / reason 'completed',
            // and only corrected if the onStreamEnd call below happened to
            // succeed — and that call's failure path is a caught log line. The
            // row that says a generation finished cleanly must be the same
            // judgement as the one that decides whether to charge for it.
            await projectsRepo
              .updateOnTermination(projectId, {
                status:
                  warmTerminationReason === 'completed'
                    ? 'ready'
                    : warmTerminationReason === 'completed_no_preview'
                      ? 'ready_with_warnings'
                      : 'failed',
                termination_reason: warmTerminationReason,
                ...(result.ok && result.zipKey ? { artifact_url: result.zipKey } : {}),
              })
              .catch((e: unknown) => {
                request.log.error({ err: e, projectId, generationId }, 'warm_project_status_update_failed');
              });
            // Capture credentials (null when the run has no web half or the
            // .env.local write failed — see pipeline.service.ts) for the
            // post-generation summary message assembled in `finally` below.
            if (warmTerminationReason === 'completed') {
              postGenAppCredentials = result.appCredentials ?? undefined;
              // DELIVERY GROUNDING — see the `let` declarations above.
              adminDbProvisioned = result.adminDbProvisioned;
              cleanBuildVerified = result.cleanBuildVerified;
            }
          }
        } catch (err) {
          // Surface the REAL reason to the client (e.g. warm-pool exhausted,
          // in-container services not ready, engine HTTP failure). `error` keeps
          // the stable machine code for back-compat; `reason` is the human cause.
          const reason = err instanceof Error ? err.message : String(err);
          request.log.error({ err, generationId }, 'warm_generation_failed');
          // If classify/readiness threw before the stream opened, the headers
          // aren't written yet — open them now so the client gets the error.
          startSse(resolvedEngines.length ? resolvedEngines : ['anton'], 'error');
          writeSse('pipeline_error', { error: 'warm_generation_failed', reason });
          await projectsRepo
            .updateOnTermination(projectId, { status: 'failed', termination_reason: 'failed_pipeline' })
            .catch((e: unknown) => {
              request.log.error({ err: e, projectId, generationId }, 'warm_project_status_update_failed');
            });
        } finally {
          // Detach FIRST — before any of the awaits below (deduct, the
          // done-write, onStreamEnd) and before reply.raw.end() a few lines
          // down. Once the pipeline drive has returned, a socket close must
          // never be reinterpreted as a cancel: leaving the listener attached
          // across this finally meant reply.raw.end() below re-fired 'close'
          // straight into onClientCloseGen, and any close during the awaits
          // (drive already done, response not yet finished) triggered a bogus
          // cancel on a healthy run.
          request.raw.off('close', onClientCloseGen);
          stopHeartbeat();
          // EXACTLY ONE generation_terminal, on EVERY exit — including the ones
          // the pipeline's own straight-line emit sites can't see.
          //
          // Those sites all sit after the engine promises settle, so anything
          // that throws first (a gate, hydrate, staging, or an abort that
          // surfaces as a rejection rather than as `killed: true`) unwinds past
          // all of them: the catch above records `failed_pipeline` and the run
          // ends with NO terminal record and an undrained side-call recorder.
          // Web run-4 (eee44259) ended that way. A no-op when the pipeline
          // already emitted; otherwise it flushes the ledger and emits with the
          // real totals, read now — after the engine actually stopped, not when
          // the project status flipped.
          await fastify.sandboxPipeline.ensureGenerationTerminal({
            projectId,
            generationId,
            userId: request.userId ?? null,
            reason: terminalReasonForTermination(warmTerminationReason),
            startedAt: warmRunStartedAt,
          });
          // P2-9: persist this turn's last id so the NEXT turn's counter
          // (seeded via replayBuffer.currentSeq above) continues from here
          // instead of restarting at 0.
          await replayBuffer.commitSeq(projectId, sseSeq);
          if (clientDisconnected) {
            // Logging/metrics only (T1) — the disconnect did not affect the
            // outcome above; warmTerminationReason already reflects how the
            // run actually ended.
            request.log.info(
              { generationId, projectId, warmTerminationReason },
              'warm_generation_client_disconnected_mid_run',
            );
          }
          // WHAT THIS RUN ACTUALLY COST, measured from its own stream.
          //
          // The warm path has always deducted the pre-flight ESTIMATE and passed
          // a null main cost, on the stated grounds that "the container path
          // doesn't emit Anton-style cost.update events". It does emit cost
          // frames — under the name `cost_update` with the cost at `data.cost` —
          // and the run-total frame among them is authoritative (it is read back
          // from `llm_call_events`). Nothing was reading them.
          //
          // Recorded and logged unconditionally; whether it CHARGES is the
          // CREDITS_METERED decision, not this line's. With the flag off,
          // `billableMainCostCents` returns null and the charge is byte-identical
          // to before.
          const observedMainCents = pickMainCostCents(collectedSseEvents);
          if (observedMainCents !== null) {
            await costBuffer.recordMain(generationId, observedMainCents).catch((err: unknown) => {
              request.log.warn({ err, generationId }, 'cost_buffer_main_record_failed');
            });
            request.log.info(
              {
                generationId,
                projectId,
                main_cost_cents: observedMainCents,
                fallback_cost_cents: fastify.config.billing.pricing.antonFallbackCostCents,
                credits_metered: creditsMetered,
              },
              'cost_metered_observed',
            );
          }
          // Best-effort billing: deduct the pre-flight estimate. Skipped on a
          // BLOCK (returned above — the user got nothing), on
          // 'completed_no_preview' — the web preview never came up, so the result
          // is unusable; don't charge, the user refines/regenerates for free —
          // on 'timed_out' — a stuck-then-killed run must not bill — and on
          // 'failed_pipeline' — an engine non-zero exit OR an infra error (warm-pool
          // exhausted, in-container services not ready, hydrate/Neon failure, or any
          // throw caught above) left the user with only an error message, so it must
          // not bill either (matches onStreamEnd's our-side-failure policy). A
          // user Stop ('aborted_by_user') still bills, per the Stop-button policy.
          if (
            warmTerminationReason !== 'completed_no_preview' &&
            warmTerminationReason !== 'timed_out' &&
            warmTerminationReason !== 'failed_pipeline'
          ) {
            deductInBackground({
              request,
              actionType: 'full_web_app',
              projectId,
              appId: null,
              generationId,
              mainCostCents: billableMainCostCents(observedMainCents),
              summaryCostCents: null,
              classifierCostCents: preflight.check.classifier_cost_cents || null,
              estimateCents: preflight.check.estimated_cost_cents,
              estimateSource: preflight.check.estimate_source,
            });
          }
          if (sseStarted) {
            writeSse('done', {});
            if (!reply.raw.writableEnded) reply.raw.end();
          }
          // Flip projects.status (generating → ready/failed) + best-effort title.
          // The warm path previously never did this, so a finished generation
          // stayed 'generating' until the 30-min janitor forced it to 'failed' —
          // even on success. skipBilling:true: we already deducted the pre-flight
          // estimate via deductInBackground above, so onStreamEnd must not re-bill.
          try {
            await onStreamEnd.handle(
              {
                generationId,
                projectId,
                userId,
                isRefinement: false,
                assembledContent: buildAssembledContent(collectedSseEvents),
                collectedEvents: mapToStreamEvents(collectedSseEvents),
                skipBilling: true,
              },
              warmTerminationReason,
            );
          } catch (err) {
            request.log.error({ err, generationId }, 'warm_on_stream_end_failed');
          }
          // Post-generation summary — ONE extra assistant turn: a short warm
          // NOT MIRRORED ONTO /plan/resume, and that is correct rather than an
          // oversight. That route resumes an interrupted run and its body
          // carries no prompt at all, so there is nothing to summarise; it also
          // never provisions credentials, because it never runs a fresh build.
          // Adding a "here's what I built" message there would congratulate the
          // user for work this request did not do.
          //
          // "here's what I built" line, plus (only when the pipeline handed
          // back credentials) the sign-in block. Deliberately AFTER
          // onStreamEnd's own insert above, so it reads as the last word in
          // the turn. Gated on `warmTerminationReason === 'completed'` — never
          // completed_no_preview / cancelled / failed / timed_out — but that
          // reason is derived from ENGINE EXIT CODES alone (see
          // `pipeline.service.ts`'s `runOk`/`warmRunOutcome`), which is NOT the
          // same thing as a verified clean build: `clean_build_gate` can exhaust
          // its repair budget (`clean_build_gate_unresolved`) or an admin-panel
          // build's database can fail to provision while every engine still
          // exits 0. `deliveryFacts` below is what actually keeps this branch
          // honest in those cases — see `DeliveryGroundingFacts`'s doc comment.
          if (warmTerminationReason === 'completed') {
            try {
              // DELIVERY GROUNDING (night3/admin-db-precedence, 2026-08-05) — the
              // facts this generation actually reports, not just what it was
              // asked for. See `DeliveryGroundingFacts`'s doc comment. Passed to
              // BOTH the LLM call (so its own text is honestly worded) and the
              // hard-gated message template (so it is not the only thing
              // standing between a degraded run and a "your app is ready!"
              // message).
              const deliveryFacts: DeliveryGroundingFacts = {
                adminPanelRequested,
                adminDbProvisioned,
                cleanBuildVerified,
              };
              const summaryText = await generateBuildSummaryText(
                request.body.prompt,
                {
                  apiKey: fastify.config.openrouter.apiKey,
                  model: fastify.config.openrouter.model,
                  timeoutMs: fastify.config.openrouter.timeoutMs,
                  appUrl: fastify.config.github.frontendUrl,
                  log: request.log,
                  onUsage: (u) => sideCalls.record('post_gen_summary', u),
                },
                deliveryFacts,
              );
              await projectsRepo.insertMessage({
                projectId,
                role: 'assistant',
                content: buildPostGenerationMessage(summaryText, postGenAppCredentials, deliveryFacts),
                streamEvents: [],
                generationId,
              });
            } catch (err) {
              // Never let this fail a generation the user already has — and
              // never log `err` alongside the message content, which may
              // carry the app's password.
              request.log.error(
                { err, projectId, generationId },
                'post_generation_summary_message_failed',
              );
            }
          }

          // Persist every paid call this request made outside the engine turn —
          // the questions gate, the brief expander, the research pass, and the
          // post-generation summary above.
          //
          // Flushed HERE, last, rather than earlier in this `finally`: the
          // summary is itself a model call, and draining before it ran would
          // have left the newest paid call in the request invisible to the very
          // cost breakdown this session added. Best-effort — the generation is
          // over either way, and a ledger write must never be what fails a run
          // whose output the user already has.
          const sideRows = sideCalls.drain();
          if (sideRows.length > 0) {
            await new LlmUsageRepository(fastify.db)
              .insertCallEvents(sideRows)
              .catch((err: unknown) =>
                request.log.warn({ err, projectId, generationId }, 'side_call_ledger_write_failed'),
              );
          }
          inFlight.delete(generationId);
          fastify.sandboxPipeline.releaseInFlightGeneration(generationId);
        }
        return;
      }
    },
  );

  // --- GET /generate/plan/events/:projectId (replay buffered SSE events after disconnect) ---
  fastify.get<{ Params: { projectId: string } }>(
    '/plan/events/:projectId',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => {
      const { projectId } = request.params;

      // OWNERSHIP GATE — this route previously ran on `authenticate` alone.
      //
      // `projectId` comes straight from the URL and every downstream read
      // (replayBuffer.exists / eventStore.recordsForReplay / replayBuffer.replay)
      // filters on project_id ONLY, so any authenticated user could stream any
      // other user's generation transcript — prompt, file paths, agent
      // reasoning, cost events — from the durable store, permanently.
      //
      // Worse, the live-buffer branch below MINTS a preview token scoped to
      // (projectId, request.userId) and Set-Cookies it. `verifyPreviewToken`
      // returns the embedded userId but no caller compares it, so that cookie
      // is a working credential for the victim's project: it unlocks
      // /sandbox/files/:projectId/{tree,content,archive} and
      // /sandbox/preview/:projectId, which returns a presigned URL to the full
      // source zip. Project UUIDs are the preview subdomain label, so a shared
      // preview link is enough to target someone.
      //
      // 404 (not 403) matches every other ownership gate here, so a non-owner
      // cannot use this route to probe whether a project id exists.
      const ownedProject = await projectsRepo.findByIdForUser(projectId, request.userId!);
      if (!ownedProject) {
        return reply.status(404).send({ detail: 'No buffered events found for this project' });
      }

      // Phase 5 / T6: honor Last-Event-ID so a reconnect only gets events it
      // hasn't already seen. No header → 0 → full replay (back-compat). Each
      // buffered record already carries its own `id:` line (stamped live), so
      // this is written verbatim — no re-prefixing. Parsed up here because the
      // durable fallback below needs the same cursor.
      const lastEventIdRaw = request.headers['last-event-id'] ?? '0';
      const parsedLastEventId = Number(
        Array.isArray(lastEventIdRaw) ? lastEventIdRaw[0] : lastEventIdRaw,
      );
      const lastEventId =
        Number.isFinite(parsedLastEventId) && parsedLastEventId > 0
          ? Math.floor(parsedLastEventId)
          : 0;

      // Serve the warm-path replay buffer (Redis Stream). The legacy ANTON_URL
      // proxy is DEAD on the warm-container path (engines run per-container, not
      // at a static URL), so this Redis-backed buffer is the project page's only
      // source for the live agent feed + the preview/code-refresh signals.
      if (!(await replayBuffer.exists(projectId))) {
        // Redis buffer gone (TTL lapsed, or a later turn's begin() wiped it).
        // Fall back to the durable log so a reload still renders the run's
        // timeline instead of an empty feed. This path is finite by definition —
        // there is nothing live to tail — so emit the backlog and terminate.
        let persisted: string[] = [];
        try {
          persisted = await eventStore.recordsForReplay(projectId, lastEventId);
        } catch (err) {
          request.log.warn({ err, projectId }, 'generation_events_replay_fallback_failed');
        }

        if (persisted.length === 0) {
          return reply.status(404).send({ detail: 'No buffered events found for this project' });
        }

        writeSseHeaders(reply);
        for (const record of persisted) {
          if (reply.raw.writableEnded) break;
          reply.raw.write(record);
        }
        // The client waits for the terminal `done` before it stops reconnecting.
        // A capped/interrupted run may have no persisted `done`, so synthesize
        // one rather than leave the client retrying a stream that cannot grow.
        if (!reply.raw.writableEnded) {
          if (!persisted.some((r) => /^event: done$/m.test(r))) {
            reply.raw.write('event: done\ndata: {"source":"persisted"}\n\n');
          }
          reply.raw.end();
        }
        return;
      }

      // Re-issue the preview cookie so the iframe stays accessible after a
      // disconnect+reconnect even when the original cookie has expired.
      const replayTtlSeconds = fastify.config.docker.containerTtlMinutes * 60;
      const replayTokenExpiresAt = Date.now() + replayTtlSeconds * 1000;
      const replayPreviewToken = signPreviewToken(
        projectId,
        request.userId!,
        replayTokenExpiresAt,
        fastify.config.docker.previewTokenSecret,
      );
      void reply.header(
        'Set-Cookie',
        `${previewCookieName(projectId)}=${replayPreviewToken}; Domain=.microdolphin.com; Path=/; Max-Age=${replayTtlSeconds}; HttpOnly; Secure; SameSite=None`,
      );

      writeSseHeaders(reply);
      // The tail below blocks on XREAD and writes NOTHING while the engine is
      // quiet, so an intermediary idle timeout (Cloudflare, nginx
      // proxy_read_timeout) severed this connection within a couple of minutes
      // of attaching — the client then reconnected in a loop for the rest of
      // the run. Keep the replay connection non-idle like the live path.
      const stopReplayHeartbeat = startSseHeartbeat(reply);

      // Abort the blocking XREAD tail the moment the client disconnects.
      const replayAbort = new AbortController();
      request.raw.on('close', () => replayAbort.abort());

      // Reconstruct from the cursor (the client reducer also resets+replays as
      // defense-in-depth) then tail until the turn's terminal `done`.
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
    },
  );

  // --- GET /generate/plan/history/:projectId (durable event history) ---
  //
  // The persisted counterpart to /plan/events/:projectId: a plain JSON read of
  // generation_events, so the project page can render a run's timeline on a cold
  // load with no live stream and no Redis buffer. Defaults to the most recent
  // run; `?generationId=` selects an older one, and the `generations` summary
  // lets the client enumerate every run it can ask for.
  //
  // Auth is the /projects/:id guard (ownership), not just authenticate — this
  // returns the full engine transcript, which is strictly more than the replay
  // endpoint's live window.
  fastify.get<{
    Params: { projectId: string };
    Querystring: { generationId?: string; limit?: string };
  }>(
    '/plan/history/:projectId',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const { projectId } = request.params;

      const project = await projectsRepo.findByIdForUser(projectId, request.userId!);
      if (!project) {
        return reply.status(404).send({ detail: 'Project not found' });
      }

      const limit = request.query.limit ? Number(request.query.limit) : undefined;
      const [history, generations] = await Promise.all([
        eventStore.history(projectId, {
          generationId: request.query.generationId,
          limit: Number.isFinite(limit) ? limit : undefined,
        }),
        eventStore.generations(projectId),
      ]);

      return reply.send({
        projectId,
        generationId: history.generationId,
        truncated: history.truncated,
        generations: generations.map((g) => ({
          generationId: g.generationId,
          eventCount: g.eventCount,
          startedAt: g.startedAt.toISOString(),
          endedAt: g.endedAt.toISOString(),
        })),
        events: history.events.map((e) => ({
          seq: e.seq,
          generationId: e.generation_id,
          event: e.event_name,
          payload: e.payload,
          createdAt: e.created_at.toISOString(),
        })),
      });
    },
  );

  // --- POST /generate/plan/resume ---
  fastify.post<{ Body: ResumeBody }>(
    '/plan/resume',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: GenerationContract.resume.body,
      },
    },
    async (request: FastifyRequest<{ Body: ResumeBody }>, reply: FastifyReply) => {
      // Pre-flight: resume bodies have no prompt, so we run historical-only.
      const preflight = await preFlightBalanceCheck(request, request.body.project_id);
      if (!preflight.allowed) {
        return reply.status(preflight.status).send(preflight.body);
      }

      const generationId = (request.body as { generation_id?: string }).generation_id ?? randomUUID();

      const abort = new AbortController();
      inFlight.set(generationId, abort);

      // Phase 3 / T1 (disconnect != cancel), P1-8: this route still had the
      // OLD onClientClose -> abort()+cancel handler after the legacy
      // /plan/stream route (above) moved to the disconnect-safe pattern — a
      // mid-run socket close (reload, tab close, laptop sleep) killed a
      // perfectly healthy, already-paid-for resumed run. streamWithSummary
      // keeps writing to reply.raw regardless of socket state (a no-op on a
      // dead socket), so the resumed stream runs to completion either way.
      // The explicit POST /generate/plan/:generationId/cancel endpoint
      // remains the only caller of abort.abort() for this generationId (via
      // the shared `inFlight` map).
      let clientDisconnected = false;
      const onClientClose = (): void => {
        // A close firing AFTER the response has fully ended is the OS-level
        // teardown of a finished stream, not a user disconnect.
        if (reply.raw.writableEnded) return;
        clientDisconnected = true;
      };
      request.raw.on('close', onClientClose);

      let antonResponse: Response;
      try {
        antonResponse = await fetch(`${antonUrl}/api/v1/plan/resume`, {
          method: 'POST',
          headers: antonHeaders(request.userId!),
          body: JSON.stringify({ ...request.body, generation_id: generationId }),
          signal: abort.signal,
        });
      } catch (err) {
        inFlight.delete(generationId);
        request.raw.off('close', onClientClose);
        if ((err as Error).name === 'AbortError') return;
        return reply.status(502).send({ detail: 'Anton resume stream unavailable' });
      }

      if (!antonResponse.ok || !antonResponse.body) {
        inFlight.delete(generationId);
        request.raw.off('close', onClientClose);
        return reply.status(502).send({ detail: 'Anton resume stream unavailable' });
      }

      try {
        const streamResult = await streamWithSummary({
          upstream: antonResponse,
          reply,
          userPrompt: null,
          log: request.log,
          logContext: { projectId: request.body.project_id, generationId, route: 'plan_resume' },
        });

        if (streamResult.shouldDeduct) {
          // STREAM-3: `shouldDeduct` only reflects transport-level
          // abort/proxy-error — it never consulted the pipeline's own
          // outcome, so a resume whose stream closed cleanly but whose LAST
          // terminal event was Anton's own pipeline_error / pipeline_timeout
          // still billed. Parity with /plan/stream's onStreamEnd policy: user
          // aborts/disconnects still bill (shouldDeduct already covers that);
          // an Anton-side failure or an internal timeout must not. A
          // terminal-LESS clean close (classified === null) must not bill
          // either — /plan/resume shares /plan/stream's SSE generator, so a
          // healthy resumed run always ends in pipeline_complete; no terminal
          // means either the pipeline died silently (the exact silent-death
          // class /plan/stream now maps to failed_anton) or the run had
          // already finished before this reconnect — and the ORIGINAL stream
          // billed that one.
          const classified = classifyEngineTerminal(streamResult.events);
          if (classified !== null && classified !== 'failed_anton' && classified !== 'timed_out') {
            deductInBackground({
              request,
              actionType: 'full_web_app',
              projectId: request.body.project_id,
              appId: null,
              generationId,
              mainCostCents: streamResult.mainCostCents,
              summaryCostCents: streamResult.summaryCostCents,
              classifierCostCents:
                preflight.check.classifier_cost_cents > 0 ? preflight.check.classifier_cost_cents : null,
              estimateCents: preflight.check.estimated_cost_cents,
              estimateSource: preflight.check.estimate_source,
            });
          }
        }
      } finally {
        inFlight.delete(generationId);
        request.raw.off('close', onClientClose);
        if (clientDisconnected) {
          // Logging/metrics only — must never gate billing or the outcome.
          request.log.info(
            { generationId, projectId: request.body.project_id },
            'resume_client_disconnected_mid_run',
          );
        }
      }
    },
  );


  // --- POST /generate/plan/:generationId/cancel ---
  fastify.post<{ Params: { generationId: string } }>(
    '/plan/:generationId/cancel',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: { generationId: string } }>, reply: FastifyReply) => {
      const { generationId } = request.params;

      // 1. Signal any in-flight handler (stream/resume/refine) to abort.
      //    This is the only reliable cancel signal during the provisioning
      //    window where the (generationId → projectId) mapping doesn't exist yet.
      const inFlightController = inFlight.get(generationId);
      if (inFlightController) {
        inFlightController.abort();
      }

      // 2. Resolve the project and enforce ownership before touching engine
      //    state. Without this, any authenticated user could cancel another
      //    user's run by guessing/replaying a generationId. The binding may be
      //    absent during the provisioning race — in that window the in-process
      //    abort above is the cancel signal and there's nothing project-scoped
      //    to authorize yet, so allow it through.
      const projectId = await fastify.sandboxPipeline.getProjectIdForGeneration(generationId);
      if (projectId) {
        const owned = await projectsRepo.findByIdForUser(projectId, request.userId!);
        if (!owned) {
          return reply
            .status(404)
            .send({ error: { code: 'PROJECT_NOT_FOUND', message: 'Project not found' } });
        }
        // 3. Flip container state to 'cancelled' (skip a late finalize) and tell
        //    Anton to kill the detached pipeline task — shared mechanism.
        const result = await fastify.sandboxPipeline.cancelEnginePipeline(
          projectId,
          generationId,
          request.userId!,
        );
        return reply
          .status(200)
          .send({ cancelled: true, generationId, ...(result.note ? { note: result.note } : {}) });
      }

      // No (generationId → projectId) binding yet — the in-process abort is the
      // only signal available, and there's nothing project-scoped to authorize.
      // Still best-effort tell Anton to stop in case the task started without the
      // binding being written. Mirror the engine-cancel notes the bound path
      // returns (anton_unreachable / anton_rejected).
      request.log.warn({ generationId }, 'cancel_project_id_not_found');
      let antonResponse: Response;
      try {
        antonResponse = await fetch(
          `${antonUrl}/api/v1/pipeline/${encodeURIComponent(generationId)}/cancel`,
          {
            method: 'POST',
            headers: antonHeaders(request.userId!),
          },
        );
      } catch {
        request.log.warn({ generationId }, 'anton_cancel_unreachable');
        return reply.status(200).send({ cancelled: true, generationId, note: 'anton_unreachable' });
      }
      if (!antonResponse.ok) {
        request.log.warn({ generationId, status: antonResponse.status }, 'anton_cancel_rejected');
        return reply.status(200).send({ cancelled: true, generationId, note: 'anton_rejected' });
      }
      return reply.status(200).send({ cancelled: true, generationId });
    },
  );
}
