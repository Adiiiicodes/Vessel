// Resume node_modules fast path — the delta + symlink-farm planner.
//
// These pin the behaviour that makes a resume cheap: a workspace whose deps all
// resolve against the baked template does NOTHING, a workspace missing a handful
// installs only those (at their DECLARED ranges, never `latest`), and anything we
// can't reproduce faithfully falls back to the proven materialize+install path
// rather than guessing. The farm script is pinned too, because its cost model is
// the whole point: one `ln -s` per GROUP, never per package, and never a write
// into the read-only template.
import { describe, it, expect, vi, type MockInstance } from 'vitest';

import {
  DELTA_NODE_MODULES,
  DELTA_PREFIX,
  buildDeltaInstallScript,
  buildDeltaListScript,
  buildMissingProbeScript,
  buildSymlinkFarmScript,
  collectDeclaredDeps,
  deltaInstallOk,
  farmOk,
  parseDeltaNewPackages,
  parseMissingNames,
  planResumeDeps,
} from './resume-deps.js';
import { SandboxPipelineService } from './pipeline.service.js';

const pkg = (deps: Record<string, string>, dev: Record<string, string> = {}): string =>
  JSON.stringify({ dependencies: deps, devDependencies: dev });

describe('collectDeclaredDeps', () => {
  it('merges dependencies + devDependencies and keeps the declared range', () => {
    const got = collectDeclaredDeps(pkg({ next: '15.0.0', zod: '^3.23.8' }, { typescript: '~5.6.0' }));
    expect(got?.deps).toEqual([
      { name: 'next', range: '15.0.0' },
      { name: 'zod', range: '^3.23.8' },
      { name: 'typescript', range: '~5.6.0' },
    ]);
    expect(got?.isExpo).toBe(false);
    expect(got?.hasUnsafeRange).toBe(false);
  });

  it('flags an Expo workspace', () => {
    expect(collectDeclaredDeps(pkg({ expo: '~54.0.0' }))?.isExpo).toBe(true);
  });

  it('accepts scoped names', () => {
    expect(collectDeclaredDeps(pkg({ '@expo/metro-runtime': '~6.0.0' }))?.deps[0]?.name).toBe(
      '@expo/metro-runtime',
    );
  });

  it('returns null on unparseable JSON so the caller takes the full path', () => {
    expect(collectDeclaredDeps('not json')).toBeNull();
  });

  it('returns null when a dependency name is outside the npm charset (never shell-interpolated)', () => {
    expect(collectDeclaredDeps(pkg({ 'evil; rm -rf /': '1.0.0' }))).toBeNull();
  });

  it('marks a git/file/url spec as unsafe rather than inventing a range', () => {
    const got = collectDeclaredDeps(pkg({ lib: 'git+https://x.example/lib.git' }));
    expect(got?.hasUnsafeRange).toBe(true);
    expect(got?.deps[0]).toEqual({ name: 'lib', range: '' });
  });
});

describe('missing-dep probe', () => {
  it('is ONE shell loop over all names (a per-name exec is the cost being avoided)', () => {
    const script = buildMissingProbeScript('/app', ['next', 'zod']);
    expect(script).toContain("for n in 'next' 'zod'");
    expect(script.match(/for n in/g)).toHaveLength(1);
    expect(script).toContain('PROBE_DONE');
  });

  it('parses the missing names', () => {
    const raw = 'MISSING:zod\nMISSING:date-fns\nPROBE_DONE\n';
    expect(parseMissingNames(raw, ['next', 'zod', 'date-fns'])).toEqual(['zod', 'date-fns']);
  });

  it('reports "nothing missing" only when the sentinel proves the loop ran', () => {
    expect(parseMissingNames('PROBE_DONE', ['next'])).toEqual([]);
    // A truncated/failed exec must NOT read as "all present".
    expect(parseMissingNames('', ['next'])).toBeNull();
    expect(parseMissingNames('PROBE_NO_WORKDIR', ['next'])).toBeNull();
  });

  it('ignores names it never asked about', () => {
    expect(parseMissingNames('MISSING:sneaky\nPROBE_DONE', ['next'])).toEqual([]);
  });
});

