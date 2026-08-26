// The clean-build gate must exec AS THE WORKSPACE OWNER, never as root.
//
// THE PRODUCTION FAILURE THIS PINS. `/app` is mode 1777 — sticky and
// world-writable (sandbox-base/Dockerfile) — and `stageStarterTemplate` creates
// `/app/node_modules` as a symlink owned by astra (uid 1100), pointing at the
// read-only baked template under /opt/resources/templates. Linux
// `fs.protected_symlinks=1` refuses to FOLLOW a symlink in a sticky
// world-writable directory unless the follower owns the link or owns the
// directory. Root owns neither, so `stat('/app/node_modules')` is EACCES for
// root, and `npm run typecheck` dies inside node's module loader resolving
// `node_modules/.bin/tsc` — tsc never starts:
//
//   Error: EACCES: permission denied, stat '/app/node_modules'
//       at Object.realpathSync (node:fs:2765:17)
//       at resolveMainPath (node:internal/modules/run_main:34:23)
//
// Verified directly against the deployed image: the same command is EACCES as
// root and exit-0 as astra in the same warm container. Every web generation paid
// it — d2c13c7d logged `clean:false stages:["typecheck"] findings:1` on all three
// attempts, spent 52 minutes, and shipped the untouched starter template.
//
// Root cannot be given the ability either: the sandbox runs CapDrop:ALL, so it
// holds no CAP_DAC_OVERRIDE and no CAP_CHOWN. The identity of the exec IS the
// fix, exactly as it already is for `bootPreviewBestEffort` and the repo clone.

import { describe, it, expect, vi, afterEach } from 'vitest';

import { SandboxPipelineService, WORKSPACE_USER } from './pipeline.service.js';

const OK = '__ASTRA_OK__';
const CONTAINER = 'cid';

interface Issued {
  user: string | undefined;
  cmd: string;
}

type GateView = {
  enforceCleanBuild(spec: Record<string, unknown>): Promise<unknown>;
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
};

function makePipeline(): { view: GateView; issued: Issued[] } {
  const container = { getDockerRef: () => ({}) } as never;
  const config = {
    neon: { apiKey: 'k', projectId: 'p' },
    docker: {},
    preview: {},
    astra: { cleanBuildGate: true, cleanBuildMaxRepairs: 0 },
  } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  const svc = new SandboxPipelineService({} as never, container, {} as never, config, log);
  const view = svc as unknown as GateView;

  const issued: Issued[] = [];
  vi.spyOn(view, 'makeExec').mockImplementation((_id: string, user?: string) => async (cmd: string) => {
    issued.push({ user, cmd });
    // `stat -c %U` probe → the workspace owner; everything else → a clean pass.
    if (cmd.includes('stat -c')) return 'astra\n1100\nroot\n0';
    return OK;
  });
  return { view, issued };
}

async function runGate(): Promise<Issued[]> {
  const { view, issued } = makePipeline();
  await view.enforceCleanBuild({
    containerId: CONTAINER,
    bridgeIp: null,
    port: 8000,
    projectId: 'p1',
    generationId: 'g1',
    userId: 'u1',
    platform: 'web',
    engine: 'anton',
    workDir: '/app',
  });
  return issued;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('enforceCleanBuild exec identity', () => {
  it('runs the npm checks as the workspace owner, not root', async () => {
    const npmRuns = (await runGate()).filter((i) => i.cmd.includes('npm run'));

    // Both stages must actually have been attempted, or this test proves nothing.
    expect(npmRuns.some((i) => i.cmd.includes('typecheck'))).toBe(true);
    expect(npmRuns.some((i) => i.cmd.includes('build:verify'))).toBe(true);
    for (const run of npmRuns) expect(run.user).toBe(WORKSPACE_USER);
  });

  it('sweeps its own .next-verify as the user that wrote it', async () => {
    // A root `rm -rf` cannot unlink inside an astra-owned 0755 tree without
    // CAP_DAC_OVERRIDE, so a root sweep silently leaves the throwaway dist dir
    // behind for dehydrate to carry into the project volume.
    const sweeps = (await runGate()).filter((i) => i.cmd.startsWith('rm -rf'));
    expect(sweeps.length).toBeGreaterThan(0);
    for (const sweep of sweeps) expect(sweep.user).toBe(WORKSPACE_USER);
  });

  it('never issues a gate command through a root exec', async () => {
    // The only root exec the gate is allowed is the ownership probe itself,
    // which stats a plain file and never crosses the node_modules symlink.
    const rootExecs = (await runGate()).filter((i) => i.user === undefined);
    for (const e of rootExecs) expect(e.cmd).toContain('stat -c');
  });
});
