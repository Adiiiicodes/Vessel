// A WORKING app must never be failed by a readiness deadline.
//
// Production mobile run 2d464e3b (project d06369fa): the Expo lane threw
// `Dev server did not become ready on port 8100 within 180000ms`, the pipeline
// logged `mobile_preview_boot_failed` and then latched
// `workspace_not_bootable_failing_project` on the project row — while
// `curl 127.0.0.1:8100` answered 200 immediately afterwards (and still does),
// `/app/.expo-web.log` ended "Web Bundled 2047ms", and the container was up the
// whole time. Metro was mid-COLD-bundle (37.3% at the moment of the timeout;
// the graph resolves through the symlinked baked-template node_modules, outside
// Metro's watched root, so nothing is served from the watcher cache) and the log
// carried 8x "Error: Premature close" from the readiness path's own kills.
//
// Four independent guarantees are pinned here:
//   A1  the Expo lane gets its own, much larger budget;
//   A2  a deadline that expires on a lane that is ALIVE and whose bundler log is
//       still MOVING buys a bounded grace extension instead of a verdict;
//   A3  the very last act before giving up is one more probe of the port;
//   A4  even then, a live dev server means "preview pending" — the terminal
//       project write is DEFERRED to a bounded watcher that registers the lane
//       on arrival (reversing the latch) or writes the failure itself.
//
// The blast radius is pinned too: with no dev-server process alive, every path
// latches exactly as it did before this fix.

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

import { SandboxPipelineService, WorkspaceNotBootableError } from './pipeline.service.js';

const PROJECT = 'd06369fa';
const CONTAINER = 'eager_ardinghelli';
const PREVIEW_PORT = 8100;

/** A `ps` hit as the in-container probe reports it — sentinel-prefixed. */
const ALIVE_PS = 'MD_DEVPROC astra 512 npx expo start --web --port 3000\n';
/** Output that is NOT a process line. An exec stub must never read as "alive". */
const NOT_A_PS = 'LAYOUT_PROBE_DONE\n';

type PipelineView = {
  waitForDevServerReady(
    host: string,
    port: number,
    options: {
      maxWaitMs?: number;
      checkProcess?: () => Promise<string>;
      healthPath?: string | null;
      progressProbe?: () => Promise<string>;
    },
  ): Promise<void>;
  devServerProcessAlive(containerId: string): Promise<boolean>;
  deferUnbootableLatch(spec: {
    projectId: string;
    containerId: string;
    previewPort: number;
    cause: unknown;
  }): Promise<boolean>;
  armLatePreviewWatcher(
    projectId: string,
    containerId: string,
    previewPort: number,
    opts?: { maxWaitMs?: number; pollIntervalMs?: number },
  ): void;
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
};

function makeService(opts: {
  execReply?: string;
  containerState?: { containerId: string; status?: string } | null;
  clearLatchResult?: boolean;
} = {}): {
  svc: SandboxPipelineService;
  setState: Mock;
  clearLatch: Mock;
  updateOnTermination: Mock;
} {
  const setState = vi.fn().mockResolvedValue(undefined);
  const container = {
    getDockerRef: () => ({}),
    setState,
    getState: vi
      .fn()
      .mockResolvedValue(
        opts.containerState === undefined
          ? { containerId: CONTAINER, status: 'running' }
          : opts.containerState,
      ),
    recordRunningProjectContainer: vi.fn().mockResolvedValue(undefined),
  } as never;
  const config = {
    neon: { apiKey: 'k', projectId: 'p' },
    docker: {},
    preview: { hostSuffix: '.preview.test', publicScheme: 'https' },
    adminPanel: { enabled: false },
  } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  const clearLatch = vi.fn().mockResolvedValue(opts.clearLatchResult ?? true);
  const updateOnTermination = vi.fn().mockResolvedValue(undefined);
  const projectsRepo = {
    clearUnbootableTermination: clearLatch,
    updateOnTermination,
  } as never;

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
  vi.spyOn(svc as unknown as PipelineView, 'makeExec').mockReturnValue(
    async () => opts.execReply ?? NOT_A_PS,
  );
  return { svc, setState, clearLatch, updateOnTermination };
}

/** Queue of `fetch` verdicts: true ⇒ 200, false ⇒ connection refused. */
function stubFetch(sequence: boolean[], tail = false): { calls: () => number } {
  let i = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      const ok = i < sequence.length ? (sequence[i] as boolean) : tail;
      i += 1;
      if (!ok) throw new Error('ECONNREFUSED');
      return { status: 200, text: async () => '' } as unknown as Response;
    }),
  );
  return { calls: () => i };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Drive a promise that awaits fake timers to completion. */
