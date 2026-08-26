// Single source of truth for which dev-server command runs inside the sandbox.
//
// Wire format produced from this module: see
// docs/contracts/preview-readiness.contract.md.
//
// The sandbox image (sandbox-base/Dockerfile) exposes ONE port: 3000.
// Every strategy MUST bind its server to that port. core-services then maps
// host:previewPort → container:3000 and proxies /sandbox/proxy/<id>/* to it.

export interface DevServerInput {
  /** Relative file paths that exist inside the sandbox /app workspace. */
  files: Set<string>;
  /**
   * Parsed /app/package.json if present, else null. `dependencies` /
   * `devDependencies` are read by `pinDevServerToInternalPort` to tell a Vite app
   * (which ignores `PORT`) from a CRA/Next one — the caller already hands over the
   * whole parsed manifest, so this is purely additive.
   */
  packageJson: {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } | null;
}

export type StrategyLabel = 'npm-dev' | 'npm-start' | 'static-html' | 'none';

export interface DevServerStrategy {
  /**
   * Shell command to exec inside the container. MUST use `nohup ... &` so
   * the process survives the SSH session closing. Empty string when label
   * is 'none'.
   */
  command: string;
  /** Working directory for the exec. */
  cwd: string;
  /** Internal port the server is expected to bind to. Must match Dockerfile EXPOSE. */
  expectedPort: number;
  /** Short identifier for logs, metrics, and the readiness payload. */
  label: StrategyLabel;
}

const INTERNAL_PORT = 3000;
const CWD = '/app';

/**
 * The dist dir the LIVE preview serves from — `next dev`'s default, and the one
 * a plain `next build` would otherwise overwrite.
 */
export const LIVE_DIST_DIR = '.next';

/**
 * The env assignment that pins a dev server to the live dist dir.
 *
 * Exported so the guard's two halves can be asserted against each other: the
 * sandbox image defaults `NEXT_DIST_DIR` to `.next-verify` so a stray model
 * build cannot land in `.next`, which only works if every dev server we launch
 * says otherwise explicitly.
 */
export const LIVE_DIST_ENV_PREFIX = `NEXT_DIST_DIR=${LIVE_DIST_DIR}`;

export function chooseDevServer(input: DevServerInput): DevServerStrategy {
  const { files, packageJson } = input;

  // Priority 1: package.json with a non-empty `dev` script
  // (Next.js, Vite, Astro, etc.).
  if (packageJson?.scripts?.dev) {
    return {
      command: 'nohup npm run dev > /app/.dev.log 2>&1 &',
      cwd: CWD,
      expectedPort: INTERNAL_PORT,
      label: 'npm-dev',
    };
  }

  // Priority 2: package.json with a non-empty `start` script (plain Node).
  if (packageJson?.scripts?.start) {
    return {
      command: 'nohup npm start > /app/.dev.log 2>&1 &',
      cwd: CWD,
      expectedPort: INTERNAL_PORT,
      label: 'npm-start',
    };
  }

  // Priority 3: static HTML — frontend/index.html (Anton's scaffold default)
  // wins over root index.html because it's the more specific intent.
  if (files.has('frontend/index.html')) {
    return {
      command: `nohup python3 -m http.server ${INTERNAL_PORT} --directory /app/frontend > /app/.dev.log 2>&1 &`,
      cwd: CWD,
      expectedPort: INTERNAL_PORT,
      label: 'static-html',
    };
  }
  if (files.has('index.html')) {
    return {
      command: `nohup python3 -m http.server ${INTERNAL_PORT} --directory /app > /app/.dev.log 2>&1 &`,
      cwd: CWD,
      expectedPort: INTERNAL_PORT,
      label: 'static-html',
    };
  }

  // No strategy matched. Caller logs this; preview proxy will 503 with
  // state="none" (see readiness contract).
  return {
    command: '',
    cwd: CWD,
    expectedPort: INTERNAL_PORT,
    label: 'none',
  };
}

