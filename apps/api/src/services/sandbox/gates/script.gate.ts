// The gates that run one of the PROJECT'S OWN npm scripts.
//
// `typecheck` and `build` are the same machine with a different script name and
// a different parser, so they are one implementation parameterised twice. What
// the machine has to get right is not running the script — it is the three-way
// verdict at the end:
//
//   the script does not exist        → skipped, "no typecheck script"
//   the script exists, tool missing  → skipped, "the checker binary was missing…"
//   the script ran and complained    → failed, with file:line findings
//   the script ran and said nothing  → passed
//
// The first two used to be the same as the fourth. `runScript` printed a
// NO_SCRIPT marker, the caller set a `skipped` boolean nothing downstream read,
// `findings` stayed empty and `clean` computed as TRUE — so a project with no
// typecheck script reported exactly what a project with clean types reports.
// That is not a cosmetic difference: it is the whole claim the gate makes.

import {
  MAX_GATE_FINDINGS,
  failed,
  parseFindings,
  passed,
  skipped,
  truncate,
  type Finding,
  type Gate,
  type GateContext,
  type GateId,
  type GateResult,
} from './gate.js';
import { detectHarnessFailure } from './diagnostics.js';
import type { GatePlan, VerificationRecipe } from '../stack-detector.js';

/** Marker the exec scripts print so a missing npm script reads as "skipped". */
export const NO_SCRIPT = '__ASTRA_NO_SCRIPT__';
/** Marker printed after a successful command, so we never parse exit codes. */
export const OK = '__ASTRA_OK__';

/**
 * Script names and env we are willing to splice into a shell command.
 *
 * THE RECIPE IS BUILT FROM AN UNTRUSTED FILE. On the import path the
 * package.json belongs to a repository we cloned, and its `scripts` keys are
 * attacker-chosen strings that this module is about to place inside a
 * double-quoted `node -e` expression and a `npm run …` line. A key like
 * `x'];require('child_process')…` would otherwise execute. So the name is
 * validated against the character set npm itself documents for a script name,
 * and a name that fails it is treated as absent — the gate skips with a reason
 * rather than running something we cannot reason about.
 *
 * (The script's BODY is still arbitrary and still runs; that is what a
 * verification gate is for, inside a sealed offline container. What must not
 * happen is the gate constructing a command the recipe did not describe.)
 */
const SAFE_SCRIPT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,63}$/;
const SAFE_ENV_KEY = /^[A-Z_][A-Z0-9_]{0,63}$/;
const SAFE_ENV_VALUE = /^[A-Za-z0-9_./:=-]{0,128}$/;

/**
 * Run an npm script only when the package actually declares it, and mark the
 * outcome explicitly. Templates differ (mobile has no `build:verify`), and a
 * missing script must read as "not applicable", never as a failure that sends
 * the model chasing a build that was never meant to run here.
 */
export function runScriptCommand(
  workDir: string,
  script: string,
  env: Record<string, string> = {},
): string {
  const dir = JSON.stringify(workDir);
  // The JS below sits inside a DOUBLE-quoted shell string, so the property key
  // must be SINGLE-quoted. `JSON.stringify(script)` emits double quotes, which
  // close the shell string early and leave node a syntax error — it then exits
  // non-zero, which reads as "this project has no such script", and the gate
  // silently skips typecheck AND build for every project on earth while
  // reporting itself clean. Caught only by running the generated script.
  const envPrefix = Object.entries(env)
    .filter(([k, v]) => SAFE_ENV_KEY.test(k) && SAFE_ENV_VALUE.test(v))
    .map(([k, v]) => `${k}=${v} `)
    .join('');
  return (
    `cd ${dir} 2>/dev/null || { echo ${NO_SCRIPT}; exit 0; }; ` +
    `node -e "process.exit(require('./package.json').scripts?.['${script}']?0:1)" 2>/dev/null || ` +
    `{ echo ${NO_SCRIPT}; exit 0; }; ` +
    `${envPrefix}npm run ${script} --silent 2>&1 && echo ${OK}`
  );
}

