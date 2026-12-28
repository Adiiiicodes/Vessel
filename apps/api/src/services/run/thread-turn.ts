// thread-turn.ts — ONE turn of a chat thread, driven to completion in the
// background while the route that started it has already answered.
//
// This is the multi-turn half of T097. `turn.ts` next door is the generation
// pipeline's turn phase: one engine slot, one prompt, inside a run the pipeline
// orchestrates. This one is a turn of a CONVERSATION — the same driver
// underneath (`runAstraOverHttp`, now asynchronous), against a session that
// belongs to the thread rather than to the workspace, with the arms chosen by
// what the user asked for rather than by which phase is running.
//
// THREE PROPERTIES, and everything here is one of them:
//
//  1. ONE AGENT SESSION PER THREAD. `threads.agent_session_id` is created on
//     the first turn and continued on every turn after it. That is the whole
//     product: turn two saying "change the footer you just added" only means
//     something if the model is still in the conversation where it added one.
//     It is also the biggest cost lever on the platform — a cold session ran
//     ~54% prompt-cache hit rate against ~89% warm, ~3.8x the uncached input
//     tokens, and an @explore subagent re-reading the tree before it could do
//     anything. Reuse is FAIL-COLD (`sandbox/session-reuse.ts`): no id, no
//     recorded context size, no headroom, or a session the running opencode
//     process does not hold all resolve to "start fresh".
//
//  2. THE STREAM IS NOT THE RUN. The frames go to a run-keyed buffer
//     (`run-stream.util.ts`); `GET /runs/:id/events` replays and tails them.
//     Nothing here holds an HTTP response, so a closed tab cannot end a turn —
//     which is not a policy this module implements but a shape it has. The only
//     things that can stop a run are `POST /runs/:id/cancel` and the watchdogs.
//
//  3. EVERY GUARDRAIL SURVIVES. Spend cap, wind-down, wall clock, tool ceiling,
//     no-progress, no-write, truncation continuation, child-session adoption
//     and the local price table all live in the driver and the watchdog, which
//     this calls rather than reimplements. What it decides is which of them are
//     ARMED — see `thread-policy.ts` — and it meters the result into
//     `llm_call_events` and closes the `runs` row either way.

import { OpencodeClient } from '../controller/opencode-client.js';
import { runAstraOverHttp } from '../controller/index.js';
import type { AstraPlatform, AstraRunResult } from '../controller/types.js';
import type { AppConfig } from '../../config/index.js';
import type { FastifyBaseLogger } from 'fastify';
import type { LlmCallRow } from '../usage/llm-usage.repository.js';
import { contextTokensFromCalls } from '../sandbox/audit-session.js';
import { decideRefineSessionReuse } from '../sandbox/session-reuse.js';
import { buildRunCost, sumTokens } from '../sandbox/run-cost.js';
import type { ThreadsRepository } from '../workspace/thread.repository.js';
import type {
  RunsRepository,
  RunStatus,
  RunTerminationReason,
} from '../workspace/run.repository.js';
import { MEDIA_PRICES_NONE } from './turn.js';
import { budgetsForIntent, renderThreadPrompt, TURN_ARMS, type TurnIntent } from './thread-policy.js';
import type { AttachmentRecord } from '../generation/attachment.repository.js';
import {
  prepareThreadAttachments,
  type AttachmentPort,
  type VisionPrepassStatus,
} from './thread-attachments.js';

/** The in-container workspace root every thread turn is scoped to. */
export const THREAD_WORK_DIR = '/app';

/** What the writer needs to be. Structural, so a test passes an array push. */
export interface TurnFrameWriter {
  write(event: string, data: unknown): void;
}

/**
 * Everything a thread turn reaches for.
 *
 * Written out rather than `Pick<SandboxPipelineService, …>` — the convention
 * the generation phases use — because a thread turn is not a phase of the
 * pipeline and most of what it needs (the threads and runs repositories, the
 * frame writer) the pipeline has never heard of. The parts that ARE the
 * pipeline's are declared as the narrowest structural shape that works, so a
 * test can supply four functions instead of a container service.
 */