// ── Force the npm strategies onto the sandbox's ONE published port ────────────
//
// RC-A. `chooseDevServer` emits a bare `npm run dev` / `npm start` and ASSUMES the
// app binds :3000, because that assumption holds for the platform's OWN generated
// Next.js templates. It is FALSE for a repo the USER imported:
//   • a Vite frontend binds 5173 (see `nodeDefaultPort` below, which encodes exactly
//     that), and Vite ignores the `PORT` env var entirely — it only takes `--port`;
//   • create-react-app / react-scripts needs `PORT` (and `HOST` to listen on
//     0.0.0.0 rather than localhost, which a host-side probe cannot reach);
//   • `next dev` honours `PORT` but has no `--host` flag at all.
// The sandbox publishes host:previewPort → container:3000 ONLY, so anything bound
// elsewhere is invisible: `waitForDevServerReady(previewPort)` polls for its whole
// 180s budget, throws, and the dual project's website lane is never registered —
// which is precisely the "Starting your preview…" forever bug.
//
// So: pin the bind. `PORT`/`HOST` cover CRA, Next and most Node servers; `--port`/
// `--host` are appended ONLY for Vite, because `next dev --host` is not a valid
// flag and `react-scripts` rejects both. `BROWSER=none` stops CRA trying to launch
// a browser inside a headless container.
//
// Pure and non-mutating: `cwd`, `expectedPort` and `label` are passed through
// untouched, and the `nohup … &` shape is preserved, so `retargetStrategyCwd` still
// rewrites the result correctly.
export function pinDevServerToInternalPort(
  strategy: DevServerStrategy,
  packageJson: DevServerInput['packageJson'],
): DevServerStrategy {
  // static-html binds `${INTERNAL_PORT}` explicitly and 'none' has no command —
  // neither needs (or tolerates) an npm env prefix.
  if (strategy.label !== 'npm-dev' && strategy.label !== 'npm-start') return strategy;
  if (!strategy.command) return strategy;

  // `env VAR=… npm …` rather than `VAR=… npm …` so the prefix is a plain argv
  // rewrite that survives being embedded in the `nohup … &` line unchanged.
  //
  // NEXT_DIST_DIR is pinned EXPLICITLY to the live `.next`, and it has to be,
  // because the sandbox image sets `NEXT_DIST_DIR=.next-verify` as the
  // container-wide default. That default is the deterministic half of the
  // build-isolation guard: a model that ignores every instruction and runs a
  // plain `next build` / `npm run build` inherits it and writes its production
  // chunk graph into `.next-verify`, where it harms nothing. Web run-4 is what
  // happens without it — the model "ran the build to verify", replaced the
  // running dev server's `.next` with hashed production chunks, and every
  // `/_next/static` request 404'd for the rest of the project's life.
  //
  // The pin belongs here rather than in the template's `dev` script so it also
  // covers imported repos, whose package.json we do not own.
  const envPrefix = `env PORT=${INTERNAL_PORT} HOST=0.0.0.0 BROWSER=none ${LIVE_DIST_ENV_PREFIX} `;
  let command = strategy.command.replace(/(^|\s)npm(\s)/, `$1${envPrefix}npm$2`);

  const deps = { ...packageJson?.dependencies, ...packageJson?.devDependencies };
  const scriptName = strategy.label === 'npm-dev' ? 'dev' : 'start';
  const script = packageJson?.scripts?.[scriptName] ?? '';
  // Vite ONLY reads the flags. Skip them when the repo's own script already pins a
  // port (`vite --port 4000`, `vite -p 4000`) — the readiness probe would then be
  // wrong either way, and silently overriding the author's port is worse.
  const scriptPinsPort = script.includes('--port') || script.includes(' -p ');
  if ('vite' in deps && !scriptPinsPort) {
    command = insertBeforeRedirect(command, ` -- --port ${INTERNAL_PORT} --host 0.0.0.0`);
  }

  return { ...strategy, command };
}

/**
 * Splice `extra` into a `nohup <cmd> > <log> 2>&1 &` line directly after the
 * command, i.e. BEFORE any redirection or the trailing `&` — appending at the end
 * would hand the flags to the shell instead of to npm.
 */
function insertBeforeRedirect(command: string, extra: string): string {
  const at = command.search(/\s*(?:\d?>|&\s*$)/);
  if (at === -1) return `${command}${extra}`;
  return `${command.slice(0, at)}${extra}${command.slice(at)}`;
}

