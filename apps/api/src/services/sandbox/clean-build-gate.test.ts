// The host-side proof that a generated app compiles and serves.
//
// Two failure modes are being guarded against, and they pull in opposite
// directions: reporting a broken app as clean (the bug this replaces), and
// reporting a working app as broken (which sends it into a pointless repair
// loop and burns the user's credits). Most of these tests are about the second.

import { describe, it, expect, vi } from 'vitest';
import {
  runCleanBuildGate,
  parseTypecheckErrors,
  parseBuildErrors,
  detectRenderError,
  detectHarnessFailure,
  renderRepairPrompt,
  isCompletenessStage,
} from './clean-build-gate.js';
import type { CleanBuildResult, CleanBuildStage } from './clean-build-gate.js';

/**
 * The literal output of the production failure this guard exists for: a root
 * `docker exec` could not follow the astra-owned /app/node_modules symlink
 * (fs.protected_symlinks + /app mode 1777), so node died resolving the entry
 * point and `tsc` never started. Generation d2c13c7d filed it as a typecheck
 * finding and spent 52 minutes and three repair turns on it.
 */
const NODE_EACCES_CRASH = [
  'node:fs:2765',
  '        binding.stat(baseLong, false, undefined, true);',
  '                ^',
  '',
  "Error: EACCES: permission denied, stat '/app/node_modules'",
  '    at Object.realpathSync (node:fs:2765:17)',
  '    at toRealPath (node:internal/modules/helpers:58:13)',
  '    at Module._findPath (node:internal/modules/cjs/loader:740:22)',
  '    at resolveMainPath (node:internal/modules/run_main:34:23)',
  '    at Function.executeUserEntryPoint [as runMain] (node:internal/modules/run_main:156:24)',
].join('\n');

const OK = '__ASTRA_OK__';
const NO_SCRIPT = '__ASTRA_NO_SCRIPT__';

/** An exec that answers per-script, defaulting to a clean pass. */
function execFor(
  answers: Partial<Record<'typecheck' | 'build:verify', string>>,
): ReturnType<typeof vi.fn<[string], Promise<string>>> {
  return vi.fn(async (cmd: string) => {
    if (cmd.includes('typecheck')) return answers['typecheck'] ?? OK;
    if (cmd.includes('build:verify')) return answers['build:verify'] ?? OK;
    return '';
  });
}

describe('parseTypecheckErrors', () => {
  it('keeps diagnostics and drops tsc chatter', () => {
    const out = parseTypecheckErrors(
      [
        'app/page.tsx(12,5): error TS2322: Type string is not assignable to type number.',
        'components/Hero.tsx(3,1): error TS2304: Cannot find name Foo.',
        'Found 2 errors in 2 files.',
        '',
      ].join('\n'),
    );
    // The summary line is not an actionable finding.
    expect(out).toHaveLength(2);
    expect(out[0]).toContain('TS2322');
  });

  it('finds nothing in a clean run', () => {
    expect(parseTypecheckErrors('')).toEqual([]);
  });
});

describe('parseBuildErrors', () => {
  it('captures the reason under a compile banner', () => {
    const out = parseBuildErrors(
      ['Failed to compile', './app/page.tsx', "Module not found: Can't resolve 'chart.js'"].join('\n'),
    );
    expect(out.length).toBeGreaterThan(0);
    expect(out.join(' ')).toContain("Can't resolve 'chart.js'");
  });

  it('ignores ordinary build progress output', () => {
    expect(
      parseBuildErrors(['Creating an optimized production build ...', 'Compiled successfully'].join('\n')),
    ).toEqual([]);
  });

  it('reports ONE finding per error, not one per line that looks like a header', () => {
    // Each of these three lines independently matches the header test, so
    // without consuming the lines it already used this reported the same error
    // three times — and the finding budget is capped, so a long import chain
    // could fill it with restatements and push a real second error out.
    const out = parseBuildErrors(
      ['Failed to compile', './app/page.tsx', "Module not found: Can't resolve 'chart.js'"].join('\n'),
    );
    expect(out).toHaveLength(1);
  });

  it('still reports two genuinely separate errors separately', () => {
    const out = parseBuildErrors(
      [
        'Failed to compile',
        './app/page.tsx',
        "Module not found: Can't resolve 'chart.js'",
        '',
        './app/about/page.tsx',
        "Module not found: Can't resolve 'lodash'",
      ].join('\n'),
    );
    expect(out).toHaveLength(2);
    expect(out.join(' ')).toContain('lodash');
  });
});

