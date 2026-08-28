// What the detector says about six workspaces, and why each answer matters.
//
// The recipe is the input to every gate, so a wrong answer here is not a wrong
// log line — it is a gate running the wrong script, or worse, a gate reporting
// `skipped: no typecheck script` about a project that has one. The fixtures are
// therefore real trees: the scripts are copied from `sandbox/templates/*` and
// from what `npm create vite` actually writes, not invented.

import { describe, it, expect } from 'vitest';

import { detectStack, describeRecipe, type WorkspaceSnapshot } from './stack-detector.js';

const snap = (
  files: string[],
  packageJson: WorkspaceSnapshot['packageJson'],
  manifests?: WorkspaceSnapshot['manifests'],
): WorkspaceSnapshot => ({
  files: new Set(files),
  packageJson,
  ...(manifests ? { manifests } : {}),
});

/** `sandbox/templates/web-blank/package.json`, verbatim. */
const WEB_BLANK = {
  scripts: {
    dev: 'next dev',
    build: 'next build',
    'build:verify': 'NEXT_DIST_DIR=.next-verify next build',
    start: 'next start',
    typecheck: 'tsc --noEmit',
  },
  dependencies: { next: '15.0.0', react: '19.0.0' },
  devDependencies: { typescript: '5.6.0' },
};

/** What `npm create vite@latest -- --template react-ts` writes, plus a typecheck script. */
const VITE_REACT_TS = {
  scripts: {
    dev: 'vite',
    build: 'tsc -b && vite build',
    preview: 'vite preview',
    typecheck: 'tsc --noEmit',
  },
  dependencies: { react: '19.0.0', 'react-dom': '19.0.0' },
  devDependencies: { vite: '7.0.0', typescript: '5.8.0' },
};

/** `sandbox/templates/mobile-expo/package.json`, verbatim. */
const MOBILE_EXPO = {
  scripts: {
    start: 'expo start',
    web: 'expo start --web',
    typecheck: 'tsc --noEmit',
  },
  dependencies: { expo: '52.0.0', react: '18.3.1' },
};

describe('detectStack — what is this project', () => {
  it('calls the bundled web template next, from its dependency', () => {
    const d = detectStack(snap(['package.json', 'app/page.tsx', 'next.config.js'], WEB_BLANK));
    expect(d.stack).toBe('next');
    expect(d.devServer.label).toBe('npm-dev');
  });

  it('calls a Vite app vite even though it also has an index.html', () => {
    // A Vite project's root index.html is its ENTRY, not a static site. Reading
    // it as static-html would serve the un-bundled source through python's
    // http.server and show the user a page with a bare <script type=module>.
    const d = detectStack(
      snap(['package.json', 'index.html', 'vite.config.ts', 'src/main.tsx'], VITE_REACT_TS),
    );
    expect(d.stack).toBe('vite');
    expect(d.devServer.label).toBe('npm-dev');
  });

  it('calls an Expo app expo rather than node, before any web framework', () => {
    const d = detectStack(snap(['package.json', 'app.json', 'app/(tabs)/index.tsx'], MOBILE_EXPO));
    expect(d.stack).toBe('expo');
  });

  it('recognises Expo from app.json when package.json could not be parsed', () => {
    const d = detectStack(
      snap(['app.json', 'App.tsx'], null, { appJson: '{ "expo": { "name": "demo" } }' }),
    );
    expect(d.stack).toBe('expo');
  });

  it('calls a directory of HTML static, and serves it', () => {
    const d = detectStack(snap(['index.html', 'styles.css', 'app.js'], null));
    expect(d.stack).toBe('static');
    expect(d.devServer.label).toBe('static-html');
  });

  it('calls a Python service python and finds it a runner', () => {
    const d = detectStack(
      snap(['requirements.txt', 'main.py'], null, {
        requirementsTxt: 'fastapi==0.115.0\nuvicorn==0.32.0\n',
      }),
    );
    expect(d.stack).toBe('python');
    expect(d.runner.runtime).toBe('python-fastapi');
  });

  it('reads a Django project as python from manage.py alone', () => {
    const d = detectStack(snap(['manage.py', 'app/settings.py'], null));
    expect(d.stack).toBe('python');
    expect(d.runner.runtime).toBe('python-django');
  });

  it('reads the package manager off the lockfile, and only when there is a package.json', () => {
    expect(detectStack(snap(['package.json', 'pnpm-lock.yaml'], WEB_BLANK)).packageManager).toBe('pnpm');
    expect(detectStack(snap(['package.json', 'bun.lockb'], WEB_BLANK)).packageManager).toBe('bun');
    // A Django app is not an npm project, and saying "npm" here would be a
    // small lie in a field a caller may well build a command out of.
    expect(detectStack(snap(['manage.py'], null)).packageManager).toBeNull();
  });

  it('says unknown, and picks no dev server, for a tree it cannot identify', () => {
    const d = detectStack(snap(['README.md', 'notes/todo.txt'], null));
    expect(d.stack).toBe('unknown');
    expect(d.devServer.label).toBe('none');
    expect(d.devServer.command).toBe('');
  });

  it('says unknown for an empty snapshot rather than guessing', () => {
    // This is the case that matters most: an exec that returned nothing must
    // not produce a confident recipe, because the caller turns a confident
    // recipe into "this project declares no typecheck script".
    expect(detectStack(snap([], null)).stack).toBe('unknown');
  });
});

