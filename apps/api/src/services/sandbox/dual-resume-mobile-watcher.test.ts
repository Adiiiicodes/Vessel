// FIX-1a — a dual resume's mobile lane misses `waitForDevServerReady`'s 180s
// deadline when Metro cold-rebundles (observed 42-161s PER ATTEMPT), yet the
// supervised `expo start --web` process is still bundling in the background
// after bootPreviewBestEffort's caller gives up. Resume must not block on
// that (the web lane's UX is unchanged) — so a deadline miss now arms a
// bounded background watcher (armMobileLaneWatcher) instead of abandoning the
// lane forever, and the container-state `mobileLane` field lets the frontend
// tell "still starting" apart from "gave up".
//
// These tests pin: hydrateAndBootPreview arms the watcher on a deadline-miss
// but goes terminal immediately on a provably-unbootable workspace; the
// watcher itself registers on the first healthy probe, gives up terminally
// after its bounded deadline, is cancelled/superseded by a fresh arm (a new
// resume) instead of leaking, and never touches a single-engine project.

import { describe, it, expect, vi, afterEach, type MockInstance } from 'vitest';

import { SandboxPipelineService, WorkspaceNotBootableError } from './pipeline.service.js';

const PROJECT = 'p1';
const CONTAINER = 'cid';
const USER = 'u1';
const PREVIEW_PORT = 8100;
const MOBILE_HOST_PORT = 51234;

type WatcherView = {
  armMobileLaneWatcher(
    projectId: string,
    containerId: string,
    mobilePort: number,
    opts?: { maxWaitMs?: number; pollIntervalMs?: number },
  ): void;
  cancelMobileLaneWatcher(projectId: string): void;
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
  view: WatcherView;
  setState: MockInstance;
  getState: MockInstance;
  inspectMobileHostPort: MockInstance;
  recordRunning: MockInstance;
}

