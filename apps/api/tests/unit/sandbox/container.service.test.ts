import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import type Dockerode from 'dockerode';
import type { Redis } from 'ioredis';
import type { AppConfig } from '../../../src/config/app.config.js';
import { ContainerService } from '../../../src/services/sandbox/container.service.js';
import type { ContainerState, BuildProgress } from '../../../src/services/sandbox/sandbox.types.js';

// ── Fixtures ───────────────────────────────────────────────────────────────────

function makeConfig(overrides?: Partial<AppConfig['docker']>): AppConfig {
  return {
    docker: {
      socketPath: '/var/run/docker.sock',
      memoryLimit: 536870912,
      cpuQuota: 50000,
      containerTtlMinutes: 30,
      previewPortMin: 8100,
      previewPortMax: 8102, // small range for port exhaustion tests
      previewHost: 'localhost',
      previewBaseUrl: '',
      maxConcurrency: 5,
      buildTimeoutSeconds: 300,
      cleanupIntervalSeconds: 60,
      previewTokenSecret: '',
      sandboxNetworkName: 'microdolphin_sandbox',
      egressProxy: '',
      egressProxyEnforced: false,
      gvisorRuntimeName: '',
      seccompProfilePath: '',
      apparmorProfileName: '',
      coreServicesUrl: '',
      hostAntonPath: '/opt/anton',
      hostDaxPath: '/opt/dax',
      internalSharedSecret: '',
      backendPortMin: 9100,
      backendPortMax: 9999,
      warmPoolTargetSize: 0,
      warmPoolRefillPolicy: 'on_demand',
      maxConcurrentRefills: 10,
      poolSafetyCheckIntervalS: 30,
      coldStartFallback: true,
      coldStartMaxWaitMs: 15000,
      inactivityStopMinutes: 15,
      ...overrides,
    },
  } as AppConfig;
}

function makeState(overrides?: Partial<ContainerState>): ContainerState {
  return {
    projectId: 'proj-1',
    generationId: 'gen-1',
    userId: 'user-1',
    status: 'running',
    containerId: 'container-abc',
    imageId: 'runner-proj-1:latest',
    port: 8100,
    previewUrl: 'http://localhost:8100',
    zipKey: 'user-1/proj-1/gen-1.zip',
    startedAt: Date.now() - 1000,
    ...overrides,
  };
}

// Build a Docker-style multiplexed log chunk: [streamType(1), 0,0,0, size(4), payload]
function makeDockerChunk(text: string, streamType = 1): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

// ── Mocks ──────────────────────────────────────────────────────────────────────

function makeMockRedis(): jest.Mocked<Redis> {
  return {
    get: vi.fn(),
    setex: vi.fn().mockResolvedValue('OK'),
    set: vi.fn(),
    del: vi.fn().mockResolvedValue(1),
  } as unknown as jest.Mocked<Redis>;
}

