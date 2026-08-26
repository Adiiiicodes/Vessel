// Production-bundle BOOT GATE.
//
// THE OUTAGE THIS EXISTS FOR. Deploy 2636054 shipped a `schema-apply.ts` that did
// `import { Client } from 'pg'`. CI was fully green — typecheck, lint and 1800+
// unit tests — and the deploy's own `pnpm run build` succeeded. Every one of the 5
// new PM2 workers then started, produced ZERO log lines, never listened, and the
// health check got connection-refused 15x until the deploy auto-rolled-back.
//
// The reason nothing upstream caught it: `pg` is CommonJS and is marked
// `--external` in the production esbuild bundle, so `dist/server.js` keeps a
// literal `import { Client } from "pg"` that NODE links at runtime. Node's
// cjs-module-lexer can't see pg's dynamically-assigned exports, so the named
// import is a link-time SyntaxError — thrown during module INSTANTIATION, before
// any module body executes, which is why not even the logger got a line out.
//
//   - `tsc` can't see it: @types/pg declares `export class Client`.
//   - `vitest` can't see it: vite's transform rewrites CJS interop to `require()`.
//   - `esbuild` can't see it: `--external` means it never resolves the package.
//
// Only running the real artifact on real Node catches this class of bug, so that
// is exactly what this test does: build the production bundle with the REAL build
// script (so the `--external` list can never drift out of sync), then spawn it and
// assert the module graph instantiates.
//
// The assertion is deliberately a POSITIVE one. We run with an almost-empty env so
// the app's own env validation throws immediately — reaching that throw is proof
// that linking succeeded and application code executed. No DB, no Redis, no
// secrets, no network, no port bound.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Signatures of a failure to LINK the ESM graph (as opposed to an app-level throw). */
const LINK_ERROR_PATTERNS = [
  /Named export .* not found/,
  /does not provide an export named/,
  /ERR_MODULE_NOT_FOUND/,
  /Cannot find package/,
  /ERR_REQUIRE_ESM/,
];

// WINDOWS ENV CASING. Node's real `process.env` is a case-INSENSITIVE proxy on
// Windows, so `PATH` and `Path` are the same variable. Vitest replaces it with a
// plain object, and the casing Windows actually used leaks through: `process.env.PATH`
// reads back EMPTY because the value is stored under `Path`. That silently built a
// child PATH with no System32 on it, so the `shell: true` spawn below could not find
// `cmd.exe` itself — ENOENT, a null `status`, and a null `stderr`, i.e. a failure that
// looked like a broken build. The two helpers below make the lookups casing-proof.

/** The parent's value for an env var, found however Windows happened to case it. */
function parentEnv(name: string): string | undefined {
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : process.env[key];
}

/**
 * `base` with `PATH` present exactly once. Spreading `process.env` on Windows can
 * leave BOTH `Path` and `PATH` in the child's env block; which one wins is not ours
 * to decide, so every other casing is dropped and one canonical `PATH` is set.
 */
function withPath(base: NodeJS.ProcessEnv, pathValue: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.toLowerCase() !== 'path') env[key] = value;
  }
  env.PATH = pathValue;
  return env;
}

// For `shell: true` Node reads the LOWERCASE `process.env.comspec` and otherwise
// falls back to a bare `cmd.exe` that it must then find on PATH. Name the shell
// outright rather than depending on either.
const shell: string | boolean =
  process.platform === 'win32' ? (parentEnv('ComSpec') ?? 'cmd.exe') : true;

let outDir: string;

describe('production bundle boots', () => {
  beforeAll(() => {
    // Must live INSIDE the repo, exactly like the real `dist/`: the bundle's
    // `--external` imports are resolved by Node relative to the bundle's own
    // location, and `"type": "module"` is inherited from the repo's package.json.
    // A bundle in the OS temp dir would fail to find `fastify` and parse as CJS.
    outDir = mkdtempSync(path.join(repoRoot, '.tmp-prod-bundle-'));
  });

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  it('builds with the real build script and instantiates its ESM graph on Node', () => {
    // Take the ACTUAL build command so the --external list is never duplicated here.
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    const buildCmd = pkg.scripts.build;
    expect(buildCmd, 'package.json needs a build script').toBeTruthy();
    expect(buildCmd).toContain('--outdir=dist');

    const build = spawnSync(buildCmd.replace('--outdir=dist', `--outdir=${outDir}`), {
      cwd: repoRoot,
      shell,
      encoding: 'utf8',
      // npm scripts get node_modules/.bin on PATH; replicate that for `esbuild`.
      env: withPath(
        process.env,
        `${path.join(repoRoot, 'node_modules', '.bin')}${path.delimiter}${parentEnv('PATH') ?? ''}`,
      ),
    });
    // `build.error` is what distinguishes "esbuild rejected the source" from "the
    // spawn never happened at all"; without it the latter reads as an empty stderr.
    expect(build.status, `build failed:\n${build.error ?? ''}\n${build.stderr ?? ''}`).toBe(0);

    // Spawn the built artifact with a near-empty env. `env -i`-style: we keep only
    // PATH so Node itself runs. NODE_ENV=production so we exercise the prod path.
    const run = spawnSync(process.execPath, [path.join(outDir, 'server.js')], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 60_000,
      env: withPath({ NODE_ENV: 'production' }, parentEnv('PATH') ?? ''),
    });

    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;

    for (const pattern of LINK_ERROR_PATTERNS) {
      expect(
        output,
        `Production bundle failed to LINK — the workers would boot to nothing and ` +
          `never listen. Most likely a named import from a CommonJS package that is ` +
          `in the build's --external list; import the default and destructure ` +
          `instead (see schema-apply.ts / database.ts).\n\n${output.slice(0, 4000)}`,
      ).not.toMatch(pattern);
    }

    // Positive proof the graph linked AND application code ran: the app's own env
    // validation is what rejected us, not the module loader.
    expect(
      output,
      `Expected the app's env validation to reject the empty env, which proves the ` +
        `bundle linked and executed. Got:\n\n${output.slice(0, 4000)}`,
    ).toContain('Environment validation failed');
  }, 120_000);
});
