// Unit tests for ContainerLauncher (B2).
//
// The launcher is mostly a config-driven options builder + a thin orchestration
// around dockerode. We:
//   1. Snapshot `buildCreateOptions` — regression guard on every security flag
//      from the decisions doc (gVisor runtime, cap-drop, no-new-privs,
//      seccomp + apparmor, network, port bindings, mounts, env vars).
//   2. Verify launch() resolves bridgeIp via container.inspect().
//   3. Verify launch() rolls back (force-removes) the container if start fails.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Dockerode from 'dockerode';
import { ContainerLauncher } from '../../../src/services/sandbox/container-launcher.js';
import type { AppConfig } from '../../../src/config/app.config.js';

// launch() reads the seccomp profile from disk (seccompProfilePath). That host
// file (/etc/microdolphin/seccomp.json) is only present on B8-provisioned Linux
// hosts, so we stub fs/promises.readFile to keep these tests host-independent
// (they otherwise ENOENT on a dev box / Windows). buildCreateOptions tests pass
// the JSON inline and never hit this.
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn().mockResolvedValue('{"defaultAction":"SCMP_ACT_ALLOW"}'),
}));

function makeConfig(overrides?: Partial<AppConfig['docker']>): AppConfig {
  return {
    redis: { url: 'redis://localhost:6379' },
    ic: {
      url: 'http://localhost:8080',
      internalAuthSecret: 'ic-sekret',
      routingEnabled: false,
      postgresDsn: 'postgresql://ic:ic@localhost:5434/ic',
    },
    anton: {
      url: 'http://localhost:8000',
      internalSecret: 'anton-sekret',
    },
    dax: {
      url: 'http://localhost:8001',
      internalSecret: 'dax-sekret',
    },
    openrouter: {
      apiKey: 'sk-or-test',
      model: 'm',
      classifierModel: 'm',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      timeoutMs: 20000,
    },
    astra: {
      model: 'deepseek/deepseek-chat',
      smallModel: 'deepseek/deepseek-chat',
      plannerModel: '',
      opencodePort: 8000,
      maxSpendUsd: 0.75,
      noProgressMs: 180000,
      maxWallclockMs: 1800000,
      safetyClassifierModel: 'deepseek/deepseek-chat',
      opencodeDb: '/app/.opencode/opencode.db',
    },
    minio: {
      endpoint: 'http://localhost:9000',
      accessKey: 'minioadmin',
      secretKey: 'minioadmin',
      bucket: 'generated-projects',
    },
    docker: {
      socketPath: '/var/run/docker.sock',
      memoryLimit: 536870912,
      cpuQuota: 50000,
      containerTtlMinutes: 30,
      previewPortMin: 8100,
      previewPortMax: 8200,
      previewHost: 'localhost',
      previewBaseUrl: '',
      maxConcurrency: 5,
      buildTimeoutSeconds: 300,
      cleanupIntervalSeconds: 60,
      previewTokenSecret: '',
      sandboxNetworkName: 'microdolphin_sandbox',
      egressProxy: 'http://squid:3128',
      egressProxyEnforced: true,
      gvisorRuntimeName: 'runsc',
      seccompProfilePath: '/etc/microdolphin/seccomp.json',
      apparmorProfileName: 'microdolphin',
      coreServicesUrl: 'http://host.docker.internal:3000',
      hostAntonPath: '/opt/microdolphin/anton',
      hostDaxPath: '/opt/microdolphin/dax',
      internalSharedSecret: 'sekret',
      internalMtlsEnabled: false,
      internalMtlsCaPath: '/etc/microdolphin/ca.crt',
      internalMtlsClientCertPath: '/etc/microdolphin/core-services.crt',
      internalMtlsClientKeyPath: '/etc/microdolphin/core-services.key',
      backendPortMin: 9100,
      backendPortMax: 9999,
      warmPoolTargetSize: 5,
      warmPoolRefillPolicy: 'on_demand',
      maxConcurrentRefills: 10,
      poolSafetyCheckIntervalS: 30,
      coldStartFallback: true,
      coldStartMaxWaitMs: 15000,
      inactivityStopMinutes: 15,
      warmPoolImage: 'microdolphin/sandbox-base:latest',
      sandboxCapAdd: [],
      bindMountSource: '',
      ...overrides,
    },
  } as AppConfig;
}