// ── T12-B. Make the pinned dev server accept the proxied preview hostname ─────
//
// Vite >=5.4.12 / >=6.0.9 rejects any request whose `Host` header isn't on an
// explicit allowlist ("Blocked request. This host (...) is not allowed.") —
// https://vite.dev/config/server-options.html#server-allowedhosts. `allowedHosts`
// is config-FILE-only; there is no `--allowed-hosts` CLI flag. Every proxied
// preview request arrives with `Host: <projectId>[-...].preview.microdolphin.com`,
// a hostname an ARBITRARY imported repo's own vite.config can't have anticipated,
// so every proxied request gets Vite's block page instead of the app — this is
// the residual left after RC-A (pinDevServerToInternalPort) got the server
// listening on the right port at all.
//
// Fix: generate a WRAPPER config that imports/extends the repo's own vite config
// (when one exists) via `mergeConfig`, sets `server.allowedHosts: true`, and
// launch with `--config <wrapper>`. This can't fight anything the repo's own
// config does (plugins, aliases, env handling) because it delegates to it rather
// than replacing it, and it degrades cleanly to a bare `allowedHosts: true`
// config when the repo has none. CRA (react-scripts) has no per-repo config
// escape hatch for its webpack-dev-server host check short of ejecting, so it
// gets the documented env-var opt-out instead. Next.js and static-html never
// host-check, so both are no-ops here.
const VITE_CONFIG_CANDIDATES = [
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.cts',
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.cjs',
];

/** Filename for the generated wrapper — deliberately NOT in VITE_CONFIG_CANDIDATES. */
const ALLOWED_HOSTS_CONFIG_FILE = 'vite.config.microdolphin-allowed-hosts.mjs';

export interface AllowedHostsPatch {
  strategy: DevServerStrategy;
  /** Wrapper config to write into the sandbox (via `exec`) before launch, when needed. */
  configFile?: { path: string; contents: string };
}

/**
 * Patch a resolved (already-pinned) strategy so the dev server it launches
 * accepts the proxied preview hostname. Pure — the caller is responsible for
 * actually writing `configFile` into the sandbox via `exec` before running
 * `strategy.command`. No-op for anything that isn't an npm-driven Vite or CRA
 * app (Next.js, static-html, 'none', or a repo using neither dependency).
 */
export function applyDevServerAllowedHosts(
  strategy: DevServerStrategy,
  packageJson: DevServerInput['packageJson'],
  files: Set<string>,
  workDir: string,
): AllowedHostsPatch {
  if (strategy.label !== 'npm-dev' && strategy.label !== 'npm-start') return { strategy };
  if (!strategy.command) return { strategy };

  const deps = { ...packageJson?.dependencies, ...packageJson?.devDependencies };

  if ('vite' in deps) {
    const existing = VITE_CONFIG_CANDIDATES.find((f) => files.has(f)) ?? null;
    const configPath = `${workDir}/${ALLOWED_HOSTS_CONFIG_FILE}`;
    const contents = existing
      ? [
          "import { defineConfig, mergeConfig } from 'vite';",
          `import baseConfigExport from './${existing}';`,
          '',
          'export default defineConfig(async (env) => {',
          '  const base =',
          "    typeof baseConfigExport === 'function' ? await baseConfigExport(env) : await baseConfigExport;",
          "  return mergeConfig(base, { server: { allowedHosts: true } });",
          '});',
          '',
        ].join('\n')
      : [
          "import { defineConfig } from 'vite';",
          '',
          'export default defineConfig({ server: { allowedHosts: true } });',
          '',
        ].join('\n');

    // Splice `--config <path>` into the args passed after `--` (npm forwards
    // everything after its own `--` to the underlying `vite` binary). Reuse the
    // existing `-- --port ... --host ...` block from pinDevServerToInternalPort
    // when present; otherwise open a fresh `--` section.
    const extra = strategy.command.includes(' -- ') ? ` --config ${configPath}` : ` -- --config ${configPath}`;
    const command = insertBeforeRedirect(strategy.command, extra);
    return { strategy: { ...strategy, command }, configFile: { path: configPath, contents } };
  }

  if ('react-scripts' in deps) {
    // CRA's webpack-dev-server host check has no per-repo config file escape
    // hatch short of ejecting; DANGEROUSLY_DISABLE_HOST_CHECK is CRA's own
    // documented opt-out for exactly this proxied-host scenario. Chaining a
    // second `env` in front of the one pinDevServerToInternalPort already
    // inserted is valid (`env A=1 env B=2 cmd` runs `env B=2 cmd` as the first
    // env's command) and keeps this patch independent of that prefix's exact
    // shape.
    const command = strategy.command.replace(
      /(^|\s)npm(\s)/,
      '$1env DANGEROUSLY_DISABLE_HOST_CHECK=true npm$2',
    );
    return { strategy: { ...strategy, command } };
  }

  return { strategy };
}