export interface ThreadTurnDeps {
  // `openrouter` + `github` are the vision pre-pass's (T107): the key and model
  // it calls with, and the `HTTP-Referer` OpenRouter attributes the call to. A
  // turn with no attachments never reads either.
  config: Pick<AppConfig, 'agent' | 'openrouter' | 'github'>;
  log: FastifyBaseLogger;
  threads: Pick<
    ThreadsRepository,
    'getAgentSessionFor' | 'setAgentSession' | 'getAgentSessionMeta' | 'setAgentSessionMeta' | 'insertMessage'
  >;
  runs: Pick<RunsRepository, 'markRunning' | 'finish'>;
  /** Absent ⇒ per-call usage simply is not recorded, as elsewhere. */
  llmUsage?: { insertCallEvents(rows: LlmCallRow[]): Promise<number> } | undefined;
  container: {
    getProjectContainerRow(
      workspaceId: string,
    ): Promise<{ container_id: string; status: string } | null>;
    getContainerEndpoints(
      containerId: string,
    ): Promise<{ host: string; ports: { agent: number } } | null>;
  };
  /** Idempotent: a no-op returning `alreadyRunning` when the container is up. */
  resume: { resume(workspaceId: string): Promise<unknown> };
  waitForEngineServices(host: string, ports: { agent: number }): Promise<void>;
  cancelRegistry: {
    register(runId: string, workspaceId: string, controller: AbortController): void;
    release(runId: string): void;
  };
  /**
   * Staging + description for a turn's images (T107).
   *
   * Absent ⇒ a turn that names attachments logs that it could not stage them
   * and runs WITHOUT telling the agent they exist. Optional rather than
   * required because every pre-T107 construction of these deps — six test
   * harnesses and the `POST /workspaces/:id/prompt` path — has no attachment
   * service to give, and a turn with no images must not need one.
   */
  attachments?: AttachmentPort | undefined;
  /**
   * A design brief left by `POST /workspaces/:id/import/figma`, claimed by the
   * NEXT turn of the workspace (T107).
   *
   * `take` rather than `get`: the brief is consumed exactly once. Re-injecting
   * an import's brief into every later turn would spend its tokens forever and,
   * worse, would keep telling a model that has already built the design to
   * build it. Absent ⇒ imports simply do not reach the prompt.
   */
  designBrief?: { take(workspaceId: string): Promise<string | null> } | undefined;
  /** The driver. A seam so the tests can script an agent instead of running one. */
  drive?: typeof runAstraOverHttp;
  /**
   * Is this session still live in the running opencode process?
   *
   * A seam for the same reason `deps.probePreviewPortHealthy` is one in the
   * boot phase: the default reaches a container over HTTP, and a unit test that
   * has to stand one up to answer "would this turn reuse its session" is a test
   * nobody writes. The DEFAULT is the real probe, so production behaviour is
   * unchanged by the seam existing.
   */
  probeSession?: (baseUrl: string, sessionId: string) => Promise<boolean>;
}

export interface ThreadTurnInput {
  workspaceId: string;
  threadId: string;
  runId: string;
  userId: string;
  prompt: string;
  intent: TurnIntent;
  platform: AstraPlatform;
  writer: TurnFrameWriter;
  /**
   * Run this turn with NOBODY WATCHING: the automatic responder answers the
   * agent's permission asks and declines its questions, exactly as every run did
   * before T098.
   *
   * Absent/false is the IDE case and the reason the flag is phrased this way
   * round. A thread turn exists because a person typed into a panel, so asking
   * them is the default and opting out is the thing that has to be stated — by a
   * scheduled job, a batch replay, or anything else driving a thread with no
   * screen attached. Stating it wrongly costs a stalled turn that a fuse ends;
   * defaulting it wrongly would cost every automated caller a ten-minute wait.
   */
  headless?: boolean | undefined;
  /**
   * The images this turn was given, already resolved and ownership-checked by
   * the route (T107). RECORDS rather than ids, because resolving an id is an
   * access decision and the driver is not where access decisions are made.
   */
  attachments?: AttachmentRecord[] | undefined;
}