describe('detectRenderError', () => {
  it('flags a 500 and pulls out the message', () => {
    const e = detectRenderError(500, '<h2>Cannot read properties of undefined</h2>');
    expect(e).toContain('HTTP 500');
    expect(e).toContain('Cannot read properties of undefined');
  });

  it('flags a Next error page served with a 200', () => {
    // Dev-server error pages routinely come back 200; status alone is not enough.
    expect(detectRenderError(200, '<div id="__next_error__"></div>')).toContain('__next_error__');
  });

  it('does not flag a normal page', () => {
    expect(detectRenderError(200, '<html><body><h1>Welcome</h1></body></html>')).toBeNull();
  });

  it('does not flag a redirect', () => {
    expect(detectRenderError(307, '')).toBeNull();
  });
});

describe('detectHarnessFailure', () => {
  it('recognises the node crash that never reached tsc', () => {
    expect(detectHarnessFailure(NODE_EACCES_CRASH)).toContain('node_modules could not be read');
  });

  it('recognises a missing or non-executable checker binary', () => {
    expect(detectHarnessFailure('sh: 1: tsc: not found')).toContain('checker binary');
    expect(detectHarnessFailure('sh: 1: next: Permission denied')).toContain('checker binary');
    expect(detectHarnessFailure('bash: tsc: command not found')).toContain('checker binary');
  });

  it('does not mistake a source file named in a diagnostic for a missing binary', () => {
    // `\btsx\b` matches inside `page.tsx`; only the SHELL's own prefix qualifies.
    expect(
      detectHarnessFailure("error: File 'app/page.tsx' not found. The file is in the program."),
    ).toBeNull();
  });

  it('leaves a real type error alone', () => {
    // The expensive mistake in the other direction: a genuine defect classified
    // as infrastructure is silently downgraded to "nothing to report" and ships.
    expect(
      detectHarnessFailure('app/page.tsx(12,5): error TS2322: Type string is not assignable.'),
    ).toBeNull();
  });

  it('leaves a real build failure alone even when it mentions a missing module', () => {
    expect(
      detectHarnessFailure(
        ['Failed to compile.', './app/page.tsx', "Module not found: Can't resolve '@/components/hero'"].join('\n'),
      ),
    ).toBeNull();
  });

  it('leaves a script that ran and exited non-zero alone', () => {
    // ELIFECYCLE is npm reporting a REAL failing check, not npm failing to run one.
    expect(detectHarnessFailure('npm ERR! code ELIFECYCLE\nnpm ERR! errno 2')).toBeNull();
  });

  it('does not classify a crash that also carries diagnostics as infrastructure', () => {
    expect(
      detectHarnessFailure(
        ['app/page.tsx(3,1): error TS2304: Cannot find name foo.', NODE_EACCES_CRASH].join('\n'),
      ),
    ).toBeNull();
  });
});