// ── Authoritative path: pick the dev-server command from Anton's bucketed
// tech-stack on the code.generated event. This bypasses the file heuristic
// when the producer told us exactly what was generated.
export interface TechStackBuckets {
  frontend: 'html' | 'framework';
  backend: 'javascript' | 'typescript' | 'python' | 'nextjs' | 'none';
}

export function commandFromTechStack(ts: TechStackBuckets): DevServerStrategy {
  if (ts.frontend === 'html') {
    // Anton's frontend codegen agent ALWAYS writes html_css_js projects to
    // /app/frontend/. Serving /app instead used to leak a directory listing
    // when generation failed mid-flight (only styles.css written, no
    // index.html in /app root) — python's http.server happily renders the
    // listing and the iframe shows it as if everything is fine. Hardcoding
    // /app/frontend matches the scaffold convention; if the agent ever
    // changes that convention, fix it at the scaffold layer.
    return {
      command: `nohup python3 -m http.server ${INTERNAL_PORT} --directory /app/frontend > /app/.dev.log 2>&1 &`,
      cwd: CWD,
      expectedPort: INTERNAL_PORT,
      label: 'static-html',
    };
  }

  // Any framework (Next/Vite/Astro/etc.) — Anton prompts the codegen agent
  // to bind to port 3000. If a future framework defaults elsewhere, fix it
  // in the scaffold, not here.
  return {
    command: 'nohup npm run dev > /app/.dev.log 2>&1 &',
    cwd: CWD,
    expectedPort: INTERNAL_PORT,
    label: 'npm-dev',
  };
}

// ── B-M2-01: cloned-repo runner detection ────────────────────────────────────
//
// The strategies above target Anton's GREENFIELD output (npm/python, port 3000,
// scaffold conventions). The partial-gen / M2 runtime-introspection path instead
// CLONES a user's existing repo, which may use any package manager (npm / yarn /
// pnpm / bun) and any runtime (Node, Python — Django / FastAPI / Flask, Go,
// Ruby on Rails, or a static site). This detector picks a dev-server command for
// that arbitrary repo. Where we control the bind we FORCE port 3000 (the sandbox
// EXPOSE) so the existing host→3000 mapping + readiness probe just work; where
// the app self-binds (Node scripts, `go run`, a bare python entrypoint) we emit a
// framework-default GUESS and flag it so the dynamic port detector (B-M2-03) can
// correct it from the container's actual listening socket.

/** JS/TS package managers we can drive, picked from the repo's lockfile. */
export type PackageManager = 'npm' | 'yarn' | 'pnpm' | 'bun';

/** Runtime family detected for a cloned repo. */
export type RepoRuntime =
  | 'node'
  | 'python-django'
  | 'python-fastapi'
  | 'python-flask'
  | 'python-generic'
  | 'go'
  | 'ruby-rails'
  | 'static-html'
  | 'unknown';

export interface ClonedRepoInput {
  /** Relative file paths that exist in the cloned /app workspace. */
  files: Set<string>;
  /** Parsed /app/package.json if present, else null. */
  packageJson: {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } | null;
  /**
   * Optional text of a few manifest files the caller has already read, used to
   * disambiguate the Python framework (FastAPI vs Flask vs Django vs bare). All
   * optional — detection degrades to `python-generic` without them.
   */
  manifests?: {
    requirementsTxt?: string | null;
    pyprojectToml?: string | null;
    goMod?: string | null;
  };
}

export interface ClonedRepoRunner {
  /** Shell command to start the dev server (nohup-wrapped, logs to /app/.dev.log). Empty when runtime is 'unknown'. */
  command: string;
  /** Working directory for the exec. */
  cwd: string;
  /** Package manager when Node, else null. */
  packageManager: PackageManager | null;
  /** Detected runtime family. */
  runtime: RepoRuntime;
  /** Port the server is expected on. 3000 when we forced the bind; a framework guess otherwise. */
  expectedPort: number;
  /**
   * True when `expectedPort` is a GUESS (the app self-selects its port) — the
   * caller should run dynamic port detection (B-M2-03) and trust the observed
   * socket over this value. False when we passed the port on the command line.
   */
  portIsGuessOnly: boolean;
}

