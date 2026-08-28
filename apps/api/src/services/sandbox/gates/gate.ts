// The shape every verification gate has, and the one distinction that matters.
//
// A gate has THREE outcomes, not two:
//
//   passed  — it ran, and found nothing.
//   failed  — it ran, and found something. `findings` says what, with a file
//             and a line wherever the tool gave us one.
//   skipped — it COULD NOT RUN. There is no script for it, the tool is not
//             installed, the exec died before the project was ever compiled.
//             `skippedReason` says which.
//
// The third one is the whole reason this file exists. Before it, a gate that
// could not run reported `clean: true` with an empty finding list — byte-for-byte
// what a gate that ran and passed reports. Two production incidents are that
// same confusion: generation d2c13c7d spent 52 minutes repairing a tsconfig
// because a root exec could not start `tsc` at all, and 70db5940 reported a
// clean build for a container Docker had already destroyed. A gate is a claim
// about the code; a gate that did not run has no claim to make, and saying
// "passed" is the one answer that is actively false.
//
// So: `skipped` is never merged into `passed`, every skip path sets a
// `skippedReason`, and `runGate`'s repair loop treats a skip as terminal —
// there is nothing for a model to fix in a check that never executed, and
// spending a capped repair turn on one is how the budget for real defects gets
// burned.
//
// PURE WHERE IT CAN BE. `parseFindings` and `renderRepairPrompt` are string in,
// string out — testable against captured `tsc` and `vite` output rather than
// against a container. Only `probe` touches the world, through the `exec` the
// caller hands it.

import { parseBuildErrors, parseTypecheckErrors, truncate } from './diagnostics.js';
import type { GateId, VerificationRecipe } from '../stack-detector.js';

export type { GateId } from '../stack-detector.js';
export { truncate, MAX_FINDING_CHARS } from './diagnostics.js';

export type GateStatus = 'passed' | 'failed' | 'skipped';

/**
 * Why a gate did not run. Kept as a closed union because callers act on it
 * differently: `not-applicable` is a normal fact about the project, while
 * `harness` and `error` are platform faults that must reach our logs at error
 * level and never reach the model as a code defect.
 */
export type SkipKind =
  /** This project has no such script / nothing to probe. Not a fault. */
  | 'not-applicable'
  /** The checker itself could not start — `tsc: not found`, EACCES on node_modules. */
  | 'harness'
  /** The exec threw. We learned nothing about the code. */
  | 'error'
  /** The user pressed Stop between steps. */
  | 'cancelled';

/**
 * One thing a gate found, anchored wherever the tool anchored it.
 *
 * `file`/`line` are optional because plenty of real diagnostics have neither (a
 * webpack "Module not found" banner, a Python traceback header). A finding with
 * no location is still a finding — dropping it because it did not match a regex
 * is how a genuine failure becomes a silent pass.
 */
export interface Finding {
  gate: GateId;
  file?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  /** The diagnostic text, trimmed and length-capped. */
  message: string;
  /**
   * The checker's own line, before it was split into a location and a message.
   *
   * Carried rather than discarded because the split is a CONVENIENCE and the
   * tool's own wording is the fact. `clean-build-gate.ts` renders exactly this
   * into its `CleanBuildFinding.message`, which is how the pluggable gates
   * produce byte-identical output to the string parsers they now wrap.
   */
  raw: string;
}

export interface GateResult {
  status: GateStatus;
  findings: Finding[];
  /** Set on every `skipped` result. Reported to the user verbatim. */
  skippedReason?: string | undefined;
  skippedKind?: SkipKind | undefined;
  durationMs: number;
}

