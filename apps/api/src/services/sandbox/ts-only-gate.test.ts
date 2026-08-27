// TS-only server code — the prompt directive on every path that can emit server
// files, and the deterministic net behind it.
//
// The defect this pins: an import run over `codebydurvesh/movie-details-project`
// (a JavaScript MERN monorepo) at scope `mobile_app` produced a module whose
// backend half was JavaScript. Everything the platform writes on a server is
// TypeScript, whatever language the subject repository is in.
//
// Pure functions throughout, so this suite always runs.

import { describe, it, expect } from 'vitest';
import {
  TS_ONLY_SERVER_RULE,
  buildTsOnlyProbe,
  isAllowedJsConfig,
  isServerSidePath,
  parseTsOnlyProbe,
  renderTsOnlyRepairPrompt,
  serverJsOffenders,
  shouldCheckTsOnly,
  tsOnlyFinding,
  tsOnlyGateWorkspaces,
} from './ts-only-gate.js';
import { buildAstraPrompt } from './pipeline.service.js';
import { renderRepairPrompt } from './clean-build-gate.js';
import { buildExistingCodeContext } from '../generation/partial/existing-context.js';
import type { AnalysisResult, ConfirmedSpec } from '../generation/types/partial-gen.types.js';

// ---------------------------------------------------------------------------
// 1. THE PROMPT — the directive has to reach every path that writes server code.
// ---------------------------------------------------------------------------

describe('TS_ONLY_SERVER_RULE', () => {
  it('states the carve-out that the "follow this repo\'s conventions" text needs', () => {
    expect(TS_ONLY_SERVER_RULE).toMatch(/EVEN WHEN THE REPOSITORY YOU ARE WORKING IN IS JAVASCRIPT/);
    expect(TS_ONLY_SERVER_RULE).toMatch(/formatting.*folder layout.*but NOT its\s+language/s);
  });

  it('closes the two cheap fake fixes: rename the extension, or type everything as any', () => {
    expect(TS_ONLY_SERVER_RULE).toMatch(/renamed to `\.ts`/);
    expect(TS_ONLY_SERVER_RULE).toMatch(/every value is `any`/);
  });

  it("leaves the user's own files alone — this is about the files WE create", () => {
    expect(TS_ONLY_SERVER_RULE).toMatch(/OWN existing files are theirs/);
    expect(TS_ONLY_SERVER_RULE).toMatch(/files YOU create/);
  });

  it('names the allowed JavaScript configs so the rule is not read as absolute', () => {
    expect(TS_ONLY_SERVER_RULE).toContain('*.config.js');
  });
});

describe('buildAstraPrompt — the TS-only rule reaches every server-writing path', () => {
  const base = 'build the API for my notes app';

  it('reaches all three companion-backend modes', () => {
    for (const mode of ['greenfield-mobile', 'extend-mobile', 'extend-web'] as const) {
      expect(buildAstraPrompt(base, { companionBackend: mode })).toContain(TS_ONLY_SERVER_RULE);
    }
  });

  // The reported defect's shape: an import run whose scope stages NO `server/`
  // (mobile_app), so the companion-backend block never fires and this is the
  // only thing carrying the language.
  it('reaches an import/partial run that has no companion backend at all', () => {
    const p = buildAstraPrompt(base, {
      existingCodeContext: '# Existing Codebase\nStack: languages=javascript',
      partialScope: 'mobile_app',
    });
    expect(p).toContain(TS_ONLY_SERVER_RULE);
  });

  it('reaches a partial run identified only by its scope', () => {
    expect(buildAstraPrompt(base, { partialScope: 'module' })).toContain(TS_ONLY_SERVER_RULE);
  });

  // Position is the point: it has to qualify BOTH the companion-backend file
  // rules above it and the `languages=javascript` fact below it. At the bottom
  // of the prompt it is a footnote under the instruction it exists to beat.
  it('sits below the companion-backend file rules and ABOVE the existing-code context', () => {
    const p = buildAstraPrompt(base, {
      companionBackend: 'extend-web',
      existingCodeContext: 'Stack: languages=javascript',
      partialScope: 'web_backend',
    });
    expect(p.indexOf('server/src/db/schema.ts')).toBeLessThan(p.indexOf(TS_ONLY_SERVER_RULE));
    expect(p.indexOf(TS_ONLY_SERVER_RULE)).toBeLessThan(p.indexOf('Existing codebase context'));
  });

  it('is emitted exactly once when a run is both partial AND has a companion backend', () => {
    const p = buildAstraPrompt(base, {
      companionBackend: 'extend-mobile',
      existingCodeContext: 'ctx',
      partialScope: 'mobile_backend',
    });
    expect(p.split(TS_ONLY_SERVER_RULE).length - 1).toBe(1);
  });

  it('stays OUT of a plain greenfield build — its template is already TypeScript', () => {
    for (const scaffold of ['web', 'web-db', 'mobile', 'web-experience'] as const) {
      expect(buildAstraPrompt(base, { scaffold })).not.toContain(TS_ONLY_SERVER_RULE);
    }
    expect(buildAstraPrompt(base, {})).not.toContain(TS_ONLY_SERVER_RULE);
  });
});