describe('runCleanBuildGate', () => {
  it('passes a project that typechecks, builds and serves', async () => {
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: execFor({}),
      probe: async () => ({ status: 200, body: '<h1>Home</h1>' }),
    });
    expect(res.clean).toBe(true);
    expect(res.findings).toEqual([]);
    expect(res.stagesRun).toEqual(['typecheck', 'build', 'route']);
  });

  it('stops at typecheck and never runs the build', async () => {
    // Building an app that does not typecheck wastes a minute to report the
    // same errors again.
    const exec = execFor({ typecheck: 'app/page.tsx(1,1): error TS2304: Cannot find name X.' });
    const res = await runCleanBuildGate({ workDir: '/app', exec });
    expect(res.clean).toBe(false);
    expect(res.stagesRun).toEqual(['typecheck']);
    expect(exec.mock.calls.some(([c]) => String(c).includes('build:verify'))).toBe(false);
  });

  it('treats a missing script as not-applicable, not as a failure', async () => {
    // Mobile templates have no build:verify. Reporting that as broken would
    // send the model chasing a build that was never meant to run.
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: vi.fn(async () => NO_SCRIPT),
    });
    expect(res.clean).toBe(true);
    expect(res.skipped).toBe(true);
    expect(res.findings).toEqual([]);
  });

  it('reports a failure even when it cannot parse a diagnostic out of it', async () => {
    // The dangerous reading of "no parseable error" is "it passed".
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: execFor({ typecheck: 'killed: out of memory' }),
    });
    expect(res.clean).toBe(false);
    expect(res.findings[0]?.message).toContain('out of memory');
    expect(res.harnessFailure).toBeNull();
  });

  it('does not hand the model a typecheck that never ran', async () => {
    // The 52-minute failure: a permission fault in the sandbox reached the model
    // as "the app you just wrote does not build cleanly", so three repair turns
    // went on rewriting tsconfig.json for an error that was never in the source.
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: execFor({ typecheck: NODE_EACCES_CRASH }),
    });
    expect(res.findings).toEqual([]);
    expect(res.harnessFailure).toContain('node_modules could not be read');
    // Nothing was verified, so this is explicitly NOT a pass anyone may rely on.
    expect(res.skipped).toBe(true);
  });

  it('does not hand the model a build that never ran', async () => {
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: execFor({ 'build:verify': 'sh: 1: next: not found' }),
    });
    expect(res.findings).toEqual([]);
    expect(res.harnessFailure).toContain('checker binary');
    expect(res.skipped).toBe(true);
  });

  it('probes every route it was given, not just the home page', async () => {
    const probe = vi.fn(async (p: string) =>
      p === '/pricing' ? { status: 500, body: 'Error: boom' } : { status: 200, body: 'ok' },
    );
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: execFor({}),
      probe,
      routes: ['/', '/about', '/pricing'],
    });
    expect(probe).toHaveBeenCalledTimes(3);
    expect(res.clean).toBe(false);
    expect(res.findings[0]?.message).toContain('/pricing');
  });

  it('skips the route stage entirely when nothing is running to probe', async () => {
    const res = await runCleanBuildGate({ workDir: '/app', exec: execFor({}) });
    expect(res.clean).toBe(true);
    expect(res.stagesRun).not.toContain('route');
  });

  it('builds a script whose script-name lookup survives the shell', async () => {
    // REGRESSION. The npm-script existence check is JS inside a DOUBLE-quoted
    // shell string, so the property key must be SINGLE-quoted. Emitting it with
    // JSON.stringify produced ["typecheck"], which closed the shell string early
    // and left node a syntax error — node exited non-zero, that read as "this
    // project has no such script", and the gate silently skipped typecheck AND
    // build for EVERY project while reporting itself clean. It was invisible to
    // every unit test and only showed up when the generated script was run.
    const commands: string[] = [];
    await runCleanBuildGate({
      workDir: '/app',
      exec: async (cmd: string) => {
        commands.push(cmd);
        return OK;
      },
    });
    for (const cmd of commands) {
      expect(cmd).not.toMatch(/\[\s*"[^"]+"\s*\]/);
    }
    expect(commands.some((c) => c.includes("['typecheck']"))).toBe(true);
    expect(commands.some((c) => c.includes("['build:verify']"))).toBe(true);
  });

  it('stops as soon as the run is cancelled', async () => {
    // Stop means stop: a cancelled run must not be held open by a production
    // build that takes a minute to finish on its own.
    const exec = execFor({});
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec,
      abortSignal: AbortSignal.abort(),
    });
    expect(exec).not.toHaveBeenCalled();
    expect(res.skipped).toBe(true);
  });

  it('reports rather than throws when the container exec dies', async () => {
    // Refusing to ship a working app because a docker exec failed would be a
    // worse bug than the one the gate prevents.
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: vi.fn().mockRejectedValue(new Error('container gone')),
    });
    expect(res.clean).toBe(true);
    expect(res.skipped).toBe(true);
  });

  it('does not treat an unreachable dev server as a code defect', async () => {
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: execFor({}),
      probe: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    });
    expect(res.findings).toEqual([]);
    expect(res.skipped).toBe(true);
  });

  it('flags a dead dev server instead of reporting the build clean', async () => {
    // THE regression this flag exists for. Every probe failing used to leave
    // `findings` empty, which made `clean` compute to true — so a build whose
    // dev server never came up was indistinguishable from a genuine pass and
    // shipped to the user as one. `clean` alone is no longer a sufficient
    // verdict; callers must also read `routeUnreachable`.
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: execFor({}),
      routes: ['/', '/about', '/pricing'],
      probe: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    });
    expect(res.routeUnreachable).toBe(true);
    expect(res.stagesRun).toContain('route');
  });

  it('does not flag unreachable when the server answered at least once', async () => {
    // A single flaky request must not be read as "the server is down" — that
    // would burn the caller's revival budget restarting a healthy dev server.
    const probe = vi
      .fn()
      .mockResolvedValueOnce({ status: 200, body: '<html>ok</html>' })
      .mockRejectedValueOnce(new Error('ECONNRESET'));
    const res = await runCleanBuildGate({
      workDir: '/app',
      exec: execFor({}),
      routes: ['/', '/about'],
      probe,
    });
    expect(res.routeUnreachable).toBe(false);
  });

  it('leaves routeUnreachable false when there is no probe at all', async () => {
    // No dev server was ever offered, so the route stage never ran. That is
    // "not applicable", not "unreachable" — conflating them would make every
    // mobile build (which has no dev server to probe) announce a dead preview.
    const res = await runCleanBuildGate({ workDir: '/app', exec: execFor({}) });
    expect(res.routeUnreachable).toBe(false);
    expect(res.stagesRun).not.toContain('route');
  });
});

