// The orchestration operations behind `PUT /session/:id/workplan`, `POST /session/:id/fork`, `/fork/run` and `/fork/join`
// (docs/astra-rebuild/24, harness side). The host decides WHEN to fan out; this decides whether it is allowed, does the fork, runs the
// workers under their budgets, audits the tree, and appends the full-context merge to the parent. Nothing here runs with the flags off:
// the routes answer 404 before reaching it.
import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newMessageId, newPartId } from '../ids/index.js';
import { getLog } from '../log/logger.js';
import { orchestrationBlockers, type Features } from '../phase2/features.js';
import type { SessionOps } from '../session/ops.js';
import type { SessionInfo, UserMessage } from '../store/index.js';
import { acceptPlan, emitAstra, setMetadata, storedPlan } from '../workplan/accept.js';
import { MAX_WORKERS_CEILING, planSchedule } from '../workplan/schedule.js';
import type { Unit } from '../workplan/schema.js';
import { createForks, ForkError, type ForkBudget, type ForkChild } from './fork.js';
import { mergeParts, workerState, type Violation, type WorkerState } from './merge.js';
import { runChildren, type RunDeps, type RunResult } from './run.js';
import { auditAndRestore, dropSnapshot, takeSnapshot } from './snapshot.js';
import { FORK_JOIN_META, workerWritable } from './worker.js';

export { ForkError };

export interface OrchestrationEnv {
  ops: SessionOps;
  features: Features;
  worktree: string;
  /** scratch space for the pre-fork snapshot */
  tmpDir?: string;
  /** whether the session is idle (no running turn) */
  idle(sessionID: string): boolean;
  prompt: RunDeps['prompt'];
  abort: RunDeps['abort'];
  now?: () => number;
}

export interface ForkRequest {
  groups?: { unitIds: string[] }[] | undefined;
  forkId?: string | undefined;
  maxSteps?: number | undefined;
  maxOutputTokens?: number | undefined;
  timeoutMs?: number | undefined;
  maxConcurrent?: number | undefined;
}

const now = (env: OrchestrationEnv): number => (env.now ?? Date.now)();

function arm(env: OrchestrationEnv, need: 'plan' | 'fork', sessionID: string): void {
  const blockers = orchestrationBlockers(env.features, need);
  if (blockers.length === 0) return;
  if (!env.features.orchestration[need]) throw new ForkError(404, 'not_found', `orchestration.${need} is off`);
  getLog().warn('fork.skipped', `orchestration.${need} cannot arm: ${blockers.join('; ')}`, { sessionID, reasons: blockers });
  throw new ForkError(409, 'not_armed', `orchestration.${need} cannot arm: ${blockers.join('; ')}`, { reasons: blockers });
}

function requireRoot(session: SessionInfo): void {
  if (session.metadata?.['role'] === 'worker') throw new ForkError(409, 'worker_session', 'A worker session cannot plan or fork.');
}

const childrenOf = (ops: SessionOps, parentID: string, forkId: string): SessionInfo[] => ops.store.listChildren(parentID).filter((c) => c.metadata?.['forkId'] === forkId).reverse();

// ---- PUT /session/:id/workplan ----

export function putWorkplan(env: OrchestrationEnv, session: SessionInfo, body: unknown): unknown {
  arm(env, 'plan', session.id);
  requireRoot(session);
  if (env.ops.store.listChildren(session.id).some((c) => c.metadata?.['forkId'] !== undefined)) throw new ForkError(409, 'fork_started', 'Workers already started from the current plan; it cannot be replaced.');
  const result = acceptPlan({ ops: env.ops, session, raw: body, maxWorkers: env.features.orchestration.maxWorkers, now: now(env) });
  if (!result.ok) throw new ForkError(422, 'workplan_invalid', 'The work plan is invalid.', { errors: result.errors });
  return { accepted: true, mode: result.schedule.mode, k: result.schedule.k, groups: result.schedule.groups, stubs: result.stubs.created };
}

