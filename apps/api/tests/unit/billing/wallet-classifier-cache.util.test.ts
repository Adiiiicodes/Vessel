// Regression test for the wallet-classifier rate-limit key's TTL.
// allowClassifierCall does a non-atomic INCR + EXPIRE: if the EXPIRE is lost
// (crash/redis hiccup between the two calls, or the EXPIRE call itself
// throwing), the key would otherwise never get a TTL again — `count === 1`
// only happens once per window — leaving it rate-limiting the user forever.

import { describe, it, expect, vi } from 'vitest';
import type { Redis } from 'ioredis';
import { allowClassifierCall } from '../../../src/services/billing/utils/wallet-classifier-cache.util.js';

function makeFakeRedis(opts: { count: number; ttl: number }) {
  const expire = vi.fn().mockResolvedValue(1);
  const redis = {
    incr: vi.fn().mockResolvedValue(opts.count),
    ttl: vi.fn().mockResolvedValue(opts.ttl),
    expire,
  } as unknown as Redis;
  return { redis, expire };
}

describe('allowClassifierCall — TTL self-heal', () => {
  it('restores a TTL on the next call when the key was left immortal (TTL -1)', async () => {
    // Simulates: an earlier call's EXPIRE was lost, so the key exists with no
    // TTL. This call is not the first in the window (count > 1), so the old
    // `count === 1` branch would never re-issue the EXPIRE.
    const { redis, expire } = makeFakeRedis({ count: 5, ttl: -1 });

    const allowed = await allowClassifierCall(redis, 'user-1');

    expect(allowed).toBe(true);
    expect(expire).toHaveBeenCalledWith('billing:classify:ratelimit:user-1', 60);
  });

  it('does not re-EXPIRE when the key already carries a TTL', async () => {
    const { redis, expire } = makeFakeRedis({ count: 5, ttl: 30 });

    await allowClassifierCall(redis, 'user-1');

    expect(expire).not.toHaveBeenCalled();
  });
});