/** What a gate is given to do its work. */
export interface GateContext {
  /** Absolute workspace root inside the container. */
  workDir: string;
  /** Runs a shell command in the container and returns combined output. */
  exec: (shellCommand: string) => Promise<string>;
  /** What this project is and how to check it. */
  recipe: VerificationRecipe;
  /** Fetches a path off the LIVE preview. Absent ⇒ probe-driven gates skip. */
  probe?: ((path: string) => Promise<{ status: number; body: string }>) | undefined;
  /** Paths the route gate should request. Defaults to `/`. */
  routes?: string[] | undefined;
  /** Checked between steps so Stop actually stops. */
  abortSignal?: AbortSignal | undefined;
}

export interface Gate {
  id: GateId;
  /**
   * Does this gate have anything to do on this project?
   *
   * Answering `false` means the gate is not run AT ALL, so it must only ever
   * mean "this check does not exist here" — never "this check would probably
   * fail". A gate excluded here still reports `skipped` through
   * {@link skippedFor}, because a caller listing gate outcomes must see every
   * gate that was considered, not only the ones that got to run.
   */
  applies(recipe: VerificationRecipe): boolean;
  probe(ctx: GateContext): Promise<GateResult>;
}

/** Cap on findings handed to one repair turn — a wall of errors is not actionable. */
export const MAX_GATE_FINDINGS = 12;

// ---------------------------------------------------------------------------
// Result constructors — so every gate spells the three outcomes the same way
// ---------------------------------------------------------------------------

export function passed(durationMs: number): GateResult {
  return { status: 'passed', findings: [], durationMs };
}

export function failed(findings: Finding[], durationMs: number): GateResult {
  return { status: 'failed', findings: findings.slice(0, MAX_GATE_FINDINGS), durationMs };
}

export function skipped(reason: string, kind: SkipKind, durationMs: number): GateResult {
  return { status: 'skipped', findings: [], skippedReason: reason, skippedKind: kind, durationMs };
}