function makeMockDocker() {
  const inspect = vi.fn().mockResolvedValue({
    NetworkSettings: {
      Networks: {
        microdolphin_sandbox: { IPAddress: '172.20.0.5' },
      },
    },
  });
  const start = vi.fn().mockResolvedValue(undefined);
  const remove = vi.fn().mockResolvedValue(undefined);
  const containerRef = { id: 'docker-id-1', start, inspect, remove };
  const createContainer = vi.fn().mockResolvedValue(containerRef);
  const getContainer = vi.fn().mockReturnValue({ remove });
  return {
    docker: { createContainer, getContainer } as unknown as Dockerode,
    containerRef,
    createContainer,
    start,
    inspect,
    remove,
    getContainer,
  };
}

const SPEC = {
  containerId: 'deadbeef-aaaa-bbbb-cccc-ddddeeffaabb',
  imageId: 'microdolphin/sandbox-base:latest',
  previewPort: 8100,
  backendPort: 9100,
  projectId: 'proj-1',
};

describe('ContainerLauncher.buildCreateOptions', () => {
  it('applies every security-decision flag', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const opts = launcher.buildCreateOptions(SPEC, '/etc/microdolphin/seccomp.json');

    expect(opts.HostConfig?.Runtime).toBe('runsc');
    expect(opts.HostConfig?.CapDrop).toEqual(['ALL']);
    // PID-1 runs as root with CAP_SETUID/SETGID so the entrypoint supervisor can
    // setpriv into each engine's uid to start Anton/Dax/IC as always-on services.
    expect(opts.User).toBe('root');
    expect(opts.HostConfig?.CapAdd).toEqual(['SETUID', 'SETGID']);
    expect(opts.HostConfig?.SecurityOpt).toContain('no-new-privileges');
    expect(opts.HostConfig?.SecurityOpt).toContain('seccomp=/etc/microdolphin/seccomp.json');
    expect(opts.HostConfig?.SecurityOpt).toContain('apparmor=microdolphin');
    expect(opts.HostConfig?.NetworkMode).toBe('microdolphin_sandbox');
    expect(opts.HostConfig?.PortBindings?.['3000/tcp']?.[0]?.HostPort).toBe('8100');
    expect(opts.HostConfig?.PortBindings?.['5000/tcp']?.[0]?.HostPort).toBe('9100');
    // Engine source is BAKED into the image; no read-only binds by default. The
    // dev-only BIND_MOUNT_SOURCE overlay (tested separately) is the only path
    // that adds Binds, so without it Binds is omitted entirely.
    expect(opts.HostConfig?.Binds).toBeUndefined();
    expect(opts.HostConfig?.Tmpfs?.['/tmp']).toMatch(/^rw,/);
  });

  it('omits Runtime/seccomp/apparmor when their env vars are empty (dev opt-out)', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(
      docker,
      makeConfig({ gvisorRuntimeName: '', seccompProfilePath: '', apparmorProfileName: '' }),
    );
    const opts = launcher.buildCreateOptions(SPEC);
    expect(opts.HostConfig?.Runtime).toBeUndefined();
    expect(opts.HostConfig?.SecurityOpt).toEqual(['no-new-privileges']);
  });

  it('injects EGRESS_PROXY + HTTP_PROXY env when enforced', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const opts = launcher.buildCreateOptions(SPEC);
    expect(opts.Env).toContain('EGRESS_PROXY=http://squid:3128');
    expect(opts.Env).toContain('HTTP_PROXY=http://squid:3128');
    expect(opts.Env).toContain('HTTPS_PROXY=http://squid:3128');
    expect(opts.Env?.some((e) => e.startsWith('NO_PROXY='))).toBe(true);
  });

  it('omits proxy env vars when egress not enforced', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(
      docker,
      makeConfig({ egressProxyEnforced: false }),
    );
    const opts = launcher.buildCreateOptions(SPEC);
    expect(opts.Env?.some((e) => e.startsWith('EGRESS_PROXY='))).toBe(false);
    expect(opts.Env?.some((e) => e.startsWith('HTTP_PROXY='))).toBe(false);
  });

  it('injects baked-IC env (POSTGRES_DSN, IC_INTERNAL_AUTH_SECRET, IC_PORT, OPENROUTER_API_KEY)', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const opts = launcher.buildCreateOptions(SPEC);
    // Loopback host in the DSN is rewritten so it resolves from the sandbox net.
    expect(opts.Env).toContain('POSTGRES_DSN=postgresql://ic:ic@host.docker.internal:5434/ic');
    expect(opts.Env).toContain('IC_INTERNAL_AUTH_SECRET=ic-sekret');
    expect(opts.Env).toContain('IC_PORT=8080');
    expect(opts.Env).toContain('OPENROUTER_API_KEY=sk-or-test');
    // Dax's in-container /internal/v1/generate validates X-Internal-Secret.
    expect(opts.Env).toContain('DAX_INTERNAL_SECRET=dax-sekret');
    // Anton's in-container /api/v1/plan/stream validates X-Internal-Secret against
    // ANTON_INTERNAL_SECRET — must be injected or every generation 401s.
    expect(opts.Env).toContain('ANTON_INTERNAL_SECRET=anton-sekret');
  });

  it('injects MinIO env with loopback endpoint rewritten to host.docker.internal', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const opts = launcher.buildCreateOptions(SPEC);
    // Loopback endpoint is rewritten so Anton's publish pipeline reaches the
    // host-published MinIO from inside the sandbox network (not the container).
    expect(opts.Env).toContain('MINIO_ENDPOINT=http://host.docker.internal:9000');
    expect(opts.Env).toContain('MINIO_ACCESS_KEY=minioadmin');
    expect(opts.Env).toContain('MINIO_SECRET_KEY=minioadmin');
    expect(opts.Env).toContain('MINIO_BUCKET=generated-projects');
  });

  it('omits OPENROUTER_API_KEY when unconfigured', () => {
    const { docker } = makeMockDocker();
    const cfg = makeConfig();
    (cfg as { openrouter: { apiKey: string } }).openrouter.apiKey = '';
    const launcher = new ContainerLauncher(docker, cfg);
    const opts = launcher.buildCreateOptions(SPEC);
    expect(opts.Env?.some((e) => e.startsWith('OPENROUTER_API_KEY='))).toBe(false);
  });

  it('labels include runner + container_id (and project_id when present)', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const opts = launcher.buildCreateOptions(SPEC);
    expect(opts.Labels?.['microdolphin.runner']).toBe('true');
    expect(opts.Labels?.['microdolphin.container_id']).toBe(SPEC.containerId);
    expect(opts.Labels?.['microdolphin.project_id']).toBe('proj-1');
  });

  it('warm-pool builds (no projectId) omit the project_id label', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const opts = launcher.buildCreateOptions({ ...SPEC, projectId: undefined });
    expect(opts.Labels?.['microdolphin.project_id']).toBeUndefined();
  });
});

