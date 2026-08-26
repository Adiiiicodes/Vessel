// P3 — web preview TTL keep-alive. The preview proxy's WEB lane resolves its
// upstream from the `container:{id}` Redis key, but (unlike the DAX registry) it
// never self-refreshed on live traffic, so it silently expired on its fixed TTL
// and the public subdomain 503'd 'not_registered' over a healthy container.
// `touch()` refreshes that TTL without a read-modify-write.
import { describe, it, expect, vi } from 'vitest';

import { ContainerService } from './container.service.js';

describe('ContainerService.touch (P3 web preview TTL keep-alive)', () => {
  it('refreshes the container-state cache TTL via redis.expire', async () => {
    const expire = vi.fn().mockResolvedValue(1);
    // ttl -2 ⇒ no live-backend tier, so the plain container TTL applies.
    const redis = { expire, setex: vi.fn(), get: vi.fn(), ttl: vi.fn().mockResolvedValue(-2) } as never;
    // TTL seconds = containerTtlMinutes * 60 * 2 = 30 * 60 * 2 = 3600.
    const config = { docker: { containerTtlMinutes: 30, liveBackendTtlMinutes: 10080 } } as never;
    const svc = new ContainerService({} as never, redis, config, {} as never, undefined);

    await svc.touch('proj-1');

    expect(expire).toHaveBeenCalledWith('container:proj-1', 3600);
    // touch also renews the D6 live-backend tier; `expire` is a no-op when that key
    // is absent, so a plain preview is unaffected (see live-backend-tier.test.ts).
    expect(expire).toHaveBeenCalledTimes(2);
  });
});

describe('ContainerService.touchActivityThrottled (keep-alive under proxy traffic)', () => {
  const config = { docker: { containerTtlMinutes: 30 } } as never;

  it('bumps last_active_at at most once per window via a Redis NX gate', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const set = vi.fn().mockResolvedValueOnce('OK').mockResolvedValue(null);
    const redis = { set } as never;
    const svc = new ContainerService({} as never, redis, config, { query } as never, undefined);

    await svc.touchActivityThrottled('proj-1'); // gate acquired → UPDATE
    await svc.touchActivityThrottled('proj-1'); // gate held → skipped
    await svc.touchActivityThrottled('proj-1'); // gate held → skipped

    expect(set).toHaveBeenCalledTimes(3);
    expect(set).toHaveBeenCalledWith('preview:activity:proj-1', '1', 'EX', 60, 'NX');
    const updates = query.mock.calls.filter((c: unknown[]) => String(c[0]).includes('last_active_at = NOW()'));
    expect(updates).toHaveLength(1); // only the gated call reached Postgres
  });

  it('skips the DB write when Redis errors (no un-throttled hammering)', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const set = vi.fn().mockRejectedValue(new Error('redis down'));
    const redis = { set } as never;
    const svc = new ContainerService({} as never, redis, config, { query } as never, undefined);

    await svc.touchActivityThrottled('proj-1');
    expect(query).not.toHaveBeenCalled();
  });
});
