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

import { runAstraOverHttp } from '../controller/index.js';
import type { AstraRunResult } from '../controller/types.js';
import { WRITE_PROGRESS_TOOLS } from '../controller/turn-liveness.js';
import { buildRunCost, sumTokens } from '../sandbox/run-cost.js';
import type { RunStatus, RunTerminationReason } from '../workspace/run.repository.js';
import { MEDIA_PRICES_NONE } from './turn.js';
import {
  budgetsForIntent,
  postTurnStatusText,
  renderPostTurnRepairPrompt,
  renderThreadPrompt,
  renderThreadRecap,
  THREAD_POST_TURN_REPAIR,
  THREAD_RECAP_MAX_MESSAGES,
  TURN_ARMS,
  type PostTurnReport,
} from './thread-policy.js';
import { prepareThreadAttachments, type VisionPrepassStatus } from './thread-attachments.js';
import { buildWorkspacePrimer } from './thread-primer.js';
import { boundTurnSpend } from './turn-budget.js';
import { turnFailure } from './turn-failure.js';
import {
  absorbRepair,
  PAGE_BASELINE_TIMEOUT_MS,
  POST_TURN_ABANDONED_HOLD_MS,
  runPostTurnPhase,
  settleWithin,
} from './thread-post-turn.js';
import {
  agentDeclared,
  resolveTarget,
  resolveThreadSession,
  THREAD_WORK_DIR,
} from './thread-session.js';
import { classifyTurn, recordLedger } from './thread-turn-result.js';
import type { ThreadTurnDeps, ThreadTurnInput, ThreadTurnOutcome } from './thread-turn.types.js';

// The pieces of a turn live next door; everything a caller imported from this
// module before the split is still importable from it.
export { THREAD_WORK_DIR } from './thread-session.js';
export { classifyTurn } from './thread-turn-result.js';
export type {
  PostTurnPort,
  ThreadTurnDeps,
  ThreadTurnInput,
  ThreadTurnOutcome,
  TurnFrameWriter,
} from './thread-turn.types.js';

/**
 * Narrows a write turn's in-turn verify gate to the typecheck and the render
 * check (the home page loaded in headless Chromium), skipping the production
 * build; see the push in `runThreadTurn`.
 */
