// P3-D1 subagent roster (subagent/roster.ts). With `agents.roster` the instance gets a `Roster` (budgets, concurrency cap) that the
// subagent runner and the loop consult, and ONE short persisted instruction says when to call `reviewer` and `oracle`. The
// instruction goes through `ctx.append` in `postStep` exactly like the batching nudge (append-only history, so no stored cache unit
// changes; a requestPrepare patch could be dropped by cacheStable). Text lives here so it is identical under every prompt set.
import { Roster, parseRosterPolicy } from '../../subagent/roster.js';
import type { Installer } from './index.js';

export const ROSTER_KIND = 'roster';
const SKIP_AGENTS = new Set(['plan', 'answer']);

export const ROSTER_INSTRUCTION =
  'Subagents are available through the task tool. Before you finish a large build (several pages or components), call reviewer once with the brief and the list of files you changed, then fix every blocker and major finding it reports. ' +
  'If the same error is still there after two of your own fix attempts, call oracle once with the exact error, what you tried and the relevant code, and follow its fix plan. Do not call either for a small change.';

export const install: Installer = (registry, features, log, phase2) => {
  if (!features.agents.roster) return;
  phase2.roster = new Roster(parseRosterPolicy(features.raw['roster']));
  registry.register('roster-instruction', {
    postStep(ctx, step) {
      if (step.kind === 'child') phase2.roster?.noteStep(ctx.sessionID, step);
      if (step.kind !== 'step' || step.toolCalls.length === 0 || SKIP_AGENTS.has(ctx.agent)) return;
      // only an agent that was actually offered the roster (a lane that denies `task` never sees it)
      const task = step.request.tools.find((t) => t.id === 'task');
      if (!task || !/\breviewer\b/.test(task.description ?? '')) return;
      // once per session: the stored history is the memory, so a restart or a resume never repeats it
      if (ctx.messages().some((m) => m.parts.some((p) => p.type === 'text' && p.metadata?.['astra_hook'] === ROSTER_KIND))) return;
      ctx.append(ROSTER_INSTRUCTION, { kind: ROSTER_KIND });
      log('info', 'roster: usage instruction appended', { sessionID: ctx.sessionID });
    },
  });
};