export interface ThreadTurnOutcome {
  status: RunStatus;
  terminationReason: RunTerminationReason;
  costUsd: number;
  sessionId: string | null;
  /** Did this turn CONTINUE the thread's session rather than open a new one? */
  resumedSession: boolean;
  /**
   * How the image pre-pass went, or `'none'` when nothing was attached (T107).
   *
   * Reported rather than inferred. "The agent did not mention the image" and
   * "there was no key to describe the image with" look identical from the
   * outside, and only one of them is a deployment problem.
   */
  visionPrepass: VisionPrepassStatus;
}

/** Why a run stopped, in the stream contract's `RunCancelReason` vocabulary. */
type CancelReason = 'user' | 'disconnect' | 'spend_cap' | 'no_progress' | 'shutdown';

/**
 * Which session, if any, this turn should continue.
 *
 * The decision itself is `decideRefineSessionReuse` — the same rule the
 * refinement seam uses, and deliberately so: "should this turn continue an
 * existing session" is one question with one answer, and a thread asking it
 * differently is how two seams end up disagreeing about what a warm session is.
 * What differs is only WHOSE session is being asked about.
 */
async function resolveThreadSession(
  deps: ThreadTurnDeps,
  input: { threadId: string; platform: AstraPlatform; containerId: string; baseUrl: string; workspaceId: string },
): Promise<{ resumeSessionId: string | null; reason: string }> {
  const [sessionId, meta] = await Promise.all([
    deps.threads.getAgentSessionFor(input.threadId, input.platform).catch(() => null),
    deps.threads.getAgentSessionMeta(input.threadId, input.platform).catch(() => null),
  ]);
  const probe =
    deps.probeSession ??
    ((baseUrl: string, id: string): Promise<boolean> =>
      new OpencodeClient({ baseUrl, directory: THREAD_WORK_DIR, workspaceId: input.workspaceId }).sessionExists(id));
  return decideRefineSessionReuse({
    sessionId,
    meta,
    containerId: input.containerId,
    probeLive: (id) => probe(input.baseUrl, id),
  });
}

/**
 * The container this turn drives, woken if it was asleep.
 *
 * `resume` is called only when the row does not already say `running`, and it
 * is idempotent anyway — but the check is worth making rather than always
 * calling: `ResumeService.resume` takes an advisory lock, and a chat thread
 * where every turn queues behind that lock is a chat thread that feels broken
 * on the second message.
 */
async function resolveTarget(
  deps: ThreadTurnDeps,
  workspaceId: string,
): Promise<{ containerId: string; host: string; port: number }> {
  let row = await deps.container.getProjectContainerRow(workspaceId);
  if (!row || row.status !== 'running') {
    await deps.resume.resume(workspaceId);
    row = await deps.container.getProjectContainerRow(workspaceId);
  }
  if (!row?.container_id) {
    throw new Error('workspace has no live container');
  }
  const endpoints = await deps.container.getContainerEndpoints(row.container_id);
  if (!endpoints?.host) {
    throw new Error('could not resolve the workspace container address');
  }
  // The agent is booted by the container's entrypoint, so it is usually up
  // before we look — but a workspace that has just been resumed is exactly the
  // case where it is not, and prompting an engine that has not finished
  // starting is a turn that fails on its first call.
  await deps.waitForEngineServices(endpoints.host, endpoints.ports);
  return { containerId: row.container_id, host: endpoints.host, port: endpoints.ports.agent };
}