export interface ScriptGateSpec {
  id: GateId;
  /** Pull this gate's plan out of a recipe. */
  plan: (recipe: VerificationRecipe) => GatePlan;
  /**
   * Turn a failing run's raw output into findings. Given the raw text and the
   * gate id so each gate can bring its own parser (tsc diagnostics vs a webpack
   * banner) while sharing everything else.
   */
  parse: (raw: string, id: GateId) => Finding[];
  /** What to say when the script failed and produced nothing parseable. */
  unparseable: string;
}

/**
 * Build a gate that runs one project script.
 *
 * `applies` answers only "does this project declare such a script" — never
 * "would it pass". A gate that excludes itself because it expects to fail is a
 * gate that hides defects.
 */
export function makeScriptGate(spec: ScriptGateSpec): Gate {
  return {
    id: spec.id,
    applies(recipe: VerificationRecipe): boolean {
      const plan = spec.plan(recipe);
      return plan.applicable && typeof plan.script === 'string' && SAFE_SCRIPT_NAME.test(plan.script);
    },
    async probe(ctx: GateContext): Promise<GateResult> {
      const started = Date.now();
      const took = (): number => Date.now() - started;
      const plan = spec.plan(ctx.recipe);

      if (!plan.applicable || !plan.script) {
        return skipped(plan.skippedReason ?? `no ${spec.id} script`, 'not-applicable', took());
      }
      if (!SAFE_SCRIPT_NAME.test(plan.script)) {
        return skipped(
          `the ${spec.id} script is named something this gate will not put in a shell command`,
          'not-applicable',
          took(),
        );
      }
      if (ctx.abortSignal?.aborted) return skipped('the run was cancelled', 'cancelled', took());

      let out: string;
      try {
        out = await ctx.exec(runScriptCommand(ctx.workDir, plan.script, plan.env ?? {}));
      } catch (err) {
        // We learned NOTHING about the code. Reporting a pass here is the exact
        // defect this file exists to remove.
        return skipped(
          `the ${spec.id} check could not be executed: ${truncate(String(err))}`,
          'error',
          took(),
        );
      }

      if (out.includes(NO_SCRIPT)) {
        // The in-container probe disagrees with the recipe — the snapshot the
        // recipe was built from is older than the workspace, which is normal
        // (the model edits package.json). The container is authoritative.
        return skipped(`no ${plan.script} script`, 'not-applicable', took());
      }
      if (out.includes(OK)) return passed(took());

      // Non-OK: it ran and failed, OR it never started. Only the second is a
      // skip, and `detectHarnessFailure` is deliberately narrow about which —
      // a false positive there downgrades a genuine defect to "nothing to
      // report" and ships it, which is worse than the loop it prevents.
      const harness = detectHarnessFailure(out);
      if (harness) return skipped(harness, 'harness', took());

      const findings = spec.parse(out, spec.id).slice(0, MAX_GATE_FINDINGS);
      if (findings.length === 0) {
        // A non-OK run with no parseable diagnostic is still a failure — say so
        // rather than reporting a clean check we did not observe.
        const message = truncate(out) || spec.unparseable;
        findings.push({ gate: spec.id, message, raw: message });
      }
      return failed(findings, took());
    },
  };
}

/** `tsc --noEmit`, under whatever name this project gave it. */
export const typecheckGate: Gate = makeScriptGate({
  id: 'typecheck',
  plan: (recipe) => recipe.gates.typecheck,
  parse: (raw, id) => parseFindings(raw, id),
  unparseable: 'typecheck failed',
});

/**
 * A real compile. On Next this is `build:verify` (or `build` pinned to the
 * throwaway dist dir by the recipe) — never a bare build into the `.next` the
 * live preview serves from.
 */
export const buildGate: Gate = makeScriptGate({
  id: 'build',
  plan: (recipe) => recipe.gates.build,
  parse: (raw, id) => parseFindings(raw, id),
  unparseable: 'the production build failed',
});

/** `eslint`, when the project has it. Not run by the clean-build gate today. */
export const lintGate: Gate = makeScriptGate({
  id: 'lint',
  plan: (recipe) => recipe.gates.lint,
  parse: (raw, id) => parseFindings(raw, id),
  unparseable: 'lint failed',
});
