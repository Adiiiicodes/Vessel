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
import { readFile } from 'node:fs/promises';
import { EXEC_SCRUBBED_ENV_NAMES } from '../../../src/services/sandbox/exec-env.js';
import type { IsolationProbeDeps } from '../../../src/services/sandbox/sandbox-isolation.js';

// launch() reads the seccomp profile from disk (seccompProfilePath). That host
// file (/etc/microdolphin/seccomp.json) is only present on B8-provisioned Linux
// hosts, so we stub fs/promises.readFile to keep these tests host-independent
// (they otherwise ENOENT on a dev box / Windows). buildCreateOptions tests pass
// the JSON inline and never hit this.
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn().mockResolvedValue('{"defaultAction":"SCMP_ACT_ALLOW"}'),
  // The default host probe checks the seccomp profile path with access().
  access: vi.fn().mockResolvedValue(undefined),
}));

function makeConfig(overrides?: Partial<AppConfig['docker']>): AppConfig {
  return {
    redis: { url: 'redis://localhost:6379' },
    internal: {
      sharedSecret: 'internal-sekret',
      mtlsEnabled: false,
      mtlsCaPath: '',
      mtlsClientCertPath: '',
      mtlsClientKeyPath: '',
    },
    mobile: { expoTunnelEnabled: false, expoToken: '', ngrokAuthtoken: '' },
    openrouter: {
      apiKey: 'sk-or-test',
      model: 'm',
      classifierModel: 'm',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      timeoutMs: 20000,
    },
    agent: {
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
      sandboxNetworkName: 'vessel_sandbox',
      egressProxy: 'http://squid:3128',
      egressProxyEnforced: true,
      gvisorRuntimeName: 'runsc',
      seccompProfilePath: '/etc/microdolphin/seccomp.json',
      apparmorProfileName: 'microdolphin',
      coreServicesUrl: 'http://host.docker.internal:3000',
      sharedSecret: 'sekret',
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
        vessel_sandbox: { IPAddress: '172.20.0.5' },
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
    // T042: CHOWN and FOWNER let the agent manage the tree it owns. Without them a
    // workspace can reach a state nothing inside it can repair — which is what the
    // old double-sweep and uid-probing workarounds were compensating for.
    // CapDrop:ALL is still the base; these four are the entire grant.
    expect(opts.HostConfig?.CapAdd).toEqual(['SETUID', 'SETGID', 'CHOWN', 'FOWNER']);
    expect(opts.HostConfig?.CapDrop).toEqual(['ALL']);
    expect(opts.HostConfig?.SecurityOpt).toContain('no-new-privileges');
    expect(opts.HostConfig?.SecurityOpt).toContain('seccomp=/etc/microdolphin/seccomp.json');
    expect(opts.HostConfig?.SecurityOpt).toContain('apparmor=microdolphin');
    expect(opts.HostConfig?.NetworkMode).toBe('vessel_sandbox');
    // ADR-0001: sandboxes publish NOTHING to the host. This used to assert a
    // binding of :3000 to host port 8100 — the model that capped the platform at
    // ~100 concurrent workspaces, one host port each.
    expect(opts.HostConfig?.PortBindings).toBeUndefined();
    // The ports are still ADVERTISED, so `docker inspect` reports what the
    // container serves; only the host bindings are gone.
    expect(opts.ExposedPorts).toMatchObject({ '3000/tcp': {}, '5000/tcp': {}, '8000/tcp': {} });
    // Lane source is BAKED into the image; no read-only binds by default. The
    // dev-only BIND_MOUNT_SOURCE overlay (tested separately) is the only path
    // that adds Binds, so without it Binds is omitted entirely.
    expect(opts.HostConfig?.Binds).toBeUndefined();
    expect(opts.HostConfig?.Tmpfs?.['/tmp']).toMatch(/^rw,/);
  });

  // ── ADR-0002: the workspace volume is bound at container creation ─────────
  //
  // The property this buys: a workspace's files are on a volume for EVERY second
  // the container exists, so a crash mid-generation costs nothing. The old
  // design copied them in after start and out at the end, making the whole run a
  // window in which the only copy was a container's writable layer.
  it('binds the workspace volume at /app when the container belongs to a workspace', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());

    const opts = launcher.buildCreateOptions({ ...SPEC, workspaceVolume: 'vsl-ws-abc' });

    expect(opts.HostConfig?.Binds).toEqual(['vsl-ws-abc:/app']);
  });

  it('binds nothing for a warm-pool build', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());

    // A warm container is built before anyone knows which workspace will claim
    // it, so it cannot already have the right volume — which is exactly why the
    // claim RECREATES it. A volume cannot be attached to a running container.
    const opts = launcher.buildCreateOptions(SPEC);

    expect(opts.HostConfig?.Binds).toBeUndefined();
  });

  it('publishes to loopback only under the Docker Desktop escape hatch', () => {
    const { docker } = makeMockDocker();
    // The ONE reason this hatch exists: Docker Desktop runs the daemon in a VM
    // that cannot route from the host to a container bridge IP.
    const launcher = new ContainerLauncher(docker, makeConfig({ publishHostPorts: true }));
    const opts = launcher.buildCreateOptions(SPEC);

    expect(opts.HostConfig?.PortBindings?.['3000/tcp']?.[0]?.HostIp).toBe('127.0.0.1');
    // Docker picks the host port, never PortAllocator: a Docker-assigned binding
    // is released with its container, so there is no allocation row to leak.
    expect(opts.HostConfig?.PortBindings?.['3000/tcp']?.[0]?.HostPort).toBeUndefined();
    // And it falls back to the default bridge, because that is the whole point.
    expect(opts.HostConfig?.NetworkMode).toBeUndefined();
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

  // ── Limits beyond memory and CPU (container-limits.ts) ────────────────────
  it('bounds pids, ulimits and swap by default', () => {
    const { docker } = makeMockDocker();
    const hc = new ContainerLauncher(docker, makeConfig()).buildCreateOptions(SPEC).HostConfig;

    expect(hc?.PidsLimit).toBe(4096);
    // Equal to Memory = no swap. Docker's default is 2x Memory, which lets a
    // container at its cap push the HOST into swap instead of being OOM-killed.
    expect(hc?.MemorySwap).toBe(hc?.Memory);
    expect(hc?.Ulimits).toEqual([
      { Name: 'core', Soft: 0, Hard: 0 },
      { Name: 'nofile', Soft: 65536, Hard: 65536 },
      { Name: 'fsize', Soft: 4096 * 1024 * 1024, Hard: 4096 * 1024 * 1024 },
    ]);
    // Opt-in only: Docker rejects the create on a storage driver that cannot enforce it.
    expect(hc?.StorageOpt).toBeUndefined();
  });

  // Tenant code shares the agent's uid and can write to the container's stdout
  // through /proc/<pid>/fd/1; dockerd stores that on the host with no cap unless
  // the container asks for rotation.
  it('caps the container log dockerd keeps on the host', () => {
    const { docker } = makeMockDocker();
    const hc = new ContainerLauncher(docker, makeConfig()).buildCreateOptions(SPEC).HostConfig;
    expect(hc?.LogConfig).toEqual({ Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } });
  });

  it('applies configured limit overrides', () => {
    const { docker } = makeMockDocker();
    const hc = new ContainerLauncher(
      docker,
      makeConfig({ pidsLimit: 256, nofileLimit: 1024, fsizeLimitMb: 0, diskQuota: '10G' }),
    ).buildCreateOptions(SPEC).HostConfig;

    expect(hc?.PidsLimit).toBe(256);
    expect(hc?.Ulimits).toEqual([
      { Name: 'core', Soft: 0, Hard: 0 },
      { Name: 'nofile', Soft: 1024, Hard: 1024 },
    ]);
    expect(hc?.StorageOpt).toEqual({ size: '10G' });
  });

  // A host `docker exec` inherits everything below, so every secret-shaped name
  // the launcher injects must be on the exec scrub list (exec-env.ts) — this is
  // the test that fails when someone adds a key here and forgets it there.
  it('injects no secret-shaped variable the exec scrub does not know', () => {
    const { docker } = makeMockDocker();
    const cfg = makeConfig();
    (cfg as { llmRoute?: string }).llmRoute = 'deepinfra';
    (cfg.agent as { exaApiKey?: string }).exaApiKey = 'exa-test';
    const names = (new ContainerLauncher(docker, cfg).buildCreateOptions(SPEC).Env ?? []).map(
      (e) => e.split('=')[0]!,
    );
    const secretShaped = names.filter((n) => /(KEY|TOKEN|SECRET|PASSWORD|DSN)$/.test(n));
    expect(secretShaped).toContain('OPENROUTER_API_KEY');
    for (const name of secretShaped) expect(EXEC_SCRUBBED_ENV_NAMES, name).toContain(name);
  });

  it('locks the agent to its workspace, and leaves a warm-pool build open', async () => {
    const { configureAgentAuth, agentPassword } = await import('../../../src/utils/agent-auth.util.js');
    configureAgentAuth('test-secret');
    try {
      const launcher = new ContainerLauncher(makeMockDocker().docker, makeConfig());
      const bound = launcher.buildCreateOptions({ ...SPEC, projectId: 'ws-a' });
      expect(bound.Env).toContain(`ASTRA_SERVER_PASSWORD=${agentPassword('ws-a')}`);
      const { projectId: _none, ...warmSpec } = { ...SPEC, projectId: 'x' };
      const warm = launcher.buildCreateOptions(warmSpec);
      expect(warm.Env?.some((e) => e.startsWith('ASTRA_SERVER_PASSWORD='))).toBe(false);
    } finally {
      configureAgentAuth('');
    }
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

  it('injects no internal secret at all — not the trio, not the one that replaced it', () => {
    // The arc worth keeping: THREE per-engine secrets (a drift between any of
    // which 401'd every generation) collapsed into ONE, and T043 removed that
    // one too. The consolidation was the right fix for the drift and the wrong
    // answer to the real question, which is why a container running the user's
    // code holds a platform credential at all.
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const opts = launcher.buildCreateOptions(SPEC);
    expect(opts.Env).toContain('OPENROUTER_API_KEY=sk-or-test');

    const injected = (opts.Env ?? []).map((e) => e.split('=')[0]);
    expect(injected).not.toContain('ANTON_INTERNAL_SECRET');
    expect(injected).not.toContain('DAX_INTERNAL_SECRET');
    expect(injected).not.toContain('IC_INTERNAL_AUTH_SECRET');
    expect(injected).not.toContain('IC_PORT');
    expect(injected).not.toContain('INTERNAL_SHARED_SECRET');
    // POSTGRES_DSN pointed the baked classifier at a shared audit database.
    // Nothing in the container reads it now, and it is a live credential.
    expect(injected).not.toContain('POSTGRES_DSN');
  });

  it('injects NO platform credential into a workspace container', () => {
    // A workspace container runs model-authored code and whatever npm packages
    // that code pulled in. Its environment is readable by all of it, so an
    // injected credential is an exfiltratable one whether or not anything in the
    // image reads it — which is how a live MinIO keypair, the internal shared
    // secret (twice, under two names) and the Expo/ngrok account tokens sat in
    // here long after Anton, their only consumer, was deleted.
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const injected = (launcher.buildCreateOptions(SPEC).Env ?? []).map(
      (e) => e.split('=')[0],
    );
    for (const name of [
      'MINIO_ENDPOINT',
      'MINIO_ACCESS_KEY',
      'MINIO_SECRET_KEY',
      'MINIO_BUCKET',
      'REDIS_URL',
      'POSTGRES_DSN',
      'INTERNAL_TOKEN',
      'INTERNAL_SHARED_SECRET',
      'CORE_SERVICES_URL',
      'EXPO_TOKEN',
      'NGROK_AUTHTOKEN',
    ]) {
      expect(injected, `${name} must not reach a workspace container`).not.toContain(name);
    }
  });

  it('still injects the identity, ports, agent key and proxy the container does need', () => {
    // The counterweight to the test above: "inject nothing" would also pass it.
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const injected = (launcher.buildCreateOptions(SPEC).Env ?? []).map(
      (e) => e.split('=')[0],
    );
    for (const name of [
      'CONTAINER_ID',
      'PROJECT_ID',
      'PREVIEW_PORT',
      'BACKEND_PORT',
      'OPENROUTER_API_KEY',
      'ASTRA_CONFIG_CONTENT',
      'ASTRA_DB',
    ]) {
      expect(injected, `${name} should still be injected`).toContain(name);
    }
  });

  // Audit 2026-12-28 item 4: with the gateway on, a workspace's environment
  // carries a token only that container can spend, and no provider key at all.
  describe('LLM gateway', () => {
    const gatewayConfig = (docker?: Partial<AppConfig['docker']>): AppConfig => {
      const cfg = makeConfig(docker);
      Object.assign(cfg.agent, { llmGatewayEnabled: true, llmGatewayUrl: 'http://api:3000' });
      return cfg;
    };
    const envOf = (cfg: AppConfig, log?: { warn: ReturnType<typeof vi.fn> }): Record<string, string> =>
      Object.fromEntries(
        (new ContainerLauncher(makeMockDocker().docker, cfg, log as never).buildCreateOptions(SPEC).Env ?? []).map((e) => {
          const at = e.indexOf('=');
          return [e.slice(0, at), e.slice(at + 1)];
        }),
      );

    it('injects the container token under the key name, and the real key nowhere', async () => {
      const { llmGatewayToken } = await import('../../../src/services/llm-gateway/token.js');
      const log = { warn: vi.fn() };
      const env = envOf(gatewayConfig(), log);
      expect(env['OPENROUTER_API_KEY']).toBe(llmGatewayToken(SPEC.containerId, 'internal-sekret'));
      expect(Object.values(env).join('\n')).not.toContain('sk-or-test');
      const sealed = JSON.parse(env['ASTRA_CONFIG_CONTENT']!) as { provider: { openrouter: { api: string; env: string[] } } };
      expect(sealed.provider.openrouter.api).toBe('http://api:3000/internal/agent-llm/openrouter');
      expect(sealed.provider.openrouter.env).toEqual(['OPENROUTER_API_KEY']);
      // through Squid the gateway would see Squid's address and refuse
      expect(env['NO_PROXY']!.split(',')).toContain('api');
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('gives each container its own token', () => {
      const launcher = new ContainerLauncher(makeMockDocker().docker, gatewayConfig());
      const keyOf = (containerId: string): string | undefined =>
        launcher.buildCreateOptions({ ...SPEC, containerId }).Env?.find((e) => e.startsWith('OPENROUTER_API_KEY='));
      expect(keyOf('ctr-one')).not.toBe(keyOf('ctr-two'));
    });

    it('puts the token under DEEPINFRA_API_KEY too on that route', () => {
      const cfg = gatewayConfig();
      (cfg as { llmRoute?: string }).llmRoute = 'deepinfra';
      const env = envOf(cfg);
      expect(env['DEEPINFRA_API_KEY']).toBe(env['OPENROUTER_API_KEY']);
      expect(env['DEEPINFRA_API_KEY']).not.toBe('sk-or-test');
    });

    it.each([
      ['the flag is off', (c: AppConfig) => Object.assign(c.agent, { llmGatewayEnabled: false })],
      ['there is no secret to mint a token from', (c: AppConfig) => Object.assign(c.internal, { sharedSecret: '' })],
      ['sandboxes publish host ports', (c: AppConfig) => Object.assign(c.docker, { publishHostPorts: true })],
    ])('injects the real key, and says so once, when %s', (_why, off) => {
      const cfg = gatewayConfig();
      off(cfg);
      const log = { warn: vi.fn() };
      const launcher = new ContainerLauncher(makeMockDocker().docker, cfg, log as never);
      const first = launcher.buildCreateOptions(SPEC);
      launcher.buildCreateOptions(SPEC);
      expect(first.Env).toContain('OPENROUTER_API_KEY=sk-or-test');
      const sealed = JSON.parse(first.Env!.find((e) => e.startsWith('ASTRA_CONFIG_CONTENT='))!.slice('ASTRA_CONFIG_CONTENT='.length)) as {
        provider: { openrouter: { api: string } };
      };
      expect(sealed.provider.openrouter.api).toBe('https://openrouter.ai/api/v1');
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(String(log.warn.mock.calls[0]![1])).toContain('llm_provider_key_in_container');
    });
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
    expect(opts.Labels?.['vessel.runner']).toBe('true');
    expect(opts.Labels?.['vessel.container_id']).toBe(SPEC.containerId);
    expect(opts.Labels?.['vessel.project_id']).toBe('proj-1');
  });

  it('warm-pool builds (no projectId) omit the project_id label', () => {
    const { docker } = makeMockDocker();
    const launcher = new ContainerLauncher(docker, makeConfig());
    const opts = launcher.buildCreateOptions({ ...SPEC, projectId: undefined });
    expect(opts.Labels?.['vessel.project_id']).toBeUndefined();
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

  // ── Isolation probe: degrade loudly, refuse only under strict ─────────────
  const bareHost: IsolationProbeDeps = {
    runtimes: async () => ['runc'],
    fileExists: async () => false,
    apparmorProfiles: async () => '',
  };

  it('launches without the layers the host lacks, and names each one loudly', async () => {
    vi.mocked(readFile).mockClear();
    const error = vi.fn();
    const log = { error, info: vi.fn(), warn: vi.fn() } as unknown as ConstructorParameters<typeof ContainerLauncher>[2];
    const l = new ContainerLauncher(mocks.docker, makeConfig(), log, bareHost);

    await l.launch(SPEC);

    const hc = mocks.createContainer.mock.calls[0]![0].HostConfig;
    expect(hc.Runtime).toBeUndefined();
    expect(hc.SecurityOpt).toEqual(['no-new-privileges']);
    // The missing profile is never read — this is the ENOENT-on-every-launch fix.
    expect(readFile).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ unavailable: ['gvisor', 'seccomp', 'apparmor'] }),
      'sandbox_isolation_layer_unavailable: gvisor, seccomp, apparmor',
    );
  });

  it('probes the host once, not per launch', async () => {
    const runtimes = vi.fn().mockResolvedValue(['runc']);
    const l = new ContainerLauncher(mocks.docker, makeConfig(), undefined, { ...bareHost, runtimes });
    await l.launch(SPEC);
    await l.launch(SPEC);
    expect(runtimes).toHaveBeenCalledOnce();
  });

  it('refuses to launch under SANDBOX_ISOLATION_STRICT when a layer is missing', async () => {
    const l = new ContainerLauncher(mocks.docker, makeConfig({ isolationStrict: true }), undefined, bareHost);
    await expect(l.launch(SPEC)).rejects.toMatchObject({ code: 'SANDBOX_ISOLATION_UNAVAILABLE' });
    expect(mocks.createContainer).not.toHaveBeenCalled();
  });

  // The compose deployment: /info refused by the socket proxy, securityfs not
  // visible from the API's container. Neither is evidence a layer is missing.
  it('keeps configured layers it cannot ask about, even under strict, and says so once', async () => {
    const runtimes = vi.fn().mockRejectedValue(new Error('403 Forbidden'));
    const blindHost: IsolationProbeDeps = { runtimes, fileExists: async () => true, apparmorProfiles: async () => null };
    const warn = vi.fn();
    const error = vi.fn();
    const log = { error, info: vi.fn(), warn } as unknown as ConstructorParameters<typeof ContainerLauncher>[2];
    const l = new ContainerLauncher(mocks.docker, makeConfig({ isolationStrict: true }), log, blindHost);

    await l.launch(SPEC);
    await l.launch(SPEC);

    const hc = mocks.createContainer.mock.calls[1]![0].HostConfig;
    expect(hc.Runtime).toBe('runsc');
    expect(hc.SecurityOpt).toContain('apparmor=microdolphin');
    expect(runtimes).toHaveBeenCalledOnce();
    // Once per process, not per launch (the other warn is the key-in-container one).
    expect(warn.mock.calls.filter((c) => String(c[1]).startsWith('sandbox_isolation_layer_unprobed'))).toEqual([
      [expect.objectContaining({ unprobed: ['gvisor', 'apparmor'] }), 'sandbox_isolation_layer_unprobed: gvisor, apparmor'],
    ]);
    expect(error).not.toHaveBeenCalled();
  });

  it('degrades when the seccomp profile vanishes between the probe and the read', async () => {
    const fullHost: IsolationProbeDeps = {
      runtimes: async () => ['runsc'],
      fileExists: async () => true,
      apparmorProfiles: async () => 'microdolphin (enforce)\n',
    };
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const l = new ContainerLauncher(mocks.docker, makeConfig(), undefined, fullHost);

    await l.launch(SPEC);

    const hc = mocks.createContainer.mock.calls[0]![0].HostConfig;
    expect(hc.Runtime).toBe('runsc');
    expect(hc.SecurityOpt).toEqual(['no-new-privileges', 'apparmor=microdolphin']);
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
