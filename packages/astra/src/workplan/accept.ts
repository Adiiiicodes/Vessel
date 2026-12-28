// Accepting a plan: validate, write stubs, store on the session, announce. One function behind both `submit_plan` (the model) and
// `PUT /session/:id/workplan` (the host, for dual lanes), so the two can never disagree about what a valid plan is.
import { newEventId } from '../ids/index.js';
import type { EventType } from '../events/index.js';
import { hostChecksOf } from '../guard/acceptance.js';
import { getLog } from '../log/logger.js';
import type { SessionOps } from '../session/ops.js';
import type { JsonRecord, SessionInfo } from '../store/index.js';
import { listFiles } from './files.js';
import { planSchedule, type Schedule } from './schedule.js';
import { parsePlan, type WorkPlan } from './schema.js';
import { writeStubs } from './stubs.js';
import { validatePlan } from './validate.js';

/** Additive bus event (a new `type` needs no change to events/types.ts); every record carries wall-clock `at` for end-to-end timing. */
export function emitAstra(ops: SessionOps, type: string, properties: Record<string, unknown>, now = Date.now()): void {
  ops.bus.emit({ id: newEventId(), type: type as EventType, properties: { ...properties, at: new Date(now).toISOString(), atMs: now } as never, location: { directory: ops.directory } });
}

/** Merge into the session's metadata (a patch replaces the whole object). */
export function setMetadata(ops: SessionOps, sessionID: string, patch: JsonRecord): SessionInfo {
  const current = ops.store.requireSession(sessionID).metadata ?? {};
  return ops.patchSession(sessionID, { metadata: { ...current, ...patch } });
}

export const storedPlan = (session: SessionInfo): WorkPlan | undefined => session.metadata?.['workplan'] as WorkPlan | undefined;

export type AcceptResult =
  | { ok: true; plan: WorkPlan; schedule: Schedule; stubs: { created: string[]; existing: string[] } }
  | { ok: false; errors: string[] };

export function acceptPlan(input: { ops: SessionOps; session: SessionInfo; raw: unknown; maxWorkers: number; now?: number }): AcceptResult {
  const { ops, session } = input;
  const now = input.now ?? Date.now();
  const reject = (errors: string[]): AcceptResult => {
    emitAstra(ops, 'astra.workplan.rejected', { sessionID: session.id, errors }, now);
    getLog().warn('workplan.rejected', `work plan rejected (${errors.length} problem${errors.length === 1 ? '' : 's'}): ${errors[0] ?? ''}`, { sessionID: session.id, errors });
    return { ok: false, errors };
  };
  const parsed = parsePlan(input.raw);
  if ('errors' in parsed) return reject(parsed.errors);
  const plan = parsed.plan;
  const hostRoutes = hostChecksOf(ops.store.listMessages(session.id))?.acceptance.flatMap((p) => (p.kind === 'route' ? [p.route] : []));
  const errors = validatePlan(plan, { files: listFiles(session.directory), hostRoutes });
  if (errors.length > 0) return reject(errors);

  const stubs = writeStubs(plan, session.directory);
  const schedule = planSchedule(plan, { maxWorkers: input.maxWorkers });
  setMetadata(ops, session.id, { workplan: plan as unknown as JsonRecord, workplanAt: now });
  emitAstra(
    ops,
    'astra.workplan.accepted',
    { sessionID: session.id, lane: plan.lane, units: plan.units.map((u) => ({ id: u.id, title: u.title, kind: u.kind, estOutputTokens: u.estOutputTokens })), mode: schedule.mode, k: schedule.k, groups: schedule.groups, stubs: stubs.created },
    now,
  );
  getLog().info('workplan.accepted', `work plan accepted: ${plan.units.length} units, ${schedule.mode === 'fanout' ? `fan-out k=${schedule.k}` : 'single mode'}, ${stubs.created.length} stubs`, {
    sessionID: session.id,
    units: plan.units.map((u) => u.id),
    mode: schedule.mode,
    k: schedule.k,
    stubs: stubs.created.length,
  });
  return { ok: true, plan, schedule, stubs };
}