function makePipeline(opts: {
  layout: 'dual' | 'single';
  mobileHostPort?: number | null;
  getStateImpl?: () => Promise<unknown>;
}): Harness {
  const setState = vi.fn().mockResolvedValue(undefined);
  const getState =
    opts.getStateImpl !== undefined
      ? vi.fn(opts.getStateImpl)
      : vi.fn().mockResolvedValue({ containerId: CONTAINER, status: 'running' });
  const recordRunning = vi.fn().mockResolvedValue(undefined);
  const inspectMobileHostPort = vi
    .fn()
    .mockResolvedValue(opts.mobileHostPort === undefined ? MOBILE_HOST_PORT : opts.mobileHostPort);
  const container = {
    getDockerRef: () => ({}),
    setState,
    getState,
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
  const projectsRepo = { getEngine: vi.fn().mockResolvedValue('both') } as never;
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
  const view = svc as unknown as WatcherView;

  const probeReply =
    opts.layout === 'dual' ? 'HAS_WEBSITE\nHAS_MOBILE_APP\nLAYOUT_PROBE_DONE\n' : 'LAYOUT_PROBE_DONE\n';
  vi.spyOn(view, 'makeExec').mockReturnValue(async () => probeReply);
  vi.spyOn(
    (svc as unknown as { volumes: { hydrateWorkspace: () => Promise<{ fileCount: number }> } }).volumes,
    'hydrateWorkspace',
  ).mockResolvedValue({ fileCount: 42 });

  return { svc, view, setState, getState, inspectMobileHostPort, recordRunning };
}

const resume = (svc: SandboxPipelineService): Promise<string | null> =>
  svc.hydrateAndBootPreview(CONTAINER, PROJECT, USER, PREVIEW_PORT);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('hydrateAndBootPreview — arms/skips the mobile-lane watcher', () => {
  it('arms the watcher on a deadline-miss (ordinary readiness timeout)', async () => {
    const { svc, view, setState } = makePipeline({ layout: 'dual' });
    vi.spyOn(view, 'bootPreviewBestEffort').mockImplementation(
      async (_c, _p, projectId, _wd, _r, _bp, _lt, lane) => {
        if (lane === 'mobile') {
          throw new Error('Dev server did not become ready on port 51234 within 180000ms');
        }
        return `https://${projectId}.preview.test/`;
      },
    );
    const arm = vi.spyOn(view, 'armMobileLaneWatcher').mockImplementation(() => undefined);

    await resume(svc);

    expect(arm).toHaveBeenCalledWith(PROJECT, CONTAINER, MOBILE_HOST_PORT);
    // Not marked terminally failed by the caller — that is the watcher's job.
    expect(setState.mock.calls.some((c) => (c[1] as Record<string, unknown>)?.mobileLane === 'failed')).toBe(
      false,
    );
  });

  it('goes terminal immediately (no watcher) when the workspace is provably unbootable', async () => {
    const { svc, view, setState } = makePipeline({ layout: 'dual' });
    vi.spyOn(view, 'bootPreviewBestEffort').mockImplementation(
      async (_c, _p, projectId, workDir, _r, _bp, _lt, lane) => {
        if (lane === 'mobile') throw new WorkspaceNotBootableError(projectId, workDir ?? '/app/mobile-app');
        return `https://${projectId}.preview.test/`;
      },
    );
    const arm = vi.spyOn(view, 'armMobileLaneWatcher').mockImplementation(() => undefined);

    await resume(svc);

    expect(arm).not.toHaveBeenCalled();
    expect(setState).toHaveBeenCalledWith(PROJECT, { mobileLane: 'failed' });
  });

  it('never arms a watcher for a single-engine project', async () => {
    const { svc, view } = makePipeline({ layout: 'single' });
    vi.spyOn(view, 'bootPreviewBestEffort').mockResolvedValue(`https://${PROJECT}.preview.test/`);
    const arm = vi.spyOn(view, 'armMobileLaneWatcher').mockImplementation(() => undefined);

    await resume(svc);

    expect(arm).not.toHaveBeenCalled();
  });
});

describe('armMobileLaneWatcher — the watcher itself', () => {
  it('registers the lane the instant the port answers healthy', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
    const { view, setState } = makePipeline({ layout: 'dual' });

    view.armMobileLaneWatcher(PROJECT, CONTAINER, MOBILE_HOST_PORT, {
      maxWaitMs: 5_000,
      pollIntervalMs: 5,
    });

    // Immediate 'starting' write.
    expect(setState).toHaveBeenCalledWith(PROJECT, { mobileLane: 'starting' });

    await vi.waitFor(() =>
      expect(setState).toHaveBeenCalledWith(PROJECT, {
        mobilePort: MOBILE_HOST_PORT,
        mobilePreviewUrl: `https://mobile-${PROJECT}.preview.test/`,
        mobileLane: 'ready',
      }),
    );
  });

  it('gives up terminally after its bounded deadline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const { view, setState } = makePipeline({ layout: 'dual' });

    view.armMobileLaneWatcher(PROJECT, CONTAINER, MOBILE_HOST_PORT, {
      maxWaitMs: 30,
      pollIntervalMs: 5,
    });

    await vi.waitFor(() => expect(setState).toHaveBeenCalledWith(PROJECT, { mobileLane: 'failed' }), {
      timeout: 2_000,
    });
  });

  it('a fresh arm cancels the previous watcher instead of leaking it', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ status: 502 }); // never healthy
    vi.stubGlobal('fetch', fetchMock);
    // Same live container both times — isolates the AbortController-based
    // cancel (cancelMobileLaneWatcher) from the separate staleness-guard path,
    // which is exercised on its own below.
    const { view, setState } = makePipeline({ layout: 'dual' });

    // First watcher: long deadline so it would still be polling when superseded.
    view.armMobileLaneWatcher(PROJECT, CONTAINER, MOBILE_HOST_PORT, {
      maxWaitMs: 60_000,
      pollIntervalMs: 5,
    });
    await new Promise((r) => setTimeout(r, 20));
    setState.mockClear();

    // A fresh resume re-arms (same container, e.g. re-probed port) — supersedes
    // the still-running first watcher.
    view.armMobileLaneWatcher(PROJECT, CONTAINER, MOBILE_HOST_PORT + 1, {
      maxWaitMs: 30,
      pollIntervalMs: 5,
    });

    await vi.waitFor(() => expect(setState).toHaveBeenCalledWith(PROJECT, { mobileLane: 'failed' }), {
      timeout: 2_000,
    });
    // The stale first watcher never got to write 'failed' a second time after
    // being cancelled — only one deadline-exceeded write reaches the mock.
    const failedWrites = setState.mock.calls.filter(
      (c) => (c[1] as Record<string, unknown>)?.mobileLane === 'failed',
    );
    expect(failedWrites.length).toBe(1);
  });

  it('cancelMobileLaneWatcher is a no-op when nothing is armed', () => {
    const { view } = makePipeline({ layout: 'dual' });
    expect(() => view.cancelMobileLaneWatcher(PROJECT)).not.toThrow();
  });

  it('self-cancels (no write) once the container it was armed for is no longer live', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
    const { view, setState } = makePipeline({
      layout: 'dual',
      // Simulate a stop/reap: getState no longer reflects this containerId.
      getStateImpl: async () => ({ containerId: 'some-other-container', status: 'running' }),
    });

    view.armMobileLaneWatcher(PROJECT, CONTAINER, MOBILE_HOST_PORT, {
      maxWaitMs: 5_000,
      pollIntervalMs: 5,
    });
    // Only the initial 'starting' write should land — the very first tick sees
    // the mismatch and returns before ever probing/registering.
    await new Promise((r) => setTimeout(r, 40));
    expect(setState).toHaveBeenCalledTimes(1);
    expect(setState).toHaveBeenCalledWith(PROJECT, { mobileLane: 'starting' });
  });
});
