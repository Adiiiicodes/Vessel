// Deterministic .env file loading. Call loadEnvFiles() before anything reads
// process.env — app.config.ts does it immediately before its parseEnv().
//
// ─── WHY THIS EXISTS ─────────────────────────────────────────────────────────
//
// For an unknown length of time the deployed API silently ran on `.env` while
// every operator believed it ran on `.env.production`. Values written only to
// `.env.production` — ADMIN_PANEL_ENABLED, the planner model, the spend cap —
// never reached the app across three separate `pm2 reload --update-env` cycles.
// `/projects/:id/admin/entitlement` 404'd for a whole night with the flag "live"
// in the file, and a full generation billed against a planner model the operator
// had never selected in that file.
//
// The cause is an ordering bug in PM2 CLUSTER mode, and it is invisible:
//
//   1. ecosystem.config.cjs set `interpreter_args: '… --require dotenv/config'`
//      and put DOTENV_CONFIG_PATH=/…/.env.production in the app's `env:` block.
//   2. In cluster mode PM2 does NOT put that `env:` block in the worker's
//      exec-time environment. It serialises the whole app env into a single
//      `pm2_env` JSON variable and applies it to `process.env` from INSIDE the
//      worker — which happens AFTER Node has already run `--require` preloads.
//      Verified on the live host: a running worker's /proc/<pid>/environ
//      contains neither NODE_ENV nor DOTENV_CONFIG_PATH, only `pm2_env`.
//   3. So `dotenv/config` executed with DOTENV_CONFIG_PATH unset and fell back
//      to its documented default, `path.resolve(process.cwd(), '.env')`.
//      DOTENV_CONFIG_OVERRIDE was equally invisible, so it did not override
//      anything either.
//
// `pm2 env 0` shows DOTENV_CONFIG_PATH set, ecosystem.config.cjs shows it set,
// and dotenv 16.4.5 does support both variables — every check an operator would
// run says the wiring is correct. It is correct; it is just read too late. The
// old comment in ecosystem.config.cjs claimed this approach "works in both fork
// and cluster mode". It has it exactly backwards: it works in FORK mode, where
// PM2 spawns a real child with the env applied at exec, and silently reads the
// wrong file in CLUSTER mode.
//
// ─── THE FIX ─────────────────────────────────────────────────────────────────
//
// The application loads its own env files, at a point where NODE_ENV is
// reliably readable, instead of depending on a preload the process manager
// cannot schedule correctly. One owner, one order, and a boot line that states
// what happened so this can never again be a silent mismatch.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'dotenv';

/** Files in DESCENDING precedence. The real environment outranks all of them. */
function candidateFiles(mode: string): string[] {
  return [`.env.${mode}.local`, `.env.${mode}`, '.env.local', '.env'];
}

/**
 * The file a stray `dotenv/config` preload would have read: dotenv's default is
 * always `<cwd>/.env`, because that is the fallback taken when DOTENV_CONFIG_PATH
 * is not visible. Any process.env entry whose value is byte-identical to this
 * file's is therefore indistinguishable from a real environment variable, and we
 * must be willing to overwrite it — otherwise the very bug this module fixes
 * would survive, with `.env` still beating `.env.production`.
 */
const PRELOAD_DEFAULT_FILE = '.env';

/** Logged (by NAME and SOURCE FILE only — never by value) to prove which file won. */
const SENTINEL_KEYS = [
  'DATABASE_URL',
  'ADMIN_PANEL_ENABLED',
  'PAYMENTS_ENABLED',
  'STORE_PUBLISHING_ENABLED',
];

export interface EnvFileLoad {
  file: string;
  exists: boolean;
  /** Keys the file defines. */
  keys: number;
  /** Keys this file actually supplied (i.e. nothing higher-precedence had them). */
  applied: number;
}

export interface EnvLoadResult {
  mode: string;
  cwd: string;
  files: EnvFileLoad[];
  /** Keys taken back from a stray preload so a higher-precedence file could win. */
  reclaimedFromPreload: number;
  /** Sentinel key → the file that supplied it ('<environment>' = shell/PM2). */
  sources: Record<string, string>;
  /**
   * Keys that ONLY `.env` defines while running in a non-development mode. In
   * production that is a misconfiguration: `.env` is the dev file, and anything
   * living solely there is one `rm .env` away from vanishing.
   */
  productionKeysOnlyInDevFile: string[];
}

let cached: EnvLoadResult | null = null;

/**
 * Load env files into `process.env` with a fixed precedence:
 *
 *   real environment  >  .env.<mode>.local  >  .env.<mode>  >  .env.local  >  .env
 *
 * Idempotent — repeated calls return the first result and touch nothing.
 * A no-op under NODE_ENV=test so the suite never picks up a developer's files.
 *
 * `mode` may be passed explicitly by tooling that must validate a specific
 * environment's files regardless of its own NODE_ENV — the deploy's env gate
 * does this, so it checks the same file the workers will actually read.
 * `cwd` is injectable so the tests can point at a throwaway workspace without
 * process.chdir(), which vitest workers do not support.
 */