describe('planResumeDeps', () => {
  const declared = collectDeclaredDeps(pkg({ next: '15.0.0', zod: '^3.23.8' }));

  it('does nothing when every dep resolves against the template', () => {
    expect(planResumeDeps(declared, [])).toEqual({ mode: 'symlink' });
  });

  it('installs only the missing deps, at their DECLARED range', () => {
    expect(planResumeDeps(declared, ['zod'])).toEqual({
      mode: 'delta',
      specs: ['zod@^3.23.8'],
      missing: ['zod'],
    });
  });

  it('falls back to the full path when the probe could not be trusted', () => {
    expect(planResumeDeps(declared, null)).toMatchObject({ mode: 'full', reason: 'probe_failed' });
  });

  it('falls back when package.json was unreadable', () => {
    expect(planResumeDeps(null, [])).toMatchObject({ mode: 'full' });
  });

  it('falls back when a MISSING dep has a non-semver spec (a delta could not reproduce it)', () => {
    const d = collectDeclaredDeps(pkg({ lib: 'git+https://x.example/lib.git' }));
    expect(planResumeDeps(d, ['lib'])).toMatchObject({ mode: 'full', reason: 'non_semver_range' });
  });

  it('still deltas when the unsafe spec is present and only OTHER deps are missing', () => {
    const d = collectDeclaredDeps(pkg({ lib: 'git+https://x.example/lib.git', zod: '^3.0.0' }));
    expect(planResumeDeps(d, ['zod'])).toMatchObject({ mode: 'delta', specs: ['zod@^3.0.0'] });
  });

  it('falls back when an SDK-pinned Expo web package is missing (only expo install knows the version)', () => {
    const d = collectDeclaredDeps(pkg({ expo: '~54.0.0' }));
    expect(planResumeDeps(d, ['react-native-web'])).toMatchObject({
      mode: 'full',
      reason: 'expo_web_dep_missing',
    });
  });

  it('falls back when the delta is so big the template clearly does not match the app', () => {
    const many = Array.from({ length: 41 }, (_, i) => `p${i}`);
    const d = collectDeclaredDeps(pkg(Object.fromEntries(many.map((n) => [n, '1.0.0']))));
    expect(planResumeDeps(d, many)).toMatchObject({ mode: 'full' });
    expect(planResumeDeps(d, many.slice(0, 40))).toMatchObject({ mode: 'delta' });
  });
});

describe('buildDeltaInstallScript', () => {
  const script = buildDeltaInstallScript(['zod@^3.23.8']);

  it('installs into its own prefix, never into the app (that would clobber the template symlink)', () => {
    expect(script).toContain(`mkdir -p ${DELTA_PREFIX}`);
    expect(script).toContain(`cd ${DELTA_PREFIX}`);
    expect(script).not.toContain('/app');
  });

  it('passes the declared spec quoted and reports an exit code', () => {
    expect(script).toContain("'zod@^3.23.8'");
    expect(script).toContain('__EXIT=$?');
  });

  it('reads success only from an explicit __EXIT=0', () => {
    expect(deltaInstallOk('added 1 package\n__EXIT=0\n')).toBe(true);
    expect(deltaInstallOk('__EXIT=1\nENOTFOUND registry')).toBe(false);
    expect(deltaInstallOk('')).toBe(false);
  });

  // T12-D — DELTA_PREFIX used to be /opt/vessel-agent-deps. /opt is root-owned (created
  // by the base image, never chowned to astra — see sandbox-base/Dockerfile) and
  // the sandbox runs as uid 1100 `astra` with CapDrop:ALL, so `mkdir -p` there
  // failed with EACCES on literally every resume. Because the mkdir is the first
  // link in this script's `&&` chain, that took the ENTIRE delta install down
  // with it (not just the mkdir) — logged as resume_delta_install_failed and
  // silently forcing every resume with a missing dep onto the slow full path.
  // /tmp is world-writable (mode 1777) with no image change needed, so pin the
  // prefix there and lock in that it's never /opt again.
  it('uses a prefix a non-root uid 1100 sandbox user can mkdir without a base-image change', () => {
    expect(DELTA_PREFIX.startsWith('/tmp/')).toBe(true);
    expect(DELTA_PREFIX).not.toContain('/opt/');
  });
});

describe('buildDeltaListScript / parseDeltaNewPackages', () => {
  it('lists against the template so a package the template provides is deduped away', () => {
    const script = buildDeltaListScript('/app');
    expect(script).toContain('readlink -f /app/node_modules');
    expect(script).toContain(`cd ${DELTA_NODE_MODULES}`);
    expect(script).toContain('[ -e "$T/$e" ] || echo "NEW:$e"');
  });

  it('parses scoped and plain packages', () => {
    expect(parseDeltaNewPackages('NEW:zod\nNEW:@radix-ui/react-tabs\nLIST_DONE')).toEqual([
      'zod',
      '@radix-ui/react-tabs',
    ]);
  });

  it('is null without the sentinel, or when there was no template/delta to compare', () => {
    expect(parseDeltaNewPackages('NEW:zod')).toBeNull();
    expect(parseDeltaNewPackages('LIST_NO_TEMPLATE\nLIST_DONE')).toBeNull();
    expect(parseDeltaNewPackages('LIST_NO_DELTA\nLIST_DONE')).toBeNull();
  });

  it('drops a name outside the npm charset instead of interpolating it into the farm', () => {
    expect(parseDeltaNewPackages('NEW:$(touch /pwned)\nLIST_DONE')).toEqual([]);
  });
});