const SANDBOX_PORT = INTERNAL_PORT; // 3000 — the sandbox image's single EXPOSE.

/** Pick the package manager from the repo's lockfile; defaults to npm. */
export function detectPackageManager(files: Set<string>): PackageManager {
  if (files.has('bun.lockb') || files.has('bun.lock')) return 'bun';
  if (files.has('pnpm-lock.yaml')) return 'pnpm';
  if (files.has('yarn.lock')) return 'yarn';
  // package-lock.json / npm-shrinkwrap.json or no lockfile → npm.
  return 'npm';
}

/** `<pm> run <script>` in each manager's idiomatic form. */
function pmRun(pm: PackageManager, script: string): string {
  switch (pm) {
    case 'npm':
      return `npm run ${script}`;
    case 'yarn':
      return `yarn ${script}`;
    case 'pnpm':
      return `pnpm ${script}`;
    case 'bun':
      return `bun run ${script}`;
  }
}

const nohup = (cmd: string): string => `nohup ${cmd} > /app/.dev.log 2>&1 &`;

function nodeDefaultPort(pkg: ClonedRepoInput['packageJson']): number {
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  if ('vite' in deps) return 5173;
  // next / react-scripts / astro / nuxt and most others default to 3000.
  return 3000;
}

/** True if any of the given package names appears in requirements.txt / pyproject.toml text. */
function pyHas(manifests: ClonedRepoInput['manifests'], ...pkgs: string[]): boolean {
  const hay = `${manifests?.requirementsTxt ?? ''}\n${manifests?.pyprojectToml ?? ''}`.toLowerCase();
  return pkgs.some((p) => hay.includes(p.toLowerCase()));
}

/**
 * Detect a dev-server runner for an arbitrary CLONED repo. Pure + deterministic —
 * unit-testable over a files-set + manifest fixtures.
 */