describe('renderRepairPrompt', () => {
  it('forbids deleting the feature to make the error go away', () => {
    const p = renderRepairPrompt(
      { clean: false, findings: [{ stage: 'build', message: 'x' }], stagesRun: ['build'], skipped: false, routeUnreachable: false, harnessFailure: null },
      1,
      2,
    );
    expect(p).toMatch(/Never delete a feature/i);
    expect(p).toMatch(/Do not refactor, rename, restyle/i);
  });

  it('keeps the model off a re-survey and on the named files', () => {
    const p = renderRepairPrompt(
      { clean: false, findings: [{ stage: 'typecheck', message: 'x' }], stagesRun: ['typecheck'], skipped: false, routeUnreachable: false, harnessFailure: null },
      1,
      2,
    );
    expect(p).toMatch(/Do not re-survey the project/i);
  });

  it('bans the bare build that would corrupt the live preview', () => {
    const p = renderRepairPrompt(
      { clean: false, findings: [{ stage: 'build', message: 'x' }], stagesRun: ['build'], skipped: false, routeUnreachable: false, harnessFailure: null },
      1,
      2,
    );
    expect(p).toContain('build:verify');
    expect(p).toMatch(/Never a bare `npm run build`/);
  });

  it('explains the usual causes when pages fail on render', () => {
    const p = renderRepairPrompt(
      { clean: false, findings: [{ stage: 'route', message: '/ → HTTP 500' }], stagesRun: ['route'], skipped: false, routeUnreachable: false, harnessFailure: null },
      2,
      2,
    );
    expect(p).toMatch(/server\/client boundary/i);
    expect(p).toContain('attempt 2 of 2');
  });
});