describe('buildSymlinkFarmScript', () => {
  const script = buildSymlinkFarmScript({ workDir: '/app', deltaPackages: ['zod'] });

  it('links the template in ONE ln call per group, not one per package', () => {
    expect(script).toContain('ln -s "$T"/* node_modules.farm/');
    expect(script.match(/ln -s "\$T"\/\*/g)).toHaveLength(1);
  });

  it('makes .bin a REAL dir so template and delta shims can coexist (npm run dev resolves here)', () => {
    expect(script).toContain('mkdir -p node_modules.farm/.bin');
    expect(script).toContain('ln -s "$T"/.bin/* node_modules.farm/.bin/');
    expect(script).toContain('mkdir -p "$N/.bin"; cp -a "$D"/.bin/. "$N/.bin/"');
  });

  it('COPIES delta packages instead of linking them — Metro only serves watched roots', () => {
    // A symlink out to the delta prefix is a second external root Metro never
    // watches: every import of a delta package fails to resolve on Expo web.
    expect(script).toContain(`for p in 'zod'; do rm -rf "$N/$p"; cp -a "$D/$p" "$N/$p"`);
    expect(script).not.toContain('ln -s "$D/');
  });

  it('handles an ALREADY-REAL node_modules by splicing in place, never dereferencing itself', () => {
    // The readiness heal runs after a farm already exists. `readlink -f` on a real
    // directory returns that directory, so a single code path would link every
    // entry to itself and destroy the tree — hence the explicit -L / -d branches.
    expect(script).toContain('if [ -L node_modules ]');
    expect(script).toContain('elif [ -d node_modules ]');
    expect(script).toContain('splice node_modules; ');
    // The template is only dereferenced inside the symlink branch.
    const symlinkBranch = script.slice(script.indexOf('if [ -L node_modules ]'));
    const inPlaceBranch = symlinkBranch.slice(symlinkBranch.indexOf('elif [ -d node_modules ]'));
    expect(inPlaceBranch).not.toContain('readlink -f node_modules');
  });

  it('never writes into the read-only template', () => {
    // Every mutation targets node_modules.farm / node_modules; nothing targets $T.
    for (const line of script.split('; ')) {
      if (/^(rm|mv|mkdir|ln|cp)\b/.test(line.trim())) {
        expect(line).not.toMatch(/(rm|mv|mkdir)\s+[^;]*"\$T"/);
      }
    }
  });

  it('re-materialises a scope directory when a delta package must join it', () => {
    const scoped = buildSymlinkFarmScript({
      workDir: '/app',
      deltaPackages: ['@radix-ui/react-tabs'],
    });
    expect(scoped).toContain("for s in '@radix-ui'");
    expect(scoped).toContain('if [ -L "$N/$s" ]');
    expect(scoped).toContain('ln -s "$TS"/* "$N/$s/"');
    expect(scoped).toContain("for p in '@radix-ui/react-tabs'");
    // A plain (unscoped) delta needs no scope handling at all.
    expect(script).not.toContain('for s in ');
  });

  it('swaps the farm in ONLY when a dev-server binary resolves, and leaves the old tree otherwise', () => {
    expect(script).toContain('hasbins() { [ -e "$1/.bin/next" ]');
    expect(script).toContain('if hasbins node_modules.farm; then rm -f node_modules');
    expect(script).toContain('echo FARM_OK');
    expect(script).toContain('rm -rf node_modules.farm; echo FARM_NO_BINS');
    // The swap is the LAST step: an aborted run leaves the working symlink alone.
    expect(script.lastIndexOf('mv node_modules.farm node_modules')).toBeGreaterThan(
      script.indexOf('ln -s "$T"/*'),
    );
  });

  it('reads success only from FARM_OK', () => {
    expect(farmOk('FARM_OK')).toBe(true);
    expect(farmOk('FARM_NO_BINS')).toBe(false);
    expect(farmOk('FARM_NO_TEMPLATE')).toBe(false);
  });
});

// ── The reconciler, driven through a fake exec ────────────────────────────────
// Proves the three outcomes the boot path branches on, and — the point of the
// change — that a single missing dep no longer triggers the 478 MB path.

type ReconcileView = {
  reconcileResumeNodeModules(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    workDir: string,
  ): Promise<boolean>;
};

