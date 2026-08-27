/**
 * THE PREVIEW URL A GENERATION HANDS THE USER MUST POINT AT THE WORKSPACE.
 *
 * The preview proxy synthesizes its target from the Redis `ContainerState`
 * whenever nothing has registered one explicitly, and the address it dials is
 * `containerIp` — absent, it falls back to `127.0.0.1`, which INSIDE the API
 * container is the API's own port 3000. So a missing field does not fail loudly:
 * the proxy dials core-services, core-services has no `GET /`, and the user is
 * shown `{"message":"Route GET:/ not found"}` over a dev server that was healthy
 * the whole time.
 *
 * That is what every generated preview URL did until T106, measured on the first
 * real generation this project ever ran:
 *
 *   GET https://<projectId>.live.vessel.localhost/                  -> 401  (the token gate, correct)
 *   GET https://<projectId>.live.vessel.localhost/?preview_token=…  -> 404  {"message":"Route GET:/?preview_token=… not found"}
 *   redis GET container:<projectId>  -> {"status":"running","port":3000, … }   ← no containerIp
 *   redis GET container:<devWorkspace> -> { …, "containerIp":"172.31.0.8", … } ← the dev route wrote it
 *
 * `provisionDevWorkspace` wrote the field and `bootPreviewBestEffort` did not,
 * which is why the T045/T046 dev-route previews were green and no generation's
 * ever was. These tests pin the fix at the one function all three registration
 * paths go through.
 */
import { describe, it, expect, vi, type MockInstance } from 'vitest';

import { SandboxPipelineService } from './pipeline.service.js';

const PROJECT = 'proj-1';
const CONTAINER = 'cid-1';
const PREVIEW_PORT = 3000;
const BRIDGE_IP = '172.31.0.9';

/** Private members exercised here, typed (not `any`) so strict lint rules hold. */
type BootView = {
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
  probePreviewPortHealthy(host: string, port: number, healthPath?: string | null): Promise<boolean>;
  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string>;
};

function makePipeline(endpointHost: string | null): {
  svc: SandboxPipelineService;
  view: BootView;
  setState: MockInstance;
  probedHosts: string[];
} {
  const setState = vi.fn().mockResolvedValue(undefined) as unknown as MockInstance;
  const container = {
    getDockerRef: () => ({}),
    setState,
    getContainerEndpoints: vi
      .fn()
      .mockResolvedValue(endpointHost === null ? null : { host: endpointHost, ports: { agent: 4096 } }),
    recordRunningProjectContainer: vi.fn().mockResolvedValue(undefined),
  } as never;
  const config = {
    neon: {},
    docker: {},
    preview: { hostSuffix: '.live.vessel.localhost', publicScheme: 'https' },
    adminPanel: { enabled: false },
  } as never;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  const svc = new SandboxPipelineService(
    {} as never,
    container,
    {} as never,
    config,
    log,
    undefined,
    undefined,
    { getEngine: vi.fn(), updateOnTermination: vi.fn().mockResolvedValue(undefined) } as never,
  );

  const view = svc as unknown as BootView;
  const probedHosts: string[] = [];
  // Take the double-start guard's fast path: the port already answers, and the
  // workspace is neither a DB app nor an Expo app. That is one setState and an
  // immediate return — the smallest slice of this function that still exercises
  // the real registration.
  vi.spyOn(view, 'probePreviewPortHealthy').mockImplementation(async (host: string) => {
    probedHosts.push(host);
    return true;
  });
  vi.spyOn(view, 'makeExec').mockReturnValue(async () => 'PROBE_OK\n');

  return { svc, view, setState, probedHosts };
}

describe('bootPreviewBestEffort registers the address the proxy actually dials', () => {
  it('writes the container bridge IP into ContainerState', async () => {
    const { view, setState } = makePipeline(BRIDGE_IP);

    await view.bootPreviewBestEffort(CONTAINER, PREVIEW_PORT, PROJECT, '/app');

    expect(setState).toHaveBeenCalledTimes(1);
    expect(setState).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        status: 'running',
        containerId: CONTAINER,
        port: PREVIEW_PORT,
        containerIp: BRIDGE_IP,
      }),
    );
  });

  it('never registers a state whose containerIp is missing', async () => {
    const { view, setState } = makePipeline(BRIDGE_IP);

    await view.bootPreviewBestEffort(CONTAINER, PREVIEW_PORT, PROJECT, '/app');

    const written = setState.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(Object.keys(written)).toContain('containerIp');
    expect(written['containerIp']).toBeTruthy();
  });

  it('registers the mobile lane against the same host', async () => {
    const { view, setState } = makePipeline(BRIDGE_IP);

    await view.bootPreviewBestEffort(CONTAINER, PREVIEW_PORT, PROJECT, '/app', false, undefined, false, 'mobile');

    expect(setState).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({ containerIp: BRIDGE_IP, mobilePort: PREVIEW_PORT }),
    );
  });

  /**
   * `reachableHost` degrades to 127.0.0.1 when the daemon cannot say — the Docker
   * Desktop escape hatch, where that IS the right answer. Writing it explicitly
   * is not the bug; the bug was writing NOTHING and letting the proxy guess.
   */
  it('falls back to loopback rather than to an absent field', async () => {
    const { view, setState } = makePipeline(null);

    await view.bootPreviewBestEffort(CONTAINER, PREVIEW_PORT, PROJECT, '/app');

    expect(setState).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({ containerIp: '127.0.0.1' }),
    );
  });

  /** The health probe and the registration must agree on one address. */
  it('probes the same host it registers', async () => {
    const { view, setState, probedHosts } = makePipeline(BRIDGE_IP);

    await view.bootPreviewBestEffort(CONTAINER, PREVIEW_PORT, PROJECT, '/app');

    expect(probedHosts).toEqual([BRIDGE_IP]);
    const written = setState.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(written['containerIp']).toBe(probedHosts[0]);
  });
});
