// Verify-before-stop gate (09-phase2-design.md sections 3.5 / 6.2). A `stop` hook: when the turn wrote files since the last
// check run, run the configured checks; on failure hand the model a trimmed error packet as a synthetic user message so the
// loop continues. Bounded rounds, never without a prior write, never while aborted. With `guard.autofix` the deterministic
// fixers (guard/autofix) run first and only the residue reaches the model.
// The DEFAULT checks are the commands the host's clean-build-gate runs (typecheck, then build:verify) so the agent judges
// itself by what the host will judge it by; verify.test.ts diffs them against src/services/pipeline/gates/clean-build-gate.ts.
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Log } from '../phase2/builtin/index.js';
import type { HookContext, Hooks } from '../phase2/hooks.js';
import { isWorkerSession, latestForkMergeID } from '../fork/worker.js';
import { killTree, resolveShell, scrubbedEnv } from '../tools/bash.js';
import { autofix as runAutofix, type Fixer } from './autofix/index.js';
import { verifyPlanOf } from './acceptance.js';

export interface VerifyCheck {
  name: string;
  cmd: string;
  /** relative to the session directory; default = the session directory */
  cwd?: string;
  timeoutMs: number;
}

export interface VerifyConfig {
  /** how many times the model is sent back to fix before the turn ends anyway */
  rounds: number;
  /** cap on the error packet appended to the conversation */
  maxChars: number;
  checks: VerifyCheck[];
}

/** same marker as the host's `NO_SCRIPT`: the package does not declare the script, so the check is not applicable */
export const NO_SCRIPT = '__ASTRA_NO_SCRIPT__';

/** host `runScript` (clean-build-gate.ts) minus the trailing `echo OK`: here the exit code carries the verdict */
export const scriptCommand = (script: string): string =>
  `node -e "process.exit(require('./package.json').scripts?.['${script}']?0:1)" 2>/dev/null || { echo ${NO_SCRIPT}; exit 0; }; npm run ${script} --silent 2>&1`;

/**
 * Load the running app's home page in headless Chromium and refuse a page that
 * throws, answers an error status, or renders blank: the defects a clean
 * typecheck lets through. `page-probe.mjs --gate` owns the verdict (sandbox/base);
 * where there is no probe, no browser or no dev server it prints NO_SCRIPT and the
 * check is skipped, never failed.
 */
export const renderCommand = (port = 3000): string =>
  `if [ -f "\${PAGE_PROBE_PATH:-}" ]; then node "$PAGE_PROBE_PATH" "http://127.0.0.1:${port}/" --gate 2>/dev/null; else echo ${NO_SCRIPT}; fi`;

/** the compile, then the page in a real browser, then the production build */
export const DEFAULT_CHECKS: VerifyCheck[] = [
  { name: 'typecheck', cmd: scriptCommand('typecheck'), timeoutMs: 120_000 },
  { name: 'render', cmd: renderCommand(), timeoutMs: 90_000 },
  { name: 'build:verify', cmd: scriptCommand('build:verify'), timeoutMs: 300_000 },
];

export const VERIFY_DEFAULTS = { rounds: 2, maxChars: 4000 };

/** How often the stop gate says it is still running. The host counts each beat as progress (its no-progress window is minutes, this is well under). */
export const VERIFY_HEARTBEAT_MS = 30_000;

const posInt = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback);

/** `experimental.astra.verify`: anything malformed keeps its default; a malformed check is dropped. */
export function parseVerifyConfig(raw: unknown): VerifyConfig {
  const block = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const checks = Array.isArray(block['checks'])
    ? block['checks'].flatMap((c): VerifyCheck[] => {
        const o = typeof c === 'object' && c !== null ? (c as Record<string, unknown>) : {};
        if (typeof o['name'] !== 'string' || typeof o['cmd'] !== 'string') return [];
        return [{ name: o['name'], cmd: o['cmd'], timeoutMs: posInt(o['timeoutMs'], 120_000), ...(typeof o['cwd'] === 'string' ? { cwd: o['cwd'] } : {}) }];
      })
    : DEFAULT_CHECKS;
  return { rounds: posInt(block['rounds'], VERIFY_DEFAULTS.rounds), maxChars: posInt(block['maxChars'], VERIFY_DEFAULTS.maxChars), checks };
}

