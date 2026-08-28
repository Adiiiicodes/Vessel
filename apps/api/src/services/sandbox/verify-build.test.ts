/**
 * P1 — a refine/audit verification build must never write into the live preview's `.next`.
 * Command-content assertions: the isolation is a shell/config detail, so what we pin is the
 * exact text of the commands, the template config that honours the env var, and the exclusion
 * lists that keep the throwaway output out of the zip and the dehydrate tarball.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  VERIFY_DIST_DIR,
  VERIFY_DIST_ENV,
  VERIFY_BUILD_SCRIPT,
  VERIFY_BUILD_INSTRUCTION,
  buildVerifyScriptBody,
  buildVerifyBuildCommand,
  buildVerifyDistCleanupCommand,
} from './verify-build.js';
import { TEMPLATES_ROOT } from '../../test-helpers/paths.js';

const ROOT = process.cwd();
const TEMPLATES = TEMPLATES_ROOT;
const WEB_TEMPLATES = ['web-blank', 'web-crud-db', 'web-dashboard', 'web-experience'];
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

describe('verify-build command construction', () => {
  it('the throwaway dir is distinct from the dir the dev server serves', () => {
    expect(VERIFY_DIST_DIR).toBe('.next-verify');
    expect(VERIFY_DIST_DIR).not.toBe('.next');
    expect(VERIFY_DIST_ENV).toBe('NEXT_DIST_DIR');
  });

  it('the build command sets the dist env in the working dir', () => {
    expect(buildVerifyBuildCommand()).toBe('cd /app && NEXT_DIST_DIR=.next-verify npm run build');
    expect(buildVerifyBuildCommand('/app/website')).toContain('cd /app/website &&');
  });

  it('a single-command build body gets the env prefix', () => {
    expect(buildVerifyScriptBody('next build')).toBe('NEXT_DIST_DIR=.next-verify next build');
  });

  it('a CHAINED build body puts the env on the next-build segment, not the first command', () => {
    // `NEXT_DIST_DIR=x node gen.mjs && next build` scopes the var to `node` only —
    // `next build` would silently write to .next again and corrupt the live preview.
    const body = buildVerifyScriptBody('node scripts/gen-manifest.mjs && next build');
    expect(body).toBe('node scripts/gen-manifest.mjs && NEXT_DIST_DIR=.next-verify next build');
    expect(body.startsWith('NEXT_DIST_DIR=')).toBe(false);
  });

  it('the cleanup command sweeps every app dir of a dual workspace', () => {
    expect(buildVerifyDistCleanupCommand()).toBe('rm -rf /app/.next-verify');
    expect(buildVerifyDistCleanupCommand(['/app/website', '/app/mobile/'])).toBe(
      'rm -rf /app/website/.next-verify /app/mobile/.next-verify',
    );
  });

  it('the model-facing instruction names the script, the env fallback, and the ban', () => {
    expect(VERIFY_BUILD_INSTRUCTION).toContain(`npm run ${VERIFY_BUILD_SCRIPT}`);
    expect(VERIFY_BUILD_INSTRUCTION).toContain('NEXT_DIST_DIR=.next-verify npm run build');
    expect(VERIFY_BUILD_INSTRUCTION).toMatch(/NEVER run a bare/);
  });
});

describe.each(WEB_TEMPLATES)('%s template honours NEXT_DIST_DIR', (template) => {
  it('next.config.mjs reads distDir from the env with a .next default', () => {
    const cfg = readFileSync(join(TEMPLATES, template, 'next.config.mjs'), 'utf8');
    expect(cfg).toContain("distDir: process.env.NEXT_DIST_DIR || '.next'");
  });

  it('package.json exposes build:verify and it targets the next-build segment', () => {
    const pkg = JSON.parse(readFileSync(join(TEMPLATES, template, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const build = pkg.scripts['build'];
    const verify = pkg.scripts[VERIFY_BUILD_SCRIPT];
    expect(build).toBeDefined();
    expect(verify).toBe(buildVerifyScriptBody(build as string));
    // The env must sit immediately before `next build`, never before a chained step.
    expect(verify).toContain(`${VERIFY_DIST_ENV}=${VERIFY_DIST_DIR} next build`);
  });

  it('AGENTS.md tells the model to verify with build:verify, never a bare build', () => {
    const agents = readFileSync(join(TEMPLATES, template, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('npm run build:verify');
    expect(agents).toContain('NEXT_DIST_DIR=.next-verify');
    // No instruction anywhere still tells it to RUN the corrupting bare build.
    // (The rule itself names `npm run build` to ban it — "never a bare `npm run build`" —
    // so the assertion targets the imperative forms, not every mention.)
    expect(agents).not.toMatch(/(?:\brun|\bRun|verify with) `npm run build`(?!:)/);
  });
});

describe('the engine prompts route every build through the isolated dist dir', () => {
  // T100 moved the prompt policy out of pipeline.service.ts and into
  // run/policy*.ts. The rule is unchanged; the file holding it is not.
  const policy =
    read('src/services/run/policy-rules.ts') + read('src/services/run/policy-scaffolds.ts');

  it('no scaffold prompt still asks for a bare npm run build', () => {
    expect(policy).not.toContain('run `npm run build`, fix any real errors');
  });

  it('the scaffold prompts and the audit prompt both embed the instruction', () => {
    const uses = policy.split('${VERIFY_BUILD_INSTRUCTION}').length - 1;
    expect(uses).toBeGreaterThanOrEqual(4); // 3 scaffolds + the functionality audit
  });

  it('the audit prompt no longer says "run the project\'s build"', () => {
    expect(policy).not.toContain("Then run the project's ");
  });
});

describe('the throwaway dist dir never reaches the zip, the volume, or a push', () => {
  it('the workspace zip excludes it alongside .next', () => {
    expect(read('src/services/sandbox/container.service.ts')).toContain(
      '--exclude ".next/*" --exclude ".next-verify/*"',
    );
  });

  it('dehydrate and the static snapshot both exclude it', () => {
    const volume = read('src/services/sandbox/volume.service.ts');
    expect(volume).toContain("'.next-verify',");
    expect(volume).toContain("'.next', '.next-verify',");
  });

  it('the file listing, change-set, github push and motion gate skip it', () => {
    expect(read('src/services/sandbox/files.service.ts')).toContain("'*/.next-verify/*'");
    expect(read('src/services/generation/partial/change-set.ts')).toContain("'.next-verify/'");
    expect(read('src/services/github/routes/github.routes.ts')).toContain("'.next-verify/'");
    expect(read('src/services/sandbox/motion-gates.ts')).toContain("'.next-verify'");
  });
});

describe('the live preview is re-probed after a turn that may have built', () => {
  // T100: the restore helper and its probes live in run/preview.ts, the refine
  // turn that calls it in run/refine.ts, and the generation audit's sweep in the
  // orchestrator. Three files, the same three properties.
  const pipeline = read('src/services/sandbox/pipeline.service.ts');
  const preview = read('src/services/run/preview.ts');
  const refine = read('src/services/run/refine.ts');

  it('the pipeline exposes the restore helper and probes the dev port', () => {
    expect(preview).toContain('async function restorePreviewAfterModelBuild');
    // FIX-4: the health check is HOST-SIDE (probePreviewPortHealthy — the same
    // helper P1/P2 and the mobile-lane watcher use), not an in-container exec
    // curling the HOST port from inside the container's own network namespace
    // (which is never reachable there — see the FIX-4 comment on this method).
    // Now carries the container host as its first argument (ADR-0001): the
    // probe dials the container's bridge IP, not the API container's loopback.
    expect(preview).toContain('await deps.probePreviewPortHealthy(');
    expect(preview).toContain('await deps.reachableHost(spec.containerId)');
    expect(preview).not.toContain('buildProbeCommand(spec.previewPort)');
    expect(preview).toContain('preview_unhealthy_after_model_build_restarting');
  });

  it('the refine turn passes the live preview port and restores afterwards', () => {
    expect(refine).toContain('previewPort: spec.previewPort');
    expect(read('src/services/project/routes/project.routes.ts')).toContain(
      'previewPort: row.preview_port ?? undefined',
    );
  });

  it('the generation audit sweeps every engine output dir before Phase 3', () => {
    expect(pipeline).toContain('cleanupDirs: engines.map((e) => outputDirFor(e))');
  });
});
