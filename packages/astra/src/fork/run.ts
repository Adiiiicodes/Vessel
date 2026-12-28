// Running the workers: all children concurrently under a cap, each with its own step / output-token / wall-clock budget, and the runtime cache
// guard of docs/astra-rebuild/24 owner decision 2 (the first worker's first step must hit the parent's prefix, else the fan-out is degraded).
// Every worker start and end is logged and emitted with wall-clock timestamps, so end-to-end time can be computed from the log alone.
// Reasoning and effort are never touched here: a worker runs with exactly the options its copied history and agent carry.
import type { BusEvent } from '../events/index.js';
import { getLog } from '../log/logger.js';
import type { SessionOps } from '../session/ops.js';
import type { MessageWithParts, SessionInfo } from '../store/index.js';
import { emitAstra, setMetadata } from '../workplan/accept.js';
import type { ForkChild } from './fork.js';
import { workerState } from './merge.js';

export interface RunDeps {
  ops: SessionOps;
  /** runs the (already stored) assignment message of a child through the normal prompt path */
  prompt(child: SessionInfo, messageID: string): Promise<MessageWithParts>;
  abort(sessionID: string): Promise<void>;
  /** first-worker-first-step prompt cache share below which the fan-out is degraded */
  minCacheHit: number;
  now(): number;
}

export interface WorkerTimes {
  startedAt: number;
  endedAt: number;
  error?: string;
}

export interface RunResult {
  /** the cache guard tripped (the host decides what to do; running workers are not interrupted) */
  degraded: boolean;
  /** prompt cache share of the first worker step, undefined when no step finished */
  hitShare?: number;
  times: Record<string, WorkerTimes>;
}

interface Live {
  steps: number;
  outputTokens: number;
}

export async function runChildren(deps: RunDeps, parent: SessionInfo, forkId: string, children: ForkChild[], opts: { maxConcurrent: number; launchDelayMs: number }): Promise<RunResult> {
  const { ops } = deps;
  const log = getLog();
  const byID = new Map(children.map((c) => [c.sessionID, c]));
  const live = new Map<string, Live>(children.map((c) => [c.sessionID, { steps: 0, outputTokens: 0 }]));
  const result: RunResult = { degraded: false, times: {} };
  let guarded = false;

  const stop = (child: ForkChild, reason: string): void => {
    const current = ops.store.requireSession(child.sessionID);
    if (typeof current.metadata?.['endReason'] === 'string') return;
    setMetadata(ops, child.sessionID, { endReason: reason });
    log.warn('fork.budget', `worker ${child.unitIds.join(', ')} stopped: ${reason}`, { sessionID: child.sessionID, parent: parent.id, unitIds: child.unitIds, reason });
    void deps.abort(child.sessionID).catch(() => undefined);
  };

  const unsubscribe = ops.bus.subscribe((event: BusEvent) => {
    if (event.type !== 'message.part.updated') return;
    const { part } = event.properties as { part: { type: string; sessionID: string; reason?: string; tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } } };
    const child = byID.get(part.sessionID);
    if (part.type !== 'step-finish' || !child || !part.tokens) return;
    const state = live.get(child.sessionID) as Live;
    state.steps++;
    state.outputTokens += part.tokens.output + part.tokens.reasoning;
    if (!guarded) {
      guarded = true;
      const prompt = part.tokens.cache.read + part.tokens.input + part.tokens.cache.write;
      const share = prompt > 0 ? part.tokens.cache.read / prompt : 0;
      result.hitShare = share;
      result.degraded = share < deps.minCacheHit;
      emitAstra(ops, 'astra.fanout.cache', { sessionID: parent.id, forkId, workerSessionID: child.sessionID, unitIds: child.unitIds, hitShare: share, threshold: deps.minCacheHit, degraded: result.degraded }, deps.now());
      const text = `fan-out cache: first worker step hit ${(share * 100).toFixed(1)}% of its prompt (threshold ${(deps.minCacheHit * 100).toFixed(0)}%)`;
      if (result.degraded) log.warn('fork.cache', `${text}: fan-out degraded`, { sessionID: child.sessionID, parent: parent.id, forkId, hitShare: share, degraded: true });
      else log.info('fork.cache', text, { sessionID: child.sessionID, parent: parent.id, forkId, hitShare: share, degraded: false });
    }
    // a step that ended the turn ('stop') is not cut short: only a worker that is about to take another step is stopped
    if (part.reason === 'stop') return;
    if (state.steps >= child.budget.maxSteps) stop(child, `step limit ${child.budget.maxSteps} reached`);
    else if (state.outputTokens >= child.budget.maxOutputTokens) stop(child, `output token limit ${child.budget.maxOutputTokens} reached`);
  });

  const runOne = async (child: ForkChild): Promise<void> => {
    const startedAt = deps.now();
    const session = ops.store.requireSession(child.sessionID);
    const unit = child.unitIds.join(', ');
    log.info('fork.spawn', `worker ${unit} started (budget ${child.budget.maxSteps} steps, ${Math.round(child.budget.timeoutMs / 1000)} s)`, { sessionID: child.sessionID, parent: parent.id, forkId, unitIds: child.unitIds, agent: session.agent, startedAt: new Date(startedAt).toISOString(), startedAtMs: startedAt });
    emitAstra(ops, 'astra.fork.worker', { sessionID: parent.id, forkId, workerSessionID: child.sessionID, unitIds: child.unitIds, phase: 'started' }, startedAt);
    const timer = setTimeout(() => stop(child, `timeout after ${Math.round(child.budget.timeoutMs / 1000)}s`), child.budget.timeoutMs);
    let error: string | undefined;
    try {
      await deps.prompt(session, child.assignmentMessageID);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(timer);
    }
    const endedAt = deps.now();
    result.times[child.sessionID] = { startedAt, endedAt, ...(error === undefined ? {} : { error }) };
    const state = workerState(ops.store, ops.store.requireSession(child.sessionID));
    const outcome = error === undefined ? state.outcome : 'failed';
    const fields = { sessionID: child.sessionID, parent: parent.id, forkId, unitIds: child.unitIds, outcome, steps: state.steps, costUsd: state.costUsd, startedAt: new Date(startedAt).toISOString(), endedAt: new Date(endedAt).toISOString(), startedAtMs: startedAt, endedAtMs: endedAt, durationMs: endedAt - startedAt, ...(state.reason ?? error ? { reason: state.reason ?? error } : {}) };
    const text = `worker ${unit} finished: ${outcome}, ${state.steps} steps, $${state.costUsd.toFixed(4)}, ${((endedAt - startedAt) / 1000).toFixed(1)} s${fields.reason ? ` (${String(fields.reason)})` : ''}`;
    if (outcome === 'ok') log.info('fork.finish', text, fields);
    else log.warn('fork.finish', text, fields);
    emitAstra(ops, 'astra.fork.worker', { sessionID: parent.id, forkId, workerSessionID: child.sessionID, unitIds: child.unitIds, phase: 'finished', outcome, steps: state.steps, costUsd: state.costUsd, durationMs: endedAt - startedAt, ...(fields.reason ? { reason: fields.reason } : {}) }, endedAt);
  };

  try {
    if (opts.launchDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, opts.launchDelayMs));
    const queue = [...children];
    const pool = Array.from({ length: Math.max(1, Math.min(opts.maxConcurrent, queue.length)) }, async () => {
      for (let child = queue.shift(); child; child = queue.shift()) await runOne(child);
    });
    await Promise.all(pool);
  } finally {
    unsubscribe();
  }
  return result;
}