// Completeness findings — an app that COMPILES and is not what was asked for.
//
// Generation feb1c2c2 passed typecheck, build and route probe while serving the
// template's own demo page (a landing page for a fictitious delivery-fleet
// product) instead of the feedback board that was requested. Nothing a compiler
// can see was wrong, so these findings are reported by the caller rather than by
// the gate's own checks — and they need the OPPOSITE repair instruction from a
// type error, because the fix is a large rewrite of app/page.tsx.
describe('renderRepairPrompt — completeness findings', () => {
  const res = (findings: { stage: CleanBuildStage; message: string }[]): CleanBuildResult => ({
    clean: false,
    findings,
    stagesRun: ['typecheck'],
    skipped: false,
    routeUnreachable: false,
    harnessFailure: null,
  });

  it('does not tell a model with an unfinished app that it "does not build cleanly"', () => {
    const p = renderRepairPrompt(res([{ stage: 'wiring', message: 'app/page.tsx unchanged' }]), 1, 2);
    expect(p).toMatch(/NOT what was asked for/i);
    expect(p).not.toMatch(/does not build cleanly/i);
  });

  it('does NOT print the surgical "do not refactor" rule when nothing is broken', () => {
    // That rule is right for a type error and exactly wrong here: rewriting the
    // homepage IS the fix, so leaving it in would argue against the repair.
    const p = renderRepairPrompt(res([{ stage: 'wiring', message: 'app/page.tsx unchanged' }]), 1, 2);
    expect(p).not.toMatch(/Do not refactor, rename, restyle/i);
    // …but the bare-build ban must survive on every path.
    expect(p).toMatch(/Never a bare `npm run build`/);
  });

  it('keeps the surgical rule when there IS a compile error, and says so explicitly', () => {
    const p = renderRepairPrompt(
      res([
        { stage: 'wiring', message: 'app/page.tsx unchanged' },
        { stage: 'typecheck', message: 'app/x.ts(1,1): error TS2300: Duplicate identifier' },
      ]),
      1,
      2,
    );
    expect(p).toMatch(/unfinished, and it does not build cleanly/i);
    expect(p).toMatch(/Do not refactor, rename, restyle/i);
    // The two instructions contradict unless the prompt scopes them.
    expect(p).toMatch(/applies to the compile errors, not to this/i);
  });

  it('tells a truncated turn its aborted tool call never ran, and to split large writes', () => {
    const p = renderRepairPrompt(
      res([{ stage: 'truncated', message: 'the turn was cut off mid-edit' }]),
      1,
      2,
    );
    expect(p).toMatch(/never ran/i);
    expect(p).toMatch(/several sequential edits/i);
  });

  it('orders completeness above compile errors — the wrong app outranks a type error', () => {
    const p = renderRepairPrompt(
      res([
        { stage: 'typecheck', message: 'error TS2300' },
        { stage: 'wiring', message: 'app/page.tsx unchanged' },
      ]),
      1,
      2,
    );
    expect(p.indexOf('starter template')).toBeLessThan(p.indexOf('TypeScript errors'));
  });

  it('classifies the two families', () => {
    expect(isCompletenessStage('wiring')).toBe(true);
    expect(isCompletenessStage('truncated')).toBe(true);
    expect(isCompletenessStage('typecheck')).toBe(false);
    expect(isCompletenessStage('build')).toBe(false);
    expect(isCompletenessStage('route')).toBe(false);
  });
});