// ---- POST /session/:id/fork ----

const clampInt = (value: number | undefined, fallback: number): number => (value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback);

/** Per group: wall clock 3x the estimate at 70 tok/s (180 s to 12 min), output tokens 3x the estimate (floor 6k), 40 steps (docs/astra-rebuild/24 5.3). */
export function budgetFor(units: readonly Unit[], request: ForkRequest): ForkBudget {
  const est = units.reduce((s, u) => s + u.estOutputTokens, 0);
  return {
    maxSteps: clampInt(request.maxSteps, 40),
    maxOutputTokens: clampInt(request.maxOutputTokens, Math.max(6000, est * 3)),
    timeoutMs: clampInt(request.timeoutMs, Math.min(720_000, Math.max(180_000, Math.round((3 * est) / 70) * 1000))),
  };
}

function resolveGroups(env: OrchestrationEnv, session: SessionInfo, request: ForkRequest): { groups: string[][]; budgets: ForkBudget[] } {
  const plan = storedPlan(session);
  if (!plan) throw new ForkError(409, 'no_plan', 'The session has no accepted work plan.');
  let groups = request.groups?.map((g) => g.unitIds);
  if (!groups) {
    const schedule = planSchedule(plan, { maxWorkers: env.features.orchestration.maxWorkers });
    if (schedule.mode === 'single') throw new ForkError(422, 'below_threshold', 'The plan is below the fan-out threshold; build it in the parent, or pass groups explicitly.');
    groups = schedule.groups;
  }
  const byId = new Map(plan.units.map((u) => [u.id, u]));
  const seen = new Set<string>();
  if (groups.length < 1 || groups.length > MAX_WORKERS_CEILING) throw new ForkError(422, 'bad_groups', `A fork needs 1 to ${MAX_WORKERS_CEILING} workers, got ${groups.length}.`);
  for (const ids of groups) {
    if (ids.length === 0) throw new ForkError(422, 'bad_groups', 'A worker needs at least one unit.');
    for (const id of ids) {
      if (!byId.has(id)) throw new ForkError(422, 'bad_groups', `Unknown unit "${id}".`);
      if (seen.has(id)) throw new ForkError(422, 'bad_groups', `Unit "${id}" is in more than one worker.`);
      seen.add(id);
    }
  }
  return { groups, budgets: groups.map((ids) => budgetFor(ids.map((id) => byId.get(id) as Unit), request)) };
}

export function forkCreate(env: OrchestrationEnv, session: SessionInfo, request: ForkRequest): { forkId: string; children: ForkChild[] } {
  arm(env, 'fork', session.id);
  requireRoot(session);
  if (!env.idle(session.id)) throw new ForkError(409, 'parent_busy', 'The parent session is running a turn; fork when it is idle.');
  const plan = storedPlan(session);
  if (!plan) throw new ForkError(409, 'no_plan', 'The session has no accepted work plan.');
  const { groups, budgets } = resolveGroups(env, session, request);
  const at = now(env);
  const base = env.tmpDir ?? os.tmpdir();
  mkdirSync(base, { recursive: true });
  const snapshotDir = mkdtempSync(path.join(base, 'astra-fork-'));
  const files = takeSnapshot(session.directory, snapshotDir);
  const created = createForks({ ops: env.ops, parent: session, plan, groups, budgets, worktree: env.worktree, snapshotDir, now: at });
  const forks = { ...((session.metadata?.['forks'] as Record<string, unknown> | undefined) ?? {}), [created.forkId]: { snapshotDir, createdAt: at, children: created.children.map((c) => c.sessionID) } };
  setMetadata(env.ops, session.id, { forks });
  const planAt = Number(session.metadata?.['workplanAt']);
  const foundationEnd = [...env.ops.store.listMessages(session.id)].reverse().find((m) => m.info.role === 'assistant')?.info;
  const foundationEndedAt = foundationEnd?.role === 'assistant' ? foundationEnd.time.completed : undefined;
  const timing = { ...(Number.isFinite(planAt) ? { planAcceptedAtMs: planAt } : {}), ...(foundationEndedAt === undefined ? {} : { foundationEndedAtMs: foundationEndedAt }), forkedAtMs: at };
  emitAstra(env.ops, 'astra.fork.started', { sessionID: session.id, forkId: created.forkId, k: created.children.length, groups, children: created.children.map((c) => ({ sessionID: c.sessionID, unitIds: c.unitIds })), snapshotFiles: files, ...timing }, at);
  getLog().info('fork.created', `fork ${created.forkId}: ${created.children.length} workers (${groups.map((g) => g.join('+')).join(' | ')}), snapshot ${files} files`, {
    sessionID: session.id,
    forkId: created.forkId,
    k: created.children.length,
    groups,
    ...timing,
    ...(foundationEndedAt !== undefined && Number.isFinite(planAt) ? { foundationMs: foundationEndedAt - planAt } : {}),
  });
  return created;
}

