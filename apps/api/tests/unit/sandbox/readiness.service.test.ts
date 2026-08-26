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
  /** How the in-container agent's /config probe behaves. */
  agent?: 'ok' | 'unhealthy' | Error;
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

  // T009: readiness now probes the in-container agent's /config endpoint over
  // plain fetch. The retired engine's /health path is gone — the agent answers
  // 403 on it, which is why the previous probe reported "not ready" for every
  // healthy container.
  const health = vi.fn().mockImplementation(async () => {
    if (opts.agent instanceof Error) throw opts.agent;
    return { ok: (opts.agent ?? 'ok') === 'ok' } as Response;
  });
  vi.stubGlobal('fetch', health);

  return {
    deps: { redis, containerService },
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
    const { deps, spies } = makeDeps({ agent: 'ok' });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap.ready).toBe(true);
    expect(snap.bridgeIp).toBe('172.20.0.5');
    expect(spies.health).toHaveBeenCalled();
    expect(spies.setex).toHaveBeenCalled();
  });

  it('returns ready=false with degraded reason on /health = degraded', async () => {
    const { deps } = makeDeps({ agent: 'unhealthy' });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap.ready).toBe(false);
    expect(snap.reason).toBe('agent_not_serving');
  });

  it('returns ready=false on /health throw', async () => {
    const { deps } = makeDeps({ agent: new Error('connect refused') });
    const svc = new ReadinessService(deps);
    const snap = await svc.checkReady('p-1');
    expect(snap.ready).toBe(false);
    expect(snap.reason).toBe('agent_not_serving');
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
    const { deps } = makeDeps({ agent: 'ok' });
    const svc = new ReadinessService(deps);
    await expect(svc.waitForReady('p-1', { timeoutMs: 1000 })).resolves.toBeUndefined();
  });

  it('throws READINESS_TIMEOUT when the agent never becomes healthy', async () => {
    const { deps } = makeDeps({ agent: 'unhealthy' });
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
