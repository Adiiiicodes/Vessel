// FIX-DR — a DUAL (web+mobile) project must come back from resume with previews.
//
// `hydrateAndBootPreview` hardcoded `/app` as the dev-server workdir. That is
// right for a single-engine project and WRONG for a dual one, whose website
// lives at /app/website: chooseDevServer found no package.json at /app, returned
// the 'none' strategy, and the resume completed with NO preview at all.
//
// These tests pin the layout decision and the two lanes it drives — nothing
// else about resume: a dual workspace boots web from /app/website and re-arms the
// `mobile-<id>` lane from /app/mobile-app, a single workspace is byte-for-byte
// unchanged at /app with the mobile lane left cleared, and a dual container with
// no published :3001 degrades to web-only instead of failing the resume.

import { describe, it, expect, vi, type MockInstance } from 'vitest';

import { SandboxPipelineService } from './pipeline.service.js';

const PROJECT = 'p1';
const CONTAINER = 'cid';
const USER = 'u1';
const PREVIEW_PORT = 8100;
const BACKEND_PORT = 8500;
const MOBILE_HOST_PORT = 51234;

/** Private members exercised here, typed (not `any`) so strict lint rules hold. */
type ResumeBootView = {
  bootPreviewBestEffort(
    containerId: string,
    previewPort: number,
    projectId: string,
    workDir?: string,
    resume?: boolean,
    backendPort?: number,
    liveBackendTier?: boolean,
    lane?: 'web' | 'mobile',
  ): Promise<string | null>;
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
};

interface Harness {
  svc: SandboxPipelineService;
  boot: MockInstance;
  setState: MockInstance;
  inspectMobileHostPort: MockInstance;
  recordRunning: MockInstance;
  getEngine: MockInstance;
}

/**
 * @param layout which app dirs the hydrated volume restored — this is exactly
 *   what the in-container probe reports back to `detectResumeLayout`.
 */
function makePipeline(opts: {
  layout: 'dual' | 'single' | 'website-only';
  mobileHostPort?: number | null;
  engine?: 'web' | 'mobile' | 'both' | null;
  fileCount?: number;
}): Harness {
  const setState = vi.fn().mockResolvedValue(undefined);
  const recordRunning = vi.fn().mockResolvedValue(undefined);
  const inspectMobileHostPort = vi
    .fn()
    .mockResolvedValue(opts.mobileHostPort === undefined ? MOBILE_HOST_PORT : opts.mobileHostPort);
  const container = {
    getDockerRef: () => ({}),
    setState,
    inspectMobileHostPort,
    recordRunningProjectContainer: recordRunning,
  } as never;
  const config = {
    neon: { apiKey: 'k', projectId: 'p' },
    docker: {},
    preview: { hostSuffix: '.preview.test', publicScheme: 'https' },
    adminPanel: { enabled: false },
  } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  const getEngine = vi.fn().mockResolvedValue(opts.engine === undefined ? 'both' : opts.engine);
  const projectsRepo = { getEngine } as never;
  const svc = new SandboxPipelineService(
    {} as never,
    container,
    {} as never,
    config,
    log,
    undefined,
    undefined,
    projectsRepo,
  );

  const view = svc as unknown as ResumeBootView;
  const boot = vi
    .spyOn(view, 'bootPreviewBestEffort')
    .mockImplementation(async (_c, _port, projectId, _wd, _r, _bp, _lt, lane) =>
      lane === 'mobile'
        ? `https://mobile-${projectId}.preview.test/`
        : `https://${projectId}.preview.test/`,
    ) as unknown as MockInstance;

  // The ONLY exec the resume path makes before the boots is the layout probe
  // (plus an expo-log tail on a mobile-lane failure). Answer it per the fixture.
  const probeReply =
    opts.layout === 'dual'
      ? 'HAS_WEBSITE\nHAS_MOBILE_APP\nLAYOUT_PROBE_DONE\n'
      : opts.layout === 'website-only'
        ? 'HAS_WEBSITE\nLAYOUT_PROBE_DONE\n'
        : 'LAYOUT_PROBE_DONE\n';
  vi.spyOn(view, 'makeExec').mockReturnValue(async () => probeReply);

  // T046: resume counts what is already in /app instead of restoring it (the
  // volume IS /app). `fileCount: 0` is still how a test says "empty workspace".
  vi.spyOn(
    (svc as unknown as { volumes: { countAppEntries: () => Promise<number> } }).volumes,
    'countAppEntries',
  ).mockResolvedValue(opts.fileCount ?? 42);

  return { svc, boot, setState, inspectMobileHostPort, recordRunning, getEngine };
}

const resume = (svc: SandboxPipelineService): Promise<string | null> =>
  svc.hydrateAndBootPreview(CONTAINER, PROJECT, USER, PREVIEW_PORT, BACKEND_PORT);