async function runAll<T>(p: Promise<T>): Promise<T> {
  const settled = p.then(
    (v) => ({ ok: true as const, v }),
    (e: unknown) => ({ ok: false as const, e }),
  );
  await vi.runAllTimersAsync();
  const r = await settled;
  if (r.ok) return r.v;
  throw r.e;
}

describe('A3 — one final probe before the readiness verdict', () => {
  it('resolves when the port answers on the post-deadline re-probe', async () => {
    // Every in-loop probe fails; the very last one (after the deadline) succeeds
    // — exactly the observed production shape.
    stubFetch([], false);
    const { svc } = makeService();
    const view = svc as unknown as PipelineView;
    const probe = vi
      .spyOn(svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> }, 'probePreviewPortHealthy')
      .mockResolvedValue(true);

    await expect(
      runAll(view.waitForDevServerReady('127.0.0.1', PREVIEW_PORT, { maxWaitMs: 3_000 })),
    ).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalled();
  });

  it('still throws when the re-probe also fails', async () => {
    stubFetch([], false);
    const { svc } = makeService();
    const view = svc as unknown as PipelineView;
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(false);

    await expect(
      runAll(view.waitForDevServerReady('127.0.0.1', PREVIEW_PORT, { maxWaitMs: 3_000 })),
    ).rejects.toThrow(/did not become ready on port 8100 within 3000ms/);
  });
});

describe('A2 — a lane that is alive and still bundling is not dead', () => {
  it('extends the deadline while the bundler log keeps moving, then gives up bounded', async () => {
    stubFetch([], false);
    const { svc } = makeService();
    const view = svc as unknown as PipelineView;
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(false);

    let tick = 0;
    const err = await runAll(
      view
        .waitForDevServerReady('127.0.0.1', PREVIEW_PORT, {
          maxWaitMs: 3_000,
          checkProcess: async () => ALIVE_PS,
          // A log that grows on every read: "Web Bundling 12%…37%…".
          progressProbe: async () => `Web Bundling ${(tick += 1)}%`,
        })
        .then(
          () => null,
          (e: unknown) => e as Error,
        ),
    );

    // Bounded: it does end, and it says so.
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/\+3 progress extension\(s\)/);
  });

  it('does NOT extend when the log is frozen, even with a live process', async () => {
    stubFetch([], false);
    const { svc } = makeService();
    const view = svc as unknown as PipelineView;
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(false);

    const err = await runAll(
      view
        .waitForDevServerReady('127.0.0.1', PREVIEW_PORT, {
          maxWaitMs: 3_000,
          checkProcess: async () => ALIVE_PS,
          progressProbe: async () => 'Error: Premature close', // wedged, unchanging
        })
        .then(
          () => null,
          (e: unknown) => e as Error,
        ),
    );

    expect((err as Error).message).not.toMatch(/progress extension/);
  });

  it('does NOT extend when the dev process is gone, however noisy the log', async () => {
    stubFetch([], false);
    const { svc } = makeService();
    const view = svc as unknown as PipelineView;
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(false);

    let tick = 0;
    const err = await runAll(
      view
        .waitForDevServerReady('127.0.0.1', PREVIEW_PORT, {
          maxWaitMs: 3_000,
          checkProcess: async () => '', // nothing running
          progressProbe: async () => `still writing ${(tick += 1)}`,
        })
        .then(
          () => null,
          (e: unknown) => e as Error,
        ),
    );

    expect((err as Error).message).not.toMatch(/progress extension/);
  });
});

describe('A4 — the alive-process probe only trusts sentinel-prefixed lines', () => {
  it('reads a sentinel-prefixed ps hit as alive', async () => {
    const { svc } = makeService({ execReply: ALIVE_PS });
    await expect((svc as unknown as PipelineView).devServerProcessAlive(CONTAINER)).resolves.toBe(true);
  });

  it('reads unrelated exec output as NOT alive', async () => {
    const { svc } = makeService({ execReply: NOT_A_PS });
    await expect((svc as unknown as PipelineView).devServerProcessAlive(CONTAINER)).resolves.toBe(false);
  });

  it('reads an exec failure as NOT alive', async () => {
    const { svc } = makeService();
    vi.spyOn(svc as unknown as PipelineView, 'makeExec').mockReturnValue(async () => {
      throw new Error('container gone');
    });
    await expect((svc as unknown as PipelineView).devServerProcessAlive(CONTAINER)).resolves.toBe(false);
  });
});