describe('the extend companion-backend blocks carve language out of "follow the conventions"', () => {
  for (const mode of ['extend-mobile', 'extend-web'] as const) {
    it(`${mode} no longer lets "conventions" be read as "language"`, () => {
      const p = buildAstraPrompt('build my API', { companionBackend: mode });
      expect(p).toMatch(/with ONE exception: its LANGUAGE/);
      expect(p).toMatch(/TypeScript \(`\.ts`\) even if this repo is JavaScript/);
    });
  }
});

describe('buildExistingCodeContext — the languages= fact is qualified where it is stated', () => {
  const analysis: AnalysisResult = {
    stack: {
      languages: ['javascript'],
      frameworks: ['express', 'react'],
      package_manager: 'npm',
      database: 'mongodb',
      styling: null,
      deploy_target: null,
      confidence: 0.9,
    },
    project_type: 'fullstack',
    workspaces: [{ path: 'backend', kind: 'backend', framework: 'express' }],
    present: {
      routes: [{ method: 'GET', path: '/movies', handler_ref: 'backend/routes/movies.js' }],
      client_calls: [],
      db_schema: [],
      auth: null,
      modules: [],
    },
    missing: [{ kind: 'mobile_app', summary: 'No mobile app', confidence: 0.9, rationale: 'no app' }],
    runtime: { ran: false, reason: 'static-only', services_started: [], health: [] },
  };
  const spec: ConfirmedSpec = {
    gap_target: { kind: 'mobile_app', summary: 'Build the mobile app', module_spec: null },
    partial_scope: 'mobile_app',
    resolved_slots: {},
    summary: { will_build: [], will_modify: [], assumptions: [], estimated_credits: 8 },
    module_spec: null,
  };

  it('states the language carve-out immediately after the stack line', () => {
    const ctx = buildExistingCodeContext(analysis, spec);
    expect(ctx).toContain('languages=javascript');
    expect(ctx).toMatch(/LANGUAGE: match this stack's conventions but NOT its language/);
    expect(ctx.indexOf('languages=javascript')).toBeLessThan(ctx.indexOf('LANGUAGE:'));
  });

  it('keeps the exemption for files that already exist', () => {
    expect(buildExistingCodeContext(analysis, spec)).toMatch(
      /already exist stay in the language they are written in/,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. SCOPING — who gets checked at all.
// ---------------------------------------------------------------------------

describe('shouldCheckTsOnly', () => {
  it('covers an import/partial run whatever its scope, and a staged companion backend', () => {
    expect(shouldCheckTsOnly({ partial: true, companionBackend: false })).toBe(true);
    expect(shouldCheckTsOnly({ partial: false, companionBackend: true })).toBe(true);
    expect(shouldCheckTsOnly({ partial: true, companionBackend: true })).toBe(true);
  });

  it('skips a plain greenfield build — the workspace is our own TypeScript template', () => {
    expect(shouldCheckTsOnly({ partial: false, companionBackend: false })).toBe(false);
  });
});

// WHICH workspace(s). Run-2 (generation 0ed4ed6f) logged
// `ts_only_check {workDir:"/app/website"}` for a run whose only generated module
// was /app/mobile-app: both call sites derived the directory from the branch they
// sat in, and `finalEngine` for a mobile_app import over a WEB repo is 'both', so
// it took the web branch. The layout's own `engines × outputDirFor` is the answer.
describe('tsOnlyGateWorkspaces', () => {
  /** decideOutputLayout's rule, restated so these cases read as the real thing. */
  const dirFor = (isDual: boolean) => (engine: string) =>
    isDual ? (engine === 'web' ? '/app/website' : '/app/mobile-app') : '/app';

  it('THE DEFECT: a mobile_app import over a web repo checks /app/mobile-app', () => {
    // existingEngine 'web' + target 'mobile' ⇒ isDual, finalEngine 'both'.
    // Only dax RAN, so /app/mobile-app is the only thing we authored.
    expect(
      tsOnlyGateWorkspaces({ engines: ['mobile'], outputDirFor: dirFor(true) }),
    ).toEqual([{ engine: 'mobile', workDir: '/app/mobile-app' }]);
  });

  it('a dual run that ran BOTH engines checks both directories', () => {
    expect(
      tsOnlyGateWorkspaces({ engines: ['web', 'mobile'], outputDirFor: dirFor(true) }),
    ).toEqual([
      { engine: 'web', workDir: '/app/website' },
      { engine: 'mobile', workDir: '/app/mobile-app' },
    ]);
  });

  it('a plain web run checks /app', () => {
    expect(
      tsOnlyGateWorkspaces({ engines: ['web'], outputDirFor: dirFor(false) }),
    ).toEqual([{ engine: 'web', workDir: '/app' }]);
  });

  it('a mobile-only run checks /app', () => {
    expect(
      tsOnlyGateWorkspaces({ engines: ['mobile'], outputDirFor: dirFor(false) }),
    ).toEqual([{ engine: 'mobile', workDir: '/app' }]);
  });

  it('never probes or repairs the same directory twice', () => {
    // A non-dual layout maps every engine to /app; two probes there would also
    // mean two repair turns rewriting the same files.
    expect(
      tsOnlyGateWorkspaces({ engines: ['web', 'mobile'], outputDirFor: dirFor(false) }),
    ).toEqual([{ engine: 'web', workDir: '/app' }]);
  });

  it('no engines ran ⇒ nothing to check', () => {
    expect(tsOnlyGateWorkspaces({ engines: [], outputDirFor: dirFor(true) })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. CLASSIFICATION — server code vs the user's frontend vs an allowed config.
// ---------------------------------------------------------------------------

describe('isServerSidePath', () => {
  it('treats a server/ or backend/ directory segment as server code, at any depth', () => {
    expect(isServerSidePath('server/src/routes/items.js')).toBe(true);
    expect(isServerSidePath('backend/routes/movies.js')).toBe(true);
    expect(isServerSidePath('packages/api/backend/db/index.js')).toBe(true);
  });

  it('catches Next.js server routes living inside a frontend tree', () => {
    expect(isServerSidePath('app/api/movies/route.js')).toBe(true);
    expect(isServerSidePath('src/app/api/movies/route.mjs')).toBe(true);
    expect(isServerSidePath('pages/api/movies.js')).toBe(true);
    expect(isServerSidePath('src/pages/api/auth/[...next].js')).toBe(true);
  });

  it('does NOT fire on frontend paths that merely mention a server', () => {
    // A FILE called server.js is not a server workspace, and `src/api` in a
    // frontend is where client fetch wrappers live.
    expect(isServerSidePath('server.js')).toBe(false);
    expect(isServerSidePath('src/api/client.js')).toBe(false);
    expect(isServerSidePath('src/components/ServerStatus.jsx')).toBe(false);
    expect(isServerSidePath('app/page.js')).toBe(false);
  });
});

describe('isAllowedJsConfig — the allowlist, derived from what our templates ship', () => {
  it('allows the *.config.{js,cjs,mjs} convention', () => {
    for (const p of [
      'server/drizzle.config.js',
      'backend/jest.config.cjs',
      'next.config.mjs',
      'postcss.config.mjs',
      'babel.config.js',
      'metro.config.js',
      'server/eslint.config.js',
    ]) {
      expect(isAllowedJsConfig(p)).toBe(true);
    }
  });

  it('allows the dot-rc convention', () => {
    expect(isAllowedJsConfig('server/.eslintrc.js')).toBe(true);
    expect(isAllowedJsConfig('backend/.prettierrc.cjs')).toBe(true);
  });

  it('does NOT allow ordinary server code, however it is named', () => {
    for (const p of [
      'server/src/routes/items.js',
      'server/src/config.js',
      'server/src/lib/config/index.js',
      'backend/scripts/seed.mjs',
    ]) {
      expect(isAllowedJsConfig(p)).toBe(false);
    }
  });
});

describe('serverJsOffenders', () => {
  it("fires on server files WE created and stays silent on everything else", () => {
    const created = [
      // ours, server, JavaScript ⇒ offenders
      'backend/routes/watchlist.js',
      'server/src/db/schema.js',
      'server/src/routes/items.jsx',
      // ours, server, ALREADY TypeScript ⇒ fine (and the probe never emits it)
      'server/src/routes/movies.ts',
      'server/src/db/index.tsx',
      // ours, server, allowlisted config ⇒ fine
      'server/drizzle.config.js',
      'server/.eslintrc.js',
      // ours, but frontend ⇒ not this check's business
      'app/(tabs)/index.js',
      'src/api/client.js',
    ];
    expect(serverJsOffenders(created)).toEqual([
      'backend/routes/watchlist.js',
      'server/src/db/schema.js',
      'server/src/routes/items.jsx',
    ]);
  });

  it('is empty for a repo full of the user\'s own JavaScript that we did not create', () => {
    // The created-set is what the probe produces; a file the user already had is
    // simply never in it. Nothing here is a finding.
    expect(serverJsOffenders([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. THE PROBE — how "we created it" is actually established in the container.
// ---------------------------------------------------------------------------

describe('buildTsOnlyProbe', () => {
  const cmd = buildTsOnlyProbe('/app', 'a1b2c3d4e5f6a7b8');

  it('counts ONLY files added since the base commit, plus untracked ones', () => {
    // --diff-filter=A, never M: editing the user's own .js is legitimate work,
    // and flagging it would send a repair turn at their code.
    expect(cmd).toContain('git diff --name-only --diff-filter=A a1b2c3d4e5f6a7b8');
    expect(cmd).not.toContain('--diff-filter=M');
    expect(cmd).toContain('git ls-files --others --exclude-standard');
  });

  it('carries the sandbox safe.directory guard, like every other git read', () => {
    // Without it these commands hit "dubious ownership", end in a silent empty
    // result, and the check reports a pass it never established.
    expect(cmd).toContain('GIT_CONFIG_GLOBAL');
  });

  it('requires the repo to be THIS directory, not an ancestor', () => {
    // `git rev-parse --git-dir` alone walks up. In a dual layout the gitdir
    // moves to /app/website, and the sibling /app/mobile-app must not end up
    // diffed against the website's history.
    expect(cmd).toContain('if [ -e .git ] && git rev-parse --git-dir');
  });

  it('falls back to scanning server/ when there is no git repo (greenfield)', () => {
    const noGit = buildTsOnlyProbe('/app', null);
    expect(noGit).not.toContain('--diff-filter=A');
    expect(noGit).toContain('git ls-files --others --exclude-standard');
    expect(noGit).toContain('elif [ -d server ]');
    expect(noGit).toContain('find server \\( -name node_modules -o -name .git');
    expect(noGit).toContain('\\) -prune -o -type f -print');
  });

  // The blind spot behind run-2's inert gate. A `mobile_app` import restructures
  // the clone (gitdir included) into /app/website and builds at the sibling
  // /app/mobile-app, which has no `.git` AND no `server/`. Pointing the gate at
  // it without this branch answers TSONLY_MODE=none and finds nothing.
  it('scans a staged workspace WHOLE when it is outside any git worktree', () => {
    expect(cmd).toContain('elif [ -f .vessel-template ] || [ -f .vessel-motion ]');
    expect(cmd).toContain('echo TSONLY_MODE=staged');
    expect(cmd).toContain('find . \\( -name node_modules');
    // Ordered before the server/ branch: a staged app carrying a companion
    // backend must be scanned whole, not only under server/.
    expect(cmd.indexOf('TSONLY_MODE=staged')).toBeLessThan(cmd.indexOf('elif [ -d server ]'));
    // And still second to git: a cloned repo keeps the added-since-base
    // definition, which is what protects the user's own tree.
    expect(cmd.indexOf('TSONLY_MODE=git')).toBeLessThan(cmd.indexOf('TSONLY_MODE=staged'));
  });

  // The whole-tree scan is gated on markers `stageStarterTemplate` writes, which
  // exist ONLY in a workspace we staged. Without that test, a cloned repo whose
  // .git had been stripped (a resumed/dehydrated container) would report every
  // one of the USER'S .js files as ours.
  it('gates the whole-tree scan on OUR staged-template markers, nothing weaker', () => {
    expect(cmd).toContain('-f .vessel-template');
    expect(cmd).toContain('-f .vessel-motion');
    expect(cmd).not.toContain('-d .agent');
  });

  it("strips find's ./ prefix so a reported path is one the model can open", () => {
    expect(cmd).toContain("sed 's|^\\./||'");
  });

  it('prunes the regenerable trees a whole-tree walk would otherwise descend', () => {
    for (const dir of ['node_modules', '.expo', '.metro-cache', '.next', '.opencode']) {
      expect(cmd).toContain(`-name ${dir}`);
    }
  });

  it('refuses to interpolate a non-hex base sha', () => {
    const poisoned = buildTsOnlyProbe('/app', 'HEAD; rm -rf /');
    expect(poisoned).not.toContain('rm -rf');
    expect(poisoned).not.toContain('--diff-filter=A');
  });

  it('keeps only JS extensions and drops vendored/build output', () => {
    expect(cmd).toContain("grep -E '\\.(js|jsx|cjs|mjs)$'");
    expect(cmd).toContain('node_modules');
    expect(cmd).toContain('dist');
  });

  it('quotes the workdir so a path with a space cannot split', () => {
    expect(buildTsOnlyProbe('/app/my site', null)).toContain('cd "/app/my site"');
  });

  it('always terminates, on every branch', () => {
    expect(cmd).toContain('echo TSONLY_NO_WORKDIR; echo TSONLY_DONE; exit 0');
    expect(cmd.endsWith('echo TSONLY_DONE')).toBe(true);
  });
});

describe('parseTsOnlyProbe', () => {
  const output = (paths: string[], mode = 'git'): string =>
    [`TSONLY_MODE=${mode}`, ...paths.map((p) => `TSONLY_FILE=${p}`), 'TSONLY_DONE'].join('\n');

  it('reads the mode and the created files back', () => {
    const p = parseTsOnlyProbe(output(['server/src/a.js', 'app/b.js']));
    expect(p.inconclusive).toBe(false);
    expect(p.mode).toBe('git');
    expect(p.createdJs).toEqual(['server/src/a.js', 'app/b.js']);
  });

  it('an empty-but-complete run is a real PASS, not an inconclusive one', () => {
    const p = parseTsOnlyProbe(output([]));
    expect(p.inconclusive).toBe(false);
    expect(p.createdJs).toEqual([]);
  });

  it('a truncated or errored exec is INCONCLUSIVE, never a pass', () => {
    // The worst failure a verification gate can have is being indistinguishable
    // from a genuine pass.
    expect(parseTsOnlyProbe('').inconclusive).toBe(true);
    expect(parseTsOnlyProbe('TSONLY_MODE=git\nTSONLY_FILE=server/a.js').inconclusive).toBe(true);
    expect(parseTsOnlyProbe('bash: git: not found\nTSONLY_DONE').inconclusive).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. THE FINDING and its repair turn.
// ---------------------------------------------------------------------------

describe('tsOnlyFinding', () => {
  const probe = (paths: string[]): ReturnType<typeof parseTsOnlyProbe> => ({
    inconclusive: false,
    mode: 'git',
    createdJs: paths,
  });

  it('fires on a fabricated change-set carrying server .js files', () => {
    const f = tsOnlyFinding(probe(['backend/routes/watchlist.js', 'server/src/db/schema.js']));
    expect(f?.stage).toBe('language');
    expect(f?.message).toContain('backend/routes/watchlist.js');
    expect(f?.message).toContain('server/src/db/schema.js');
    expect(f?.message).toMatch(/whatever language the rest of the repository is in/);
  });

  it('is SILENT on a change-set of frontend files and allowlisted configs', () => {
    expect(
      tsOnlyFinding(
        probe([
          'app/(tabs)/index.js',
          'src/api/client.js',
          'server/drizzle.config.js',
          'metro.config.js',
        ]),
      ),
    ).toBeNull();
  });

  it('is SILENT when the generation created nothing in JavaScript', () => {
    expect(tsOnlyFinding(probe([]))).toBeNull();
  });

  it('is SILENT when the probe could not run', () => {
    expect(tsOnlyFinding({ inconclusive: true, mode: null, createdJs: [] })).toBeNull();
  });

  it('caps how many paths it names but still reports the true count', () => {
    const many = Array.from({ length: 12 }, (_, i) => `server/src/routes/r${i}.js`);
    const f = tsOnlyFinding(probe(many));
    expect(f?.message).toContain('12 server-side file(s)');
    expect(f?.message).toContain('and 4 more');
  });
});

describe('renderTsOnlyRepairPrompt', () => {
  const prompt = renderTsOnlyRepairPrompt(['server/src/db/schema.js'], 1, 3);

  it('names every offending file and the attempt budget', () => {
    expect(prompt).toContain('- server/src/db/schema.js');
    expect(prompt).toContain('attempt 1 of 3');
  });

  it('forbids the three cheap escapes: rename, any, delete the feature', () => {
    expect(prompt).toMatch(/Renaming the file is not enough/);
    expect(prompt).toMatch(/typing everything as `any`/);
    expect(prompt).toMatch(/Do NOT delete the feature/);
  });

  it("protects the user's own files and the config allowlist", () => {
    expect(prompt).toMatch(/Do NOT convert the user's own pre-existing files/);
    expect(prompt).toMatch(/\*\.config\.js/);
  });

  it('says a large rewrite is correct — the surgical repair rule does not apply', () => {
    expect(prompt).toMatch(/large rewrite of these files is CORRECT/);
  });
});

describe('a language finding routed through the clean-build repair prompt', () => {
  const result = {
    clean: false,
    findings: [{ stage: 'language' as const, message: 'you created 1 server-side file(s) in JavaScript: server/a.js.' }],
    stagesRun: [],
    skipped: false,
    routeUnreachable: false,
    harnessFailure: null,
  };

  it('renders as a COMPLETENESS finding, not as a compile error', () => {
    const p = renderRepairPrompt(result, 1, 3);
    // "does not build cleanly" would send the model hunting a type error that
    // is not there — the code compiles, it is just the wrong language.
    expect(p).toContain('--- The app you just wrote is NOT what was asked for. Finish it. ---');
    expect(p).toContain('Server-side code you created is in the wrong language:');
    expect(p).toContain('server/a.js');
    expect(p).not.toContain('Do not refactor, rename, restyle');
  });
});
