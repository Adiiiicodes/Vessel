// FIX-4 — `restorePreviewAfterModelBuild` used to health-check the LIVE preview
// after a refine turn by exec'ing `curl 127.0.0.1:<hostPort>` INSIDE the
// container. `previewPort` is the HOST-published port
// (project_containers.preview_port); the dev server only binds its
// CONTAINER-INTERNAL port (3000), so nothing inside the container's own
// network namespace was ever listening on the host port number — the probe
// was connection-refused (read as "down") on essentially EVERY refine turn,
// which unconditionally forced a full dev-server kill+relaunch afterwards
// regardless of whether the build actually broke anything. These tests pin
// the fix: the health check is now the HOST-SIDE `probePreviewPortHealthy`
// (the same helper the P1/P2 boot checks and the mobile-lane watcher use).

import { describe, it, expect, vi, afterEach, type MockInstance } from 'vitest';

import { SandboxPipelineService } from './pipeline.service.js';

const PROJECT = 'p1';
const CONTAINER = 'cid';
const PREVIEW_PORT = 8100;

type RestoreView = {
  restorePreviewAfterModelBuild(spec: {
    containerId: string;
    projectId: string;
    previewPort?: number | undefined;
    workDir?: string | undefined;
    cleanupDirs?: string[] | undefined;
  }): Promise<void>;
  bootPreviewBestEffort(
    containerId: string,
    previewPort: number,
    projectId: string,
    workDir?: string,
    resume?: boolean,
  ): Promise<string | null>;
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
};

interface Harness {
  view: RestoreView;
  exec: MockInstance;
  boot: MockInstance;
}

function makePipeline(): Harness {
  const container = { getDockerRef: () => ({}) } as never;
  const config = { neon: { apiKey: 'k', projectId: 'p' }, docker: {}, preview: {} } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  const svc = new SandboxPipelineService({} as never, container, {} as never, config, log);
  const view = svc as unknown as RestoreView;

  const exec: MockInstance = vi.fn().mockResolvedValue('');
  vi.spyOn(view, 'makeExec').mockReturnValue(exec as unknown as (cmd: string) => Promise<string>);
  const boot = vi.spyOn(view, 'bootPreviewBestEffort').mockResolvedValue(`https://${PROJECT}.preview.test/`);

  return { view, exec, boot };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('restorePreviewAfterModelBuild', () => {
  it('does NOT restart when the HOST-side health probe is healthy (<500)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
    const { view, boot } = makePipeline();

    await view.restorePreviewAfterModelBuild({ containerId: CONTAINER, projectId: PROJECT, previewPort: PREVIEW_PORT });

    expect(boot).not.toHaveBeenCalled();
  });

  it('restarts the dev server when the HOST-side probe is unhealthy', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const { view, boot } = makePipeline();

    await view.restorePreviewAfterModelBuild({
      containerId: CONTAINER,
      projectId: PROJECT,
      previewPort: PREVIEW_PORT,
      workDir: '/app/website',
    });

    expect(boot).toHaveBeenCalledWith(CONTAINER, PREVIEW_PORT, PROJECT, '/app/website', true);
  });

  it('never exec-probes the container for liveness (the old wrong-port mechanism is gone)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
    const { view, exec } = makePipeline();

    await view.restorePreviewAfterModelBuild({ containerId: CONTAINER, projectId: PROJECT, previewPort: PREVIEW_PORT });

    // Two execs, neither of them a liveness probe: the .next-verify cleanup
    // sweep, and the BUILD_ID check that detects a `next build` having
    // clobbered the LIVE .next (which the HTTP probe cannot see — a clobbered
    // server still answers GET / with 200).
    expect(exec).toHaveBeenCalledTimes(2);
    const cmds = exec.mock.calls.map((c) => c[0] as string);
    expect(cmds[0]).toContain('rm -rf');
    expect(cmds[1]).toContain('BUILD_ID');
    for (const cmd of cmds) expect(cmd).not.toContain('curl');
  });

  // TRAIN-9 — a plain `next build` clobbering the LIVE .next. The dev server
  // keeps answering GET / with 200 while every /_next/static chunk 404s, so the
  // health probe above says "fine" and the preview stays dead forever.
  it('resets .next and force-restarts when a prod build clobbered the live dist dir', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 })); // "healthy"
    const { view, exec, boot } = makePipeline();
    (exec as unknown as { mockImplementation: (f: (c: string) => Promise<string>) => void })
      .mockImplementation(async (cmd: string) =>
        cmd.includes('BUILD_ID') ? '__PROD_CHUNKS_IN_LIVE_DIST__\n' : '',
      );

    await view.restorePreviewAfterModelBuild({
      containerId: CONTAINER,
      projectId: PROJECT,
      previewPort: PREVIEW_PORT,
      workDir: '/app/website',
    });

    const cmds = exec.mock.calls.map((c) => c[0] as string);
    expect(cmds.some((c) => c === 'rm -rf /app/website/.next')).toBe(true);
    // forceRestart (the last positional) must be true — the double-start guard
    // skips the relaunch whenever the port answers <500, which it does here.
    expect(boot).toHaveBeenCalled();
    const args = boot.mock.calls[0] as unknown[];
    expect(args[0]).toBe(CONTAINER);
    expect(args[3]).toBe('/app/website');
    expect(args[args.length - 1]).toBe(true);
  });

  it('does NOT reset .next when there are no prod chunks in it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
    const { view, exec, boot } = makePipeline();

    await view.restorePreviewAfterModelBuild({
      containerId: CONTAINER,
      projectId: PROJECT,
      previewPort: PREVIEW_PORT,
    });

    const cmds = exec.mock.calls.map((c) => c[0] as string);
    expect(cmds.some((c) => c.startsWith('rm -rf /app/.next '))).toBe(false);
    expect(cmds).not.toContain('rm -rf /app/.next');
    expect(boot).not.toHaveBeenCalled();
  });

  it('skips the probe (and any restart) entirely when there is no previewPort to protect', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { view, exec, boot } = makePipeline();

    await view.restorePreviewAfterModelBuild({ containerId: CONTAINER, projectId: PROJECT });

    expect(exec).toHaveBeenCalledTimes(1); // cleanup still runs
    expect(fetchMock).not.toHaveBeenCalled();
    expect(boot).not.toHaveBeenCalled();
  });
});