export const THREAD_VERIFY_PLAN = '<astra_verify_plan>{"v":1,"only":["typecheck","render"]}</astra_verify_plan>';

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
  const spend = boundTurnSpend(budgets.maxSpendUsd, input.walletCeilingUsd);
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

  // Losing the workspace to another run stops this one the same way a cancel
  // does — and is remembered separately, because the driver reports any abort
  // as `cancelled` and this was not the user's Stop.
  let leaseLost = false;
  let turnDecided = false;
  const onLeaseLost = (): void => {
    if (abort.signal.aborted) return;
    // Once the agent's turn is decided, losing the workspace only stops the
    // post-turn phase: it cannot turn a turn that already succeeded into
    // `interrupted`.
    if (!turnDecided) leaseLost = true;
    abort.abort();
  };
  if (input.lease?.signal.aborted) onLeaseLost();
  else input.lease?.signal.addEventListener('abort', onLeaseLost, { once: true });
  /**
   * `classifyTurn`, with the two things only this turn knows.
   *
   * A turn stopped by a lost lease is not a user cancel.
   *
   * A turn stopped by a cap THE WALLET SET is closed as billable. `failed` is
   * never charged, so a wallet-bound cap that ended as `failed` never drained
   * the wallet it was derived from: three credits bought an unlimited number of
   * turns, each spending up to the ceiling of platform money, each leaving its
   * edits in /app, and the 402 for an empty wallet was never reached. The work
   * up to the cap was done and is in the workspace; the user pays for it (the
   * charge is `allowPartial`) and the next turn meets the empty-wallet refusal.
   * The stream still says `run_cancelled` / `spend_cap` and the failure still
   * says "top up" — only the row's status changes, because the status is what
   * decides the charge. A PLATFORM cap stays `failed`: nobody chose that limit
   * by what they could pay.
   */
  const verdictFor = (r: AstraRunResult): ReturnType<typeof classifyTurn> => {
    if (leaseLost) {
      return { status: 'failed', terminationReason: 'failed_pipeline', event: 'run_error', errorCode: 'interrupted' };
    }
    const verdict = classifyTurn(r);
    return spend.walletBound && r.spendCapped && !r.cancelled
      ? { ...verdict, status: 'succeeded_with_warnings' }
      : verdict;
  };

  writer.write('run_start', {
    runId: input.runId,
    workspaceId: input.workspaceId,
    engine: 'astra',
    agent: arms.agent ?? 'build',
  });

  let res: AstraRunResult | null = null;
  let visionPrepass: VisionPrepassStatus = 'none';
  let attachmentPaths: string[] = [];
  // `as`, not an annotation: it is assigned inside a closure, and control-flow
  // narrowing would otherwise pin it to `null` at every read below.
  let coldRecap = null as { messages: number; chars: number } | null;
  let primerChars = 0;
  let postTurn: PostTurnReport | null = null;
  /** Post-turn work that outlived its budget and is still running in the container. */
  let abandoned = null as Promise<unknown> | null;
  /** The chat agent is not in this container's sealed config; nothing was sent. */
  let agentMissing = false;

  // ── WHAT IS ALREADY DURABLE ───────────────────────────────────────────────
  //
  // A turn that goes on to a post-turn phase writes its record BEFORE the
  // phase and again after it. These are the high-water marks that make the
  // second write only the difference (a repair's calls and words), so neither
  // the ledger nor the thread gets anything twice.
  const durable = { ledgerWritten: false, calls: 0, contextTokens: 0, text: '' };

  /** Session size and the per-call ledger. */
  const recordTurn = async (r: AstraRunResult, containerId: string): Promise<void> => {
    // How full the session is now, so the NEXT turn of this thread can decide
    // whether continuing it beats starting cold. Without this the decision has
    // no input and every turn after the first is forced to start blind — which
    // is the state `session-reuse.ts` calls `unknown_context` and treats,
    // correctly, as "no headroom".
    //
    // The driver's figure, which walks back past an aborted zero-token final
    // step. Re-deriving it from the last call recorded such a session as
    // unknown-size and forced the next turn cold.
    if (r.sessionId && r.contextTokens > 0 && r.contextTokens !== durable.contextTokens) {
      durable.contextTokens = r.contextTokens;
      await deps.threads
        .setAgentSessionMeta(input.threadId, input.platform, { contextTokens: r.contextTokens, containerId })
        .catch((err: unknown) => {
          deps.log.warn({ err, threadId: input.threadId }, 'thread_agent_session_meta_persist_failed');
        });
    }
    // The first write always goes through `recordLedger`, calls or none: its
    // "completed and unmetered" warning is the point of it.
    if (!durable.ledgerWritten || r.calls.length > durable.calls) {
      await recordLedger(deps, input, { ...r, calls: r.calls.slice(durable.calls) });
      durable.ledgerWritten = true;
      durable.calls = r.calls.length;
    }
  };

  /** The assistant's own words, into the thread. A repair's are a second message. */
  const writeAnswer = async (r: AstraRunResult): Promise<void> => {
    const text = r.text.trim();
    const fresh = text.startsWith(durable.text) ? text.slice(durable.text.length).trim() : text;
    if (!fresh) return;
    durable.text = text;
    await deps.threads
      .insertMessage({
        threadId: input.threadId,
        workspaceId: input.workspaceId,
        role: 'assistant',
        content: fresh,
        runId: input.runId,
      })
      .catch((err: unknown) => {
        deps.log.warn({ err, threadId: input.threadId, runId: input.runId }, 'thread_assistant_message_write_failed');
      });
  };

  const costOf = (r: AstraRunResult): number =>
    buildRunCost({ calls: r.calls, spentUsd: r.spentUsd, prices: MEDIA_PRICES_NONE }).llmUsd;

  /**
   * Close the run row from what is known NOW. Called twice by a turn with a
   * post-turn phase — before it, and after it with the phase's report — and
   * `finish` is a plain update, so the second call only adds to the first.
   */
  const closeRun = async (close: {
    status: RunStatus;
    terminationReason: RunTerminationReason;
    costUsd: number;
    failure: ReturnType<typeof turnFailure>;
  }): Promise<void> => {
    // WHAT UNDO NEEDS, and the only place it can live. `runs.summary` is the
    // run's own jsonb and was unused; the pair written here is what
    // `POST /runs/:id/undo` turns into `POST /session/:id/revert`. Written
    // even on a failed turn, because a turn that edited three files and then
    // timed out is exactly the one a user wants to undo.
    // `summary` carries what UNDO needs (T098) and, since T107, what a client
    // asking "was my image actually looked at" needs. Both are facts ABOUT the
    // run that have no column of their own, and merging them here keeps the
    // jsonb a record of the turn rather than of one feature.
    const summary: Record<string, unknown> = {};
    if (res?.promptMessageId && res.sessionId) {
      summary['agentSessionId'] = res.sessionId;
      summary['agentMessageId'] = res.promptMessageId;
    }
    if (visionPrepass !== 'none') summary['visionPrepass'] = visionPrepass;
    if (attachmentPaths.length > 0) summary['attachmentPaths'] = attachmentPaths;
    // A turn whose answer seems to have forgotten the thread is otherwise
    // unexplainable after the fact: this says the agent HAD forgotten it,
    // and how much of it was re-told.
    if (coldRecap) summary['coldStartRecap'] = coldRecap;
    if (primerChars > 0) summary['coldStartPrimerChars'] = primerChars;
    // What the panel showed, so `GET /runs/:id` can show it again after a
    // reload — and so support can go from a screenshot to this row.
    if (close.failure) summary['failure'] = close.failure;
    // Why a turn stopped at a few cents when the configured cap is dollars.
    if (spend.walletBound) summary['walletBoundSpendUsd'] = spend.maxSpendUsd;
    // What the harness's gate, the preview ladder and the host's checks
    // found. A succeeded run with findings here is a turn that finished
    // and left something broken — reported, never a failed run.
    if (postTurn) summary['postTurn'] = postTurn;
    // The engine was told to stop and did not confirm it: the session may
    // still be writing, so this run's worktree is not known to be at rest.
    if (res?.abortUnconfirmed) summary['abortUnconfirmed'] = true;
    await deps.runs
      .finish({
        runId: input.runId,
        status: close.status,
        terminationReason: close.terminationReason,
        costUsd: close.costUsd.toFixed(6),
        tokens: res ? (sumTokens(res.calls) as unknown as Record<string, unknown>) : {},
        ...(res?.errorMessage ? { error: { message: res.errorMessage } } : {}),
        ...(Object.keys(summary).length > 0 ? { summary } : {}),
      })
      .catch((err: unknown) => {
        deps.log.error({ err, runId: input.runId }, 'thread_run_finish_failed');
      });
  };

  // Set off the stream: the driver's `file_write`/`file_patch` frames, and a
  // completed write tool (the frame map does not name every one of them).
  // ponytail: a file changed only by `bash` is seen through the harness's verify
  // gate (it runs after any write the harness noticed) and otherwise not at all.
  let changedFiles = false;
  let outcome: ThreadTurnOutcome = {
    status: 'failed',
    terminationReason: 'failed_pipeline',
    costUsd: 0,
    sessionId: null,
    resumedSession: false,
    visionPrepass: 'none',
    recapMessages: 0,
    primerChars: 0,
    postTurn: null,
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
    const baseUrl = `http://${target.host}:${target.port}`;

    // A turn that names an agent names one only the sealed config declares
    // (`CHAT_AGENT`), and a container older than that config does not have it.
    // Refused here, before anything is sent — and NOT re-routed to `plan` or
    // `build`: both can write, and a question must never be answered by an
    // agent that can change the files it was asked about.
    if (arms.agent) {
      const declared = await (deps.probeAgent ?? agentDeclared)(baseUrl, input.workspaceId, arms.agent).catch(
        () => null,
      );
      if (declared === false) {
        agentMissing = true;
        throw new Error(`agent "${arms.agent}" is not declared in this container's sealed config`);
      }
    }

    const reuse = await resolveThreadSession(deps, {
      threadId: input.threadId,
      platform: input.platform,
      containerId: target.containerId,
      baseUrl,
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

    // ── THE CONVERSATION, FOR AN AGENT THAT HAS FORGOTTEN IT ───────────────
    //
    // A cold session on a thread that has already been spoken in. Read only
    // when cold, so a warm turn pays nothing. The route wrote THIS turn's user
    // message before starting us, under this run's id — it is the instruction,
    // not history, and is filtered out so it is not said twice. By thread id
    // and nothing wider: a sibling thread's messages are another conversation.
    //
    // Best-effort: a failed read costs the agent its briefing and must not cost
    // the user their turn.
    const readRecap = async (reason: string): Promise<string | null> => {
      const earlier = await deps.threads
        .listRecentMessages(input.threadId, THREAD_RECAP_MAX_MESSAGES + 1)
        .then((rows) => rows.filter((row) => row.run_id !== input.runId))
        .catch((err: unknown) => {
          deps.log.warn({ err, threadId: input.threadId, runId: input.runId }, 'thread_turn_recap_read_failed');
          return [];
        });
      const recap = renderThreadRecap(earlier);
      if (!recap) return null;
      coldRecap = { messages: recap.messages, chars: recap.text.length };
      deps.log.info(
        {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          runId: input.runId,
          reason,
          ...coldRecap,
        },
        'thread_turn_cold_recap',
      );
      return recap.text;
    };

    // ── THE WORKSPACE, FOR AN AGENT THAT HAS NEVER SEEN IT ─────────────────
    //
    // The same condition as the recap and for the same reason: a warm session
    // has already read the tree. One exec, no model call, and best-effort — an
    // agent without an index explores, which is slower and is not a failure.
    const readPrimer = async (): Promise<string | null> => {
      const exec = deps.exec;
      if (!exec) return null;
      const primer = await buildWorkspacePrimer(
        (cmd) => exec(target.containerId, cmd),
        THREAD_WORK_DIR,
      ).catch((err: unknown) => {
        deps.log.warn({ err, workspaceId: input.workspaceId, runId: input.runId }, 'thread_turn_primer_failed');
        return null;
      });
      primerChars = primer?.length ?? 0;
      return primer;
    };
    // Together: neither needs the other, and a cold start is already the slow one.
    const readCold = (reason: string): Promise<[string | null, string | null]> =>
      Promise.all([readRecap(reason), readPrimer()]);
    const [recapText, primerText] = warmSession ? [null, null] : await readCold(reuse.reason);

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

    // ponytail: thread turns narrow the in-turn verify gate to typecheck; the
    // post-turn phase sweeps every page on live next dev instead of paying for
    // a ~140-300 s `next build` per edit. Prod-only failures (Suspense,
    // prerender) surface at the next full build. The tag and shape are
    // `VERIFY_PLAN_TAG` / `parseVerifyPlan` in packages/astra/src/guard/acceptance.ts
    // (the api does not depend on astra). It rides only in the rendered prompt:
    // the thread's stored user message is the route's raw `prompt`.
    if (arms.postTurnChecks) contextBlocks.push(THREAD_VERIFY_PLAN);

    // The pages the workspace declares NOW, for the no-regression check after
    // the turn. Only for a turn that can change files, and before it does.
    const port = arms.postTurnChecks ? deps.postTurn : undefined;
    const pagesBefore = port
      ? await settleWithin(
          port.capturePages({ workspaceId: input.workspaceId, containerId: target.containerId }),
          PAGE_BASELINE_TIMEOUT_MS,
          null,
        )
      : null;

    writer.write('status', { phase: 'working', text: 'The agent is working' });

    const driveWith = (
      prompt: string,
      resumeSessionId: string | null,
      maxSpendUsd: number,
    ): Promise<AstraRunResult> => drive({
      host: target.host,
      port: target.port,
      platform: input.platform,
      projectId: input.workspaceId,
      generationId: input.runId,
      userId: input.userId,
      prompt,
      // The user's own words, so a truncation continuation restates THEM and
      // not the head and tail of a prompt that opens with a preamble.
      userRequest: input.prompt,
      directory: THREAD_WORK_DIR,
      // `requireResume`, because the prompt was rendered FOR that session: no
      // preamble, no recap. The driver probes the session again
      // before using it, and left to itself it answers a miss by quietly
      // opening a blank one — which would be handed "make that button blue"
      // and nothing else. It hands the decision back instead, having sent
      // nothing, and the turn is re-driven cold below.
      ...(resumeSessionId ? { resumeSessionId, requireResume: true } : {}),
      // Always named: the harness keeps a session's LAST agent when none is
      // given, so a build turn after a chat turn would run read-only.
      agent: arms.agent ?? 'build',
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
      onStream: (event, data) => {
        const frame = data as { status?: unknown; name?: unknown } | null;
        if (
          event === 'file_write' ||
          event === 'file_patch' ||
          (event === 'tool_result' &&
            frame?.status === 'completed' &&
            typeof frame.name === 'string' &&
            WRITE_PROGRESS_TOOLS.has(frame.name))
        ) {
          changedFiles = true;
        }
        writer.write(event, data);
      },
      abortSignal: abort.signal,
      // WHO ANSWERS. The driver defaults both of these to `auto`, so this line is
      // the only thing that ever makes a turn wait for a human — and it is one
      // line rather than two policies, because "is somebody watching" is one
      // fact about a turn and a permission dialog appearing while a question is
      // silently declined would be incoherent.
      permissionMode: asksUser ? 'user' : 'auto',
      questionMode: asksUser ? 'user' : 'auto',
      permissionAskMs: budgets.permissionAskMs,
      maxSpendUsd,
      spendWinddownRatio: budgets.spendWinddownRatio,
      noProgressMs: budgets.noProgressMs,
      maxWallclockMs: budgets.maxWallclockMs,
      toolExecutionMs: budgets.toolExecutionMs,
      noWriteProgressMs: budgets.noWriteProgressMs,
      log: deps.log,
    });
    const driveTurn = (
      warm: boolean,
      recap: string | null,
      primer: string | null,
    ): Promise<AstraRunResult> =>
      driveWith(
        renderThreadPrompt({
          intent: input.intent,
          prompt: input.prompt,
          warmSession: warm,
          context: contextBlocks,
          recap,
          primer,
        }),
        warm ? reuse.resumeSessionId : null,
        spend.maxSpendUsd,
      );

    res = await driveTurn(warmSession, recapText, primerText);
    if (res.resumeUnavailable) {
      // "Cold" is decided twice — `resolveThreadSession` probed the session and
      // the driver probed it again — and the two can disagree: the agent
      // restarted in between, or the second probe timed out. Nothing was sent
      // and nothing spent, so this is the same turn started over as the cold
      // start it turned out to be: preamble, and the conversation re-told.
      deps.log.info(
        {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          runId: input.runId,
          sessionId: reuse.resumeSessionId,
        },
        'thread_turn_resume_unavailable',
      );
      res = await driveTurn(false, ...(await readCold('resume_unavailable')));
    }

    // ── AFTER A TURN THAT CHANGED FILES ────────────────────────────────────
    //
    // Inside the `try`, so the workspace's turn slot and the cancel are still
    // held: the ladder may restart the dev server, and a second turn starting
    // under that is the collision the lease exists to prevent. Only a turn that
    // COMPLETED and wrote something gets here — a question changed nothing, and
    // a cancelled or failed turn's worktree is not a finished state to judge.
    //
    // From this line the agent's turn is decided. Nothing below can change how
    // it is classified: the phase reports, and a repair's own ending is a
    // field of that report.
    turnDecided = true;
    const gate = res.verification;
    const gateRan = gate.verify.runs + gate.acceptance.runs > 0;
    if (gateRan) postTurn = { verification: gate, preview: null, checks: null, timedOut: false };
    if (
      port &&
      (changedFiles || gate.verify.runs > 0) &&
      !abort.signal.aborted &&
      classifyTurn(res).event === 'run_complete'
    ) {
      const repairs = port.repair ?? THREAD_POST_TURN_REPAIR;

      // ── DURABLE FIRST ────────────────────────────────────────────────────
      //
      // The phase can take three minutes, and it used to run BEFORE everything
      // that records the turn. An API restart inside it — every deploy, for any
      // file-changing turn caught in its tail — left the run `running` for good
      // (nothing sweeps them: undo answered 409 for ever), the agent's answer
      // out of the thread, the ledger empty, the turn uncharged and the session
      // size unstored. So the record is written now, when the turn is decided,
      // and the phase can only add to it: `summary.postTurn`, and a repair's
      // calls and words.
      await recordTurn(res, target.containerId);
      await writeAnswer(res);
      const decided = verdictFor(res);
      await closeRun({
        status: decided.status,
        terminationReason: decided.terminationReason,
        costUsd: costOf(res),
        failure: null,
      });
      // ponytail: with repair ON the charge waits for the end of the turn, so
      // the repair's calls are in it (the charge is one-shot per run). A crash
      // in the phase then loses the charge and nothing else; give the repair
      // its own charge if it is ever switched on in production.
      if (!repairs && input.onRunClosed) {
        await Promise.resolve()
          .then(input.onRunClosed)
          .catch((err: unknown) => {
            deps.log.error({ err, runId: input.runId }, 'thread_turn_on_run_closed_failed');
          });
      }

      const phase = async (): Promise<PostTurnReport> => {
        const ran = await runPostTurnPhase(port, {
          workspaceId: input.workspaceId,
          containerId: target.containerId,
          pagesBefore,
          turnSignal: abort.signal,
          writer,
          log: deps.log,
          verification: gateRan ? gate : null,
        });
        if (ran.abandoned) abandoned = Promise.all([abandoned, ran.abandoned]);
        return ran.report;
      };
      postTurn = await phase();
      const repairPrompt = repairs ? renderPostTurnRepairPrompt(postTurn) : null;
      // `spendWinddown`: most of the budget is gone, and a repair is exactly
      // the extra round that pushes a turn over its cap mid-write.
      // `timedOut`: the report is partial, and whatever the phase abandoned may
      // still be restarting the dev server — no agent turn is driven under that.
      if (repairPrompt && res.sessionId && !res.spendWinddown && !postTurn.timedOut && !abort.signal.aborted) {
        const asked = postTurn;
        writer.write('status', { phase: 'working', text: 'Fixing what the checks found' });
        const fix = await driveWith(repairPrompt, res.sessionId, spend.maxSpendUsd - res.spentUsd).catch(
          (err: unknown) => {
            deps.log.warn({ err, runId: input.runId }, 'thread_turn_post_turn_repair_failed');
            return null;
          },
        );
        if (fix && !fix.resumeUnavailable) {
          res = absorbRepair(res, fix);
          // ONE repair. What it left behind is measured again and only reported.
          postTurn = abort.signal.aborted ? asked : await phase();
          postTurn.repair = { outcome: fix.cancelled ? 'cancelled' : fix.outcome };
        }
      }
      writer.write('status', { phase: 'verifying', text: postTurnStatusText(postTurn) });
    }

    // Everything, or — after a post-turn phase — only what a repair added.
    await recordTurn(res, target.containerId);
    const verdict = verdictFor(res);
    outcome = {
      status: verdict.status,
      terminationReason: verdict.terminationReason,
      costUsd: costOf(res),
      sessionId: res.sessionId,
      resumedSession: res.resumedSession,
      visionPrepass,
      recapMessages: coldRecap?.messages ?? 0,
      primerChars,
      postTurn,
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
      recapMessages: coldRecap?.messages ?? 0,
      primerChars,
      postTurn,
    };
  } finally {
    deps.cancelRegistry.release(input.runId);
    input.lease?.signal.removeEventListener('abort', onLeaseLost);
    // Every way out of the turn passes here, including the early return above.
    // `release` never throws.
    if (abandoned) {
      // The lease was taken for exactly the work that is still running. The
      // run closes now — the user has their answer — and the workspace goes
      // back when that work has stopped. See `POST_TURN_ABANDONED_HOLD_MS`.
      deps.log.warn({ workspaceId: input.workspaceId, runId: input.runId }, 'thread_turn_post_turn_work_abandoned');
      void settleWithin(abandoned, POST_TURN_ABANDONED_HOLD_MS, null).then(() => input.lease?.release());
    } else {
      await input.lease?.release();
    }
  }

  // WHAT THE USER IS TOLD, decided once and by one module (`turn-failure.ts`).
  // The raw error — the engine's `errorMessage`, a thrown `err.message` — goes
  // to the log beside this incident id and nowhere a client can read it.
  const failure = turnFailure({
    result: res,
    terminationReason: outcome.terminationReason,
    walletBound: spend.walletBound,
    leaseLost,
    agentMissing,
  });

  // ── Terminals ─────────────────────────────────────────────────────────────
  //
  // Written whatever happened, in the order the contract fixes: the outcome
  // event, then `done`. `done` is what a replay tail stops on, so a turn that
  // ended without one leaves every reader hanging until its own timeout.
  const verdict = res ? verdictFor(res) : null;
  if (verdict?.event === 'run_complete') {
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
  } else if (verdict?.event === 'run_cancelled') {
    writer.write('run_cancelled', {
      runId: input.runId,
      reason: verdict.cancelReason ?? 'user',
      ...(failure ? { failure } : {}),
    });
  } else {
    // `res` null is the turn that threw before the driver returned.
    writer.write('run_error', {
      runId: input.runId,
      code: verdict ? (verdict.errorCode ?? 'engine_failed') : agentMissing ? 'workspace_outdated' : 'turn_failed',
      // `message` is the contract's field "for humans", so it is the title —
      // never the engine's text, which is what used to be sent here.
      message: failure?.title ?? 'The turn did not finish',
      ...(failure ? { failure } : {}),
    });
  }

  // The assistant's own words, into the thread. Written before the run is
  // closed so a client that reacts to the terminal by re-reading the thread
  // finds the message already there. A no-op for what the pre-phase write
  // already stored.
  if (res) await writeAnswer(res);
  if (!durable.text && (outcome.status === 'succeeded' || outcome.status === 'succeeded_with_warnings')) {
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

  await closeRun({
    status: outcome.status,
    terminationReason: outcome.terminationReason,
    costUsd: outcome.costUsd,
    failure,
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
      recapMessages: outcome.recapMessages,
      primerChars: outcome.primerChars,
      ...(postTurn
        ? {
            postTurnPreviewOk: postTurn.preview?.ok ?? null,
            postTurnFindings: postTurn.checks?.findingsTotal ?? null,
            postTurnTimedOut: postTurn.timedOut,
            postTurnRepair: postTurn.repair?.outcome ?? null,
            verifyGiveUps: res?.verification.verify.giveUps ?? 0,
          }
        : {}),
      ...(res?.abortUnconfirmed ? { abortUnconfirmed: true } : {}),
      attachments: attachmentPaths.length,
      calls: res?.calls.length ?? 0,
      durationMs: Date.now() - startedAt,
      maxSpendUsd: spend.maxSpendUsd,
      walletBound: spend.walletBound,
      // The incident id on the user's screen, next to the text they were NOT shown.
      ...(failure
        ? { failureCode: failure.code, incidentId: failure.incidentId, engineError: res?.errorMessage ?? null }
        : {}),
    },
    'thread_turn_finished',
  );

  return outcome;
}
