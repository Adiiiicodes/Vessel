// What kind of project is in this workspace, and how do you check it?
//
// WHAT WAS MISSING. Every verification gate on this platform hard-codes the
// script names of the BUNDLED templates. `runCleanBuildGate` runs
// `npm run typecheck` and `npm run build:verify` because that is what
// `sandbox/templates/*/package.json` declares, and all six of them declare it.
// That assumption is invisible right up until the workspace is not one of ours:
// the partial-generation / import path clones a USER'S repo, whose typecheck
// script may be called `check-types`, whose build may be plain `build`, and
// which may be a Vite app, an Expo app, a Python service or a directory of HTML
// with no npm at all.
//
// What the gate did with such a repo was not "nothing" — it was worse. A missing
// script printed the NO_SCRIPT marker, which set `skipped` and left `findings`
// empty, so `clean` computed as TRUE. A project whose types were never checked
// reported exactly what a project with clean types reports. That is the same
// class of defect as the dead dev server that used to pass as a clean build
// (see `CleanBuildResult.routeUnreachable`) and it deserves the same answer:
// say what could not be run, and why.
//
// So this module answers, from a READ-ONLY SNAPSHOT of the workspace, two
// questions that used to be answered by assumption:
//
//   1. WHAT IS THIS?      — `stack`, from the same evidence the dev-server
//                           picker already reads (package.json deps and
//                           scripts, lockfiles, framework config files, the
//                           Python/Go manifests `detectClonedRepoRunner`
//                           knows about).
//   2. HOW DO I CHECK IT? — `verification`, a recipe naming, per gate, the
//                           project's OWN script — or the reason there is no
//                           way to run that gate here.
//
// PURE, deliberately. Every input is a plain value the caller read out of the
// container; there is no exec, no fs, no clock. That is what makes it testable
// against fixture trees instead of against a live workspace, and it is the same
// posture `motion-gates.ts`, `scene-catalog.ts` and `scene-baseline.ts` already
// take beside it.
//
// IT NEVER INVENTS A COMMAND. If a project has no typecheck script, the recipe
// says so and the gate reports `skipped: no typecheck script` — it does not
// synthesize `npx tsc --noEmit`. A gate that makes up a command it was never
// asked to run turns "this project does not typecheck itself" into "your code
// is broken", which is precisely the false finding the repair loop spends a
// model turn and the user's money on.

import {
  chooseDevServer,
  detectClonedRepoRunner,
  detectPackageManager,
  type ClonedRepoRunner,
  type DevServerStrategy,
  type PackageManager,
} from './dev-server.strategy.js';

/**
 * The project families the verification recipe can speak about.
 *
 * Deliberately COARSER than `RepoRuntime` in dev-server.strategy.ts, which
 * splits Python three ways because the three take different launch commands.
 * Nothing here launches anything, so what matters is only which checks exist:
 * Django and FastAPI are checked identically (which is to say, by their own
 * scripts or not at all).
 *
 * `unknown` is a real answer and not an error. It is what a workspace we cannot
 * identify gets, and every caller must fall back to what it did before rather
 * than act on a guess.
 */
export type Stack = 'next' | 'vite' | 'expo' | 'static' | 'python' | 'node' | 'unknown';

/**
 * The parts of package.json this module reads.
 *
 * Structurally IDENTICAL to `DevServerInput['packageJson']`, down to the
 * optional properties not carrying an explicit `| undefined` — under
 * `exactOptionalPropertyTypes` that difference is load-bearing, and a manifest
 * that could not be handed straight to `chooseDevServer` would defeat the point
 * of delegating to it.
 */