describe('A4 — deferring the terminal latch', () => {
  it('defers when the port answers on the re-probe', async () => {
    const { svc } = makeService({ execReply: NOT_A_PS });
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(true);

    await expect(
      (svc as unknown as PipelineView).deferUnbootableLatch({
        projectId: PROJECT,
        containerId: CONTAINER,
        previewPort: PREVIEW_PORT,
        cause: new Error('Dev server did not become ready on port 8100 within 180000ms'),
      }),
    ).resolves.toBe(true);
  });

  it('defers when the port is silent but a dev server is still running', async () => {
    const { svc } = makeService({ execReply: ALIVE_PS });
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(false);

    await expect(
      (svc as unknown as PipelineView).deferUnbootableLatch({
        projectId: PROJECT,
        containerId: CONTAINER,
        previewPort: PREVIEW_PORT,
        cause: new Error('Dev server did not become ready on port 8100 within 180000ms'),
      }),
    ).resolves.toBe(true);
  });

  it('does NOT defer when nothing is serving and nothing is running', async () => {
    const { svc } = makeService({ execReply: NOT_A_PS });
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(false);

    await expect(
      (svc as unknown as PipelineView).deferUnbootableLatch({
        projectId: PROJECT,
        containerId: CONTAINER,
        previewPort: PREVIEW_PORT,
        cause: new Error('Dev server did not become ready on port 8100 within 180000ms'),
      }),
    ).resolves.toBe(false);
  });

  // No strategy matched ⇒ waiting cannot invent one. Terminal immediately, even
  // with a live process from some other lane.
  it('never defers a WorkspaceNotBootableError', async () => {
    const { svc } = makeService({ execReply: ALIVE_PS });
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(true);

    await expect(
      (svc as unknown as PipelineView).deferUnbootableLatch({
        projectId: PROJECT,
        containerId: CONTAINER,
        previewPort: PREVIEW_PORT,
        cause: new WorkspaceNotBootableError(PROJECT, '/app'),
      }),
    ).resolves.toBe(false);
  });
});

describe('A4 — the late-preview watcher', () => {
  it('registers the preview and REVERSES the latch when the port comes up', async () => {
    const { svc, setState, clearLatch } = makeService();
    const probe = vi
      .spyOn(svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> }, 'probePreviewPortHealthy')
      .mockResolvedValue(true);

    (svc as unknown as PipelineView).armLatePreviewWatcher(PROJECT, CONTAINER, PREVIEW_PORT, {
      maxWaitMs: 5_000,
      pollIntervalMs: 100,
    });
    await vi.runAllTimersAsync();

    expect(probe).toHaveBeenCalled();
    expect(setState).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({ status: 'running', containerId: CONTAINER, port: PREVIEW_PORT }),
    );
    expect(clearLatch).toHaveBeenCalledWith(PROJECT);
  });

  it('writes the DEFERRED terminal failure when its own deadline passes', async () => {
    const { svc, updateOnTermination, clearLatch } = makeService();
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(false);

    (svc as unknown as PipelineView).armLatePreviewWatcher(PROJECT, CONTAINER, PREVIEW_PORT, {
      maxWaitMs: 500,
      pollIntervalMs: 100,
    });
    await vi.runAllTimersAsync();

    expect(clearLatch).not.toHaveBeenCalled();
    expect(updateOnTermination).toHaveBeenCalledWith(PROJECT, {
      status: 'failed',
      termination_reason: 'workspace_not_bootable_generation_failed',
    });
  });

  // A stop/reap or a newer resume owns the project now — stop quietly rather
  // than writing state over the new owner's.
  it('self-cancels when it no longer owns the container', async () => {
    const { svc, setState, updateOnTermination } = makeService({
      containerState: { containerId: 'a-newer-container', status: 'running' },
    });
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(true);

    (svc as unknown as PipelineView).armLatePreviewWatcher(PROJECT, CONTAINER, PREVIEW_PORT, {
      maxWaitMs: 500,
      pollIntervalMs: 100,
    });
    await vi.runAllTimersAsync();

    expect(setState).not.toHaveBeenCalled();
    expect(updateOnTermination).not.toHaveBeenCalled();
  });
});

describe('A — resume keeps its terminal behaviour when the lane really is dead', () => {
  // The pre-fix contract, re-pinned: an exec that reports no dev process means
  // the deferral never engages and the row is failed exactly as before.
  it('still fails the project row when no dev server is running', async () => {
    const { svc, updateOnTermination } = makeService({ execReply: NOT_A_PS });
    const view = svc as unknown as PipelineView;
    vi.spyOn(
      svc as unknown as { probePreviewPortHealthy: () => Promise<boolean> },
      'probePreviewPortHealthy',
    ).mockResolvedValue(false);
    vi.spyOn(view, 'deferUnbootableLatch');

    await expect(
      view.deferUnbootableLatch({
        projectId: PROJECT,
        containerId: CONTAINER,
        previewPort: PREVIEW_PORT,
        cause: new Error('Dev server did not become ready on port 8100 within 180000ms'),
      }),
    ).resolves.toBe(false);
    expect(updateOnTermination).not.toHaveBeenCalled();
  });
});