/**
 * Read the turn's per-call ledger into `llm_call_events`.
 *
 * Best-effort — a telemetry failure must never fail a turn that has already
 * done its work — but LOUD when a completed turn has nothing to write, because
 * that silence is precisely how refine 857a7925 billed a user two credits for a
 * turn with no trace of it anywhere.
 */
async function recordLedger(
  deps: ThreadTurnDeps,
  input: ThreadTurnInput,
  res: AstraRunResult,
): Promise<void> {
  if (!deps.llmUsage) return;
  const arms = TURN_ARMS[input.intent];
  if (res.calls.length === 0) {
    if (res.outcome === 'completed') {
      deps.log.warn(
        {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          runId: input.runId,
          intent: input.intent,
          sessionId: res.sessionId,
        },
        'thread_turn_completed_unmetered',
      );
    }
    return;
  }
  const rows: LlmCallRow[] = res.calls.map((c) => {
    const promptTokens = c.tokens.input + c.tokens.cache.read;
    const completionTokens = c.tokens.output + c.tokens.reasoning;
    return {
      run_id: input.runId,
      workspace_id: input.workspaceId,
      user_id: input.userId,
      is_refinement: arms.isRefinement,
      call_index: c.callIndex,
      agent: 'astra',
      stage: arms.stage,
      units: null,
      provider: c.provider,
      model: c.model,
      input_tokens: c.tokens.input,
      cached_input_tokens: c.tokens.cache.read,
      cache_creation_tokens: c.tokens.cache.write,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      cost_usd: c.costUsd.toFixed(6),
      latency_ms: null,
      finish_reason: c.finishReason,
      is_fallback: false,
      call_ts: c.callTs,
      // The engine stream carries no provider identity — see the identical note
      // on the pipeline's rows in `turn.ts`. `cost_usd` is rate-table
      // arithmetic, which is what `table` means.
      provider_gen_id: null,
      provider_name: null,
      served_model: null,
      cost_source: 'table' as const,
    };
  });
  await deps.llmUsage.insertCallEvents(rows).catch((err: unknown) => {
    deps.log.warn(
      { err, workspaceId: input.workspaceId, runId: input.runId },
      'thread_turn_ledger_write_failed',
    );
  });
}

/**
 * How a driven turn ended, in the three vocabularies that have to agree: the
 * `runs` row, the stream contract's terminal event, and the log.
 *
 * THE ORDER IS THE POINT. A cancel outranks a breach outranks a failure,
 * because a user's Stop is the one classification that decides whether the run
 * is charged for — and a run that was cancelled while it happened to be over
 * its spend cap is still a cancel. This is the same precedence
 * `terminationReasonForPhaseFailure` applies in the pipeline, for the same
 * reason.
 */
