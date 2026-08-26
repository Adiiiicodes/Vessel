// Env-file loading order. The bug these cover: the deployed API read `.env`
// while every operator, the deploy gate and `pm2 env` all said `.env.production`.
//
// loadEnvFiles() caches its first result on purpose, so each case re-imports the
// module through vi.resetModules() to get a fresh cache, with cwd pointed at a
// throwaway workspace and process.env restored afterwards.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EnvLoadResult } from './load-env.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.resetModules();
});

/** A throwaway directory containing the given env files, made cwd for one test. */
function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'loadenv-'));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), body);
  }
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Load with a controlled environment. `env` is applied to process.env first —
 * `preload` entries simulate a stray `--require dotenv/config` having already
 * injected `.env` values, which is the exact production condition.
 */
async function load(
  cwd: string,
  env: Record<string, string>,
): Promise<EnvLoadResult> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(env)) {
    saved.set(k, process.env[k]);
    process.env[k] = v;
  }
  cleanups.push(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  vi.resetModules();
  const mod = await import('./load-env.js');
  return mod.loadEnvFiles({ cwd });
}

/** Track keys a test expects the loader to set, so they can be cleaned up. */
function expectCleanup(...keys: string[]): void {
  const saved = keys.map((k) => [k, process.env[k]] as const);
  cleanups.push(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

describe('loadEnvFiles', () => {
  it('prefers .env.production over .env when NODE_ENV=production', async () => {
    const dir = workspace({
      '.env': 'LE_FLAG=from-dev\nLE_SHARED=dev\n',
      '.env.production': 'LE_FLAG=from-prod\nLE_SHARED=prod\nLE_PROD_ONLY=yes\n',
    });
    expectCleanup('LE_FLAG', 'LE_SHARED', 'LE_PROD_ONLY');
    const result = await load(dir, { NODE_ENV: 'production' });

    expect(process.env.LE_FLAG).toBe('from-prod');
    expect(process.env.LE_SHARED).toBe('prod');
    expect(process.env.LE_PROD_ONLY).toBe('yes');
    expect(result.mode).toBe('production');
    // Highest precedence first, so .env.production is asked before .env.
    expect(result.files.map((f) => f.file)).toEqual([
      '.env.production.local',
      '.env.production',
      '.env.local',
      '.env',
    ]);
  });

  // THE REGRESSION. A dotenv preload that fell back to its default path has
  // already put `.env` values in process.env, where they are indistinguishable
  // from real environment variables. If the loader treats those as untouchable,
  // `.env` still beats `.env.production` and the original bug survives the fix.
  it('overrides values a stray dotenv preload took from .env', async () => {
    const dir = workspace({
      '.env': 'LE_ADMIN=false\nLE_PLANNER=old\n',
      '.env.production': 'LE_ADMIN=true\nLE_PLANNER=new\n',
    });
    expectCleanup('LE_ADMIN', 'LE_PLANNER');
    const result = await load(dir, {
      NODE_ENV: 'production',
      // What the preload had already injected, byte-identical to `.env`.
      LE_ADMIN: 'false',
      LE_PLANNER: 'old',
    });

    expect(process.env.LE_ADMIN).toBe('true');
    expect(process.env.LE_PLANNER).toBe('new');
    expect(result.reclaimedFromPreload).toBe(2);
  });

  it('lets a REAL environment variable outrank every file', async () => {
    const dir = workspace({
      '.env': 'LE_TOKEN=from-dev\n',
      '.env.production': 'LE_TOKEN=from-prod\n',
    });
    expectCleanup('LE_TOKEN');
    // Differs from BOTH files, so it cannot be mistaken for a preload injection.
    await load(dir, { NODE_ENV: 'production', LE_TOKEN: 'from-shell' });

    expect(process.env.LE_TOKEN).toBe('from-shell');
  });

  it('applies .env.production.local over .env.production', async () => {
    const dir = workspace({
      '.env.production': 'LE_A=base\nLE_B=base\n',
      '.env.production.local': 'LE_A=local\n',
    });
    expectCleanup('LE_A', 'LE_B');
    await load(dir, { NODE_ENV: 'production' });

    expect(process.env.LE_A).toBe('local');
    expect(process.env.LE_B).toBe('base');
  });

  it('names production keys that only the dev .env defines', async () => {
    const dir = workspace({
      '.env': 'LE_ORPHAN=1\nLE_SHARED=dev\n',
      '.env.production': 'LE_SHARED=prod\n',
    });
    expectCleanup('LE_ORPHAN', 'LE_SHARED');
    const result = await load(dir, { NODE_ENV: 'production' });

    expect(result.productionKeysOnlyInDevFile).toContain('LE_ORPHAN');
    expect(result.productionKeysOnlyInDevFile).not.toContain('LE_SHARED');
  });

  it('uses .env in development', async () => {
    const dir = workspace({
      '.env': 'LE_FLAG=dev\n',
      '.env.production': 'LE_FLAG=prod\n',
    });
    expectCleanup('LE_FLAG');
    const result = await load(dir, { NODE_ENV: 'development' });

    expect(process.env.LE_FLAG).toBe('dev');
    // The dev file being the source is normal here, not a misconfiguration.
    expect(result.productionKeysOnlyInDevFile).toEqual([]);
  });

  // Tests must never inherit a developer's real .env — that would make the suite
  // depend on an untracked file and could point it at a live database.
  it('loads nothing under NODE_ENV=test', async () => {
    const dir = workspace({ '.env': 'LE_LEAKED=yes\n' });
    const result = await load(dir, { NODE_ENV: 'test' });

    expect(process.env.LE_LEAKED).toBeUndefined();
    expect(result.files).toEqual([]);
  });
});
