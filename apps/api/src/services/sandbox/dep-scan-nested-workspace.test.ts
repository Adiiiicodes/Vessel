// The undeclared-import scanner must not cross into a NESTED npm workspace.
//
// THE PRODUCTION FAILURE. A full-stack mobile project is two workspaces in one
// tree: `/app` is the Expo app and `/app/server` is a companion Fastify backend
// with its OWN package.json and its OWN node_modules (symlinked to the
// mobile-backend template). The scanner's `walk()` skipped only vendored/build
// directories, so it read `/app/server/src/**`, collected the backend's bare
// imports, and resolved them against the EXPO app's node_modules — where of
// course they are absent. Generation 9dd12d42 reported exactly the backend
// template's dependency set as missing:
//
//   ["drizzle-kit","@neondatabase/serverless","drizzle-orm","fastify","@fastify/cors","zod"]
//
// and tried to install all six into the app's resume-delta prefix
// (`resume_delta_install_failed`, then `preview_dep_scan_via_delta ok:false`).
// The failure was the visible half; the SUCCESS case is worse — six backend
// packages spliced into the Expo app's symlink farm, giving shared dependencies
// two realpaths inside one resolution root.
//
// Node's own rule is the fix: a directory with a package.json is where module
// resolution for the files under it begins, so those files are not this
// workspace's business.
//
// These tests EXECUTE the generated scanner with node against a fixture tree
// rather than asserting on its source text — the bug was in what the script
// does, and a string match would have passed either way.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildDepScanScript, parseScannedMissingSpecs } from './pipeline.service.js';

let root: string;

/** Run the real generated scanner over `appDir` and return what it reported. */
function scan(appDir: string): string[] {
  const script = buildDepScanScript({ workDir: appDir, install: false });
  const scriptPath = join(root, 'dep-scan.cjs');
  writeFileSync(scriptPath, script, 'utf8');
  const out = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' });
  return parseScannedMissingSpecs(out) ?? [];
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'astra-depscan-'));

  // /app — the Expo app. `zustand` is a real gap: imported, not installed.
  const app = join(root, 'app');
  mkdirSync(join(app, 'app'), { recursive: true });
  mkdirSync(join(app, 'node_modules', 'expo-router'), { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'mobile-app' }), 'utf8');
  writeFileSync(
    join(app, 'app', 'index.tsx'),
    "import { Link } from 'expo-router';\nimport { create } from 'zustand';\n",
    'utf8',
  );

  // /app/server — the companion backend. Its own workspace, its own deps, none
  // of which are (or should be) present in the app's node_modules.
  const server = join(app, 'server', 'src');
  mkdirSync(server, { recursive: true });
  mkdirSync(join(app, 'server', 'node_modules', 'fastify'), { recursive: true });
  writeFileSync(
    join(app, 'server', 'package.json'),
    JSON.stringify({ name: 'mobile-backend', dependencies: { fastify: '4.28.1' } }),
    'utf8',
  );
  writeFileSync(
    join(server, 'index.ts'),
    "import Fastify from 'fastify';\nimport cors from '@fastify/cors';\nimport { drizzle } from 'drizzle-orm/neon-http';\nimport { z } from 'zod';\n",
    'utf8',
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('dep scan across a nested workspace', () => {
  it('never reports the backend workspace’s dependencies as app gaps', () => {
    const missing = scan(join(root, 'app'));
    for (const pkg of ['fastify', '@fastify/cors', 'drizzle-orm', 'zod']) {
      expect(missing).not.toContain(pkg);
    }
  });

  it('still reports a genuine gap in the app itself', () => {
    // The guard must not be a blanket "scan less" — the pass still has to work.
    // Reported as `zustand@<pin>`: PINNED_HEAL_DEP_VERSIONS carries a version for
    // packages whose latest major breaks generated code.
    const missing = scan(join(root, 'app'));
    expect(missing.map((s) => s.split('@')[0])).toContain('zustand');
  });

  it('scans the backend correctly when IT is the workspace being checked', () => {
    // Pointed at server/, its own imports are in scope again and resolve against
    // its own node_modules: fastify is installed there, the rest are not.
    const missing = scan(join(root, 'app', 'server'));
    expect(missing).not.toContain('fastify');
    expect(missing).toEqual(expect.arrayContaining(['@fastify/cors', 'drizzle-orm', 'zod']));
  });
});