export function classifyTurn(res: AstraRunResult): {
  status: RunStatus;
  terminationReason: RunTerminationReason;
  event: 'run_complete' | 'run_error' | 'run_cancelled';
  cancelReason?: CancelReason;
  errorCode?: string;
} {
  if (res.cancelled) {
    return {
      status: 'cancelled',
      terminationReason: 'aborted_by_user',
      event: 'run_cancelled',
      cancelReason: 'user',
    };
  }
  if (res.spendCapped) {
    // A watchdog stop the user did not ask for, and the contract says a UI
    // should be able to say which — `spend_cap` is one of its named reasons
    // precisely so "we stopped this because it was getting expensive" does not
    // arrive as a red error chip.
    return {
      status: 'failed',
      terminationReason: 'timed_out',
      event: 'run_cancelled',
      cancelReason: 'spend_cap',
    };
  }
  if (res.permissionUnanswered) {
    // ABOVE the generic timeout, because it IS one and the specific name has to
    // win. A `run_error` rather than a `run_cancelled`: nothing cancelled it, it
    // ran out of patience — but the code says which kind of timeout it was so a
    // panel can say "you didn't answer" instead of "the agent timed out", which
    // would blame the wrong party for the user's own choice.
    return {
      status: 'failed',
      terminationReason: 'unanswered_permission',
      event: 'run_error',
      errorCode: 'unanswered_permission',
    };
  }
  if (res.timedOut) {
    // Every other watchdog arm — wall clock, tool ceiling, no-progress,
    // no-write — reaches here as `timedOut`. It goes out as `run_error` with
    // `code: 'timeout'` rather than a new cancel reason, because the contract
    // already maps the engine's `pipeline_timeout` that way and adding a union
    // member would need the Go mirror to move with it.
    return {
      status: 'failed',
      terminationReason: 'timed_out',
      event: 'run_error',
      errorCode: 'timeout',
    };
  }
  if (res.connectFailed) {
    return {
      status: 'failed',
      terminationReason: 'failed_engine',
      event: 'run_error',
      errorCode: 'engine_unreachable',
    };
  }
  if (res.outcome !== 'completed') {
    return {
      status: 'failed',
      terminationReason: 'failed_engine',
      event: 'run_error',
      errorCode: 'engine_failed',
    };
  }
  if (res.truncated) {
    // The turn ended cleanly and did NOT finish: its last tool call was cut off
    // by the output cap with its continuations spent, so the work it announced
    // is not on disk. Reporting that as a plain success is how generation
    // feb1c2c2 shipped a starter template.
    return {
      status: 'succeeded_with_warnings',
      terminationReason: 'completed',
      event: 'run_complete',
    };
  }
  return { status: 'succeeded', terminationReason: 'completed', event: 'run_complete' };
}

/**
 * Drive one turn of a thread.
 *
 * Never throws: a turn that fails closes its run row and writes its terminal
 * frames, because the alternative is a run that stays `running` forever and a
 * client that tails a stream which will never end. The caller starts this
 * without awaiting it.
 */
