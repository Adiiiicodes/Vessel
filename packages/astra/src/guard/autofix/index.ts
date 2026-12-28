// Deterministic-first repair (09-phase2-design.md 3.6 / 6.3). Runs between a failed verify check and the error packet:
// each fixer edits the failing files in place; we snapshot first, cap the diff, re-run the failing check and REVERT the
// fixer unless the error count went down. Only what is left reaches the model.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { errorCount, failingFiles, runCheck, type CheckResult, type Runner } from '../verify.js';
import { eslintFixer } from './eslint.js';
import { importFixer } from './imports.js';

export interface FixEnv {
  cwd: string;
  /** absolute paths of the source files the failing check named, inside `cwd` */
  files: string[];
  failure: CheckResult;
  runner: Runner;
  signal: AbortSignal;
}

export interface Fixer {
  name: string;
  applies(failure: CheckResult, cwd: string): boolean;
  /** edits `env.files` in place; may throw (the change is then reverted) */
  run(env: FixEnv): Promise<void>;
}

export const DEFAULT_FIXERS: Fixer[] = [eslintFixer, importFixer];
export const MAX_DIFF_LINES = 50;

/** lines present in one text and not the other, as a multiset difference */
export function diffLines(a: string, b: string): number {
  const counts = new Map<string, number>();
  for (const l of a.split('\n')) counts.set(l, (counts.get(l) ?? 0) + 1);
  for (const l of b.split('\n')) counts.set(l, (counts.get(l) ?? 0) - 1);
  let n = 0;
  for (const c of counts.values()) n += Math.abs(c);
  return n;
}

const read = (p: string): string | null => (existsSync(p) ? readFileSync(p, 'utf8') : null);

export interface AutofixResult {
  /** the failing check's latest result: the original failure when no fixer helped */
  result: CheckResult;
  kept: string[];
  reverted: string[];
}

export async function autofix(input: { cwd: string; failure: CheckResult; runner: Runner; signal: AbortSignal; fixers?: Fixer[]; maxDiffLines?: number }): Promise<AutofixResult> {
  const { cwd, runner, signal } = input;
  const cap = input.maxDiffLines ?? MAX_DIFF_LINES;
  const root = path.resolve(cwd);
  const files = failingFiles(input.failure.output)
    .map((f) => path.resolve(root, f))
    .filter((f) => f.startsWith(root + path.sep) && existsSync(f));
  const out: AutofixResult = { result: input.failure, kept: [], reverted: [] };
  if (files.length === 0) return out;

  for (const fixer of input.fixers ?? DEFAULT_FIXERS) {
    if (signal.aborted || out.result.ok) break;
    if (!fixer.applies(out.result, cwd)) continue;
    const before = new Map(files.map((f) => [f, read(f)] as const));
    const restore = (): void => {
      for (const [f, text] of before) {
        if (text === null) {
          if (existsSync(f)) unlinkSync(f);
        } else if (read(f) !== text) writeFileSync(f, text);
      }
    };
    let better: CheckResult | undefined;
    try {
      await fixer.run({ cwd, files, failure: out.result, runner, signal });
      const changed = files.reduce((n, f) => n + diffLines(before.get(f) ?? '', read(f) ?? ''), 0);
      if (changed === 0) continue; // nothing to keep, nothing to revert
      if (changed <= cap) {
        const next = await runCheck(out.result.check, cwd, runner, signal);
        if (!next.skipped && (next.ok || errorCount(next.output) < errorCount(out.result.output))) better = next;
      }
    } catch {
      // a throwing fixer is reverted like a regressing one
    }
    if (better) {
      out.result = better;
      out.kept.push(fixer.name);
    } else {
      restore();
      out.reverted.push(fixer.name);
    }
  }
  return out;
}