export interface PackageManifest {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * A read-only picture of the workspace, taken once by the caller.
 *
 * `files` is workspace-RELATIVE paths (`app/page.tsx`, not `/app/app/page.tsx`),
 * exactly as `inspectAppDir` and `introspectClonedRuntime` already produce them.
 * It is allowed to be truncated — both callers cap the `find` — so absence of a
 * deep path is never treated as evidence of anything.
 */
export interface WorkspaceSnapshot {
  files: Set<string>;
  /** Parsed package.json, or null when absent/unparseable. */
  packageJson: PackageManifest | null;
  /**
   * Text of the non-npm manifests, when the caller read them. All optional:
   * detection degrades, it never fails, when they are missing.
   */
  manifests?:
    | {
        requirementsTxt?: string | null | undefined;
        pyprojectToml?: string | null | undefined;
        goMod?: string | null | undefined;
        /** Expo's `app.json` / `app.config.json`, read as text. */
        appJson?: string | null | undefined;
      }
    | undefined;
}

/** The gates a recipe can describe. `route` is probe-driven and has no script. */
export type GateId = 'typecheck' | 'build' | 'lint' | 'test' | 'route';

/**
 * How one gate runs against THIS project — or why it cannot.
 *
 * The two halves are mutually exclusive on purpose. `applicable: false` always
 * carries a `skippedReason`, because "we did not check" is only useful to a
 * human if it says what was not checked and why; a bare false is how a
 * never-run gate gets mistaken for a passing one.
 */
export interface GatePlan {
  applicable: boolean;
  /** The project's OWN script name — `typecheck`, `check-types`, `build:verify`. */
  script?: string | undefined;
  /**
   * Environment assignments the script needs to be SAFE to run here.
   *
   * Exists for exactly one case today and it is not cosmetic: a project with a
   * `build` but no `build:verify` is built with `NEXT_DIST_DIR=.next-verify`, so
   * a verification build cannot overwrite the `.next` the live preview is
   * serving from. Web run-4 is what that costs — the production chunk graph
   * landed in the dev server's dist dir and every `/_next/static` request 404'd
   * for the rest of the project's life.
   */
  env?: Record<string, string> | undefined;
  /** Present exactly when `applicable` is false. Reported verbatim as the skip reason. */
  skippedReason?: string | undefined;
}

/** Script NAMES this project uses, resolved from its aliases. Values are npm script keys. */
export interface ResolvedScripts {
  dev?: string | undefined;
  build?: string | undefined;
  typecheck?: string | undefined;
  lint?: string | undefined;
  test?: string | undefined;
}

/** Which gates apply to this project, and how each one runs. */
export interface VerificationRecipe {
  stack: Stack;
  packageManager: PackageManager | null;
  scripts: ResolvedScripts;
  gates: Record<GateId, GatePlan>;
}

/** Everything one snapshot tells us about a workspace. */
export interface StackDetection {
  stack: Stack;
  packageManager: PackageManager | null;
  scripts: ResolvedScripts;
  /**
   * The dev-server strategy, produced by `chooseDevServer` itself rather than
   * re-derived here. Identical BY CONSTRUCTION to what the boot path picked
   * before this module existed, which is what makes wiring the detector into
   * `bootPreviewBestEffort` a no-op for every workspace that already booted.
   */
  devServer: DevServerStrategy;
  /**
   * The cloned-repo runner (`detectClonedRepoRunner`), which covers the runtimes
   * `chooseDevServer` has no answer for — Django, FastAPI, Flask, Go, Rails.
   * Carried through rather than duplicated: this module adds the verification
   * recipe, it does not become a second launcher.
   */
  runner: ClonedRepoRunner;
  verification: VerificationRecipe;
  /** Why `stack` is what it is. Diagnostics only — logged, never branched on. */
  reason: string;
}

// ---------------------------------------------------------------------------
// Script aliases
// ---------------------------------------------------------------------------

/**
 * Names a project might give the same job, most-specific first.
 *
 * The list is closed on purpose. Matching anything that merely LOOKS like a
 * typecheck ("verify", "ci", "check") would eventually run a script that
 * deploys something, and a gate is not allowed to guess what a stranger's
 * script does. Every name here is a published convention.
 */
const TYPECHECK_ALIASES = ['typecheck', 'type-check', 'check-types', 'types'] as const;
const BUILD_ALIASES = ['build:verify', 'build'] as const;
const LINT_ALIASES = ['lint', 'lint:check', 'eslint'] as const;
const TEST_ALIASES = ['test', 'test:unit'] as const;
const DEV_ALIASES = ['dev', 'start'] as const;

/**
 * Script bodies that ARE a typecheck whatever the script is called.
 *
 * A repo whose only type check lives under a name we do not know (`ci:types`,
 * `check`) is still checkable, and the body is unambiguous: `tsc --noEmit`
 * compiles and emits nothing, which is a type check and cannot be anything
 * else. Deliberately narrow — a bare `tsc` BUILDS, and running someone's build
 * under the name of a typecheck is how a gate acquires side effects.
 */
const TYPECHECK_BODY = /\btsc\b[^\n&|;]*--noEmit\b/;

function firstScript(
  scripts: Record<string, string> | undefined,
  names: readonly string[],
): string | undefined {
  if (!scripts) return undefined;
  for (const name of names) {
    const body = scripts[name];
    if (typeof body === 'string' && body.trim().length > 0) return name;
  }
  return undefined;
}

/** A script of ANY name whose body is unmistakably `tsc --noEmit`. */
function scriptByTypecheckBody(scripts: Record<string, string> | undefined): string | undefined {
  if (!scripts) return undefined;
  for (const [name, body] of Object.entries(scripts)) {
    if (typeof body === 'string' && TYPECHECK_BODY.test(body)) return name;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Stack
// ---------------------------------------------------------------------------

const NEXT_CONFIGS = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs'];
const VITE_CONFIGS = [
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.cts',
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.cjs',
];
const PYTHON_MANIFESTS = ['requirements.txt', 'pyproject.toml', 'Pipfile', 'manage.py'];
const PYTHON_ENTRYPOINTS = ['main.py', 'app.py'];

function has(files: Set<string>, candidates: readonly string[]): boolean {
  return candidates.some((c) => files.has(c));
}

/**
 * Is this Expo? `expo` in the dependency list is decisive; an `app.json` that
 * mentions an `expo` key is the fallback for a workspace whose package.json we
 * could not parse.
 */
function looksExpo(deps: Record<string, string>, files: Set<string>, appJson: string | null): boolean {
  if ('expo' in deps || 'expo-router' in deps) return true;
  if (files.has('app.json') && appJson && /"expo"\s*:/.test(appJson)) return true;
  return false;
}

interface StackVerdict {
  stack: Stack;
  reason: string;
}

function classify(snapshot: WorkspaceSnapshot): StackVerdict {
  const { files, packageJson: pkg } = snapshot;
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const appJson = snapshot.manifests?.appJson ?? null;

  // Expo BEFORE everything: an Expo app carries `react-dom` and a web build, and
  // its checks and its dev server are Expo's, not the web ones. Checked outside
  // the `pkg` branch too, because `app.json` is the only evidence left when the
  // package.json is missing or did not parse — and a mobile app read as
  // `unknown` loses its typecheck script along with its identity.
  if (looksExpo(deps, files, appJson)) {
    return {
      stack: 'expo',
      reason: 'expo' in deps ? 'expo in package.json' : 'app.json declares an expo config',
    };
  }

  if (pkg) {
    if ('next' in deps) return { stack: 'next', reason: 'next in package.json' };
    if (has(files, NEXT_CONFIGS)) return { stack: 'next', reason: 'next.config.* present' };
    if ('vite' in deps) return { stack: 'vite', reason: 'vite in package.json' };
    if (has(files, VITE_CONFIGS)) return { stack: 'vite', reason: 'vite.config.* present' };
    // A package.json with something to run is a Node project even when we do not
    // recognise the framework — that is what `npm-dev`/`npm-start` already boot.
    if (firstScript(pkg.scripts, DEV_ALIASES)) return { stack: 'node', reason: 'package.json dev/start script' };
  }

  // No npm surface (or a package.json with nothing runnable in it) — the file
  // tree decides, in the same order `detectClonedRepoRunner` resolves runners.
  if (has(files, PYTHON_MANIFESTS)) return { stack: 'python', reason: 'python manifest present' };
  if (has(files, PYTHON_ENTRYPOINTS) && !pkg) return { stack: 'python', reason: 'python entrypoint present' };
  if (files.has('go.mod')) return { stack: 'unknown', reason: 'go.mod — no verification recipe for Go' };
  if (files.has('frontend/index.html') || files.has('index.html'))
    return { stack: 'static', reason: 'index.html with no runnable package.json' };
  // A package.json we could parse but could not run, and no other evidence:
  // still a Node project as far as its own scripts are concerned.
  if (pkg) return { stack: 'node', reason: 'package.json with no runnable script' };

  return { stack: 'unknown', reason: 'no package.json, manifest or index.html' };
}

// ---------------------------------------------------------------------------
// Verification recipe
// ---------------------------------------------------------------------------

/** The gate is not runnable here, and this is the sentence a human reads. */
function notApplicable(reason: string): GatePlan {
  return { applicable: false, skippedReason: reason };
}

function planTypecheck(stack: Stack, pkg: PackageManifest | null): GatePlan {
  if (!pkg) return notApplicable('no package.json — nothing declares a typecheck');
  const script = firstScript(pkg.scripts, TYPECHECK_ALIASES) ?? scriptByTypecheckBody(pkg.scripts);
  if (!script) return notApplicable('no typecheck script');
  void stack;
  return { applicable: true, script };
}

/**
 * The build gate, and the one place a recipe adds an env assignment.
 *
 * `build:verify` is the platform's own isolated build and is preferred wherever
 * it exists — every bundled web template declares it, so this is a no-op for
 * them. A repo that only has `build` gets it, with one guard: on Next.js a bare
 * `next build` writes into `.next`, which is the directory the LIVE preview is
 * serving from, so it is pinned to the throwaway `.next-verify` exactly as
 * `build:verify` itself does. Vite, Expo and plain Node builds write to `dist`
 * or `build`, which nothing is serving, so they need no pin.
 */
function planBuild(stack: Stack, pkg: PackageManifest | null): GatePlan {
  if (!pkg) return notApplicable('no package.json — nothing declares a build');
  const script = firstScript(pkg.scripts, BUILD_ALIASES);
  if (!script) return notApplicable('no build script');
  if (stack === 'next' && script !== 'build:verify') {
    return { applicable: true, script, env: { NEXT_DIST_DIR: '.next-verify' } };
  }
  return { applicable: true, script };
}

function planFrom(pkg: PackageManifest | null, names: readonly string[], missing: string): GatePlan {
  if (!pkg) return notApplicable(`no package.json — nothing declares a ${missing}`);
  const script = firstScript(pkg.scripts, names);
  if (!script) return notApplicable(`no ${missing} script`);
  return { applicable: true, script };
}

/**
 * The route gate needs a LIVE server, not a script, so its plan is about
 * whether this project serves anything at all. A `static` workspace does (a
 * directory served by python's http.server); an `unknown` one does not.
 */
function planRoute(stack: Stack, devServer: DevServerStrategy): GatePlan {
  if (devServer.label === 'none') return notApplicable('no dev-server strategy — nothing to probe');
  void stack;
  return { applicable: true };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Detect the stack and build the verification recipe for one workspace.
 *
 * Total and non-throwing: every branch ends in a recipe, and a workspace we
 * cannot identify gets `stack: 'unknown'` with every script-driven gate marked
 * not applicable. Callers are expected to treat `unknown` as "do exactly what
 * you did before this module existed" rather than as an instruction.
 */
export function detectStack(snapshot: WorkspaceSnapshot): StackDetection {
  const { files, packageJson: pkg } = snapshot;
  const { stack, reason } = classify(snapshot);

  const devServer = chooseDevServer({ files, packageJson: pkg });
  const runner = detectClonedRepoRunner({
    files,
    packageJson: pkg,
    ...(snapshot.manifests
      ? {
          manifests: {
            requirementsTxt: snapshot.manifests.requirementsTxt ?? null,
            pyprojectToml: snapshot.manifests.pyprojectToml ?? null,
            goMod: snapshot.manifests.goMod ?? null,
          },
        }
      : {}),
  });

  // The package manager is only meaningful when there is a package.json to run
  // scripts from; `detectPackageManager` defaults to npm for any tree, and
  // reporting "npm" for a Django app would be a small lie in a field a caller
  // may well build a command out of.
  const packageManager: PackageManager | null = pkg ? detectPackageManager(files) : null;

  const typecheckScript = planTypecheck(stack, pkg).script;
  const scripts: ResolvedScripts = {
    ...(firstScript(pkg?.scripts, DEV_ALIASES) ? { dev: firstScript(pkg?.scripts, DEV_ALIASES) } : {}),
    ...(firstScript(pkg?.scripts, BUILD_ALIASES)
      ? { build: firstScript(pkg?.scripts, BUILD_ALIASES) }
      : {}),
    ...(typecheckScript ? { typecheck: typecheckScript } : {}),
    ...(firstScript(pkg?.scripts, LINT_ALIASES) ? { lint: firstScript(pkg?.scripts, LINT_ALIASES) } : {}),
    ...(firstScript(pkg?.scripts, TEST_ALIASES) ? { test: firstScript(pkg?.scripts, TEST_ALIASES) } : {}),
  };

  const verification: VerificationRecipe = {
    stack,
    packageManager,
    scripts,
    gates: {
      typecheck: planTypecheck(stack, pkg),
      build: planBuild(stack, pkg),
      lint: planFrom(pkg, LINT_ALIASES, 'lint'),
      test: planFrom(pkg, TEST_ALIASES, 'test'),
      route: planRoute(stack, devServer),
    },
  };

  return { stack, packageManager, scripts, devServer, runner, verification, reason };
}

/**
 * One line for the logs: what we decided and what we will therefore run.
 *
 * Written out rather than left to the caller because the whole value of this
 * module is that the decision is INSPECTABLE — a gate that reports `skipped`
 * three weeks from now is only debuggable if the recipe that skipped it is in
 * the same log.
 */
export function describeRecipe(recipe: VerificationRecipe): string {
  const parts = (Object.keys(recipe.gates) as GateId[]).map((id) => {
    const plan = recipe.gates[id];
    if (!plan.applicable) return `${id}=skip(${plan.skippedReason ?? 'not applicable'})`;
    return plan.script ? `${id}=${plan.script}` : `${id}=live`;
  });
  return `${recipe.stack} [${recipe.packageManager ?? 'no pm'}] ${parts.join(' ')}`;
}
