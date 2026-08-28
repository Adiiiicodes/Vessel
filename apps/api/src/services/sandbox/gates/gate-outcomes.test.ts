// passed / failed / skipped — and the bound on how often we try again.
//
// The mapping under test is the one a verification gate exists to get right:
// a check that COULD NOT RUN must never be reported as a check that ran and
// found nothing. Every `skipped` case below used to compute as a clean pass.
//
// The outputs are captured, not invented — real `tsc` diagnostics, a real
// `vite build` failure, the real node crash from generation d2c13c7d.

import { describe, it, expect, vi } from 'vitest';

import {
  formatFinding,
  parseFindings,
  renderRepairPrompt,
  runGate,
  type Gate,
  type GateContext,
  type GateResult,
} from './gate.js';
import { NO_SCRIPT, OK, buildGate, typecheckGate } from './script.gate.js';
import { probeRoutes } from './route.gate.js';
import { detectStack } from '../stack-detector.js';
import type { VerificationRecipe } from '../stack-detector.js';

// ---------------------------------------------------------------- fixtures

/** `npm run typecheck` on a Vite + TypeScript app with one bad assignment. */
const TSC_FAILURE = [
  '> vite-probe@0.0.0 typecheck',
  '> tsc --noEmit',
  '',
  "src/main.ts(7,7): error TS2322: Type 'string' is not assignable to type 'number'.",
  'Found 1 error in src/main.ts:7',
].join('\n');

/** `vite build` failing on an import that does not resolve. */
const VITE_BUILD_FAILURE = [
  'vite v7.1.2 building for production...',
  'transforming...',
  'x Build failed in 412ms',
  'error during build:',
  'src/main.ts (5:12): "missing" is not exported by "src/lib.ts", imported by "src/main.ts"',
].join('\n');

/** The node crash from generation d2c13c7d — tsc never started. */
const NODE_EACCES_CRASH = [
  "Error: EACCES: permission denied, stat '/app/node_modules'",
  '    at Object.realpathSync (node:fs:2765:17)',
  '    at resolveMainPath (node:internal/modules/run_main:34:23)',
].join('\n');

const viteRecipe = (scripts: Record<string, string>): VerificationRecipe =>
  detectStack({
    files: new Set(['package.json', 'index.html', 'vite.config.ts']),
    packageJson: { scripts, devDependencies: { vite: '7.0.0', typescript: '5.8.0' } },
  }).verification;

const ctxWith = (recipe: VerificationRecipe, exec: GateContext['exec']): GateContext => ({
  workDir: '/app',
  exec,
  recipe,
});

const FULL = { dev: 'vite', build: 'vite build', typecheck: 'tsc --noEmit' };

// ------------------------------------------------------------ the mapping