export async function runThreadTurn(
  deps: ThreadTurnDeps,
  input: ThreadTurnInput,
): Promise<ThreadTurnOutcome> {
  const drive = deps.drive ?? runAstraOverHttp;
  const arms = TURN_ARMS[input.intent];
  const asksUser = arms.asksUser && input.headless !== true;
  const budgets = budgetsForIntent(input.intent, deps.config.agent, asksUser);
  const startedAt = Date.now();
  const { writer } = input;

  // The abort controller IS the cancel. `POST /runs/:id/cancel` reaches it
  // through the registry — which also polls the durable `gen:<id>:cancelled`
  // marker, so a cancel that lands on a different worker still stops this run
  // within one poll period. Aborting it aborts the driver, which aborts the
  // opencode session upstream so the provider stops billing for tokens nobody
  // will read.
  const abort = new AbortController();
  deps.cancelRegistry.register(input.runId, input.workspaceId, abort);

  writer.write('run_start', {
    runId: input.runId,
    workspaceId: input.workspaceId,
    engine: 'astra',
    agent: arms.agent ?? 'build',
  });

  let res: AstraRunResult | null = null;
  let visionPrepass: VisionPrepassStatus = 'none';
  let attachmentPaths: string[] = [];
  let outcome: ThreadTurnOutcome = {
    status: 'failed',
    terminationReason: 'failed_pipeline',
    costUsd: 0,
    sessionId: null,
    resumedSession: false,
    visionPrepass: 'none',
  };

  try {
    // A run that is no longer `queued` was decided by somebody else — a cancel
    // that arrived between the route's 202 and this line, which is a narrow
    // window and a real one. Losing that race silently would restart a turn the
    // user had already stopped.
    if (!(await deps.runs.markRunning(input.runId))) {
      deps.log.info(
        { runId: input.runId, threadId: input.threadId },
        'thread_turn_already_resolved_before_start',
      );
      writer.write('run_cancelled', { runId: input.runId, reason: 'user' });
      return { ...outcome, status: 'cancelled', terminationReason: 'aborted_by_user' };
    }

    writer.write('status', { phase: 'waking', text: 'Waking the workspace' });
    const target = await resolveTarget(deps, input.workspaceId);

    const reuse = await resolveThreadSession(deps, {
      threadId: input.threadId,
      platform: input.platform,
      containerId: target.containerId,
      baseUrl: `http://${target.host}:${target.port}`,
      workspaceId: input.workspaceId,
    });
    const warmSession = reuse.resumeSessionId !== null;
    deps.log.info(
      {
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        runId: input.runId,
        intent: input.intent,
        reason: reuse.reason,
        sessionId: reuse.resumeSessionId,
      },
      'thread_turn_session',
    );

    // ── THE IMAGES, AND THE DESIGN ────────────────────────────────────────
    //
    // AFTER the session decision and BEFORE the prompt, which is the only place
    // it can be: the files go into the container the session is running in, and
    // the paths they land at have to be in the prompt that names them. It never
    // throws — see `thread-attachments.ts` — so nothing here needs a catch.
    const contextBlocks: Array<string | null> = [];
    if (input.attachments && input.attachments.length > 0) {
      if (deps.attachments) {
        writer.write('status', {
          phase: 'working',
          text:
            input.attachments.length === 1
              ? 'Reading the attached image'
              : `Reading ${input.attachments.length} attached images`,
        });
        const prepared = await prepareThreadAttachments(
          {
            log: deps.log,
            config: deps.config,
            attachments: deps.attachments,
            ...(deps.llmUsage ? { llmUsage: deps.llmUsage } : {}),
          },
          {
            containerId: target.containerId,
            workspaceId: input.workspaceId,
            runId: input.runId,
            userId: input.userId,
            records: input.attachments,
          },
        );
        visionPrepass = prepared.visionPrepass;
        attachmentPaths = prepared.staged.map((item) => item.path);
        contextBlocks.push(prepared.promptBlock);
        if (prepared.stageFailed) {
          // LOUD ON THE STREAM, not only in the log. The user attached an image
          // and the answer will be written as though they had not; a turn that
          // silently ignores an attachment is indistinguishable from a model
          // that looked and had nothing to say.
          writer.write('status', {
            phase: 'working',
            text: 'The attached images could not be put in the workspace — continuing without them',
          });
        }
      } else {
        deps.log.warn(
          { runId: input.runId, count: input.attachments.length },
          'thread_turn_attachments_unwired',
        );
      }
    }

    // The import's brief, claimed once. `take` deletes it, so the turn AFTER
    // this one is back to an ordinary turn.
    if (deps.designBrief) {
      const brief = await deps.designBrief
        .take(input.workspaceId)
        .catch((err: unknown) => {
          deps.log.warn({ err, workspaceId: input.workspaceId }, 'thread_turn_design_brief_failed');
          return null;
        });
      if (brief) {
        deps.log.info(
          { runId: input.runId, workspaceId: input.workspaceId, chars: brief.length },
          'thread_turn_design_brief_injected',
        );
        contextBlocks.push(brief);
      }
    }

    writer.write('status', { phase: 'working', text: 'The agent is working' });

    res = await drive({
      host: target.host,
      port: target.port,
      platform: input.platform,
      projectId: input.workspaceId,
      generationId: input.runId,
      userId: input.userId,
      prompt: renderThreadPrompt({
        intent: input.intent,
        prompt: input.prompt,
        warmSession,
        context: contextBlocks,
      }),
      directory: THREAD_WORK_DIR,
      ...(reuse.resumeSessionId ? { resumeSessionId: reuse.resumeSessionId } : {}),
      ...(arms.agent ? { agent: arms.agent } : {}),
      onSessionId: (sid) => {
        // Persisted the moment it is known, not at the end: a turn that dies
        // mid-way has still created a session with the workspace in it, and the
        // next turn continuing that session is the difference between the
        // thread remembering and the thread starting over.
        void deps.threads
          .setAgentSession(input.threadId, sid, input.platform)
          .catch((err: unknown) => {
            deps.log.warn(
              { err, threadId: input.threadId, runId: input.runId },
              'thread_agent_session_persist_failed',
            );
          });
      },
      onStream: (event, data) => writer.write(event, data),
      abortSignal: abort.signal,
      // WHO ANSWERS. The driver defaults both of these to `auto`, so this line is
      // the only thing that ever makes a turn wait for a human — and it is one
      // line rather than two policies, because "is somebody watching" is one
      // fact about a turn and a permission dialog appearing while a question is
      // silently declined would be incoherent.
      permissionMode: asksUser ? 'user' : 'auto',
      questionMode: asksUser ? 'user' : 'auto',
      permissionAskMs: budgets.permissionAskMs,
      maxSpendUsd: budgets.maxSpendUsd,
      spendWinddownRatio: budgets.spendWinddownRatio,
      noProgressMs: budgets.noProgressMs,
      maxWallclockMs: budgets.maxWallclockMs,
      toolExecutionMs: budgets.toolExecutionMs,
      noWriteProgressMs: budgets.noWriteProgressMs,
      log: deps.log,
    });

    // How full the session is now, so the NEXT turn of this thread can decide
    // whether continuing it beats starting cold. Without this the decision has
    // no input and every turn after the first is forced to start blind — which
    // is the state `session-reuse.ts` calls `unknown_context` and treats,
    // correctly, as "no headroom".
    if (res.sessionId) {
      const contextTokens = contextTokensFromCalls(res.calls);
      if (contextTokens > 0) {
        await deps.threads
          .setAgentSessionMeta(input.threadId, input.platform, {
            contextTokens,
            containerId: target.containerId,
          })
          .catch((err: unknown) => {
            deps.log.warn(
              { err, threadId: input.threadId },
              'thread_agent_session_meta_persist_failed',
            );
          });
      }
    }

    await recordLedger(deps, input, res);
    outcome = {
      ...classifyTurn(res),
      costUsd: buildRunCost({ calls: res.calls, spentUsd: res.spentUsd, prices: MEDIA_PRICES_NONE })
        .llmUsd,
      sessionId: res.sessionId,
      resumedSession: res.resumedSession,
      visionPrepass,
    };
  } catch (err) {
    deps.log.error(
      { err, workspaceId: input.workspaceId, threadId: input.threadId, runId: input.runId },
      'thread_turn_failed',
    );
    outcome = {
      status: 'failed',
      terminationReason: 'failed_pipeline',
      costUsd: 0,
      sessionId: null,
      resumedSession: false,
      visionPrepass,
    };
    writer.write('run_error', {
      runId: input.runId,
      code: 'turn_failed',
      message: err instanceof Error ? err.message : 'the turn could not be started',
    });
  } finally {
    deps.cancelRegistry.release(input.runId);
  }

  // ── Terminals ─────────────────────────────────────────────────────────────
  //
  // Written whatever happened, in the order the contract fixes: the outcome
  // event, then `done`. `done` is what a replay tail stops on, so a turn that
  // ended without one leaves every reader hanging until its own timeout.
  if (res) {
    const verdict = classifyTurn(res);
    if (verdict.event === 'run_complete') {
      writer.write('run_complete', {
        runId: input.runId,
        ok: true,
        // A thread turn edits a workspace whose preview is already live and
        // whose URL is served by the workspace status endpoint; it does not
        // mint one. Declared null rather than omitted so a client does not read
        // an absent field as "still coming".
        previewUrl: null,
        artifactUrl: null,
        durationMs: Date.now() - startedAt,
        costUsd: outcome.costUsd,
      });
    } else if (verdict.event === 'run_cancelled') {
      writer.write('run_cancelled', {
        runId: input.runId,
        reason: verdict.cancelReason ?? 'user',
      });
    } else {
      writer.write('run_error', {
        runId: input.runId,
        code: verdict.errorCode ?? 'engine_failed',
        message: res.errorMessage ?? 'the agent turn did not finish',
      });
    }
  }

  // The assistant's own words, into the thread. Written before the run is
  // closed so a client that reacts to the terminal by re-reading the thread
  // finds the message already there.
  const answer = (res?.text ?? '').trim();
  if (answer) {
    await deps.threads
      .insertMessage({
        threadId: input.threadId,
        workspaceId: input.workspaceId,
        role: 'assistant',
        content: answer,
        runId: input.runId,
      })
      .catch((err: unknown) => {
        deps.log.warn(
          { err, threadId: input.threadId, runId: input.runId },
          'thread_assistant_message_write_failed',
        );
      });
  } else if (outcome.status === 'succeeded' || outcome.status === 'succeeded_with_warnings') {
    // A TURN THAT SUCCEEDED AND SAID NOTHING IS LOUD.
    //
    // This branch is the lesson from the first live run: three turns finished,
    // each of them clearly having answered, and no assistant message reached
    // the thread — because `result.text` was empty and the `if` above simply
    // fell through in silence. `GET /threads/:id` returning four user messages
    // and no replies was the only symptom, and nothing in any log said why.
    // The prose now comes off the event stream so the cause is gone; the
    // silence stays reportable, because the next thing that empties it will
    // present exactly the same way.
    deps.log.warn(
      { threadId: input.threadId, runId: input.runId, intent: input.intent },
      'thread_turn_succeeded_without_an_answer',
    );
  }

  await deps.runs
    .finish({
      runId: input.runId,
      status: outcome.status,
      terminationReason: outcome.terminationReason,
      costUsd: outcome.costUsd.toFixed(6),
      tokens: res ? (sumTokens(res.calls) as unknown as Record<string, unknown>) : {},
      ...(res?.errorMessage ? { error: { message: res.errorMessage } } : {}),
      // WHAT UNDO NEEDS, and the only place it can live. `runs.summary` is the
      // run's own jsonb and was unused; the pair written here is what
      // `POST /runs/:id/undo` turns into `POST /session/:id/revert`. Written
      // even on a failed turn, because a turn that edited three files and then
      // timed out is exactly the one a user wants to undo.
      // `summary` carries what UNDO needs (T098) and, since T107, what a client
      // asking "was my image actually looked at" needs. Both are facts ABOUT the
      // run that have no column of their own, and merging them here keeps the
      // jsonb a record of the turn rather than of one feature.
      ...(() => {
        const summary: Record<string, unknown> = {};
        if (res?.promptMessageId && res.sessionId) {
          summary['agentSessionId'] = res.sessionId;
          summary['agentMessageId'] = res.promptMessageId;
        }
        if (visionPrepass !== 'none') summary['visionPrepass'] = visionPrepass;
        if (attachmentPaths.length > 0) summary['attachmentPaths'] = attachmentPaths;
        return Object.keys(summary).length > 0 ? { summary } : {};
      })(),
    })
    .catch((err: unknown) => {
      deps.log.error({ err, runId: input.runId }, 'thread_run_finish_failed');
    });

  writer.write('done', { source: 'live' });

  deps.log.info(
    {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      runId: input.runId,
      intent: input.intent,
      status: outcome.status,
      terminationReason: outcome.terminationReason,
      costUsd: outcome.costUsd,
      sessionId: outcome.sessionId,
      resumedSession: outcome.resumedSession,
      visionPrepass: outcome.visionPrepass,
      attachments: attachmentPaths.length,
      calls: res?.calls.length ?? 0,
      durationMs: Date.now() - startedAt,
    },
    'thread_turn_finished',
  );

  return outcome;
}