function makePipeline(): { svc: SandboxPipelineService; info: MockInstance } {
  const info = vi.fn();
  const log = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  const container = { getDockerRef: () => ({}), setState: vi.fn() } as never;
  const config = { neon: {}, docker: {}, preview: {} } as never;
  return {
    svc: new SandboxPipelineService({} as never, container, {} as never, config, log),
    info,
  };
}

/** Fake in-container shell: answers each script by what it is asking for. */
function makeExec(opts: {
  pkg: string;
  missing?: string[];
  installOk?: boolean;
  listNew?: string[] | 'sentinel-missing';
  farm?: boolean;
}): { exec: (cmd: string) => Promise<string>; calls: string[] } {
  const calls: string[] = [];
  const exec = (cmd: string): Promise<string> => {
    calls.push(cmd);
    if (cmd.startsWith('cat ')) return Promise.resolve(opts.pkg);
    if (cmd.includes('PROBE_DONE')) {
      const lines = (opts.missing ?? []).map((n) => `MISSING:${n}`).join('\n');
      return Promise.resolve(`${lines}\nPROBE_DONE`);
    }
    if (cmd.includes('npm install')) {
      return Promise.resolve(opts.installOk === false ? '__EXIT=1\nENOTFOUND' : '__EXIT=0');
    }
    if (cmd.includes('LIST_DONE')) {
      if (opts.listNew === 'sentinel-missing') return Promise.resolve('');
      const lines = (opts.listNew ?? []).map((n) => `NEW:${n}`).join('\n');
      return Promise.resolve(`${lines}\nLIST_DONE`);
    }
    if (cmd.includes('node_modules.farm')) {
      return Promise.resolve(opts.farm === false ? 'FARM_NO_BINS' : 'FARM_OK');
    }
    return Promise.resolve('');
  };
  return { exec, calls };
}

describe('reconcileResumeNodeModules', () => {
  it('does no install at all when the template already satisfies the app', async () => {
    const { svc, info } = makePipeline();
    const { exec, calls } = makeExec({ pkg: pkg({ next: '15.0.0' }), missing: [] });
    await expect(
      (svc as unknown as ReconcileView).reconcileResumeNodeModules(exec, 'p1', '/app'),
    ).resolves.toBe(true);
    expect(calls.some((c) => c.includes('npm install'))).toBe(false);
    expect(info.mock.calls.flat()).toContain('resume_node_modules_symlink_fast_path');
  });

  it('deltas one missing dep instead of paying cp -a + full install', async () => {
    const { svc, info } = makePipeline();
    const { exec, calls } = makeExec({
      pkg: pkg({ next: '15.0.0', zod: '^3.23.8' }),
      missing: ['zod'],
      listNew: ['zod'],
    });
    await expect(
      (svc as unknown as ReconcileView).reconcileResumeNodeModules(exec, 'p1', '/app'),
    ).resolves.toBe(true);
    // Installed the declared range, into the delta prefix, and built the farm.
    expect(calls.some((c) => c.includes("'zod@^3.23.8'") && c.includes(DELTA_PREFIX))).toBe(true);
    expect(calls.some((c) => c.includes('node_modules.farm'))).toBe(true);
    expect(info.mock.calls.flat()).toContain('resume_node_modules_delta_fast_path');
  });

  it('takes the full path when the delta install fails (e.g. blocked egress)', async () => {
    const { svc } = makePipeline();
    const { exec } = makeExec({
      pkg: pkg({ zod: '^3.23.8' }),
      missing: ['zod'],
      installOk: false,
    });
    await expect(
      (svc as unknown as ReconcileView).reconcileResumeNodeModules(exec, 'p1', '/app'),
    ).resolves.toBe(false);
  });

  it('takes the full path when the farm could not be swapped in', async () => {
    const { svc } = makePipeline();
    const { exec } = makeExec({
      pkg: pkg({ zod: '^3.23.8' }),
      missing: ['zod'],
      listNew: ['zod'],
      farm: false,
    });
    await expect(
      (svc as unknown as ReconcileView).reconcileResumeNodeModules(exec, 'p1', '/app'),
    ).resolves.toBe(false);
  });

  it('probes the Expo web trio for a mobile app and full-paths when one is absent', async () => {
    const { svc } = makePipeline();
    const { exec, calls } = makeExec({
      pkg: pkg({ expo: '~54.0.0' }),
      missing: ['@expo/metro-runtime'],
    });
    await expect(
      (svc as unknown as ReconcileView).reconcileResumeNodeModules(exec, 'p1', '/app'),
    ).resolves.toBe(false);
    expect(calls.some((c) => c.includes('@expo/metro-runtime'))).toBe(true);
    expect(calls.some((c) => c.includes('npm install'))).toBe(false);
  });
});