export function detectClonedRepoRunner(input: ClonedRepoInput): ClonedRepoRunner {
  const { files, packageJson, manifests } = input;

  // 1. Node — a package.json with a runnable script. Honour the repo's PM.
  if (packageJson) {
    const pm = detectPackageManager(files);
    const script = packageJson.scripts?.dev
      ? 'dev'
      : packageJson.scripts?.start
        ? 'start'
        : null;
    if (script) {
      return {
        command: nohup(pmRun(pm, script)),
        cwd: CWD,
        packageManager: pm,
        runtime: 'node',
        expectedPort: nodeDefaultPort(packageJson),
        portIsGuessOnly: true, // the npm/vite/next script self-selects the port
      };
    }
  }

  // 2. Python — manage.py ⇒ Django; otherwise FastAPI / Flask / bare entrypoint.
  //    Django / uvicorn / flask all take an explicit bind, so we force port 3000.
  if (files.has('manage.py')) {
    return {
      command: nohup(`python manage.py runserver 0.0.0.0:${SANDBOX_PORT}`),
      cwd: CWD,
      packageManager: null,
      runtime: 'python-django',
      expectedPort: SANDBOX_PORT,
      portIsGuessOnly: false,
    };
  }
  const hasPyManifest =
    files.has('requirements.txt') || files.has('pyproject.toml') || files.has('Pipfile');
  if (hasPyManifest) {
    if (pyHas(manifests, 'fastapi', 'uvicorn')) {
      // Best-effort app target — main:app is the most common; a wrong guess is
      // caught by readiness (no socket) and the introspector can retry.
      const target = files.has('app/main.py') ? 'app.main:app' : 'main:app';
      return {
        command: nohup(`uvicorn ${target} --host 0.0.0.0 --port ${SANDBOX_PORT}`),
        cwd: CWD,
        packageManager: null,
        runtime: 'python-fastapi',
        expectedPort: SANDBOX_PORT,
        portIsGuessOnly: false,
      };
    }
    if (pyHas(manifests, 'flask')) {
      return {
        command: nohup(`flask run --host 0.0.0.0 --port ${SANDBOX_PORT}`),
        cwd: CWD,
        packageManager: null,
        runtime: 'python-flask',
        expectedPort: SANDBOX_PORT,
        portIsGuessOnly: false,
      };
    }
    // A python project we can't classify — run its conventional entrypoint. It
    // self-binds, so the port is a guess for the dynamic detector to correct.
    const entry = files.has('main.py') ? 'main.py' : files.has('app.py') ? 'app.py' : null;
    if (entry) {
      return {
        command: nohup(`python ${entry}`),
        cwd: CWD,
        packageManager: null,
        runtime: 'python-generic',
        expectedPort: SANDBOX_PORT,
        portIsGuessOnly: true,
      };
    }
  }

  // 3. Go — `go run .` self-binds; port is a guess.
  if (files.has('go.mod')) {
    return {
      command: nohup('go run .'),
      cwd: CWD,
      packageManager: null,
      runtime: 'go',
      expectedPort: SANDBOX_PORT,
      portIsGuessOnly: true,
    };
  }

  // 4. Ruby on Rails — bin/rails present; force the bind.
  if (files.has('bin/rails') || files.has('config.ru')) {
    const cmd = files.has('bin/rails')
      ? `bundle exec rails server -b 0.0.0.0 -p ${SANDBOX_PORT}`
      : `bundle exec rackup -o 0.0.0.0 -p ${SANDBOX_PORT}`;
    return {
      command: nohup(cmd),
      cwd: CWD,
      packageManager: null,
      runtime: 'ruby-rails',
      expectedPort: SANDBOX_PORT,
      portIsGuessOnly: false,
    };
  }

  // 5. Static HTML — serve the directory on the sandbox port.
  if (files.has('frontend/index.html')) {
    return {
      command: nohup(`python3 -m http.server ${SANDBOX_PORT} --directory /app/frontend`),
      cwd: CWD,
      packageManager: null,
      runtime: 'static-html',
      expectedPort: SANDBOX_PORT,
      portIsGuessOnly: false,
    };
  }
  if (files.has('index.html')) {
    return {
      command: nohup(`python3 -m http.server ${SANDBOX_PORT} --directory /app`),
      cwd: CWD,
      packageManager: null,
      runtime: 'static-html',
      expectedPort: SANDBOX_PORT,
      portIsGuessOnly: false,
    };
  }

  // No runnable surface detected.
  return {
    command: '',
    cwd: CWD,
    packageManager: null,
    runtime: 'unknown',
    expectedPort: SANDBOX_PORT,
    portIsGuessOnly: true,
  };
}

// ── Framework-aware readiness (TASK 1.2, mirrors DEMO/readiness-verifier.ts) ──
//
// A bare "GET / returned <500" is a weak readiness signal: `next dev` answers
// the loading shell / a redirect long before the route compile that the iframe
// actually needs has finished. Deriving the framework lets the readiness probe
// add a second, framework-specific gate (e.g. Next's /_next/static, which is
// only served once the compiler is up) so we flip to "ready" when the preview
// can really render — not merely when the port is listening.

/** Narrower than StrategyLabel — distinguishes framework families for the health gate. */
export type FrameworkHint = 'nextjs' | 'vite' | 'react' | 'none';

/**
 * Derive a FrameworkHint from the dev-server strategy plus the package.json
 * deps. `none` short-circuits to no framework gate (static HTML / no strategy).
 */
export function deriveFrameworkHint(
  strategyLabel: StrategyLabel,
  packageJson: {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } | null,
): FrameworkHint {
  if (strategyLabel === 'none' || strategyLabel === 'static-html') return 'none';

  const deps = {
    ...packageJson?.dependencies,
    ...packageJson?.devDependencies,
  };
  if ('next' in deps) return 'nextjs';
  if ('vite' in deps) return 'vite';
  return 'react';
}

/**
 * Framework-specific path for the second readiness gate, or null when "GET /
 * returned <500" is already the best available signal (plain React, static
 * HTML, no framework).
 *
 * Next.js:  /_next/static — only served once the compiler is up.
 * Vite:     /__vite_ping  — Vite's built-in keepalive ping.
 * React/none: no extra endpoint beyond `/`.
 */
export function appHealthPath(framework: FrameworkHint): string | null {
  switch (framework) {
    case 'nextjs':
      return '/_next/static';
    case 'vite':
      return '/__vite_ping';
    case 'react':
    case 'none':
      return null;
  }
}