describe('hydrateAndBootPreview — DUAL layout', () => {
  it('boots the website from /app/website, not /app', async () => {
    const { svc, boot } = makePipeline({ layout: 'dual' });
    const url = await resume(svc);

    const webCall = boot.mock.calls.find((c) => c[7] !== 'mobile');
    expect(webCall).toBeDefined();
    // containerId, previewPort, projectId, workDir, resume, backendPort
    expect(webCall?.[1]).toBe(PREVIEW_PORT);
    expect(webCall?.[3]).toBe('/app/website');
    expect(webCall?.[4]).toBe(true);
    expect(webCall?.[5]).toBe(BACKEND_PORT);
    expect(url).toBe(`https://${PROJECT}.preview.test/`);
  });

  it('re-arms the mobile lane from /app/mobile-app on the inspected :3001 port', async () => {
    const { svc, boot, inspectMobileHostPort } = makePipeline({ layout: 'dual' });
    await resume(svc);

    expect(boot).toHaveBeenCalledTimes(2);
    expect(inspectMobileHostPort).toHaveBeenCalledWith(CONTAINER);
    const mobileCall = boot.mock.calls.find((c) => c[7] === 'mobile');
    expect(mobileCall).toBeDefined();
    expect(mobileCall?.[1]).toBe(MOBILE_HOST_PORT);
    expect(mobileCall?.[3]).toBe('/app/mobile-app');
    expect(mobileCall?.[4]).toBe(true);
    // No companion backend on the mobile lane — the web lane owns the one :5000.
    expect(mobileCall?.[5]).toBeUndefined();
  });

  // Both boots reconcile deps and bundle inside one memory-capped sandbox;
  // running them concurrently is the documented way to get OOM-killed.
  it('boots the two lanes SEQUENTIALLY (web resolves before mobile starts)', async () => {
    const { svc, boot } = makePipeline({ layout: 'dual' });
    const order: string[] = [];
    boot.mockImplementation(async (...args: unknown[]) => {
      const lane = args[7] === 'mobile' ? 'mobile' : 'web';
      order.push(`${lane}:start`);
      await Promise.resolve();
      order.push(`${lane}:end`);
      return `https://x/${lane}`;
    });

    await resume(svc);
    expect(order).toEqual(['web:start', 'web:end', 'mobile:start', 'mobile:end']);
  });

  it('degrades to web-only when the container publishes no :3001', async () => {
    const { svc, boot } = makePipeline({ layout: 'dual', mobileHostPort: null });
    const url = await resume(svc);

    expect(boot).toHaveBeenCalledTimes(1);
    expect(boot.mock.calls[0]?.[3]).toBe('/app/website');
    expect(url).toBe(`https://${PROJECT}.preview.test/`);
  });

  // Never fatal: the website preview is already live and is the default tab.
  it('still completes the resume when the mobile lane throws', async () => {
    const { svc, recordRunning } = makePipeline({ layout: 'dual' });
    const view = svc as unknown as ResumeBootView;
    vi.spyOn(view, 'bootPreviewBestEffort').mockImplementation(
      async (_c, _p, projectId, _wd, _r, _bp, _lt, lane) => {
        if (lane === 'mobile') throw new Error('expo web never came up');
        return `https://${projectId}.preview.test/`;
      },
    );

    await expect(resume(svc)).resolves.toBe(`https://${PROJECT}.preview.test/`);
    expect(recordRunning).toHaveBeenCalledOnce();
  });

  // The probe is the gate, not the row: a project whose engine column was never
  // written back must still get both of its previews.
  it('uses the on-disk layout even when projects.engine is not "both"', async () => {
    const { svc, boot } = makePipeline({ layout: 'dual', engine: 'web' });
    await resume(svc);
    expect(boot).toHaveBeenCalledTimes(2);
    expect(boot.mock.calls.map((c) => c[3] as string)).toEqual(['/app/website', '/app/mobile-app']);
  });
});

describe('hydrateAndBootPreview — SINGLE layout is unchanged', () => {
  it('boots from /app and never touches the mobile lane', async () => {
    const { svc, boot, inspectMobileHostPort } = makePipeline({
      layout: 'single',
      engine: 'web',
    });
    const url = await resume(svc);

    expect(boot).toHaveBeenCalledTimes(1);
    expect(boot.mock.calls[0]?.[3]).toBe('/app');
    // The lane argument. It used to be left to its default because the resume
    // path passed nothing after `backendPort`; it now passes `awaitDevServer`
    // (the launch-and-return wake), so every positional in between is explicit.
    // The property under test is unchanged: the single layout boots the WEB lane
    // and never the mobile one.
    expect(boot.mock.calls[0]?.[7]).toBe('web');
    // ...and returns without waiting for the dev server to answer.
    expect(boot.mock.calls[0]?.[10]).toBe(false);
    expect(inspectMobileHostPort).not.toHaveBeenCalled();
    expect(url).toBe(`https://${PROJECT}.preview.test/`);
  });

  // A resume lands in a brand-new container, so any carried-over mobilePort is
  // dead or recycled. Single-engine resumes must leave the lane cleared.
  it('clears the stale mobile lane in the container state', async () => {
    const { svc, setState } = makePipeline({ layout: 'single', engine: 'mobile' });
    await resume(svc);
    expect(setState).toHaveBeenCalledWith(PROJECT, { mobilePort: 0, mobilePreviewUrl: '' });
  });

  // A declared-dual project whose volume restored only the website half must not
  // be pointed at a /app/mobile-app that isn't there.
  it('boots web-only from /app/website when the mobile half did not restore', async () => {
    const { svc, boot, inspectMobileHostPort } = makePipeline({ layout: 'website-only' });
    await resume(svc);

    expect(boot).toHaveBeenCalledTimes(1);
    expect(boot.mock.calls[0]?.[3]).toBe('/app/website');
    expect(inspectMobileHostPort).not.toHaveBeenCalled();
  });

  // Unchanged pre-existing contract: an empty restore is unbootable, and a
  // resume must never report success over a blank /app.
  it('still throws on an empty workspace before any boot', async () => {
    const { svc, boot } = makePipeline({ layout: 'dual', fileCount: 0 });
    await expect(resume(svc)).rejects.toThrow(/empty \/app/);
    expect(boot).not.toHaveBeenCalled();
  });
});
