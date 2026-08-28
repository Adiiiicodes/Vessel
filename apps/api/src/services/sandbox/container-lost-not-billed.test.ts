// A generation whose sandbox died mid-run must not report success, and must not
// bill.
//
// THE PRODUCTION FAILURE THIS PINS (generation 70db5940, 2026-08-03). The warm
// container was recycled while the run was still going. Every clean-build stage's
// `docker exec` then threw, so `findings` stayed empty and `clean` was computed
// as `true`; the route probes all failed, which set `routeUnreachable`; and the
// pipeline read the ENGINE exit codes — 0, because the build turn had finished
// long before — and logged:
//
//   clean_build_gate      attempt:0 clean:true skipped:true stages:["route"]
//                         findings:0 routeUnreachable:true
//   generation_terminal   reason:"completed" total_usd:0.646506
//   warm_generation_complete ok:true previewUrl:null
//
// A run that verified nothing, produced no app and no preview, reported itself
// finished. At the time `ok:true` ALSO meant `dehydrateWorkspace` would have
// written that dead workspace over the project volume; that consequence is gone
// (T106b removed the call — finalize no longer dehydrates at all, because /app
// IS the volume), but the billing one is not. It is only luck — no preview URL
// was ever registered, so the route fell to 'completed_no_preview' — that the
// user was not charged for it. Had the preview registered before the container
// died, the same run would have billed.
//
// Two things are asserted here: the gate NOTICES (and only on proof, never on a
// docker hiccup), and the pipeline ACTS on it.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { SandboxPipelineService, warmRunOutcome } from './pipeline.service.js';

const OK = '__ASTRA_OK__';
const CONTAINER = 'cid';

type Liveness = 'alive' | 'gone' | 'unknown';

type GateView = {
  enforceCleanBuild(spec: Record<string, unknown>): Promise<{ containerLost: boolean } | null>;
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
  restorePreviewAfterModelBuild(spec: Record<string, unknown>): Promise<unknown>;
  discoverProbeRoutes(exec: unknown, workDir: string): Promise<string[]>;
};

interface Harness {
  view: GateView;
  livenessCalls: string[];
  /**
   * How many REVIVALS the gate attempted, read off its own log line rather than
   * off `restorePreviewAfterModelBuild` calls — the gate also boots the dev
   * server once BEFORE the first attempt (the platform owns the dev server), and
   * counting that as a revival makes this test assert the opposite of what it
   * means to.
   */
  revivalWarnings: () => number;
  log: { error: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> };
}

/**
 * @param liveness what docker says about the container
 * @param execThrows true ⇒ the container is gone, so every `docker exec` fails
 *                   (exactly what 70db5940 saw)
 */
function makeHarness(liveness: Liveness, opts: { execThrows?: boolean } = {}): Harness {
  const livenessCalls: string[] = [];
  const container = {
    getDockerRef: () => ({}),
    containerLiveness: async (id: string): Promise<Liveness> => {
      livenessCalls.push(id);
      return liveness;
    },
  } as never;
  const config = {
    neon: { apiKey: 'k', projectId: 'p' },
    docker: {},
    preview: {},
    agent: { cleanBuildGate: true, cleanBuildMaxRepairs: 1 },
  } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const svc = new SandboxPipelineService({} as never, container, {} as never, config, log as never);
  const view = svc as unknown as GateView;

  vi.spyOn(view, 'makeExec').mockImplementation(() => async (cmd: string) => {
    if (cmd.includes('stat -c')) return 'astra\n1100\nroot\n0';
    // A dead container fails every exec — including the ownership probe's
    // siblings — which is why the gate ends up with zero findings.
    if (opts.execThrows) throw new Error('(HTTP code 404) no such container');
    return OK;
  });
  vi.spyOn(view, 'restorePreviewAfterModelBuild').mockResolvedValue(undefined);
  vi.spyOn(view, 'discoverProbeRoutes').mockResolvedValue(['/']);

  const revivalWarnings = (): number =>
    (log.warn.mock.calls as unknown[][]).filter(
      (c) => c[1] === 'clean_build_gate_route_unreachable_reviving',
    ).length;

  return { view, livenessCalls, revivalWarnings, log };
}

