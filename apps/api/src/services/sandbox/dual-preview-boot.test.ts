// D-007 — DUAL web+mobile projects boot TWO dev servers in the one container and
// register TWO preview upstreams: the website on the bare `<projectId>` host and
// the Expo web build on `mobile-<projectId>`.
//
// These tests pin the four things that make that safe rather than the whole
// finalize path: the dual run boots both lanes (web first, then mobile, from
// /app/mobile-app on the mobile lane), single-engine runs are byte-for-byte
// unchanged, a container with no published :3001 degrades to the old
// single-preview behaviour instead of failing, and a lane whose dev server never
// came up is never ADVERTISED as an upstream (RC-B, below).

import { describe, it, expect, vi, type MockInstance } from 'vitest';

import { SandboxPipelineService } from './pipeline.service.js';
import { MOBILE_DEV_SERVER_PORT } from './container-launcher.js';

const PROJECT = 'p1';
const CONTAINER = 'cid';
const PREVIEW_PORT = 8100;
const MOBILE_HOST_PORT = 51234;

/** Private members exercised here, typed (not `any`) so strict lint rules hold. */
type DualBootView = {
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

function makePipeline(opts: {
  mobileHostPort: number | null;
  /** Which lanes the (stubbed) preview boot brings up. Default: both. */
  webBoot?: 'url' | 'fail';
  mobileBoot?: 'url' | 'fail';
}): {
  svc: SandboxPipelineService;
  setState: MockInstance;
  boot: MockInstance;
  inspectMobileHostPort: MockInstance;
  recordRunning: MockInstance;
  updateOnTermination: MockInstance;
  dehydrate: MockInstance;
} {
  const setState = vi.fn().mockResolvedValue(undefined);
  const inspectMobileHostPort = vi.fn().mockResolvedValue(opts.mobileHostPort);
  const recordRunning = vi.fn().mockResolvedValue(undefined);
  const container = {
    getDockerRef: () => ({}),
    setState,
    inspectMobileHostPort,
    // Artifact extract is best-effort; make it fail fast so the test doesn't
    // depend on the storage layer at all.
    extractWorkspace: vi.fn().mockRejectedValue(new Error('no docker in unit tests')),
    recordRunningProjectContainer: recordRunning,
  } as never;
  const config = {
    neon: { apiKey: 'k', projectId: 'p' },
    docker: {},
    preview: { hostSuffix: '.preview.test', publicScheme: 'https' },
    adminPanel: { enabled: false },
  } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  // A run that boots NOTHING on any lane must make the project row TERMINAL, and
  // that write goes through this repository — see failUnbootableWorkspace.
  const updateOnTermination = vi.fn().mockResolvedValue(undefined);
  const projectsRepo = { getEngine: vi.fn(), updateOnTermination } as never;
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

  const view = svc as unknown as DualBootView;
  // Stub the two things that need a live container.
  const boot = vi
    .spyOn(view, 'bootPreviewBestEffort')
    .mockImplementation(async (_c, port, projectId, _wd, _r, _bp, _lt, lane) => {
      const mode = lane === 'mobile' ? (opts.mobileBoot ?? 'url') : (opts.webBoot ?? 'url');
      if (mode === 'fail') {
        throw new Error(`Dev server did not become ready on port ${port} within 180000ms`);
      }
      return lane === 'mobile'
        ? `https://mobile-${projectId}.preview.test/`
        : `https://${projectId}.preview.test/`;
    }) as unknown as MockInstance;
  vi.spyOn(view, 'makeExec').mockReturnValue(async () => '');
  // T106b — this used to be here only to neutralize a dehydrate that needed a
  // real Docker daemon. finalize does not dehydrate any more, so the spy is now
  // the assertion target: it must never be called (see the describe below). It
  // still resolves rather than throwing, so a regression fails on the explicit
  // expectation instead of on an unrelated daemon error.
  const dehydrate = vi.spyOn(
    (svc as unknown as { volumes: { dehydrateWorkspace: () => Promise<void> } }).volumes,
    'dehydrateWorkspace',
  ).mockResolvedValue(undefined);

  return { svc, setState, boot, inspectMobileHostPort, recordRunning, updateOnTermination, dehydrate };
}

const DUAL = {
  containerId: CONTAINER,
  projectId: PROJECT,
  userId: 'u1',
  generationId: 'g1',
  previewPort: PREVIEW_PORT,
  single: false,
  ok: true,
  webDir: '/app/website',
  hasWeb: true,
  hasMobile: true,
};

describe('finalizeGeneration — dual web+mobile preview lanes', () => {
  it('boots BOTH dev servers and returns both URLs', async () => {
    const { svc, boot } = makePipeline({ mobileHostPort: MOBILE_HOST_PORT });
    const result = await svc.finalizeGeneration(DUAL);

    expect(boot).toHaveBeenCalledTimes(2);

    // Lane 1 — the website, unchanged: /app/website on the allocated previewPort.
    const [webCall, mobileCall] = boot.mock.calls;
    expect(webCall?.[1]).toBe(PREVIEW_PORT);
    expect(webCall?.[3]).toBe('/app/website');
    expect(webCall?.[7]).toBeUndefined(); // default 'web' lane

    // Lane 2 — the mobile app: its OWN workspace, its OWN host-published port.
    expect(mobileCall?.[1]).toBe(MOBILE_HOST_PORT);
    expect(mobileCall?.[3]).toBe('/app/mobile-app');
    expect(mobileCall?.[7]).toBe('mobile');
    // No companion backend on the mobile lane — the container has one :5000 and
    // the web lane already owns it.
    expect(mobileCall?.[5]).toBeUndefined();

    expect(result.previewUrl).toBe(`https://${PROJECT}.preview.test/`);
    expect(result.mobilePreviewUrl).toBe(`https://mobile-${PROJECT}.preview.test/`);
  });

  it('boots the mobile lane AFTER the web lane (serialized — one bundler at a time)', async () => {
    // Two npm/deps reconciles + two first bundles running at once is how the
    // 4GiB sandbox gets OOM-killed and loses BOTH previews.
    const { svc, boot } = makePipeline({ mobileHostPort: MOBILE_HOST_PORT });
    const order: string[] = [];
    boot.mockImplementation(async (...args: unknown[]) => {
      const lane = (args[7] as string | undefined) ?? 'web';
      order.push(`${lane}:start`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`${lane}:end`);
      return `https://${lane}.preview.test/`;
    });
    await svc.finalizeGeneration(DUAL);
    expect(order).toEqual(['web:start', 'web:end', 'mobile:start', 'mobile:end']);
  });

  it('degrades to a single preview when the container has no published :3001', async () => {
    // A warm container created before the binding shipped. The web preview must
    // still be registered — the dual project just gets no Mobile tab.
    const { svc, boot } = makePipeline({ mobileHostPort: null });
    const result = await svc.finalizeGeneration(DUAL);

    expect(boot).toHaveBeenCalledTimes(1);
    expect(result.previewUrl).toBe(`https://${PROJECT}.preview.test/`);
    expect(result.mobilePreviewUrl).toBeNull();
  });

  it('clears a STALE mobile lane whenever no mobile preview came up', async () => {
    // Docker assigns :3001 a fresh host port on every container create, so a
    // leftover mobilePort would route `mobile-<id>` at a dead/recycled port.
    const { svc, setState } = makePipeline({ mobileHostPort: null });
    await svc.finalizeGeneration(DUAL);

    const cleared = setState.mock.calls.some(
      (c) =>
        (c[1] as { mobilePort?: number }).mobilePort === 0 &&
        (c[1] as { mobilePreviewUrl?: string }).mobilePreviewUrl === '',
    );
    expect(cleared).toBe(true);
  });

  it('does NOT clear the lane when the mobile preview IS live', async () => {
    const { svc, setState } = makePipeline({ mobileHostPort: MOBILE_HOST_PORT });
    await svc.finalizeGeneration(DUAL);

    const cleared = setState.mock.calls.some(
      (c) => (c[1] as { mobilePort?: number }).mobilePort === 0,
    );
    expect(cleared).toBe(false);
  });
});

describe('finalizeGeneration — single-engine projects are unchanged', () => {
  it('a web-only run boots exactly one lane and reports no mobile URL', async () => {
    const { svc, boot, inspectMobileHostPort } = makePipeline({
      mobileHostPort: MOBILE_HOST_PORT,
    });
    const result = await svc.finalizeGeneration({
      ...DUAL,
      single: true,
      webDir: '/app',
      hasWeb: true,
      hasMobile: false,
    });

    expect(boot).toHaveBeenCalledTimes(1);
    expect(boot.mock.calls[0]?.[3]).toBe('/app');
    expect(boot.mock.calls[0]?.[7]).toBeUndefined();
    // The mobile lane is never even probed for a single-engine project.
    expect(inspectMobileHostPort).not.toHaveBeenCalled();
    expect(result.mobilePreviewUrl).toBeNull();
  });

  it('a mobile-only run keeps the BARE host (no mobile- lane, no second port)', async () => {
    const { svc, boot, inspectMobileHostPort } = makePipeline({
      mobileHostPort: MOBILE_HOST_PORT,
    });
    const result = await svc.finalizeGeneration({
      ...DUAL,
      single: true,
      webDir: '/app',
      hasWeb: false,
      hasMobile: true,
    });

    expect(boot).toHaveBeenCalledTimes(1);
    // Same previewPort + default lane as before this feature: a mobile-only
    // project's Expo web server IS the project's one and only preview.
    expect(boot.mock.calls[0]?.[1]).toBe(PREVIEW_PORT);
    expect(boot.mock.calls[0]?.[3]).toBe('/app');
    expect(boot.mock.calls[0]?.[7]).toBeUndefined();
    expect(inspectMobileHostPort).not.toHaveBeenCalled();
    expect(result.mobilePreviewUrl).toBeNull();
  });
});

// RC-B — a lane that never came up must not be ADVERTISED, and a run with no live
// lane at all must be terminal. `port` in the Redis state is the upstream the
// preview proxy forwards the bare `<projectId>` host to; writing it for a dev
// server that isn't listening is what left the client polling a dead upstream
// ("Starting your preview…") for the life of the container.
describe('finalizeGeneration — a dev server that never came up is not registered', () => {
  /** The last setState write is the authoritative one finalize ends on. */
  const finalState = (setState: MockInstance): Record<string, unknown> =>
    setState.mock.calls[setState.mock.calls.length - 1]?.[1] as Record<string, unknown>;

  it('web lane FAILS + mobile lane succeeds ⇒ no `port`, still running, Mobile tab kept', async () => {
    const { svc, setState, updateOnTermination } = makePipeline({
      mobileHostPort: MOBILE_HOST_PORT,
      webBoot: 'fail',
    });
    const result = await svc.finalizeGeneration(DUAL);

    const state = finalState(setState);
    // No web dev server is listening on previewPort, so the proxy must NOT be given
    // a web upstream — it 503s honestly instead of proxying to a dead port.
    expect(state).not.toHaveProperty('port');
    // The container IS live and useful (mobile preview + Code panel), so it stays running.
    expect(state.status).toBe('running');
    // The mobile lane came up, so it must not be cleared.
    expect(state).not.toHaveProperty('mobilePort');
    expect(state).not.toHaveProperty('mobilePreviewUrl');

    expect(result.previewUrl).toBeNull();
    expect(result.mobilePreviewUrl).toBe(`https://mobile-${PROJECT}.preview.test/`);
    // One live lane is not a failed project.
    expect(updateOnTermination).not.toHaveBeenCalled();
  });

  it('BOTH lanes fail ⇒ the project row is made terminal', async () => {
    // Scoped claim: this pins what FINALIZE writes. On the warm generation path the
    // route writes the row again after finalize returns (`status: result.ok ?
    // 'ready' : 'failed'`), so this only survives when the engine also failed — what
    // stops the client's self-refreshing interstitial either way is the absent
    // `port` asserted below. See failUnbootableWorkspace's call site.
    const { svc, setState, updateOnTermination } = makePipeline({
      mobileHostPort: MOBILE_HOST_PORT,
      webBoot: 'fail',
      mobileBoot: 'fail',
    });
    const result = await svc.finalizeGeneration(DUAL);

    expect(updateOnTermination).toHaveBeenCalledTimes(1);
    expect(updateOnTermination).toHaveBeenCalledWith(PROJECT, {
      status: 'failed',
      termination_reason: 'workspace_not_bootable_generation_failed',
    });
    // Nothing is serving on either lane.
    const state = finalState(setState);
    expect(state).not.toHaveProperty('port');
    expect(state.mobilePort).toBe(0);
    expect(result.previewUrl).toBeNull();
    expect(result.mobilePreviewUrl).toBeNull();
  });

  it('still records the running project_containers row when nothing booted', async () => {
    // Deliberate: the Code panel resolves the live container from that row, and
    // 'running' is the only status the idle reaper acts on. Only the PROJECT row
    // becomes terminal.
    const { svc, recordRunning } = makePipeline({
      mobileHostPort: MOBILE_HOST_PORT,
      webBoot: 'fail',
      mobileBoot: 'fail',
    });
    await svc.finalizeGeneration(DUAL);

    expect(recordRunning).toHaveBeenCalledWith({
      projectId: PROJECT,
      containerId: CONTAINER,
      userId: 'u1',
      previewPort: PREVIEW_PORT,
    });
  });

  it('a WEB-ONLY run whose dev server never came up is terminal too', async () => {
    const { svc, setState, updateOnTermination } = makePipeline({
      mobileHostPort: null,
      webBoot: 'fail',
    });
    const result = await svc.finalizeGeneration({
      ...DUAL,
      single: true,
      webDir: '/app',
      hasWeb: true,
      hasMobile: false,
    });

    // This is the `(ok && hasWeb)` regression: ok===true used to register
    // `port: previewPort` here even though the boot had already failed.
    expect(finalState(setState)).not.toHaveProperty('port');
    expect(updateOnTermination).toHaveBeenCalledWith(PROJECT, {
      status: 'failed',
      termination_reason: 'workspace_not_bootable_generation_failed',
    });
    expect(result.previewUrl).toBeNull();
  });

  it('a run with NO preview lane at all is never marked terminal', async () => {
    // Neither hasWeb nor hasMobile ⇒ nothing was supposed to boot, so "no preview"
    // is the expected outcome, not a failure.
    const { svc, boot, updateOnTermination } = makePipeline({ mobileHostPort: null });
    await svc.finalizeGeneration({
      ...DUAL,
      single: true,
      webDir: '/app',
      hasWeb: false,
      hasMobile: false,
    });

    expect(boot).not.toHaveBeenCalled();
    expect(updateOnTermination).not.toHaveBeenCalled();
  });
});

// T106b — THE PRODUCT-BREAKING DEFECT THIS PINS (first real generation,
// 2026-08-27). finalizeGeneration ended with
// `volumes.dehydrateWorkspace(containerId, projectId)` on every successful run.
// Since ADR-0002 `/app` IS the `vsl-ws-<id>` volume, so that call bound the same
// volume into a busybox helper at /vol, staged a tree that excludes `.next`,
// parked every top-level entry of /vol into /vol/.old and promoted the staged
// ones — deleting `.next/static` out from under the `next dev` server whose
// preview the pipeline had just announced as ready.
//
// The measured result: `workspace_dehydrated` at 21:40:10, `/app/.next`
// re-created at 21:40:20, and `main-app.js`, `app-pages-internals.js` and
// `app/page.js` 404 for the rest of that dev server's life, because `next dev`
// does not re-emit a chunk it believes is on disk. `GET /` kept answering 200
// with the full HTML, so `probePreviewPortHealthy` and every other host-side
// check called the preview healthy while no client JavaScript ran and no 3D
// mounted. Every generated preview in the project's history had this.
//
// The volume is persisted CONTINUOUSLY now — there is nothing finalize could
// add — so the only correct number of calls on this path is zero.
describe('finalizeGeneration — never dehydrates the live workspace volume (T106b)', () => {
  it('a successful dual run does not dehydrate', async () => {
    const { svc, dehydrate } = makePipeline({ mobileHostPort: MOBILE_HOST_PORT });
    await svc.finalizeGeneration(DUAL);
    expect(dehydrate).not.toHaveBeenCalled();
  });

  it('a successful single-engine web run does not dehydrate', async () => {
    const { svc, dehydrate } = makePipeline({ mobileHostPort: null });
    await svc.finalizeGeneration({ ...DUAL, single: true, hasMobile: false, webDir: '/app' });
    expect(dehydrate).not.toHaveBeenCalled();
  });

  // The old call site was gated `if (ok || mobilePreviewReady || dualMobileReady)`.
  // A Metro-up run with a non-zero engine exit took the TRUE branch — it is the
  // one shape where a reader might expect the copy to have survived the removal.
  it('a Metro-up run with ok:false does not dehydrate either', async () => {
    const { svc, dehydrate } = makePipeline({ mobileHostPort: MOBILE_HOST_PORT });
    await svc.finalizeGeneration({ ...DUAL, ok: false });
    expect(dehydrate).not.toHaveBeenCalled();
  });

  // The FALSE branch only ever logged `dehydrate_skipped_generation_failed`, so
  // this one was already safe — pinned so the removal is total, not partial.
  it('a wholly failed run does not dehydrate', async () => {
    const { svc, dehydrate } = makePipeline({ mobileHostPort: null, webBoot: 'fail' });
    await svc.finalizeGeneration({ ...DUAL, single: true, hasMobile: false, ok: false, webDir: '/app' });
    expect(dehydrate).not.toHaveBeenCalled();
  });
});

describe('mobile dev-server port', () => {
  it('is a distinct in-container port from the web preview port', () => {
    // The whole lane rests on the two servers not fighting over :3000.
    expect(MOBILE_DEV_SERVER_PORT).toBe(3001);
    expect(MOBILE_DEV_SERVER_PORT).not.toBe(3000);
  });
});
