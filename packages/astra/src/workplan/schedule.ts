// The fan-out decision (docs/astra-rebuild/24 section 4.3): pure, from the plan's own estimates.
import type { WorkPlan } from './schema.js';

export const MAX_WORKERS_CEILING = 6;
export const MIN_UNIT_TOKENS = 2500;
export const MIN_TOTAL_TOKENS = 10_000;
const TOKENS_PER_WORKER = 5000;

export interface Schedule {
  mode: 'single' | 'fanout';
  k: number;
  /** unit ids per worker, in plan order inside a group; empty in single mode */
  groups: string[][];
}

/** Units linked by `dependsOn` must run in one worker, in order (waves without a second fork round). */
function components(plan: WorkPlan): string[][] {
  const parent = new Map(plan.units.map((u) => [u.id, u.id]));
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r) as string;
    parent.set(x, r);
    return r;
  };
  for (const u of plan.units) for (const d of u.dependsOn ?? []) if (parent.has(d)) parent.set(find(u.id), find(d));
  const groups = new Map<string, string[]>();
  for (const u of plan.units) {
    const root = find(u.id);
    groups.set(root, [...(groups.get(root) ?? []), u.id]);
  }
  return [...groups.values()];
}

export function planSchedule(plan: WorkPlan, opts: { maxWorkers?: number; minUnitTokens?: number } = {}): Schedule {
  const maxWorkers = Math.min(MAX_WORKERS_CEILING, Math.max(1, opts.maxWorkers ?? 3));
  const minUnit = opts.minUnitTokens ?? MIN_UNIT_TOKENS;
  const est = new Map(plan.units.map((u) => [u.id, u.estOutputTokens]));
  const total = plan.units.reduce((sum, u) => sum + u.estOutputTokens, 0);
  const comps = components(plan);
  const eligible = comps.filter((c) => c.reduce((s, id) => s + (est.get(id) ?? 0), 0) >= minUnit).length;
  if (eligible < 2 || total < MIN_TOTAL_TOKENS) return { mode: 'single', k: 0, groups: [] };

  const k = Math.min(maxWorkers, eligible, Math.ceil(total / TOKENS_PER_WORKER));
  const weight = (c: string[]): number => c.reduce((s, id) => s + (est.get(id) ?? 0), 0);
  // longest-processing-time first onto the lightest group; ties keep plan order so the result is deterministic
  const order = new Map(plan.units.map((u, i) => [u.id, i]));
  const sorted = [...comps].sort((a, b) => weight(b) - weight(a) || (order.get(a[0] as string) ?? 0) - (order.get(b[0] as string) ?? 0));
  const bins: { ids: string[]; load: number }[] = Array.from({ length: k }, () => ({ ids: [], load: 0 }));
  for (const c of sorted) {
    const bin = bins.reduce((best, b) => (b.load < best.load ? b : best));
    bin.ids.push(...c);
    bin.load += weight(c);
  }
  const groups = bins
    .map((b) => b.ids.sort((x, y) => (order.get(x) ?? 0) - (order.get(y) ?? 0)))
    .sort((a, b) => (order.get(a[0] as string) ?? 0) - (order.get(b[0] as string) ?? 0));
  return { mode: 'fanout', k, groups };
}
