// Web run-4: /app/.next held hashed PRODUCTION chunks while `next dev` was
// serving from it, so every /_next/static request 404'd and the preview was
// permanently dead. The model had run a plain `next build` partway through the
// turn, on its own initiative — `build:verify` and its `.next-verify` dist dir
// already existed and were already in the prompts.
//
// Three layers are pinned here, because each one alone has a hole:
//
//   1. PROMPT — the rule now reads as a prohibition on the command at any point
//      in the turn, not as a finishing instruction.
//   2. GUARD — the sandbox image defaults NEXT_DIST_DIR to the throwaway dir, so
//      a model that ignores the prompt writes somewhere harmless; the live dev
//      server overrides it explicitly at launch. Instructions are advisory, an
//      environment default is not.
//   3. RECOVERY — the post-build healer detects a clobbered `.next` directly,
//      because the HTTP probe it used to rely on CANNOT see this failure: the
//      dev server answers `GET /` with 200 the whole time.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import {
  chooseDevServer,
  pinDevServerToInternalPort,
  LIVE_DIST_ENV_PREFIX,
  LIVE_DIST_DIR as STRATEGY_LIVE_DIST_DIR,
} from './dev-server.strategy.js';
import {
  VERIFY_DIST_DIR,
  VERIFY_DIST_ENV,
  LIVE_DIST_DIR,
  PROD_CHUNKS_SENTINEL,
  buildProdChunksProbeCommand,
  sawProdChunksInLiveDist,
  buildLiveDistResetCommand,
} from './verify-build.js';
import { REPO_ROOT, PACKAGE_ROOT } from '../../test-helpers/paths.js';

/** Sandbox assets live at the repo root; API source lives in this package. */
const read = (rel: string): string =>
  readFileSync(join(rel.startsWith('sandbox/') ? REPO_ROOT : PACKAGE_ROOT, rel), 'utf8');

describe('layer 2 — the deterministic guard', () => {
  it('the sandbox image defaults NEXT_DIST_DIR to the throwaway dir', () => {
    const dockerfile = read('sandbox/base/Dockerfile');
    expect(dockerfile).toContain(`${VERIFY_DIST_ENV}=${VERIFY_DIST_DIR}`);
  });

  it('the live dev server overrides that default explicitly', () => {
    const strategy = pinDevServerToInternalPort(
      chooseDevServer({
        files: new Set(['package.json', 'next.config.mjs']),
        packageJson: { scripts: { dev: 'next dev' }, dependencies: { next: '14.0.0' } },
      }),
      { scripts: { dev: 'next dev' }, dependencies: { next: '14.0.0' } },
    );

    expect(strategy.command).toContain(`${VERIFY_DIST_ENV}=${LIVE_DIST_DIR}`);
    // ...and the override sits in the `env ...` prefix, ahead of npm, so it
    // reaches the child rather than the shell that spawns it.
    expect(strategy.command).toMatch(
      new RegExp(`env [^&|]*${VERIFY_DIST_ENV}=${LIVE_DIST_DIR.replace('.', '\\.')}[^&|]*npm`),
    );
  });

  it('the two halves of the guard name DIFFERENT directories', () => {
    // If these ever converge the guard silently becomes a no-op: a stray build
    // would land right back on top of the running preview.
    expect(LIVE_DIST_DIR).not.toBe(VERIFY_DIST_DIR);
    expect(LIVE_DIST_ENV_PREFIX).toBe(`${VERIFY_DIST_ENV}=${LIVE_DIST_DIR}`);
    expect(STRATEGY_LIVE_DIST_DIR).toBe(LIVE_DIST_DIR);
  });

  it('leaves a non-npm strategy (static html) alone', () => {
    const strategy = pinDevServerToInternalPort(
      chooseDevServer({ files: new Set(['index.html']), packageJson: null }),
      null,
    );
    expect(strategy.command).not.toContain(VERIFY_DIST_ENV);
  });
});