/** The result for a gate that `applies()` excluded, so it still appears in the report. */
export function skippedFor(recipe: VerificationRecipe, id: GateId): GateResult {
  const plan = recipe.gates[id];
  return skipped(
    plan.skippedReason ?? `no ${id} step for a ${recipe.stack} project`,
    'not-applicable',
    0,
  );
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

/**
 * `path(line,col): error TS2322: message` — TypeScript's own diagnostic format,
 * which is also what `next build` prints for a type error.
 */
const TSC_LINE = /^(?<file>[^\s(][^(]*)\((?<line>\d+),(?<col>\d+)\):\s*error\s+TS\d+:\s*(?<msg>.+)$/;

/**
 * `path:line:col: message` — esbuild, Vite, eslint's unix formatter, ruff and
 * most Unix tooling. The path must contain a `/` or a `.` so a bare
 * `10:5: something` out of a table cannot be read as a diagnostic.
 */
const UNIX_LINE = /^(?<file>[^\s:]*[./][^\s:]*):(?<line>\d+):(?<col>\d+):?\s*(?<msg>.+)$/;

/**
 * Give one raw diagnostic line a location, when it has one.
 *
 * It never DROPS anything: a line matching no shape keeps the whole line as its
 * message. That asymmetry is deliberate — the location is a convenience for the
 * model, and losing a finding because it was formatted unusually is the one
 * outcome a verification gate may not have.
 */
function locate(line: string, gate: GateId): Finding {
  const tsc = TSC_LINE.exec(line);
  if (tsc?.groups) {
    return {
      gate,
      file: tsc.groups['file'],
      line: Number(tsc.groups['line']),
      column: Number(tsc.groups['col']),
      message: truncate(tsc.groups['msg'] ?? line),
      raw: line,
    };
  }
  const unix = UNIX_LINE.exec(line);
  if (unix?.groups) {
    return {
      gate,
      file: unix.groups['file'],
      line: Number(unix.groups['line']),
      column: Number(unix.groups['col']),
      message: truncate(unix.groups['msg'] ?? line),
      raw: line,
    };
  }
  return { gate, message: truncate(line), raw: line };
}

/**
 * Turn a checker's raw output into structured findings.
 *
 * Built ON TOP of `parseTypecheckErrors` / `parseBuildErrors` rather than
 * beside them. Those two are the parsers with the incident history — which tsc
 * chatter is not a finding, why one Next.js failure must not report three — and
 * a second parser written from scratch would rediscover all of it the expensive
 * way. This adds exactly one thing they do not have: the file, line and column
 * pulled back out of the line they already selected.
 *
 * The `build` shape is used for a build gate and the per-line shape for
 * everything else, which is right for the gates that exist: `typecheck` and
 * `lint` emit one diagnostic per line, a build emits a banner with the reason
 * underneath it.
 */
export function parseFindings(raw: string, gate: GateId = 'typecheck'): Finding[] {
  const rows = gate === 'build' ? parseBuildErrors(raw) : parseTypecheckErrors(raw);
  return rows.slice(0, MAX_GATE_FINDINGS).map((line) => locate(line, gate));
}

/** `app/page.tsx:12:5 — Type 'string' is not assignable…`, for humans and prompts. */
export function formatFinding(f: Finding): string {
  if (!f.file) return f.message;
  const at =
    f.line === undefined ? f.file : `${f.file}:${f.line}${f.column === undefined ? '' : `:${f.column}`}`;
  return `${at} — ${f.message}`;
}

// ---------------------------------------------------------------------------
// Repair prompt
// ---------------------------------------------------------------------------

export interface RepairPromptOptions {
  attempt?: number | undefined;
  maxAttempts?: number | undefined;
  /** Command the model should re-run to confirm, e.g. `npm run build:verify`. */
  verifyCommand?: string | undefined;
}

/**
 * Turn findings into the instruction a repair turn gets.
 *
 * The failure mode of a repair loop is not a model that cannot fix the error —
 * it is a model that decides the real problem is somewhere else, rewrites a
 * working file, fails a different way and burns the remaining attempts. Every
 * line here exists to keep it on the named file and line.
 *
 * This is the single-gate sibling of `renderRepairPrompt` in
 * clean-build-gate.ts, which additionally renders the COMPLETENESS findings the
 * pipeline supplies from outside the gates (a homepage that is still the
 * starter demo, a turn that was cut off). The surgical rules are worded
 * identically in both on purpose: two spellings of one rule is how they drift.
 */
export function renderRepairPrompt(findings: Finding[], options: RepairPromptOptions = {}): string {
  if (findings.length === 0) return '';
  const { attempt, maxAttempts, verifyCommand } = options;
  const lines: string[] = [];
  const scope =
    attempt !== undefined && maxAttempts !== undefined ? ` (attempt ${attempt} of ${maxAttempts})` : '';

  lines.push('--- The app you just wrote does not pass its own checks. Fix it. ---');
  lines.push(
    `These are real findings from running this project's own checks against your code${scope}. ` +
      'The user has not seen the app yet and will not until these are gone.',
  );

  const byGate = new Map<GateId, Finding[]>();
  for (const f of findings.slice(0, MAX_GATE_FINDINGS)) {
    const list = byGate.get(f.gate) ?? [];
    list.push(f);
    byGate.set(f.gate, list);
  }
  for (const [gate, list] of byGate) {
    lines.push(`\n${gate} errors:`);
    for (const f of list) lines.push(`- ${formatFinding(f)}`);
  }

  lines.push('\nHow to fix the errors above:');
  lines.push('- Go straight to the file and line each error names. Do not re-survey the project.');
  lines.push('- Fix the reported cause only. Do not refactor, rename, restyle, or "improve" anything.');
  lines.push(
    '- Never delete a feature, a page or a component to make an error go away. Removing the ' +
      'thing that fails is not a fix — the user asked for it.',
  );
  lines.push('- If two errors share one root cause, fix the cause once rather than patching each site.');
  if (verifyCommand) lines.push(`- Then run \`${verifyCommand}\` yourself to confirm.`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// The bounded runner
// ---------------------------------------------------------------------------

export interface RunGateOptions {
  /** Total PROBES, including the first. Values below 1 are clamped to 1. */
  maxAttempts: number;
  /**
   * Hand the findings to whatever repairs code, and report whether to continue.
   *
   * A CALLBACK rather than a loop of its own, because this platform already has
   * a repair loop and that loop owns things a gate has no business owning:
   * session reuse across attempts, the spend cap, the dev-server restart
   * between attempts, the container-liveness check. `enforceCleanBuild`'s
   * repair turn is exactly this callback's shape; returning `false` is how such
   * a loop reports "the user pressed Stop" or "we are out of money" without
   * this runner needing to know either concept.
   */
  repair?:
    | ((input: {
        findings: Finding[];
        prompt: string;
        attempt: number;
        maxAttempts: number;
      }) => Promise<boolean>)
    | undefined;
  /** Called after every probe, for logging. */
  onAttempt?: ((result: GateResult, attempt: number) => void) | undefined;
}

export interface GateRunResult {
  gate: GateId;
  /** The LAST probe's verdict — the one that describes the code as it now stands. */
  result: GateResult;
  /** How many times the gate was probed. Zero only when `applies()` said no. */
  attempts: number;
  /** How many repair turns were spent. Always ≤ attempts − 1. */
  repairs: number;
}

/**
 * Probe a gate, repair, re-probe — bounded.
 *
 * The bound is on PROBES, not on repairs, which is the arithmetic that matters:
 * `maxAttempts: 3` means the model gets two repair turns and the code is looked
 * at three times, so the last thing that happens is always a MEASUREMENT and
 * never an unverified edit. A run that ends `failed` has genuinely been
 * re-checked after the final repair.
 *
 * A `skipped` result ends the run immediately. There is nothing in the source
 * for a model to fix in a check that never executed, and a repair turn spent on
 * one is a turn not spent on a real defect — the exact trade that cost
 * generation d2c13c7d all three of its attempts.
 */
export async function runGate(
  gate: Gate,
  ctx: GateContext,
  options: RunGateOptions,
): Promise<GateRunResult> {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts));
  let attempts = 0;
  let repairs = 0;
  let result: GateResult = skipped('the gate never ran', 'error', 0);

  if (!gate.applies(ctx.recipe)) {
    return { gate: gate.id, result: skippedFor(ctx.recipe, gate.id), attempts: 0, repairs: 0 };
  }

  while (attempts < maxAttempts) {
    if (ctx.abortSignal?.aborted) {
      return {
        gate: gate.id,
        result: skipped('the run was cancelled', 'cancelled', result.durationMs),
        attempts,
        repairs,
      };
    }
    attempts++;
    result = await gate.probe(ctx);
    options.onAttempt?.(result, attempts);
    if (result.status !== 'failed') break;
    if (attempts >= maxAttempts) break;
    if (!options.repair) break;
    const maxRepairs = maxAttempts - 1;
    const proceed = await options.repair({
      findings: result.findings,
      prompt: renderRepairPrompt(result.findings, { attempt: attempts, maxAttempts: maxRepairs }),
      attempt: attempts,
      maxAttempts: maxRepairs,
    });
    if (!proceed) break;
    repairs++;
  }

  return { gate: gate.id, result, attempts, repairs };
}

/** One line per gate for the user-facing feed. A skip says WHY, never nothing. */
export function renderGateSummary(
  results: ReadonlyArray<{ gate: GateId; result: GateResult }>,
): string {
  const lines: string[] = [];
  for (const { gate, result } of results) {
    if (result.status === 'passed') lines.push(`[verify] ${gate}: passed`);
    else if (result.status === 'skipped')
      lines.push(`[verify] ${gate}: not checked — ${result.skippedReason ?? 'could not run'}`);
    else {
      lines.push(`[verify] ${gate}: ${result.findings.length} issue(s)`);
      for (const f of result.findings.slice(0, MAX_GATE_FINDINGS))
        lines.push(`[verify]   ${formatFinding(f)}`);
    }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}