describe('ContainerLauncher.launch', () => {
  let mocks: ReturnType<typeof makeMockDocker>;
  let launcher: ContainerLauncher;

  beforeEach(() => {
    mocks = makeMockDocker();
    launcher = new ContainerLauncher(mocks.docker, makeConfig());
  });

  it('creates, starts, and returns bridge IP', async () => {
    const res = await launcher.launch(SPEC);
    expect(res.containerId).toBe('docker-id-1');
    expect(res.bridgeIp).toBe('172.20.0.5');
    expect(mocks.createContainer).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledOnce();
  });

  it('falls back to first available network when sandbox network missing', async () => {
    mocks.inspect.mockResolvedValueOnce({
      NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.5' } } },
    });
    const res = await launcher.launch(SPEC);
    expect(res.bridgeIp).toBe('172.17.0.5');
  });

  it('force-removes the container if start fails', async () => {
    mocks.start.mockRejectedValueOnce(new Error('start boom'));
    await expect(launcher.launch(SPEC)).rejects.toThrow('start boom');
    expect(mocks.getContainer).toHaveBeenCalledWith('docker-id-1');
    expect(mocks.remove).toHaveBeenCalledWith({ force: true });
  });

  it('throws CONTAINER_NO_BRIDGE_IP if inspect returns empty networks', async () => {
    // resolveBridgeIp polls inspect() in a loop, so the empty-network response
    // must persist (mockResolvedValue, not …Once) for the timeout path to fire.
    mocks.inspect.mockResolvedValue({
      State: { Running: true },
      NetworkSettings: { Networks: {} },
    });
    await expect(launcher.launch(SPEC)).rejects.toThrow(/bridge IP is empty|CONTAINER_NO_BRIDGE_IP/);
    expect(mocks.remove).toHaveBeenCalledWith({ force: true });
  });
});