export interface RunOutput {
  exit: number | null;
  output: string;
  timedOut: boolean;
}
export type Runner = (cmd: string, opts: { cwd: string; timeoutMs: number; signal: AbortSignal }) => Promise<RunOutput>;

const MAX_OUTPUT = 400_000;

export const shellRunner: Runner = (cmd, { cwd, timeoutMs, signal }) =>
  new Promise((resolve) => {
    const child = spawn(resolveShell(undefined), ['-c', cmd], { cwd, env: scrubbedEnv(process.env), detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    let timedOut = false;
    const take = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-MAX_OUTPUT);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const stop = (): void => killTree(child);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref();
    signal.addEventListener('abort', stop, { once: true });
    const done = (exit: number | null): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve({ exit, output, timedOut });
    };
    child.on('error', (e) => {
      output += String(e);
      done(null);
    });
    child.on('close', (code) => done(code));
  });

export interface CheckResult {
  check: VerifyCheck;
  ok: boolean;
  /** not applicable or the harness (not the code) is broken: never sent to the model */
  skipped?: string;
  exit: number | null;
  output: string;
  ms: number;
}

// the host's detectHarnessFailure, narrowed: the checker never ran, so there is nothing for the model to fix
const HARNESS = /sh: [^\n]{0,24}\b(tsc|next|vite|expo|tsx|metro): (command )?(not found|Permission denied)\b|npm (ERR!|error)\s+code\s+(EACCES|EPERM|ENOENT)\b/i;

/**
 * Exit 137 / 143 is a SIGKILL / SIGTERM, not a diagnostic: something killed the checker (the host restarting a preview server in the same container, the cgroup's OOM killer
 * while a dev server compiles, a stop beside it). Live run a959c63f: a typecheck killed after under a second was handed to the model as a failure; it spent two steps on a non-problem.
 */
const KILLED_EXIT = new Set([137, 143]);

export async function runCheck(check: VerifyCheck, cwd: string, runner: Runner, signal: AbortSignal): Promise<CheckResult> {
  const start = Date.now();
  const run = (): Promise<RunOutput> => runner(check.cmd, { cwd: check.cwd ? path.resolve(cwd, check.cwd) : cwd, timeoutMs: check.timeoutMs, signal });
  let r = await run();
  const wasKilled = (x: RunOutput): boolean => !x.timedOut && !signal.aborted && x.exit !== null && KILLED_EXIT.has(x.exit);
  // One retry for a checker killed from outside; killed again, the harness failed, not the code (skipped below, never sent to the model).
  let killed = false;
  if (wasKilled(r)) {
    r = await run();
    killed = wasKilled(r);
  }
  const base = { check, exit: r.exit, output: r.output, ms: Date.now() - start };
  if (r.output.includes(NO_SCRIPT)) return { ...base, ok: true, skipped: 'no script' };
  if (r.timedOut) return { ...base, ok: false, skipped: 'timeout' };
  if (killed) return { ...base, ok: false, skipped: 'killed' };
  if (r.exit !== 0 && HARNESS.test(r.output)) return { ...base, ok: false, skipped: 'harness' };
  return { ...base, ok: r.exit === 0 };
}

/**
 * The checks this turn runs: the configured ones, narrowed to the names the turn's verify plan lists. A plan that names none of them (a
 * custom config, a typo) narrows nothing: the safe direction is to run everything.
 */
export function checksForTurn(checks: VerifyCheck[], plan: { only: readonly string[] } | undefined): VerifyCheck[] {
  const narrowed = plan ? checks.filter((c) => plan.only.includes(c.name)) : checks;
  return narrowed.length > 0 ? narrowed : checks;
}

/** In order, stopping at the first real failure (cheap checks first, so a build never runs on a type error). */
export async function runChecks(checks: VerifyCheck[], cwd: string, runner: Runner, signal: AbortSignal): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const check of checks) {
    if (signal.aborted) break;
    const result = await runCheck(check, cwd, runner, signal);
    out.push(result);
    if (!result.ok && !result.skipped) break;
  }
  return out;
}

const FILE_RE = /((?:[A-Za-z]:)?[\w@./\\-]+\.(?:tsx?|jsx?|mjs|cjs))(?:\(\d+,\d+\)|:\d+)/g;

