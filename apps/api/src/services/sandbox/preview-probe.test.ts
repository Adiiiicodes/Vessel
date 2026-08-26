// P1/P2 — the host-side preview liveness probe and the "register as soon as the
// dev server is healthy" behaviour. These drive the public subdomain live the
// INSTANT `next dev` serves, without waiting for the whole Phase-2 + verify/heal
// pipeline. Both key off one shared probe so their "is it serving?" test can't
// drift; these tests pin the probe's status->bool mapping and the early-register
// behaviour (registers on first healthy probe, WITH previewUrl so the frontend's
// PreviewPane can actually render the iframe; never after the caller aborts, so
// finalize stays authoritative).
import { describe, it, expect, vi, afterEach, type MockInstance } from 'vitest';

import { SandboxPipelineService } from './pipeline.service.js';

// The methods under test are private; expose their real signatures via a typed
// view (NOT `any`, so the strict lint's no-unsafe rules still apply).
type PreviewProbeView = {
  probePreviewPortHealthy(port: number, healthPath?: string | null): Promise<boolean>;
  earlyRegisterPreviewWhenHealthy(spec: {
    containerId: string;
    projectId: string;
    previewPort: number;
    signal: AbortSignal;
    onEvent?: (eventName: string, data: string) => void;
  }): void;
};

function makePipeline(): {
  svc: SandboxPipelineService;
  setState: MockInstance;
} {
  const setState = vi.fn().mockResolvedValue(undefined);
  const container = { getDockerRef: () => ({}), setState } as never;
  const config = { neon: { apiKey: 'k', projectId: 'p' }, docker: {}, preview: {} } as never;
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as never;
  const svc = new SandboxPipelineService({} as never, container, {} as never, config, log);
  return { svc, setState };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('probePreviewPortHealthy (P1/P2 shared liveness probe)', () => {
  it('is true when GET / answers < 500', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
    const { svc } = makePipeline();
    expect(await (svc as unknown as PreviewProbeView).probePreviewPortHealthy(8100)).toBe(true);
  });

  it('is false on a 5xx (dev server up but crashing — e.g. a missing-value import)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 502 }));
    const { svc } = makePipeline();
    expect(await (svc as unknown as PreviewProbeView).probePreviewPortHealthy(8100)).toBe(false);
  });

  it('is false on a connection error (nothing listening yet)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const { svc } = makePipeline();
    expect(await (svc as unknown as PreviewProbeView).probePreviewPortHealthy(8100)).toBe(false);
  });
});

describe('earlyRegisterPreviewWhenHealthy (P1 register-on-dev-health)', () => {
  it('registers the preview as running on the first healthy probe', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
    const { svc, setState } = makePipeline();
    const ac = new AbortController();
    (svc as unknown as PreviewProbeView).earlyRegisterPreviewWhenHealthy({
      containerId: 'cid',
      projectId: 'p1',
      previewPort: 8100,
      signal: ac.signal,
    });
    await vi.waitFor(() =>
      expect(setState).toHaveBeenCalledWith('p1', {
        status: 'running',
        containerId: 'cid',
        port: 8100,
        previewUrl: 'http://localhost:8100/',
      }),
    );
  });

  it('emits sandbox_ready with the preview URL envelope the frontend parses', async () => {
    // Fix 3: the Postgres container row stays 'provisioning' until finalize, so
    // the detail API never reports the URL mid-run. This SSE event is the only
    // early signal — its name (sandbox_ready) and `{data:{preview_url}}` shape
    // must match streamEventUtils' sandbox_ready case or the iframe never mounts
    // until the run ends.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
    const { svc } = makePipeline();
    const onEvent = vi.fn();
    const ac = new AbortController();
    (svc as unknown as PreviewProbeView).earlyRegisterPreviewWhenHealthy({
      containerId: 'cid',
      projectId: 'p1',
      previewPort: 8100,
      signal: ac.signal,
      onEvent,
    });
    await vi.waitFor(() =>
      expect(onEvent).toHaveBeenCalledWith(
        'sandbox_ready',
        JSON.stringify({
          data: { preview_url: 'http://localhost:8100/', preview_port: 8100 },
        }),
      ),
    );
  });

  it('does NOT register when the signal is already aborted (finalize is authoritative)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
    const { svc, setState } = makePipeline();
    const ac = new AbortController();
    ac.abort();
    (svc as unknown as PreviewProbeView).earlyRegisterPreviewWhenHealthy({
      containerId: 'cid',
      projectId: 'p1',
      previewPort: 8100,
      signal: ac.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(setState).not.toHaveBeenCalled();
  });
});