// ---- join and merge ----

interface WorkerReport {
  sessionID: string;
  unitIds: string[];
  outcome: string;
  reason?: string;
  steps: number;
  costUsd: number;
  outputTokens: number;
  startedAt?: number;
  endedAt?: number;
}

export interface JoinResult {
  forkId: string;
  alreadyJoined: boolean;
  mergeMessageID: string;
  workers: WorkerReport[];
  violations: Violation[];
  degraded?: boolean;
  hitShare?: number;
}

function attribution(env: OrchestrationEnv, children: SessionInfo[], rel: string): string[] {
  const hits: string[] = [];
  for (const child of children) {
    const mentioned = env.ops.store.listMessages(child.id).some((m) => m.parts.some((p) => p.type === 'tool' && JSON.stringify(p.state.input).replace(/\\\\/g, '/').includes(rel)));
    if (mentioned) hits.push(...((child.metadata?.['unitIds'] as string[] | undefined) ?? []));
  }
  return hits;
}

export function forkJoin(env: OrchestrationEnv, session: SessionInfo, forkId: string, run?: RunResult): JoinResult {
  arm(env, 'fork', session.id);
  const { ops } = env;
  const plan = storedPlan(session);
  const record = (session.metadata?.['forks'] as Record<string, { snapshotDir: string; joined?: { messageID: string } }> | undefined)?.[forkId];
  if (!plan || !record) throw new ForkError(404, 'not_found', `Unknown fork: ${forkId}`);
  if (record.joined) return { forkId, alreadyJoined: true, mergeMessageID: record.joined.messageID, workers: [], violations: [] };
  if (!env.idle(session.id)) throw new ForkError(409, 'parent_busy', 'The parent session is running a turn; join when it is idle.');
  const children = childrenOf(ops, session.id, forkId);
  if (children.some((c) => !env.idle(c.id))) throw new ForkError(409, 'worker_running', 'A worker is still running.');

  const at = now(env);
  const byId = new Map(plan.units.map((u) => [u.id, u]));
  const unitIdsOf = (c: SessionInfo): string[] => (c.metadata?.['unitIds'] as string[] | undefined) ?? [];
  const allowed = children.flatMap((c) => workerWritable(unitIdsOf(c), unitIdsOf(c).flatMap((id) => byId.get(id)?.owns ?? [])));
  const violations: Violation[] = auditAndRestore(session.directory, record.snapshotDir, allowed).map((v) => ({ ...v, units: attribution(env, children, v.path) }));

  const states: { child: SessionInfo; unitIds: string[]; state: WorkerState }[] = children.map((child) => ({ child, unitIds: unitIdsOf(child), state: workerState(ops.store, child) }));
  const texts = mergeParts(plan, states.map((s) => ({ unitIds: s.unitIds, state: s.state })), violations, session.directory);

  // append-only, under the process-wide append lock's invariant (the parent is idle, so nothing else writes its history now)
  const lastUser = [...ops.store.listMessages(session.id)].reverse().find((m) => m.info.role === 'user')?.info as UserMessage;
  const info: UserMessage = { id: newMessageId(), role: 'user', sessionID: session.id, time: { created: at }, agent: lastUser.agent, model: { ...lastUser.model } };
  ops.updateMessage(info);
  for (const text of texts) {
    ops.updatePart({ id: newPartId(), messageID: info.id, sessionID: session.id, type: 'text', synthetic: true, text, time: { start: at, end: at }, metadata: { [FORK_JOIN_META]: forkId } });
  }
  const forks = { ...(session.metadata?.['forks'] as Record<string, unknown>), [forkId]: { ...record, joined: { messageID: info.id, at } } };
  setMetadata(ops, session.id, { forks });
  dropSnapshot(record.snapshotDir);

  const workers: WorkerReport[] = states.map(({ child, unitIds, state }) => {
    const times = run?.times[child.id];
    return { sessionID: child.id, unitIds, outcome: state.outcome, ...(state.reason === undefined ? {} : { reason: state.reason }), steps: state.steps, costUsd: state.costUsd, outputTokens: state.outputTokens, ...(times ? { startedAt: times.startedAt, endedAt: times.endedAt } : {}) };
  });
  const failed = workers.filter((w) => w.outcome !== 'ok').length;
  emitAstra(ops, 'astra.fork.joined', { sessionID: session.id, forkId, mergeMessageID: info.id, workers, violations, parts: texts.length, mergeAtMs: at, integrationStartsAtMs: at, ...(run ? { degraded: run.degraded } : {}) }, at);
  getLog().info('fork.merge', `fork ${forkId} merged: ${workers.length} workers (${failed} not ok), ${violations.length} violations restored, ${texts.length} parts, ${texts.reduce((n, t) => n + t.length, 0)} chars appended`, {
    sessionID: session.id,
    forkId,
    mergeMessageID: info.id,
    workers: workers.map((w) => ({ unitIds: w.unitIds, outcome: w.outcome })),
    violations: violations.length,
    mergedAt: new Date(at).toISOString(),
    mergedAtMs: at,
  });
  return { forkId, alreadyJoined: false, mergeMessageID: info.id, workers, violations, ...(run ? { degraded: run.degraded, ...(run.hitShare === undefined ? {} : { hitShare: run.hitShare }) } : {}) };
}