describe('layer 3 — detecting a clobbered live dist dir', () => {
  it('probes for BUILD_ID, which only a production build writes', () => {
    const cmd = buildProdChunksProbeCommand('/app');
    expect(cmd).toContain(`/app/${LIVE_DIST_DIR}/BUILD_ID`);
    expect(cmd).toContain(PROD_CHUNKS_SENTINEL);
    // Must not fail the exec when the file is absent — the healer runs on every
    // refine turn and a non-zero exit would read as a probe error.
    expect(cmd).toMatch(/\|\| true$/);
  });

  it('probes the DUAL project\'s web workspace, not always /app', () => {
    expect(buildProdChunksProbeCommand('/app/website')).toContain(
      `/app/website/${LIVE_DIST_DIR}/BUILD_ID`,
    );
  });

  it('reads the sentinel out of noisy exec output', () => {
    expect(sawProdChunksInLiveDist(`some warning\n${PROD_CHUNKS_SENTINEL}\n`)).toBe(true);
    expect(sawProdChunksInLiveDist('')).toBe(false);
    expect(sawProdChunksInLiveDist('no such file or directory')).toBe(false);
  });

  it('the reset deletes the live dist dir, never the throwaway one', () => {
    const cmd = buildLiveDistResetCommand('/app');
    expect(cmd).toBe(`rm -rf /app/${LIVE_DIST_DIR}`);
    expect(cmd).not.toContain(VERIFY_DIST_DIR);
  });

  it('normalises a trailing slash so the path never doubles up', () => {
    expect(buildLiveDistResetCommand('/app/website/')).toBe(`rm -rf /app/website/${LIVE_DIST_DIR}`);
  });
});

describe('layer 3 — the healer acts on it', () => {
  // T100 moved the healer into run/preview.ts with the probes it orders itself
  // against. The ORDERING is the property, and it is unchanged.
  const pipeline = read('src/services/run/preview.ts');

  it('checks for prod chunks BEFORE the HTTP probe', () => {
    // Ordering is the whole fix: a clobbered-but-live server answers GET / with
    // 200, so `probePreviewPortHealthy` returns early and the reset never runs.
    // Both indices must be taken INSIDE restorePreviewAfterModelBuild. Searching
    // the whole file finds the first probePreviewPortHealthy call anywhere, which
    // sits earlier and inverts the comparison for reasons that have nothing to do
    // with this fix.
    // Public since T100: the gates phase in run/ stands on it.
    const fnAt = pipeline.indexOf('async function restorePreviewAfterModelBuild');
    expect(fnAt).toBeGreaterThan(-1);
    const probeAt = pipeline.indexOf('buildProdChunksProbeCommand(workDir)', fnAt);
    const httpAt = pipeline.indexOf('await deps.probePreviewPortHealthy(', fnAt);
    expect(probeAt).toBeGreaterThan(-1);
    expect(httpAt).toBeGreaterThan(-1);
    expect(probeAt).toBeLessThan(httpAt);
  });

  it('forces the relaunch past the double-start guard', () => {
    expect(pipeline).toContain('preview_live_dist_clobbered_by_prod_build_resetting');
    expect(pipeline).toContain('buildLiveDistResetCommand(workDir)');
  });
});

describe('layer 1 — the prompt rule', () => {
  // T100 moved the prompt policy out of pipeline.service.ts and into
  // run/policy*.ts. The rule is unchanged; the file holding it is not.
  const policy =
    read('src/services/run/policy-rules.ts') + read('src/services/run/policy-scaffolds.ts');

  it('states the prohibition for ANY point in the turn, not just the end', () => {
    expect(policy).toContain('BUILD_ISOLATION_RULE');
    expect(policy).toContain('applies at ANY point in the turn');
  });

  it('reaches every scaffold tier', () => {
    const uses = policy.split('BUILD_ISOLATION_RULE +').length - 1;
    expect(uses).toBeGreaterThanOrEqual(3);
  });
});
