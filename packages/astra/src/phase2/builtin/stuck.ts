// B1-C stuck detector (09 section 6.1). Installed only with `guard.stuck`; thresholds come from `experimental.astra.stuck`
// (see guard/stuck.ts). `postTool` feeds the detector, `postStep` delivers the escalation: a synthetic nudge message, or at the
// last level the end of the turn with a `StuckLoopError`.
import { parseStuckConfig, StuckDetector } from '../../guard/stuck.js';
import type { HookContext } from '../hooks.js';
import type { Installer } from './index.js';

export const STUCK_ERROR_NAME = 'StuckLoopError';

interface State {
  detector: StuckDetector;
  step: number;
  /** set at the abort level: later tool calls of the turn are refused until the turn really ends */
  halted: boolean;
}

export const install: Installer = (registry, features) => {
  if (!features.guard.stuck) return;
  const config = parseStuckConfig(features.raw['stuck']);
  const states = new Map<string, State>();
  // A turn restarts the loop's step counter; ponytail: a one-step turn after a one-step turn reuses the state, harmless (window of 12).
  const stateOf = (ctx: HookContext): State => {
    let state = states.get(ctx.sessionID);
    if (!state || ctx.step < state.step) {
      state = { detector: new StuckDetector(config), step: ctx.step, halted: false };
      states.set(ctx.sessionID, state);
    }
    state.step = ctx.step;
    return state;
  };

  registry.register('stuck', {
    preTool(ctx) {
      if (stateOf(ctx).halted) return { deny: 'The turn was ended because you were stuck in a loop. Do not call more tools; reply with what is blocking you.' };
    },
    postTool(ctx, call) {
      const { result } = call;
      const failed = 'error' in result;
      const exit = failed ? undefined : (result.metadata?.['exit'] as number | null | undefined);
      stateOf(ctx).detector.observe({
        tool: call.tool,
        args: call.args,
        ok: !failed && (exit === undefined || exit === null || exit === 0),
        output: failed ? result.error : result.output,
        exit,
      });
    },
    postStep(ctx, step) {
      if (step.kind !== 'step') return;
      const state = stateOf(ctx);
      const verdict = state.detector.take(ctx.step);
      if (!verdict) return;
      if (!verdict.abort) {
        ctx.append(verdict.message, { kind: 'stuck' });
        return;
      }
      const error = { name: STUCK_ERROR_NAME as 'StuckLoopError', data: { message: verdict.message } };
      ctx.emit('astra.guard.stuck', { sessionID: ctx.sessionID, level: verdict.level, kind: verdict.kind, tool: verdict.tool, count: verdict.count, subjects: verdict.subjects });
      state.halted = true;
      ctx.abortTurn?.(error);
    },
  });
};
