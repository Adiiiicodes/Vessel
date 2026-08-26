// Unit tests for ReadinessService (B5).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ReadinessService } from '../../../src/services/sandbox/readiness.service.js';
import type { ProjectContainerRow } from '../../../src/services/sandbox/sandbox.types.js';

function makeRow(overrides: Partial<ProjectContainerRow> = {}): ProjectContainerRow {
  return {
    project_id: 'p-1',
    container_id: 'cid-1',
    preview_port: 8100,
    backend_port: 9100,
    host: 'localhost',
    username: 'anton',
    status: 'running',
    image_id: 'sandbox-base:latest',
    last_started_at: new Date(),
    last_stopped_at: null,
    created_at: new Date(),
    last_active_at: new Date(),
    user_id: 'u-1',
    ...overrides,
  };
}

function makeDeps(opts: {
  cacheHit?: string | null;
  row?: ProjectContainerRow | null;
  bridgeIp?: string | null;
  health?: { status: 'ok' | 'degraded'; reason?: string } | Error;
}) {
  const get = vi.fn().mockResolvedValue(opts.cacheHit ?? null);
  const setex = vi.fn().mockResolvedValue('OK');
  const del = vi.fn().mockResolvedValue(1);
  const redis = { get, setex, del } as never;

  const getProjectContainerRow = vi.fn().mockResolvedValue(
    'row' in opts ? opts.row : makeRow(),
  );
  const getProjectContainerBridgeIp = vi.fn().mockResolvedValue(
    opts.bridgeIp === undefined ? '172.20.0.5' : opts.bridgeIp,
  );
  const containerService = { getProjectContainerRow, getProjectContainerBridgeIp } as never;

  const health = vi.fn().mockImplementation(async () => {
    if (opts.health instanceof Error) throw opts.health;
    return opts.health ?? { status: 'ok' as const };
  });
  const antonClientFactory = {
    getOrCreate: vi.fn().mockReturnValue({ health }),
  } as never;

  return {
    deps: { redis, containerService, antonClientFactory },
    spies: { get, setex, health, getProjectContainerRow },
  };
}

describe('ReadinessService.checkReady', () => {
  it('returns cached snapshot when present', async () => {
    const { deps, spies } = makeDeps({
      cacheHit: JSON.stringify({ ready: true, bridgeIp: '172.20.0.5' }),
    });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap.ready).toBe(true);
    expect(spies.getProjectContainerRow).not.toHaveBeenCalled();
    expect(spies.health).not.toHaveBeenCalled();
  });

  it('returns ready=false when no container row', async () => {
    const { deps, spies } = makeDeps({ row: null });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap).toEqual({ ready: false, reason: 'no_container' });
    expect(spies.setex).toHaveBeenCalled();
  });

  it('returns reason=stopped without probing when row is stopped', async () => {
    const { deps, spies } = makeDeps({ row: makeRow({ status: 'stopped' }) });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap).toEqual({ ready: false, reason: 'stopped' });
    expect(spies.health).not.toHaveBeenCalled();
  });

  it('probes Anton /health and returns ready=true on ok', async () => {
    const { deps, spies } = makeDeps({ health: { status: 'ok' } });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap.ready).toBe(true);
    expect(snap.bridgeIp).toBe('172.20.0.5');
    expect(spies.health).toHaveBeenCalled();
    expect(spies.setex).toHaveBeenCalled();
  });

  it('returns ready=false with degraded reason on /health = degraded', async () => {
    const { deps } = makeDeps({ health: { status: 'degraded', reason: 'model_unhealthy' } });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap.ready).toBe(false);
    expect(snap.reason).toBe('model_unhealthy');
  });

  it('returns ready=false on /health throw', async () => {
    const { deps } = makeDeps({ health: new Error('connect refused') });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap.ready).toBe(false);
    expect(snap.reason).toBe('connect refused');
  });

  it('returns bridge_ip_unresolved when inspect fails', async () => {
    const { deps } = makeDeps({ bridgeIp: null });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap).toEqual({ ready: false, reason: 'bridge_ip_unresolved' });
  });
});

describe('ReadinessService.waitForReady', () => {
  it('returns immediately when first probe is ok', async () => {
    const { deps } = makeDeps({ health: { status: 'ok' } });
    const svc = new ReadinessService(deps);
    await expect(svc.waitForReady('p-1', { timeoutMs: 1000 })).resolves.toBeUndefined();
  });

  it('throws READINESS_TIMEOUT when /health never returns ok', async () => {
    const { deps } = makeDeps({ health: { status: 'degraded' } });
    const svc = new ReadinessService(deps);
    await expect(
      svc.waitForReady('p-1', { timeoutMs: 200, initialIntervalMs: 50, maxIntervalMs: 100 }),
    ).rejects.toMatchObject({ code: 'READINESS_TIMEOUT' });
  });

  it('throws NO_CONTAINER when row is missing', async () => {
    const { deps } = makeDeps({ row: null });
    const svc = new ReadinessService(deps);
    await expect(svc.waitForReady('p-1', { timeoutMs: 100 })).rejects.toMatchObject({
      code: 'NO_CONTAINER',
    });
  });
});

describe('ReadinessService.invalidate', () => {
  it('deletes the Redis cache key', async () => {
    const { deps, spies } = makeDeps({});
    const del = (deps.redis as unknown as { del: ReturnType<typeof vi.fn> }).del;
    const svc = new ReadinessService(deps);
    await svc.invalidate('p-1');
    expect(del).toHaveBeenCalledWith('sandbox:readiness:p-1');
    void spies;
  });
});