function makeMockDocker(): Dockerode {
  return {
    buildImage: vi.fn(),
    modem: { followProgress: vi.fn() },
    createContainer: vi.fn(),
    getContainer: vi.fn(),
    getImage: vi.fn(),
    listContainers: vi.fn(),
  } as unknown as Dockerode;
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('ContainerService', () => {
  let docker: ReturnType<typeof makeMockDocker>;
  let redis: ReturnType<typeof makeMockRedis>;
  let service: ContainerService;

  beforeEach(() => {
    docker = makeMockDocker();
    redis = makeMockRedis();
    service = new ContainerService(docker, redis, makeConfig());
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  // ── State management ─────────────────────────────────────────────────────────

  describe('setState / getState', () => {
    it('getState returns null when key is missing', async () => {
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const result = await service.getState('proj-1');
      expect(result).toBeNull();
    });

    it('getState parses JSON from Redis', async () => {
      const state = makeState();
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify(state));

      const result = await service.getState('proj-1');
      expect(result).toEqual(state);
    });

    it('getState returns null (not a throw) on a corrupt cached value', async () => {
      // A corrupt/legacy Redis value must degrade to "no state" so the
      // preview/proxy/readiness callers 404/serve-not-ready instead of 500-ing
      // on an unguarded JSON.parse.
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue('{not valid json');

      const result = await service.getState('proj-1');
      expect(result).toBeNull();
    });

    it('setState writes merged JSON to Redis with TTL', async () => {
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);
      (redis.setex as ReturnType<typeof vi.fn>).mockResolvedValue('OK');

      await service.setState('proj-1', {
        projectId: 'proj-1',
        generationId: 'gen-1',
        userId: 'user-1',
        status: 'queued',
      });

      expect(redis.setex).toHaveBeenCalledTimes(1);
      const [key, ttl, value] = (redis.setex as ReturnType<typeof vi.fn>).mock.calls[0] as [string, number, string];
      expect(key).toBe('container:proj-1');
      expect(ttl).toBe(30 * 60 * 2); // containerTtlMinutes * 60 * 2
      const saved = JSON.parse(value) as ContainerState;
      expect(saved.status).toBe('queued');
    });

    it('setState merges with existing state', async () => {
      const existing = makeState({ status: 'building' });
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify(existing));
      (redis.setex as ReturnType<typeof vi.fn>).mockResolvedValue('OK');

      await service.setState('proj-1', { status: 'running', port: 8101 });

      const [, , value] = (redis.setex as ReturnType<typeof vi.fn>).mock.calls[0] as [string, number, string];
      const saved = JSON.parse(value) as ContainerState;
      expect(saved.status).toBe('running');
      expect(saved.port).toBe(8101);
      expect(saved.containerId).toBe(existing.containerId); // preserved from existing
    });
  });

  // ── buildImage ───────────────────────────────────────────────────────────────

  describe('buildImage', () => {
    it('resolves to the image tag on success', async () => {
      (docker.buildImage as ReturnType<typeof vi.fn>).mockResolvedValue({});
      (docker.modem.followProgress as ReturnType<typeof vi.fn>).mockImplementation(
        (_stream: unknown, onFinish: (err: Error | null, out: unknown[]) => void) => {
          onFinish(null, []);
        },
      );

      const tag = await service.buildImage('proj-1', '/tmp/ctx', vi.fn());
      expect(tag).toBe('runner-proj-1:latest');
    });

    it('calls docker.buildImage with correct tag', async () => {
      (docker.buildImage as ReturnType<typeof vi.fn>).mockResolvedValue({});
      (docker.modem.followProgress as ReturnType<typeof vi.fn>).mockImplementation(
        (_stream: unknown, onFinish: (err: Error | null, out: unknown[]) => void) => {
          onFinish(null, []);
        },
      );

      await service.buildImage('my-project', '/tmp/ctx', vi.fn());

      expect(docker.buildImage).toHaveBeenCalledWith(
        expect.objectContaining({ context: '/tmp/ctx' }),
        expect.objectContaining({ t: 'runner-my-project:latest' }),
      );
    });

    it('calls onProgress for each build stream event', async () => {
      (docker.buildImage as ReturnType<typeof vi.fn>).mockResolvedValue({});
      (docker.modem.followProgress as ReturnType<typeof vi.fn>).mockImplementation(
        (
          _stream: unknown,
          onFinish: (err: Error | null, out: unknown[]) => void,
          onEvent: (event: { stream?: string }) => void,
        ) => {
          onEvent({ stream: 'Step 1/3 : FROM node:20\n' });
          onEvent({ stream: 'Step 2/3 : COPY . .\n' });
          onEvent({ stream: '' }); // empty — should be skipped
          onFinish(null, []);
        },
      );

      const onProgress = vi.fn();
      await service.buildImage('proj', '/ctx', onProgress);

      expect(onProgress).toHaveBeenCalledTimes(2);
      expect(onProgress).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'build', message: 'Step 1/3 : FROM node:20' }),
      );
    });

    it('rejects and emits error progress on build failure', async () => {
      (docker.buildImage as ReturnType<typeof vi.fn>).mockResolvedValue({});
      (docker.modem.followProgress as ReturnType<typeof vi.fn>).mockImplementation(
        (
          _stream: unknown,
          onFinish: (err: Error | null, out: unknown[]) => void,
        ) => {
          onFinish(new Error('Build failed: no such file'), []);
        },
      );

      const onProgress = vi.fn();
      await expect(service.buildImage('proj', '/ctx', onProgress)).rejects.toThrow('Build failed');
      expect(onProgress).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Build failed: no such file' }),
      );
    });
  });

  // ── runContainer ─────────────────────────────────────────────────────────────

  describe('runContainer', () => {
    it('returns the container ID', async () => {
      const mockContainer = {
        id: 'container-xyz',
        start: vi.fn().mockResolvedValue(undefined),
        logs: vi.fn().mockResolvedValue(Readable.from([])),
      };
      (docker.createContainer as ReturnType<typeof vi.fn>).mockResolvedValue(mockContainer);

      const id = await service.runContainer('proj-1', 'runner-proj-1:latest', 8100, vi.fn());
      expect(id).toBe('container-xyz');
    });

    it('creates container with correct image, port binding, and labels', async () => {
      const mockContainer = {
        id: 'cid',
        start: vi.fn().mockResolvedValue(undefined),
        logs: vi.fn().mockResolvedValue(Readable.from([])),
      };
      (docker.createContainer as ReturnType<typeof vi.fn>).mockResolvedValue(mockContainer);

      await service.runContainer('proj-42', 'runner-proj-42:latest', 8101, vi.fn());

      const createArgs = (docker.createContainer as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
        Image: string;
        HostConfig: {
          PortBindings: Record<string, { HostIp: string; HostPort: string }[]>;
          NetworkMode: string;
          CapDrop: string[];
          SecurityOpt: string[];
        };
        Labels: Record<string, string>;
      };
      expect(createArgs.Image).toBe('runner-proj-42:latest');
      // Step 1.1 — port must bind to 127.0.0.1 only (not 0.0.0.0)
      expect(createArgs.HostConfig.PortBindings['3000/tcp']?.[0]?.HostIp).toBe('127.0.0.1');
      expect(createArgs.HostConfig.PortBindings['3000/tcp']?.[0]?.HostPort).toBe('8101');
      // Step 1.2 — container hardening
      expect(createArgs.HostConfig.NetworkMode).toBe('runner-isolated');
      expect(createArgs.HostConfig.CapDrop).toEqual(['ALL']);
      expect(createArgs.HostConfig.SecurityOpt).toEqual(['no-new-privileges']);
      expect(createArgs.Labels['microdolphin.projectId']).toBe('proj-42');
      expect(createArgs.Labels['microdolphin.runner']).toBe('true');
    });

    it('port binding never uses 0.0.0.0 as HostIp', async () => {
      const mockContainer = {
        id: 'cid',
        start: vi.fn().mockResolvedValue(undefined),
        logs: vi.fn().mockResolvedValue(Readable.from([])),
      };
      (docker.createContainer as ReturnType<typeof vi.fn>).mockResolvedValue(mockContainer);

      await service.runContainer('proj-1', 'img:latest', 8100, vi.fn());

      const createArgs = (docker.createContainer as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
        HostConfig: { PortBindings: Record<string, { HostIp: string }[]> };
      };
      const hostIp = createArgs.HostConfig.PortBindings['3000/tcp']?.[0]?.HostIp;
      expect(hostIp).not.toBe('0.0.0.0');
      expect(hostIp).toBe('127.0.0.1');
    });

    it('drops ALL capabilities — CapDrop must not be empty or partial', async () => {
      const mockContainer = {
        id: 'cid',
        start: vi.fn().mockResolvedValue(undefined),
        logs: vi.fn().mockResolvedValue(Readable.from([])),
      };
      (docker.createContainer as ReturnType<typeof vi.fn>).mockResolvedValue(mockContainer);

      await service.runContainer('proj-1', 'img:latest', 8100, vi.fn());

      const createArgs = (docker.createContainer as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
        HostConfig: { CapDrop: string[] };
      };
      expect(createArgs.HostConfig.CapDrop).toBeDefined();
      expect(createArgs.HostConfig.CapDrop).toContain('ALL');
    });

    it('sets NetworkMode to runner-isolated — container is network-isolated', async () => {
      const mockContainer = {
        id: 'cid',
        start: vi.fn().mockResolvedValue(undefined),
        logs: vi.fn().mockResolvedValue(Readable.from([])),
      };
      (docker.createContainer as ReturnType<typeof vi.fn>).mockResolvedValue(mockContainer);

      await service.runContainer('proj-1', 'img:latest', 8100, vi.fn());

      const createArgs = (docker.createContainer as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
        HostConfig: { NetworkMode: string };
      };
      expect(createArgs.HostConfig.NetworkMode).toBe('runner-isolated');
    });

    it('sets no-new-privileges security option to block privilege escalation', async () => {
      const mockContainer = {
        id: 'cid',
        start: vi.fn().mockResolvedValue(undefined),
        logs: vi.fn().mockResolvedValue(Readable.from([])),
      };
      (docker.createContainer as ReturnType<typeof vi.fn>).mockResolvedValue(mockContainer);

      await service.runContainer('proj-1', 'img:latest', 8100, vi.fn());

      const createArgs = (docker.createContainer as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
        HostConfig: { SecurityOpt: string[] };
      };
      expect(createArgs.HostConfig.SecurityOpt).toBeDefined();
      expect(createArgs.HostConfig.SecurityOpt).toContain('no-new-privileges');
    });

    it('parses Docker multiplexed log chunks and calls onLog', async () => {
      const chunk1 = makeDockerChunk('Server started\n');
      const chunk2 = makeDockerChunk('GET / 200\n');
      const logStream = Readable.from([chunk1, chunk2]);

      const mockContainer = {
        id: 'cid',
        start: vi.fn().mockResolvedValue(undefined),
        logs: vi.fn().mockResolvedValue(logStream),
      };
      (docker.createContainer as ReturnType<typeof vi.fn>).mockResolvedValue(mockContainer);

      const onLog = vi.fn();
      await service.runContainer('proj', 'img:latest', 8100, onLog);

      // Wait a tick for the async log attachment to fire
      await new Promise((r) => setTimeout(r, 10));

      expect(onLog).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'log', message: 'Server started' }),
      );
      expect(onLog).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'log', message: 'GET / 200' }),
      );
    });
  });

  // ── stopContainer ────────────────────────────────────────────────────────────

  describe('stopContainer', () => {
    it('does nothing if no state found', async () => {
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      await expect(service.stopContainer('proj-1')).resolves.toBeUndefined();
      expect(docker.getContainer).not.toHaveBeenCalled();
    });

    it('stops and removes container, removes image, releases port, sets stopped state', async () => {
      const state = makeState({ containerId: 'cid', imageId: 'runner-proj-1:latest', port: 8100 });
      (redis.get as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(JSON.stringify(state)) // getState in stopContainer
        .mockResolvedValueOnce(JSON.stringify(state)); // getState inside setState (merge)

      const mockStop = vi.fn().mockResolvedValue(undefined);
      const mockRemove = vi.fn().mockResolvedValue(undefined);
      const mockImageRemove = vi.fn().mockResolvedValue(undefined);

      (docker.getContainer as ReturnType<typeof vi.fn>).mockReturnValue({
        stop: mockStop,
        remove: mockRemove,
      });
      (docker.getImage as ReturnType<typeof vi.fn>).mockReturnValue({ remove: mockImageRemove });

      await service.stopContainer('proj-1');

      expect(mockStop).toHaveBeenCalled();
      expect(mockRemove).toHaveBeenCalledWith({ force: true });
      expect(mockImageRemove).toHaveBeenCalledWith({ force: true });

      const setexCalls = (redis.setex as ReturnType<typeof vi.fn>).mock.calls;
      const lastSave = JSON.parse(setexCalls[setexCalls.length - 1]?.[2] as string) as ContainerState;
      expect(lastSave.status).toBe('stopped');
      expect(lastSave.stoppedAt).toBeDefined();
    });

    it('continues gracefully if container stop throws (best-effort)', async () => {
      const state = makeState({ containerId: 'cid', imageId: 'img', port: 8100 });
      (redis.get as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(JSON.stringify(state))
        .mockResolvedValueOnce(JSON.stringify(state));

      (docker.getContainer as ReturnType<typeof vi.fn>).mockReturnValue({
        stop: vi.fn().mockRejectedValue(new Error('already stopped')),
        remove: vi.fn().mockResolvedValue(undefined),
      });
      (docker.getImage as ReturnType<typeof vi.fn>).mockReturnValue({
        remove: vi.fn().mockResolvedValue(undefined),
      });

      await expect(service.stopContainer('proj-1')).resolves.toBeUndefined();
    });
  });

  // ── streamLogs ───────────────────────────────────────────────────────────────

  describe('streamLogs', () => {
    it('yields error frame when no state found', async () => {
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const results: BuildProgress[] = [];
      for await (const frame of service.streamLogs('proj-1')) {
        results.push(frame);
      }

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ type: 'error', message: 'Container not found' });
    });

    it('yields error frame when containerId is missing', async () => {
      const state = makeState({ containerId: undefined });
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify(state));

      const results: BuildProgress[] = [];
      for await (const frame of service.streamLogs('proj-1')) {
        results.push(frame);
      }

      expect(results[0]?.type).toBe('error');
    });

    it('yields parsed log frames from Docker stream', async () => {
      const state = makeState({ containerId: 'cid' });
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify(state));

      const chunk = makeDockerChunk('Hello from container\n');
      const logStream = Readable.from([chunk]);

      (docker.getContainer as ReturnType<typeof vi.fn>).mockReturnValue({
        logs: vi.fn().mockResolvedValue(logStream),
      });

      const results: BuildProgress[] = [];
      for await (const frame of service.streamLogs('proj-1')) {
        results.push(frame);
      }

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ type: 'log', message: 'Hello from container' });
    });

    it('skips frames with empty text', async () => {
      const state = makeState({ containerId: 'cid' });
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify(state));

      const emptyChunk = makeDockerChunk('   '); // whitespace only
      const logStream = Readable.from([emptyChunk]);

      (docker.getContainer as ReturnType<typeof vi.fn>).mockReturnValue({
        logs: vi.fn().mockResolvedValue(logStream),
      });

      const results: BuildProgress[] = [];
      for await (const frame of service.streamLogs('proj-1')) {
        results.push(frame);
      }

      expect(results).toHaveLength(0);
    });
  });

  // ── cleanupExpiredContainers ─────────────────────────────────────────────────

  describe('cleanupExpiredContainers', () => {
    it('stops containers past their TTL', async () => {
      const ttlMinutes = 30;
      const pastTtl = Date.now() - ttlMinutes * 60 * 1000 - 1000;
      const state = makeState({ startedAt: pastTtl, containerId: 'cid', imageId: 'img', port: 8100 });

      (docker.listContainers as ReturnType<typeof vi.fn>).mockResolvedValue([
        { Labels: { 'microdolphin.projectId': 'proj-1' } },
      ]);
      (redis.get as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(JSON.stringify(state))  // getState in cleanupExpired
        .mockResolvedValueOnce(JSON.stringify(state))  // getState in stopContainer
        .mockResolvedValueOnce(JSON.stringify(state)); // getState in setState (merge)

      (docker.getContainer as ReturnType<typeof vi.fn>).mockReturnValue({
        stop: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      });
      (docker.getImage as ReturnType<typeof vi.fn>).mockReturnValue({
        remove: vi.fn().mockResolvedValue(undefined),
      });

      await service.cleanupExpiredContainers();

      const setexCalls = (redis.setex as ReturnType<typeof vi.fn>).mock.calls;
      const saved = JSON.parse(setexCalls[setexCalls.length - 1]?.[2] as string) as ContainerState;
      expect(saved.status).toBe('stopped');
    });

    it('skips containers within their TTL', async () => {
      const recentStart = Date.now() - 1000; // 1 second ago
      const state = makeState({ startedAt: recentStart });

      (docker.listContainers as ReturnType<typeof vi.fn>).mockResolvedValue([
        { Labels: { 'microdolphin.projectId': 'proj-1' } },
      ]);
      (redis.get as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify(state));

      await service.cleanupExpiredContainers();

      expect(redis.setex).not.toHaveBeenCalled();
    });

    it('skips containers without a projectId label', async () => {
      (docker.listContainers as ReturnType<typeof vi.fn>).mockResolvedValue([
        { Labels: {} },
      ]);

      await service.cleanupExpiredContainers();

      expect(redis.get).not.toHaveBeenCalled();
    });
  });
});