export function loadEnvFiles(options: { mode?: string; cwd?: string } = {}): EnvLoadResult {
  if (cached) return cached;

  const mode = options.mode ?? process.env.NODE_ENV ?? 'development';
  const cwd = options.cwd ?? process.cwd();

  if (mode === 'test') {
    cached = {
      mode,
      cwd,
      files: [],
      reclaimedFromPreload: 0,
      sources: {},
      productionKeysOnlyInDevFile: [],
    };
    return cached;
  }

  const files = candidateFiles(mode);
  const parsed = new Map<string, Record<string, string>>();
  const loads: EnvFileLoad[] = [];

  for (const file of files) {
    const path = resolve(cwd, file);
    if (!existsSync(path)) {
      loads.push({ file, exists: false, keys: 0, applied: 0 });
      continue;
    }
    let content: Record<string, string> = {};
    try {
      content = parse(readFileSync(path));
    } catch {
      // An unreadable/mangled env file must not take the process down here —
      // env.ts's schema validation is the layer that decides what is fatal.
      loads.push({ file, exists: true, keys: 0, applied: 0 });
      continue;
    }
    parsed.set(file, content);
    loads.push({ file, exists: true, keys: Object.keys(content).length, applied: 0 });
  }

  // Which process.env entries are genuinely from the shell/PM2, and which are
  // just a stray preload's copy of `.env`? Only the latter may be overwritten.
  const preloadFile = parsed.get(PRELOAD_DEFAULT_FILE) ?? {};
  const overridable = new Set<string>();
  for (const [key, value] of Object.entries(preloadFile)) {
    if (process.env[key] === value) overridable.add(key);
  }

  const sources: Record<string, string> = {};
  for (const key of Object.keys(process.env)) {
    if (!overridable.has(key)) sources[key] = '<environment>';
  }

  for (const file of files) {
    const content = parsed.get(file);
    if (!content) continue;
    const load = loads.find((l) => l.file === file)!;
    for (const [key, value] of Object.entries(content)) {
      // Already settled by the real environment or a higher-precedence file.
      if (sources[key] !== undefined) continue;
      process.env[key] = value;
      sources[key] = file;
      load.applied += 1;
    }
  }

  const devOnly =
    mode === 'development'
      ? []
      : Object.entries(sources)
          .filter(([, src]) => src === PRELOAD_DEFAULT_FILE)
          .map(([key]) => key)
          .sort();

  cached = {
    mode,
    cwd,
    files: loads,
    reclaimedFromPreload: overridable.size,
    sources: Object.fromEntries(
      SENTINEL_KEYS.map((k) => [k, sources[k] ?? '<unset>']),
    ),
    productionKeysOnlyInDevFile: devOnly,
  };

  logResult(cached);
  return cached;
}

/**
 * One line, on stdout, before any logger exists. JSON so it sits alongside pino
 * output and greps the same way. Values are NEVER logged — only key names, file
 * names and counts.
 *
 * `console` rather than the app logger is not a shortcut: this runs during the
 * module evaluation that BUILDS the config the logger is constructed from, so no
 * logger can exist yet. PM2 captures stdout into the same file as pino's output.
 */
function logResult(result: EnvLoadResult): void {
  const summary = {
    msg: 'env_files_loaded',
    mode: result.mode,
    cwd: result.cwd,
    // In precedence order, highest first.
    order: result.files.map(
      (f) => `${f.file}${f.exists ? `(${f.applied}/${f.keys})` : '(absent)'}`,
    ),
    reclaimedFromPreload: result.reclaimedFromPreload,
    sources: result.sources,
  };
  // eslint-disable-next-line no-console -- pre-logger boot diagnostic; see above
  console.log(JSON.stringify(summary));

  if (result.productionKeysOnlyInDevFile.length > 0) {
    // eslint-disable-next-line no-console -- pre-logger boot diagnostic; see above
    console.log(
      JSON.stringify({
        msg: 'env_keys_only_in_dev_file',
        mode: result.mode,
        file: PRELOAD_DEFAULT_FILE,
        // Names only. These are live in this process but would disappear if the
        // dev file were removed, and they are invisible to anyone reading
        // .env.<mode> to find out how production is configured.
        keys: result.productionKeysOnlyInDevFile,
      }),
    );
  }
}

// Deliberately NO side effect on import. An auto-load would cache a result keyed
// on this process's NODE_ENV before a caller that needs a specific environment
// (the deploy's env gate, pinned to production) ever got to ask for one, and
// would then silently hand back the wrong mode. Callers invoke loadEnvFiles()
// themselves — app.config.ts does it at module scope, immediately before the
// parseEnv() that reads what it loaded.