describe('the verification recipe — which gates apply, and under what name', () => {
  it('names the bundled template’s own scripts, which is what the gate already ran', () => {
    const { verification: r } = detectStack(snap(['package.json'], WEB_BLANK));
    expect(r.gates.typecheck).toEqual({ applicable: true, script: 'typecheck' });
    expect(r.gates.build).toEqual({ applicable: true, script: 'build:verify' });
  });

  it('finds a typecheck script under a name we did not think of', () => {
    // The whole point of a recipe: `check-types` is a real convention (turborepo
    // scaffolds use it) and hard-coding `typecheck` reports it as absent.
    const pkg = { scripts: { dev: 'vite', 'check-types': 'tsc --noEmit' }, devDependencies: { vite: '7' } };
    const { verification: r } = detectStack(snap(['package.json'], pkg));
    expect(r.gates.typecheck.script).toBe('check-types');
  });

  it('finds a typecheck by its BODY when the name is unrecognisable', () => {
    const pkg = { scripts: { dev: 'vite', 'ci:types': 'tsc --noEmit -p tsconfig.json' }, devDependencies: { vite: '7' } };
    expect(detectStack(snap(['package.json'], pkg)).verification.gates.typecheck.script).toBe('ci:types');
  });

  it('does not mistake a plain `tsc` build for a typecheck', () => {
    // A bare `tsc` EMITS. Running someone's build under the name of a typecheck
    // is how a verification gate acquires side effects.
    const pkg = { scripts: { dev: 'node server.js', compile: 'tsc' } };
    const r = detectStack(snap(['package.json'], pkg)).verification;
    expect(r.gates.typecheck.applicable).toBe(false);
    expect(r.gates.typecheck.skippedReason).toBe('no typecheck script');
  });

  it('says NO TYPECHECK SCRIPT — not "passed" — when the project has none', () => {
    // THE property this task exists for. A project that does not typecheck
    // itself must be reported as unchecked, never as checked and clean.
    const pkg = { scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '7' } };
    const r = detectStack(snap(['package.json', 'index.html'], pkg)).verification;
    expect(r.stack).toBe('vite');
    expect(r.gates.typecheck).toEqual({ applicable: false, skippedReason: 'no typecheck script' });
  });

  it('marks every script gate inapplicable when there is no package.json at all', () => {
    const r = detectStack(snap(['index.html'], null)).verification;
    expect(r.gates.typecheck.applicable).toBe(false);
    expect(r.gates.build.applicable).toBe(false);
    expect(r.gates.typecheck.skippedReason).toContain('no package.json');
    // …but a static site still SERVES something, so the route gate applies.
    expect(r.gates.route.applicable).toBe(true);
  });

  it('handles a package.json with dependencies and no scripts at all', () => {
    // The "no-scripts" fixture. The framework is still identifiable, so the
    // stack is right and every gate honestly reports that it cannot run.
    const pkg = { dependencies: { next: '15.0.0' } };
    const d = detectStack(snap(['package.json', 'app/page.tsx'], pkg));
    expect(d.stack).toBe('next');
    expect(d.scripts).toEqual({});
    expect(d.verification.gates.typecheck.skippedReason).toBe('no typecheck script');
    expect(d.verification.gates.build.skippedReason).toBe('no build script');
  });

  it('pins a Next build with no build:verify to the throwaway dist dir', () => {
    // A bare `next build` writes into the `.next` the LIVE preview serves from.
    // Web run-4 is what that costs: the production chunk graph replaced the dev
    // server's, and every /_next/static request 404'd for the rest of its life.
    const pkg = { scripts: { dev: 'next dev', build: 'next build' }, dependencies: { next: '15' } };
    const plan = detectStack(snap(['package.json'], pkg)).verification.gates.build;
    expect(plan.script).toBe('build');
    expect(plan.env).toEqual({ NEXT_DIST_DIR: '.next-verify' });
  });

  it('does not pin a Vite build, which writes somewhere nothing is serving', () => {
    const plan = detectStack(snap(['package.json'], VITE_REACT_TS)).verification.gates.build;
    expect(plan.script).toBe('build');
    expect(plan.env).toBeUndefined();
  });

  it('leaves the mobile template without a build gate, exactly as today', () => {
    // mobile-expo has no build:verify and no build. Reporting that as broken
    // would send the model chasing a build that was never meant to run here.
    const r = detectStack(snap(['package.json', 'app.json'], MOBILE_EXPO)).verification;
    expect(r.gates.typecheck.script).toBe('typecheck');
    expect(r.gates.build.applicable).toBe(false);
  });

  it('describes itself in one line, skips included', () => {
    const line = describeRecipe(detectStack(snap(['package.json'], WEB_BLANK)).verification);
    expect(line).toContain('next');
    expect(line).toContain('typecheck=typecheck');
    expect(line).toContain('build=build:verify');
    expect(line).toContain('lint=skip(no lint script)');
  });
});