// SELF-CONTAINED REPAIR (night3/admin-db-precedence, 2026-08-05). Generation
// cb64cbe5's repair turns made ZERO edits across two whole attempts because the
// model could not retrieve the build brief or image URL list from its own
// (correctly-resumed, but 270k+-token) session — its own captured reasoning:
// "I can't find the build prompt or image URLs... referring to something in a
// previous conversation context that I don't have." These pin that a repair
// prompt now carries those facts directly rather than only pointing at them.
describe('renderRepairPrompt — RepairPromptContext (self-contained repair)', () => {
  const res = (findings: { stage: CleanBuildStage; message: string }[]): CleanBuildResult => ({
    clean: false,
    findings,
    stagesRun: ['typecheck'],
    skipped: false,
    routeUnreachable: false,
    harnessFailure: null,
  });

  it('is a complete no-op when context is omitted — every existing call site is unaffected', () => {
    const withoutArg = renderRepairPrompt(res([{ stage: 'build', message: 'x' }]), 1, 2);
    const withUndefined = renderRepairPrompt(res([{ stage: 'build', message: 'x' }]), 1, 2, undefined);
    const withEmpty = renderRepairPrompt(res([{ stage: 'build', message: 'x' }]), 1, 2, {});
    expect(withUndefined).toBe(withoutArg);
    expect(withEmpty).toBe(withoutArg);
  });

  it('embeds the template name', () => {
    const p = renderRepairPrompt(res([{ stage: 'build', message: 'x' }]), 1, 2, {
      template: 'web-experience',
    });
    expect(p).toContain('Template: web-experience');
  });

  it('embeds the build brief, truncated to the bounded cap rather than in full', () => {
    const longBrief = 'A restaurant ordering site. '.repeat(200); // well over 1500 chars
    const p = renderRepairPrompt(res([{ stage: 'build', message: 'x' }]), 1, 2, { brief: longBrief });
    expect(p).toContain('What this product IS (from your build brief)');
    expect(p).toContain('A restaurant ordering site.');
    // Bounded: the full 200x-repeated brief must not appear verbatim.
    expect(p.length).toBeLessThan(longBrief.length);
  });

  it('ignores a blank/whitespace-only brief', () => {
    const p = renderRepairPrompt(res([{ stage: 'build', message: 'x' }]), 1, 2, { brief: '   \n  ' });
    expect(p).not.toContain('What this product IS');
  });

  it('re-embeds the imageAssetsBlock VERBATIM, exactly as renderImageAssetsPrompt produced it', () => {
    const block =
      '\n\n--- REAL IMAGES (REQUIRED — use these EXACT URLs) ---\n' +
      '- [hero] https://images.unsplash.com/photo-123  (1600x900)  alt: "A plated dish"  — Photo by Someone';
    const p = renderRepairPrompt(res([{ stage: 'images', message: 'no <img> found' }]), 1, 2, {
      imageAssetsBlock: block,
    });
    expect(p).toContain(block);
    expect(p).toContain('https://images.unsplash.com/photo-123');
  });

  it('points an images finding at "above" instead of "your build prompt" once the URLs are re-embedded', () => {
    const block = '\n\n--- REAL IMAGES (REQUIRED — use these EXACT URLs) ---\n- [hero] https://x/y.jpg';
    const withContext = renderRepairPrompt(res([{ stage: 'images', message: 'no <img> found' }]), 1, 2, {
      imageAssetsBlock: block,
    });
    const withoutContext = renderRepairPrompt(
      res([{ stage: 'images', message: 'no <img> found' }]),
      1,
      2,
    );
    expect(withContext).toMatch(/REAL IMAGES" list above/);
    expect(withoutContext).toMatch(/REAL IMAGES" list in your build prompt/);
  });

  it('places the recap BEFORE the findings — background, not the ask', () => {
    const p = renderRepairPrompt(res([{ stage: 'build', message: 'a type error' }]), 1, 2, {
      template: 'web-crud-db',
      brief: 'A restaurant ordering site.',
    });
    expect(p.indexOf('Template: web-crud-db')).toBeLessThan(p.indexOf('Build errors'));
    expect(p.indexOf('What this product IS')).toBeLessThan(p.indexOf('Build errors'));
  });

  it('composes all three facts together without one crowding out another', () => {
    const p = renderRepairPrompt(res([{ stage: 'images', message: 'no <img> found' }]), 1, 2, {
      template: 'web-experience',
      brief: 'A restaurant ordering site with online menu browsing.',
      imageAssetsBlock: '\n\n--- REAL IMAGES (REQUIRED — use these EXACT URLs) ---\n- [hero] https://x/y.jpg',
    });
    expect(p).toContain('Template: web-experience');
    expect(p).toContain('A restaurant ordering site with online menu browsing.');
    expect(p).toContain('https://x/y.jpg');
  });
});