// ---- POST /session/:id/fork/run ----

export async function forkRun(env: OrchestrationEnv, session: SessionInfo, request: ForkRequest): Promise<JoinResult> {
  let forkId = request.forkId;
  let children: ForkChild[];
  if (forkId) {
    arm(env, 'fork', session.id);
    const existing = childrenOf(env.ops, session.id, forkId);
    if (existing.length === 0) throw new ForkError(404, 'not_found', `Unknown fork: ${forkId}`);
    children = existing.map((c) => ({ sessionID: c.id, unitIds: c.metadata?.['unitIds'] as string[], assignmentMessageID: String(c.metadata?.['assignmentMessageID']), budget: c.metadata?.['budget'] as ForkBudget }));
  } else {
    const created = forkCreate(env, session, request);
    forkId = created.forkId;
    children = created.children;
  }
  const fresh = env.ops.store.requireSession(session.id);
  const run = await runChildren(
    { ops: env.ops, prompt: env.prompt, abort: env.abort, minCacheHit: env.features.orchestration.minCacheHit, now: () => now(env) },
    fresh,
    forkId,
    children,
    { maxConcurrent: Math.min(MAX_WORKERS_CEILING, clampInt(request.maxConcurrent, env.features.orchestration.maxWorkers)), launchDelayMs: env.features.orchestration.launchDelayMs },
  );
  return forkJoin(env, env.ops.store.requireSession(session.id), forkId, run);
}