/** Run the gate against a probe that never connects (the unreachable case). */
async function runGateWithDeadProbe(h: Harness): Promise<{ containerLost: boolean } | null> {
  return h.view.enforceCleanBuild({
    containerId: CONTAINER,
    bridgeIp: null,
    port: 8000,
    projectId: 'p1',
    generationId: 'g1',
    userId: 'u1',
    platform: 'web',
    engine: 'web',
    workDir: '/app',
    previewPort: 3000,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Every route probe fails to connect — the gate's `routeUnreachable` state. */
function stubDeadPreview(): void {
  vi.stubGlobal('fetch', () => Promise.reject(new Error('ECONNREFUSED')));
}

/** The preview answers normally — a healthy build. */
function stubHealthyPreview(): void {
  vi.stubGlobal('fetch', () =>
    Promise.resolve({ status: 200, text: async () => '<html>hello</html>' }),
  );
}

describe('clean-build gate: container loss vs an unreachable route', () => {
  it('flags containerLost when docker says the container is gone', async () => {
    stubDeadPreview();
    const h = makeHarness('gone', { execThrows: true });
    const res = await runGateWithDeadProbe(h);

    expect(res?.containerLost).toBe(true);
    expect(h.livenessCalls).toContain(CONTAINER);
    // Restarting a dev server inside a container that does not exist is pure
    // waste, so the revival loop must bail on the first check rather than
    // burning both attempts (70db5940 logged two).
    expect(h.revivalWarnings()).toBe(0);
    const logged = h.log.error.mock.calls.map((c) => c[1] as string);
    expect(logged).toContain('clean_build_gate_container_lost');
  });

  it('leaves a flaky probe on a LIVE container exactly as it was', async () => {
    // The softer case the hard-fail must never capture: the container is fine,
    // the dev server is not answering, and the revival loop is the right
    // response. This is the regression risk of the whole change.
    stubDeadPreview();
    const h = makeHarness('alive');
    const res = await runGateWithDeadProbe(h);

    expect(res?.containerLost).toBe(false);
    expect(h.revivalWarnings()).toBeGreaterThan(0); // it still tries to revive
    const logged = h.log.error.mock.calls.map((c) => c[1] as string);
    expect(logged).not.toContain('clean_build_gate_container_lost');
  });

  it('does NOT fail the run when docker itself is unreachable', async () => {
    // `unknown` is our blindness, not the container's death. Failing a
    // generation — and telling the user their build died — because the docker
    // socket blinked would be a worse bug than the one being fixed.
    stubDeadPreview();
    const h = makeHarness('unknown');
    const res = await runGateWithDeadProbe(h);

    expect(res?.containerLost).toBe(false);
    expect(h.revivalWarnings()).toBeGreaterThan(0);
  });

  it('never asks docker anything when the route is reachable', async () => {
    // The happy path must pay nothing for this check.
    stubHealthyPreview();
    const h = makeHarness('gone');
    const res = await runGateWithDeadProbe(h);

    expect(res?.containerLost).toBe(false);
    expect(h.livenessCalls).toEqual([]);
  });
});

describe('warmRunOutcome', () => {
  it('THE REGRESSION: engines exited 0 but the container is gone ⇒ not a success', async () => {
    // 70db5940 exactly: the build turn finished cleanly, then the sandbox was
    // recycled. Reporting `completed` describes the turns, not the generation.
    expect(warmRunOutcome({ engineExitOk: true, containerLost: true })).toEqual({
      ok: false,
      reason: 'container_lost',
    });
  });

  it('ok:false is what keeps a container-lost run out of billing', async () => {
    // The route maps `!result.ok` → 'failed_pipeline', and onStreamEnd's
    // `shouldDeduct` excludes that reason (pinned in onStreamEnd.test.ts:
    // "on failed_pipeline: does NOT deduct, marks failed"). So `ok` is the whole
    // billing decision, and this is the assertion that reaches it.
    expect(warmRunOutcome({ engineExitOk: true, containerLost: true }).ok).toBe(false);
  });

  it('container loss outranks the engine verdict in both directions', () => {
    expect(warmRunOutcome({ engineExitOk: false, containerLost: true }).reason).toBe(
      'container_lost',
    );
  });

  it('leaves every other combination exactly as it was', () => {
    expect(warmRunOutcome({ engineExitOk: true, containerLost: false })).toEqual({
      ok: true,
      reason: 'completed',
    });
    expect(warmRunOutcome({ engineExitOk: false, containerLost: false })).toEqual({
      ok: false,
      reason: 'failed',
    });
  });
});
