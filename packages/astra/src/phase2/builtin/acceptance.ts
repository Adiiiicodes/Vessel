// P3-D host checks at the stop point (guard/acceptance.ts has the transport and the probes). A separate stop registration from
// `verify`, with its own timeout: the verify hook sizes its deadline from its own check list at install time, and the host's checks
// arrive per turn, so folding them in would let a slow gate abort the whole verify hook and its report with it.
//
// Armed by `verify.acceptance` (the brief-derived checklist) and/or `pipeline.gatesInSession` (the host's gate commands), and ONLY on
// top of `guard.verify`: both run beside the build/typecheck verify, share its notion of "the turn wrote something", and are bounded by
// the same round count. Flags off: nothing is registered.
import { isWorkerSession, latestForkMergeID } from '../../fork/worker.js';
import { hostChecksOf, runProbes } from '../../guard/acceptance.js';
import { parseVerifyConfig, runCheck, shellRunner, wroteFiles, type Runner } from '../../guard/verify.js';
import type { HookContext, Hooks } from '../hooks.js';
import type { Installer, Log } from './index.js';

export const ACCEPTANCE_KIND = 'acceptance';
/** per stop: six checks of at most 20 s each, probes (fs only), slack */
export const ACCEPTANCE_TIMEOUT_MS = 150_000;

export interface AcceptanceOptions {
  rounds: number;
  maxChars: number;
  acceptance: boolean;
  gates: boolean;
  runner: Runner;
  log?: Log;
}

export function acceptanceHooks(opts: AcceptanceOptions): Hooks {
  const states = new Map<string, { dirty: boolean; rounds: number; step: number; merge?: string }>();
  const stateOf = (ctx: HookContext): { dirty: boolean; rounds: number; step: number; merge?: string } => {
    let s = states.get(ctx.sessionID);
    // a new turn restarts the loop's step counter: the round budget is per turn
    if (!s || ctx.step < s.step) {
      s = { dirty: s?.dirty ?? false, rounds: 0, step: ctx.step };
      states.set(ctx.sessionID, s);
    }
    s.step = ctx.step;
    return s;
  };
  return {
    postTool(ctx, call) {
      if (!('error' in call.result) && wroteFiles(call.tool, call.args, undefined)) stateOf(ctx).dirty = true;
    },
    async stop(ctx) {
      if (isWorkerSession(ctx.store, ctx.sessionID)) return;
      const state = stateOf(ctx);
      const merge = latestForkMergeID(ctx.messages());
      if (merge !== undefined && merge !== state.merge) {
        state.merge = merge;
        state.dirty = true;
      }
      if (!state.dirty || ctx.signal.aborted) return;
      const cwd = ctx.store?.getSession(ctx.sessionID)?.directory;
      const host = hostChecksOf(ctx.messages());
      if (!cwd || !host) return;
      if (ctx.budget?.softUsd !== undefined && ctx.budget.spentUsd >= ctx.budget.softUsd) return; // wind-down: no more spend
      state.dirty = false;

      const failures: string[] = [];
      let giveUpCheck: string | undefined;
      if (opts.gates && host.checks.length > 0) {
        // every gate runs (they are independent; runChecks would stop at the first failure and hide the rest)
        for (const check of host.checks) {
          if (ctx.signal.aborted) return;
          const result = await runCheck(check, cwd, opts.runner, ctx.signal);
          if (result.ok || result.skipped) continue;
          failures.push(`- ${result.check.name}: ${result.output.trim().split('\n').slice(-8).join(' / ') || `exited ${result.exit}`}`);
          giveUpCheck ??= result.check.name;
        }
      }
      if (ctx.signal.aborted) return;
      if (opts.acceptance && host.acceptance.length > 0) {
        for (const unmet of await runProbes(host.acceptance, cwd)) failures.push(`- ${unmet}`);
        if (failures.length > 0) giveUpCheck ??= 'acceptance';
      }

      const passed = failures.length === 0;
      const giveUp = !passed && state.rounds >= opts.rounds;
      ctx.emit('astra.acceptance', {
        sessionID: ctx.sessionID,
        passed,
        round: state.rounds,
        giveUp,
        unmet: failures.length,
        ...(giveUpCheck ? { first: giveUpCheck } : {}),
        ...(giveUp ? { note: `host checks still unmet after ${opts.rounds} fix rounds; the host's own gates will judge the result` } : {}),
      });
      if (passed || giveUp) {
        if (giveUp) opts.log?.('warn', 'acceptance gave up', { sessionID: ctx.sessionID, unmet: failures.length });
        state.rounds = 0;
        return;
      }
      state.rounds++;
      const text = `The platform's checks for this build are not met yet:\n${failures.join('\n')}\nFix these, then finish.`;
      ctx.append(text.length > opts.maxChars ? `${text.slice(0, opts.maxChars)}\n...[truncated]` : text, { kind: ACCEPTANCE_KIND });
      return { continue: true, reason: ACCEPTANCE_KIND };
    },
  };
}

export const install: Installer = (registry, features, log) => {
  const acceptance = features.verify.acceptance;
  const gates = features.pipeline.gatesInSession;
  if (!acceptance && !gates) return;
  if (!features.guard.verify) {
    log('warn', 'verify.acceptance / pipeline.gatesInSession need guard.verify; host checks are not armed');
    return;
  }
  const config = parseVerifyConfig(features.raw['verify']);
  registry.register('acceptance', acceptanceHooks({ rounds: config.rounds, maxChars: config.maxChars, acceptance, gates, runner: shellRunner, log }), { timeoutMs: ACCEPTANCE_TIMEOUT_MS });
};