describe('a script gate has three outcomes, and only one of them is a pass', () => {
  it('PASSED — the script ran and said nothing', async () => {
    const r = await typecheckGate.probe(ctxWith(viteRecipe(FULL), async () => OK));
    expect(r.status).toBe('passed');
    expect(r.findings).toEqual([]);
  });

  it('FAILED — the script ran and complained, with the file and the line', async () => {
    const r = await typecheckGate.probe(ctxWith(viteRecipe(FULL), async () => TSC_FAILURE));
    expect(r.status).toBe('failed');
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]?.file).toBe('src/main.ts');
    expect(r.findings[0]?.line).toBe(7);
    expect(r.findings[0]?.message).toContain("Type 'string' is not assignable");
    // The count line is not an actionable finding.
    expect(r.findings.some((f) => f.message.startsWith('Found 1 error'))).toBe(false);
  });

  it('SKIPPED — the project declares no such script', async () => {
    // Not "passed". A project that does not typecheck itself has not been
    // typechecked, and the recipe says so before a single exec is issued.
    const recipe = viteRecipe({ dev: 'vite', build: 'vite build' });
    expect(typecheckGate.applies(recipe)).toBe(false);
    const r = await typecheckGate.probe(ctxWith(recipe, async () => OK));
    expect(r.status).toBe('skipped');
    expect(r.skippedReason).toBe('no typecheck script');
    expect(r.skippedKind).toBe('not-applicable');
  });

  it('SKIPPED — the recipe was stale and the container disagrees', async () => {
    // The model can delete its own typecheck script between the snapshot and
    // the gate. The in-container probe is authoritative, and its answer is a
    // skip with a reason, not a pass.
    const r = await typecheckGate.probe(ctxWith(viteRecipe(FULL), async () => NO_SCRIPT));
    expect(r.status).toBe('skipped');
    expect(r.skippedReason).toBe('no typecheck script');
  });

  it('SKIPPED — the script exists and the checker binary does not', async () => {
    const r = await typecheckGate.probe(
      ctxWith(viteRecipe(FULL), async () => 'sh: 1: tsc: not found'),
    );
    expect(r.status).toBe('skipped');
    expect(r.skippedKind).toBe('harness');
    expect(r.skippedReason).toContain('checker binary');
    expect(r.findings).toEqual([]);
  });

  it('SKIPPED — the checker crashed before it ever compiled anything', async () => {
    // The 52-minute failure. This reached the model as "the app you just wrote
    // does not build cleanly", so three repair turns went on a tsconfig nobody
    // had read.
    const r = await typecheckGate.probe(ctxWith(viteRecipe(FULL), async () => NODE_EACCES_CRASH));
    expect(r.status).toBe('skipped');
    expect(r.skippedKind).toBe('harness');
    expect(r.findings).toEqual([]);
  });

  it('SKIPPED — the exec itself threw', async () => {
    const r = await typecheckGate.probe(
      ctxWith(viteRecipe(FULL), async () => {
        throw new Error('container gone');
      }),
    );
    expect(r.status).toBe('skipped');
    expect(r.skippedKind).toBe('error');
    expect(r.skippedReason).toContain('container gone');
  });

  it('FAILED even when nothing in the output can be parsed', async () => {
    // The dangerous reading of "no parseable error" is "it passed".
    const r = await typecheckGate.probe(ctxWith(viteRecipe(FULL), async () => 'killed: out of memory'));
    expect(r.status).toBe('failed');
    expect(r.findings[0]?.message).toContain('out of memory');
  });

  it('runs the PROJECT’S OWN script name, not one we assumed', async () => {
    const seen: string[] = [];
    const recipe = viteRecipe({ dev: 'vite', 'check-types': 'tsc --noEmit' });
    await typecheckGate.probe(
      ctxWith(recipe, async (cmd) => {
        seen.push(cmd);
        return OK;
      }),
    );
    expect(seen[0]).toContain("['check-types']");
    expect(seen[0]).toContain('npm run check-types');
    expect(seen.join(' ')).not.toContain('npm run typecheck');
  });

  it('pins a Next build with no build:verify onto the throwaway dist dir', async () => {
    const recipe = detectStack({
      files: new Set(['package.json']),
      packageJson: { scripts: { dev: 'next dev', build: 'next build' }, dependencies: { next: '15' } },
    }).verification;
    const seen: string[] = [];
    await buildGate.probe(
      ctxWith(recipe, async (cmd) => {
        seen.push(cmd);
        return OK;
      }),
    );
    expect(seen[0]).toContain('NEXT_DIST_DIR=.next-verify npm run build');
  });

  it('reports a vite build failure rather than swallowing an unfamiliar format', async () => {
    const r = await buildGate.probe(ctxWith(viteRecipe(FULL), async () => VITE_BUILD_FAILURE));
    expect(r.status).toBe('failed');
    expect(r.findings.map((f) => f.message).join(' ')).toContain('error during build');
  });

  it('refuses to put a script name it cannot vouch for into a shell command', async () => {
    // On the import path `scripts` keys come from a cloned repo's package.json,
    // which is attacker-chosen text about to be spliced into a `node -e`
    // expression. A name outside npm's own character set is treated as absent.
    const recipe = viteRecipe(FULL);
    const hostile: VerificationRecipe = {
      ...recipe,
      gates: { ...recipe.gates, typecheck: { applicable: true, script: "x'];process.exit(0);//" } },
    };
    const exec = vi.fn(async () => OK);
    expect(typecheckGate.applies(hostile)).toBe(false);
    const r = await typecheckGate.probe(ctxWith(hostile, exec));
    expect(r.status).toBe('skipped');
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('the route gate separates a bad answer from no answer', () => {
  const recipe = viteRecipe(FULL);

  it('FAILED when a page answers with an error', async () => {
    const r = await probeRoutes({
      ...ctxWith(recipe, async () => OK),
      probe: async (p) => (p === '/pricing' ? { status: 500, body: 'Error: boom' } : { status: 200, body: 'ok' }),
      routes: ['/', '/pricing'],
    });
    expect(r.status).toBe('failed');
    expect(r.findings[0]?.message).toContain('/pricing');
  });

  it('SKIPPED, never passed, when nothing answered at all', async () => {
    // An empty finding list here is the absence of information, not the absence
    // of defects — the exact confusion that shipped a build with a dead dev
    // server as a clean one.
    const r = await probeRoutes({
      ...ctxWith(recipe, async () => OK),
      probe: async () => {
        throw new Error('ECONNREFUSED');
      },
      routes: ['/', '/about'],
    });
    expect(r.status).toBe('skipped');
    expect(r.probesFailed).toBe(2);
    expect(r.probesAttempted).toBe(2);
  });

  it('PASSED when every page answered and none of them was an error page', async () => {
    const r = await probeRoutes({
      ...ctxWith(recipe, async () => OK),
      probe: async () => ({ status: 200, body: '<h1>Home</h1>' }),
    });
    expect(r.status).toBe('passed');
  });
});

// -------------------------------------------------------------- the runner

/** A gate that answers from a script, so a run's shape can be written down. */
function scriptedGate(answers: GateResult[]): { gate: Gate; probes: number } {
  const state = { probes: 0 };
  const gate: Gate = {
    id: 'typecheck',
    applies: () => true,
    probe: async () => {
      const answer = answers[Math.min(state.probes, answers.length - 1)];
      state.probes++;
      return answer as GateResult;
    },
  };
  return {
    gate,
    get probes() {
      return state.probes;
    },
  };
}

const fail = (): GateResult => ({
  status: 'failed',
  findings: [{ gate: 'typecheck', message: 'boom', raw: 'boom' }],
  durationMs: 1,
});
const pass = (): GateResult => ({ status: 'passed', findings: [], durationMs: 1 });

describe('runGate is bounded, and the last thing it does is measure', () => {
  const ctx = ctxWith(viteRecipe(FULL), async () => OK);

  it('probes exactly maxAttempts times when nothing ever gets fixed', async () => {
    const s = scriptedGate([fail()]);
    const repair = vi.fn(async () => true);
    const run = await runGate(s.gate, ctx, { maxAttempts: 3, repair });
    // Three probes, two repairs — so the run ENDS on a measurement, and a
    // `failed` verdict has genuinely been re-checked after the final repair.
    expect(run.attempts).toBe(3);
    expect(run.repairs).toBe(2);
    expect(repair).toHaveBeenCalledTimes(2);
    expect(run.result.status).toBe('failed');
  });

  it('stops the moment the repair worked', async () => {
    const s = scriptedGate([fail(), pass()]);
    const repair = vi.fn(async () => true);
    const run = await runGate(s.gate, ctx, { maxAttempts: 5, repair });
    expect(run.attempts).toBe(2);
    expect(run.repairs).toBe(1);
    expect(run.result.status).toBe('passed');
  });

  it('never repairs a check that did not run', async () => {
    // There is nothing in the source to fix, and a capped repair turn spent
    // here is a turn not spent on a real defect.
    const s = scriptedGate([
      { status: 'skipped', findings: [], skippedReason: 'no typecheck script', durationMs: 0 },
    ]);
    const repair = vi.fn(async () => true);
    const run = await runGate(s.gate, ctx, { maxAttempts: 3, repair });
    expect(run.attempts).toBe(1);
    expect(repair).not.toHaveBeenCalled();
    expect(run.result.skippedReason).toBe('no typecheck script');
  });

  it('lets the host loop end the run — out of budget, or the user pressed Stop', async () => {
    const s = scriptedGate([fail()]);
    const repair = vi.fn(async () => false);
    const run = await runGate(s.gate, ctx, { maxAttempts: 4, repair });
    expect(run.attempts).toBe(1);
    expect(run.repairs).toBe(0);
  });

  it('probes once when there is no repairer at all', async () => {
    const s = scriptedGate([fail()]);
    const run = await runGate(s.gate, ctx, { maxAttempts: 3 });
    expect(run.attempts).toBe(1);
    expect(run.result.status).toBe('failed');
  });

  it('clamps a nonsense bound to one probe rather than none', async () => {
    const s = scriptedGate([fail()]);
    const run = await runGate(s.gate, ctx, { maxAttempts: 0 });
    expect(run.attempts).toBe(1);
  });

  it('does not probe a gate that does not apply, and still reports why', async () => {
    const recipe = viteRecipe({ dev: 'vite', build: 'vite build' });
    const exec = vi.fn(async () => OK);
    const run = await runGate(typecheckGate, ctxWith(recipe, exec), { maxAttempts: 3 });
    expect(run.attempts).toBe(0);
    expect(run.result.status).toBe('skipped');
    expect(run.result.skippedReason).toBe('no typecheck script');
    expect(exec).not.toHaveBeenCalled();
  });

  it('reports a cancelled run as cancelled rather than as a pass', async () => {
    const s = scriptedGate([fail()]);
    const run = await runGate(
      s.gate,
      { ...ctx, abortSignal: AbortSignal.abort() },
      { maxAttempts: 3 },
    );
    expect(run.result.status).toBe('skipped');
    expect(run.result.skippedKind).toBe('cancelled');
    expect(run.attempts).toBe(0);
  });
});

describe('findings and the prompt built from them', () => {
  it('parses a location out of a tsc diagnostic and keeps the tool’s own words', () => {
    const [f] = parseFindings(TSC_FAILURE, 'typecheck');
    expect(f?.file).toBe('src/main.ts');
    expect(f?.line).toBe(7);
    expect(f?.column).toBe(7);
    expect(f?.raw).toContain('error TS2322');
    expect(formatFinding(f!)).toBe(
      "src/main.ts:7:7 — Type 'string' is not assignable to type 'number'.",
    );
  });

  it('keeps a finding that has no location at all', () => {
    const f = parseFindings('Failed to compile\n./app/page.tsx\nModule not found', 'build');
    expect(f).toHaveLength(1);
    expect(f[0]?.message).toContain('Module not found');
  });

  it('keeps the model on the named line and off everything else', () => {
    const p = renderRepairPrompt(parseFindings(TSC_FAILURE, 'typecheck'), {
      attempt: 1,
      maxAttempts: 2,
      verifyCommand: 'npm run typecheck',
    });
    expect(p).toMatch(/Do not re-survey the project/i);
    expect(p).toMatch(/Never delete a feature/i);
    expect(p).toContain('src/main.ts:7:7');
    expect(p).toContain('attempt 1 of 2');
  });

  it('renders nothing at all when there is nothing to repair', () => {
    expect(renderRepairPrompt([])).toBe('');
  });
});
