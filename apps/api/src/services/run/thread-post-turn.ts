// thread-post-turn.ts — what follows a thread turn that CHANGED FILES.
//
// The bounded post-turn phase (preview ladder, then the model-free checks), its
// time limits, and the fold of a repair turn into the turn it repaired. Split
// out of `thread-turn.ts`, which decides WHEN the phase runs.

import type { AstraRunResult } from '../controller/types.js';
import type { FastifyBaseLogger } from 'fastify';
import {
  capPostTurnFindings,
  THREAD_POST_TURN_BUDGET_MS,
  type PostTurnReport,
} from './thread-policy.js';
import type { PostTurnPort, TurnFrameWriter } from './thread-turn.types.js';

/**
 * How long the page baseline may take before the turn starts without one.
 * It is one `find`; the exec underneath has no timeout of its own, and a hung
 * container must cost the no-regression check, not the user's turn.
 */
export const PAGE_BASELINE_TIMEOUT_MS = 5_000;

/**
 * How long the workspace's turn slot is kept for post-turn work that outlived
 * its budget.
 *
 * The phase returns at its deadline but cannot kill what it started: a forced
 * or clean dev-server boot is an exec with no timeout, and it keeps wiping the
 * dist directory and restarting the server after the run has closed. Giving the
 * workspace to the next turn under that is two boots contending for the preview
 * port, and a broken-preview report on a turn that did not break it. So the
 * slot is held until the abandoned work settles — and no longer than this,
 * because an exec that never returns must not lock a workspace for good. Five
 * minutes covers a clean boot that reinstalls dependencies.
 */
export const POST_TURN_ABANDONED_HOLD_MS = 300_000;

/** `promise`, or `fallback` if it has not settled (or has rejected) in `ms`. */
export function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * A repair turn's cost and words, folded into the turn it repaired.
 *
 * Only what is ADDITIVE moves: the calls (re-indexed, the ledger keys on
 * `call_index` within a run), the spend, the session's new size and what the
 * agent said. Every verdict field — outcome, cancelled, timedOut, errorMessage —
 * stays the first turn's, which is how a repair that fails cannot fail a turn
 * that succeeded. `promptMessageId` stays too: undoing the run reverts to the
 * user's message, taking the repair with it.
 */
export function absorbRepair(turn: AstraRunResult, fix: AstraRunResult): AstraRunResult {
  return {
    ...turn,
    calls: [...turn.calls, ...fix.calls.map((c, i) => ({ ...c, callIndex: turn.calls.length + i }))],
    spentUsd: turn.spentUsd + fix.spentUsd,
    tokens: {
      input: turn.tokens.input + fix.tokens.input,
      output: turn.tokens.output + fix.tokens.output,
      reasoning: turn.tokens.reasoning + fix.tokens.reasoning,
      cache: {
        read: turn.tokens.cache.read + fix.tokens.cache.read,
        write: turn.tokens.cache.write + fix.tokens.cache.write,
      },
    },
    contextTokens: fix.contextTokens || turn.contextTokens,
    text: [turn.text.trim(), fix.text.trim()].filter(Boolean).join('\n\n'),
  };
}

/**
 * The post-turn phase: preview ladder, then the checks, inside ONE budget.
 *
 * Never throws and returns by the deadline whatever the port is doing — the
 * exec under both halves has no timeout of its own. Work still running at the
 * deadline is told to stop through `signal` and its late result is dropped, so
 * it cannot write a frame after `done` or change a report already stored.
 *
 * Being told to stop is not having stopped: `abandoned` is that work, still
 * running in the container, for the caller to keep the workspace's turn slot
 * over. Null when everything had settled.
 */
export async function runPostTurnPhase(
  port: PostTurnPort,
  spec: {
    workspaceId: string;
    containerId: string;
    pagesBefore: readonly string[] | null;
    turnSignal: AbortSignal;
    writer: TurnFrameWriter;
    log: FastifyBaseLogger;
    verification: PostTurnReport['verification'];
  },
): Promise<{ report: PostTurnReport; abandoned: Promise<void> | null }> {
  const budgetMs = port.budgetMs ?? THREAD_POST_TURN_BUDGET_MS;
  const started = Date.now();
  const report: PostTurnReport = {
    verification: spec.verification,
    preview: null,
    checks: null,
    timedOut: false,
  };
  const phase = new AbortController();
  const stop = (): void => phase.abort();
  if (spec.turnSignal.aborted) stop();
  else spec.turnSignal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, budgetMs);
  const stopped = new Promise<void>((resolve) => {
    if (phase.signal.aborted) resolve();
    else phase.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const ids = { workspaceId: spec.workspaceId, containerId: spec.containerId };

  const work = async (): Promise<void> => {
    spec.writer.write('status', { phase: 'verifying', text: 'Checking the preview' });
    // Each half on its own: a ladder that throws must not cost the checks.
    const preview = await port
      .ensurePreview({ ...ids, signal: phase.signal, budgetMs: Math.floor(budgetMs / 2) })
      .catch((err: unknown) => {
        spec.log.warn({ err, ...ids }, 'thread_turn_post_turn_preview_failed');
        return null;
      });
    if (phase.signal.aborted) return;
    if (preview) {
      report.preview = {
        ok: preview.ok,
        rungReached: preview.rungReached,
        reason: preview.reason,
        notBootable: preview.notBootable,
      };
    }
    spec.writer.write('status', { phase: 'verifying', text: 'Checking the app' });
    const checks = await port
      .runChecks({
        ...ids,
        pagesBefore: spec.pagesBefore,
        abortSignal: phase.signal,
        budgetMs: Math.max(1, budgetMs - (Date.now() - started)),
      })
      .catch((err: unknown) => {
        spec.log.warn({ err, ...ids }, 'thread_turn_post_turn_checks_failed');
        return null;
      });
    if (phase.signal.aborted || !checks) return;
    report.checks = {
      ran: checks.ran,
      findings: capPostTurnFindings(checks.findings),
      findingsTotal: checks.findings.length,
      skipped: checks.skipped,
    };
  };

  let settled = false;
  const running = work()
    .catch(() => undefined)
    .then(() => {
      settled = true;
    });
  await Promise.race([running, stopped]);
  clearTimeout(timer);
  spec.turnSignal.removeEventListener('abort', stop);
  // The deadline, as opposed to the user's Stop or a lost workspace.
  report.timedOut = phase.signal.aborted && !spec.turnSignal.aborted;
  phase.abort();
  return { report, abandoned: settled ? null : running };
}
