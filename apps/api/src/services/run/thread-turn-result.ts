// thread-turn-result.ts — how a driven thread turn ENDED, and its ledger.
//
// The classification of a driver result and the write of its per-call ledger.
// Split out of `thread-turn.ts`, which calls both once the driver has returned.

import type { AstraRunResult } from '../controller/types.js';
import type { LlmCallRow } from '../usage/llm-usage.repository.js';
import type { RunStatus, RunTerminationReason } from '../workspace/run.repository.js';
import { TURN_ARMS } from './thread-policy.js';
import type { ThreadTurnDeps, ThreadTurnInput } from './thread-turn.types.js';

/** Why a run stopped, in the stream contract's `RunCancelReason` vocabulary. */
type CancelReason = 'user' | 'disconnect' | 'spend_cap' | 'no_progress' | 'shutdown';

/**
 * Read the turn's per-call ledger into `llm_call_events`.
 *
 * Best-effort — a telemetry failure must never fail a turn that has already
 * done its work — but LOUD when a completed turn has nothing to write, because
 * that silence is precisely how refine 857a7925 billed a user two credits for a
 * turn with no trace of it anywhere.
 */
export async function recordLedger(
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
      // …unless the PROVIDER is why it stalled (the retry-streak arm): the
      // driver's own code then, so the run is not filed with the model stalls.
      errorCode: res.providerFailure?.code ?? 'timeout',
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
      // A rejected key or an empty provider balance used to land here as the
      // generic code, indistinguishable from an engine crash.
      errorCode: res.providerFailure?.code ?? 'engine_failed',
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