/** source files named by diagnostics (`a.ts(1,2): error` and `./a.ts:1:2`), without node_modules, in first-seen order */
export function failingFiles(output: string): string[] {
  const seen = new Set<string>();
  for (const m of output.matchAll(FILE_RE)) if (!m[1]!.includes('node_modules')) seen.add(m[1]!.replace(/^\.\//, ''));
  return [...seen];
}

/** diagnostics in an output: lines that say `error`, at least 1 for a failure that printed none */
export const errorCount = (output: string): number => Math.max(1, output.split('\n').filter((l) => /\berror\b/i.test(l)).length);

/** The packet the model sees: check name, files, the error lines (else the tail), capped. Not the raw log. */
export function renderPacket(failure: CheckResult, maxChars: number): string {
  const lines = failure.output.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  const errors = lines.filter((l) => /\berror\b/i.test(l));
  const body = (errors.length > 0 ? errors.slice(0, 40) : lines.slice(-30)).join('\n');
  const files = failingFiles(failure.output).slice(0, 12);
  const text = `Verification failed: \`${failure.check.name}\` exited ${failure.exit}.${files.length ? ` Files: ${files.join(', ')}.` : ''} Fix these, then finish.\n${body}`;
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n...[truncated]` : text;
}

export interface VerifyOptions {
  config: VerifyConfig;
  autofix: boolean;
  runner: Runner;
  log?: Log;
  fixers?: Fixer[];
  heartbeatMs?: number;
}

interface State {
  /** a write/edit/apply_patch/multiedit/write_files completed since the last check run */
  dirty: boolean;
  /** error packets sent to the model so far in this run of fix attempts */
  rounds: number;
  step: number;
  /** newest fork-merge message already counted as a write */
  merge?: string;
}

const WRITERS = new Set(['write', 'edit', 'apply_patch', 'multiedit', 'write_files']);

/** Absolute or relative paths a write-class call names (`filePath`, `edits[].filePath`, `files[].filePath`). `apply_patch` hides them in its patch text, so it yields none. */
export function writtenPaths(args: unknown): string[] {
  const a = (args ?? {}) as { filePath?: unknown; edits?: unknown; files?: unknown };
  const out: string[] = [];
  if (typeof a.filePath === 'string') out.push(a.filePath);
  for (const list of [a.edits, a.files]) if (Array.isArray(list)) for (const e of list) if (typeof (e as { filePath?: unknown })?.filePath === 'string') out.push((e as { filePath: string }).filePath);
  return out;
}

/**
 * A write only makes the session "dirty" when it can have changed what the checks run against. A session whose agent may write only
 * elsewhere (the dual design agent: `/app/shared-design` while its directory is `/app/website`) must not be sent to fix an error in
 * files it is not allowed to edit; the live run (docs/astra-rebuild/22-phase3-verification.md) lost two verify rounds that way.
 * No readable path (apply_patch, unknown shape) or an unknown directory keeps the old behaviour: dirty.
 */
export function writeTouchesDir(args: unknown, cwd: string | undefined): boolean {
  const paths = writtenPaths(args);
  if (!cwd || paths.length === 0) return true;
  return paths.some((p) => {
    const rel = path.relative(cwd, path.resolve(cwd, p));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

// Live run 2026-10-26: a mobile build (15 calls) and a web refine (4) changed files ONLY through bash heredocs, python scripts and
// `sed -i`, so no WRITERS tool fired, `dirty` stayed false and neither verify nor acceptance ran (armed_never_ran). A bash call now
// counts as a write when its text has a redirect to a file, an in-place edit, a mutating command or a script that writes.
// ponytail: text heuristic, not a filesystem diff; a false positive costs one extra verify run, a miss is the old behaviour.
const BASH_WRITES =
  /(?:^|\s)1?>{1,2}(?!&)\s*(?!\/dev\/null)\S|\b(?:sed|perl)\b[^|;&\n]*\s-[a-zA-Z]*i\b|\b(?:tee|rm|mv|cp|mkdir|touch|install|patch|truncate|ln)\s|\bgit\s+(?:apply|checkout|restore|stash|reset|mv|rm)\b|\.write\(|\bwriteFile|json\.dump|shutil\.|os\.(?:rename|remove|replace|makedirs)|\b(?:npm|pnpm|yarn)\s+(?:i|install|add|remove|uninstall)\b/;

/** Whether a successful tool call may have changed files the checks look at: a write-class tool, or a mutating bash command. */
export function wroteFiles(tool: string, args: unknown, cwd: string | undefined): boolean {
  if (tool === 'bash') return BASH_WRITES.test(String((args as { command?: unknown } | null)?.command ?? ''));
  return WRITERS.has(tool) && writeTouchesDir(args, cwd);
}

export function verifyHooks(opts: VerifyOptions): Hooks {
  const { config, runner } = opts;
  const states = new Map<string, State>();
  const stateOf = (ctx: HookContext): State => {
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
      if (!('error' in call.result) && wroteFiles(call.tool, call.args, ctx.store?.getSession(ctx.sessionID)?.directory)) stateOf(ctx).dirty = true;
    },
    async stop(ctx) {
      if (isWorkerSession(ctx.store, ctx.sessionID)) return; // a project-wide check over half-written files is meaningless; the parent verifies at integration
      const state = stateOf(ctx);
      // the workers' files reached this session as a merge message, not as its own writes: they still need the checks
      const merge = latestForkMergeID(ctx.messages());
      if (merge !== undefined && merge !== state.merge) {
        state.merge = merge;
        state.dirty = true;
      }
      if (!state.dirty || ctx.signal.aborted) return;
      const cwd = ctx.store?.getSession(ctx.sessionID)?.directory;
      if (!cwd || config.checks.length === 0) return;
      if (ctx.budget?.softUsd !== undefined && ctx.budget.spentUsd >= ctx.budget.softUsd) return; // wind-down: no more spend
      state.dirty = false;

      const planned = checksForTurn(config.checks, verifyPlanOf(ctx.messages()));
      let remaining = planned;
      let failure: CheckResult | undefined;
      let resolved = 0;
      let reverted = 0;
      const tried = new Set<string>();
      // The checks are shell commands, not tool calls: without these events the host sees minutes of silence after the model's last
      // step and can kill a healthy `next build` as a stall (doc 32 item 6). started/finished bracket the whole gate, a beat every 30 s.
      const startedAt = Date.now();
      ctx.emit('astra.verify.started', { sessionID: ctx.sessionID, checks: planned.map((c) => c.name), budgetMs: planned.reduce((n, c) => n + c.timeoutMs, 0) });
      const beat = setInterval(() => ctx.emit('astra.verify.heartbeat', { sessionID: ctx.sessionID, elapsedMs: Date.now() - startedAt }), opts.heartbeatMs ?? VERIFY_HEARTBEAT_MS);
      beat.unref();
      try {
        for (;;) {
          failure = (await runChecks(remaining, cwd, runner, ctx.signal)).find((r) => !r.ok && !r.skipped);
          if (ctx.signal.aborted) return;
          if (!failure || !opts.autofix || tried.has(failure.check.name)) break;
          tried.add(failure.check.name);
          const fixed = await runAutofix({ cwd, failure, runner, signal: ctx.signal, ...(opts.fixers ? { fixers: opts.fixers } : {}) });
          resolved += fixed.kept.length;
          reverted += fixed.reverted.length;
          if (!fixed.result.ok) {
            failure = fixed.result;
            break;
          }
          // the failing check now passes: carry on with the checks after it
          remaining = remaining.slice(remaining.indexOf(failure.check) + 1);
          failure = undefined;
          if (remaining.length === 0) break;
        }
      } finally {
        clearInterval(beat);
        ctx.emit('astra.verify.finished', { sessionID: ctx.sessionID, elapsedMs: Date.now() - startedAt });
      }

      const giveUp = failure !== undefined && state.rounds >= config.rounds;
      ctx.emit('astra.verify', {
        sessionID: ctx.sessionID,
        passed: failure === undefined,
        ...(failure ? { check: failure.check.name } : {}),
        round: state.rounds,
        giveUp,
        autofix: { resolved, reverted },
        ...(giveUp ? { note: `verification still failing after ${config.rounds} fix rounds; the turn ends with a broken build` } : {}),
      });
      if (!failure || giveUp) {
        if (giveUp) opts.log?.('warn', 'verify gave up', { sessionID: ctx.sessionID, check: failure!.check.name });
        state.rounds = 0;
        return;
      }
      state.rounds++;
      ctx.append(renderPacket(failure, config.maxChars), { kind: 'verify' });
      return { continue: true, reason: 'verify' };
    },
  };
}
