// D6 — the LIVE BACKEND tier. A partial generation leaves a reachable
// api-<projectId> backend behind that the user develops their own frontend against
// for days. Two things kill that today, and both are covered here:
//   1. stopInactiveContainers() reaps any 'running' row idle for
//      CONTAINER_INACTIVITY_STOP_MINUTES (15) — and a backend nobody happens to call
//      for 15 minutes is not idle, it is waiting.
//   2. the `container:{id}` Redis cache expires after containerTtlMinutes*2 (60),
//      after which the api- lane 503s 'not_registered' over a live container.
//
// Getting this wrong in EITHER direction is bad: leaked containers cost real money
// (Neon scales to zero, a warm sandbox does not), and a backend that dies under the
// user is worse. So the skip is bounded by the tier's own expiry.

import { describe, it, expect, vi } from 'vitest';
import { ContainerService } from './container.service.js';

const config = {
  docker: { containerTtlMinutes: 30, inactivityStopMinutes: 15, liveBackendTtlMinutes: 10080 },
} as never;
// containerTtlMinutes * 60 * 2
const CONTAINER_TTL_S = 3600;
// liveBackendTtlMinutes * 60 = 7 days
const TIER_TTL_S = 604_800;

function svcWith(redis: Record<string, unknown>, db?: Record<string, unknown>): ContainerService {
  return new ContainerService({} as never, redis as never, config, db as never, undefined);
}

describe('markLiveBackend', () => {
  it('arms a BOUNDED tier and holds the state cache at least as long', async () => {
    const setex = vi.fn().mockResolvedValue('OK');
    const expire = vi.fn().mockResolvedValue(1);
    const svc = svcWith({ setex, expire, get: vi.fn(), ttl: vi.fn() });

    await svc.markLiveBackend('proj-1');

    // The key's own TTL IS the expiry — nothing to sweep, and no way to leak an
    // unbounded tier.
    expect(setex).toHaveBeenCalledWith('backend:live:proj-1', TIER_TTL_S, expect.any(String));
    const raw = (setex.mock.calls[0] as unknown[])[2] as string;
    const payload = JSON.parse(raw) as { tier: string; expiresAt: string };
    expect(payload.tier).toBe('live');
    expect(new Date(payload.expiresAt).getTime()).toBeGreaterThan(Date.now());
    // Without this the api- lane 503s an hour in.
    expect(expire).toHaveBeenCalledWith('container:proj-1', TIER_TTL_S);
  });

  it('never throws — a Redis failure degrades to the cheap (preview) lifecycle', async () => {
    const svc = svcWith({ setex: vi.fn().mockRejectedValue(new Error('redis down')), expire: vi.fn() });
    await expect(svc.markLiveBackend('proj-1')).resolves.toBeUndefined();
  });
});

describe('getLiveBackendExpiry / hasLiveBackend', () => {
  it('reports an unexpired tier', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const svc = svcWith({ get: vi.fn().mockResolvedValue(JSON.stringify({ tier: 'live', expiresAt })) });
    expect(await svc.hasLiveBackend('p')).toBe(true);
    expect((await svc.getLiveBackendExpiry('p'))?.toISOString()).toBe(expiresAt);
  });

  it('fails OPEN to reaping on a missing key, a past expiry, or corrupt JSON', async () => {
    const past = JSON.stringify({ tier: 'live', expiresAt: new Date(Date.now() - 1000).toISOString() });
    for (const raw of [null, past, 'not json', JSON.stringify({ tier: 'live' })]) {
      const svc = svcWith({ get: vi.fn().mockResolvedValue(raw) });
      expect(await svc.hasLiveBackend('p')).toBe(false);
    }
    const boom = svcWith({ get: vi.fn().mockRejectedValue(new Error('redis down')) });
    expect(await boom.hasLiveBackend('p')).toBe(false);
  });
});

describe('setState / touch TTL', () => {
  it('uses the plain container TTL when there is no live backend', async () => {
    const setex = vi.fn().mockResolvedValue('OK');
    const expire = vi.fn().mockResolvedValue(1);
    // ttl -2 = key does not exist.
    const svc = svcWith({ setex, expire, get: vi.fn().mockResolvedValue(null), ttl: vi.fn().mockResolvedValue(-2) });

    await svc.setState('p', { status: 'running' });
    expect(setex).toHaveBeenCalledWith('container:p', CONTAINER_TTL_S, expect.any(String));

    await svc.touch('p');
    expect(expire).toHaveBeenCalledWith('container:p', CONTAINER_TTL_S);
  });

  it('stretches the state TTL to the tier remainder for a live backend', async () => {
    const setex = vi.fn().mockResolvedValue('OK');
    const expire = vi.fn().mockResolvedValue(1);
    const remaining = 500_000; // > CONTAINER_TTL_S
    const svc = svcWith({ setex, expire, get: vi.fn().mockResolvedValue(null), ttl: vi.fn().mockResolvedValue(remaining) });

    await svc.setState('p', { status: 'running' });
    expect(setex).toHaveBeenCalledWith('container:p', remaining, expect.any(String));
  });

  it('touch RENEWS the tier from real proxy traffic (the keep-alive)', async () => {
    const expire = vi.fn().mockResolvedValue(1);
    const svc = svcWith({ expire, get: vi.fn(), ttl: vi.fn().mockResolvedValue(400_000), setex: vi.fn() });

    await svc.touch('p');

    // `expire` is a no-op once the key is gone, so an EXPIRED tier is never
    // resurrected by a late request.
    expect(expire).toHaveBeenCalledWith('backend:live:p', TIER_TTL_S);
  });
});

describe('stopInactiveContainers — tier awareness', () => {
  function reaperSvc(liveExpiry: string | null): {
    svc: ContainerService;
    stop: (projectId: string) => Promise<void>;
  } {
    const rows = [{ project_id: 'p1', container_id: 'c1', preview_port: 8100, backend_port: 9100 }];
    const query = vi.fn().mockResolvedValue({ rows });
    const get = vi.fn().mockImplementation((key: string) => {
      if (key === 'backend:live:p1') {
        return Promise.resolve(liveExpiry ? JSON.stringify({ tier: 'live', expiresAt: liveExpiry }) : null);
      }
      return Promise.resolve(null); // no mobile preview target
    });
    const svc = svcWith({ get, ttl: vi.fn().mockResolvedValue(-2), setex: vi.fn(), expire: vi.fn() }, { query });
    const stop = vi.fn().mockResolvedValue(undefined);
    // stopContainerForInactivity does docker work; the decision is what we test.
    (svc as unknown as { stopContainerForInactivity: unknown }).stopContainerForInactivity = stop;
    return { svc, stop };
  }

  it('SKIPS a container whose live backend is still inside its budget', async () => {
    const { svc, stop } = reaperSvc(new Date(Date.now() + 86_400_000).toISOString());
    await svc.stopInactiveContainers();
    expect(stop).not.toHaveBeenCalled();
  });

  it('reaps it once the budget has lapsed (reclaims promptly, no leak)', async () => {
    const { svc, stop } = reaperSvc(new Date(Date.now() - 1000).toISOString());
    await svc.stopInactiveContainers();
    expect(stop).toHaveBeenCalledWith('p1');
  });

  it('reaps a plain idle preview exactly as before (no behaviour change)', async () => {
    const { svc, stop } = reaperSvc(null);
    await svc.stopInactiveContainers();
    expect(stop).toHaveBeenCalledWith('p1');
  });
});
