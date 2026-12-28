import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireWorkspaceTurnLease,
  workspaceTurnLeaseKey,
  type WorkspaceTurnLease,
} from './workspace-turn-lease.js';

/**
 * The three Redis calls a lease makes, with real expiry on the fake clock.
 *
 * `eval` is told apart by its argument count — renew passes (value, ttl),
 * release passes (value) — so the test does not import the scripts it is
 * checking the behaviour of.
 */
function fakeRedis(): {
  redis: Parameters<typeof acquireWorkspaceTurnLease>[0];
  kv: Map<string, { value: string; expiresAt: number }>;
  failEval: { on: boolean };
} {
  const kv = new Map<string, { value: string; expiresAt: number }>();
  const failEval = { on: false };
  const live = (key: string): string | null => {
    const e = kv.get(key);
    if (!e) return null;
    if (e.expiresAt <= Date.now()) {
      kv.delete(key);
      return null;
    }
    return e.value;
  };
  const redis = {
    async set(key: string, value: string, _px: string, ttl: number, _nx: string) {
      if (live(key) !== null) return null;
      kv.set(key, { value, expiresAt: Date.now() + ttl });
      return 'OK';
    },
    async get(key: string) {
      return live(key);
    },
    async eval(_script: string, _n: number, key: string, value: string, ttl?: number) {
      if (failEval.on) throw new Error('redis down');
      const cur = live(key);
      if (ttl === undefined) {
        if (cur !== value) return 0;
        kv.delete(key);
        return 1;
      }
      if (cur !== null && cur !== value) return 0;
      kv.set(key, { value, expiresAt: Date.now() + ttl });
      return 1;
    },
  };
  return { redis: redis as never, kv, failEval };
}

const A = { workspaceId: 'ws-1', runId: 'run-a', threadId: 'th-a' };
const B = { workspaceId: 'ws-1', runId: 'run-b', threadId: 'th-b' };
const KEY = workspaceTurnLeaseKey('ws-1');

async function take(
  redis: Parameters<typeof acquireWorkspaceTurnLease>[0],
  who: typeof A,
  ttlMs = 9_000,
): Promise<WorkspaceTurnLease> {
  const res = await acquireWorkspaceTurnLease(redis, who, undefined, ttlMs);
  if (!res.acquired) throw new Error('expected the lease');
  return res.lease;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the workspace turn lease', () => {
  it('refuses a second turn on the workspace and names the run that holds it', async () => {
    const { redis } = fakeRedis();
    const lease = await take(redis, A);
    const second = await acquireWorkspaceTurnLease(redis, B);
    expect(second).toEqual({ acquired: false, holder: { runId: 'run-a', threadId: 'th-a' } });
    // The SAME thread is refused too: the driver cannot join a busy session.
    const sameThread = await acquireWorkspaceTurnLease(redis, { ...A, runId: 'run-a2' });
    expect(sameThread.acquired).toBe(false);
    await lease.release();
  });

  it('does not hold up another workspace', async () => {
    const { redis } = fakeRedis();
    await take(redis, A);
    expect((await acquireWorkspaceTurnLease(redis, { ...B, workspaceId: 'ws-2' })).acquired).toBe(true);
  });

  it('frees the workspace on release, and releasing twice is harmless', async () => {
    const { redis } = fakeRedis();
    const lease = await take(redis, A);
    await lease.release();
    const next = await take(redis, B);
    // A's second release must not delete B's lease.
    await lease.release();
    expect((await acquireWorkspaceTurnLease(redis, A)).acquired).toBe(false);
    await next.release();
  });

  it('is renewed while the turn runs, so it outlives its TTL many times over', async () => {
    const { redis } = fakeRedis();
    const lease = await take(redis, A, 9_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await acquireWorkspaceTurnLease(redis, B)).acquired).toBe(false);
    expect(lease.signal.aborted).toBe(false);
    await lease.release();
  });

  it('expires on its own when the holder dies without releasing', async () => {
    const { redis, failEval } = fakeRedis();
    await take(redis, A, 9_000);
    // A dead process renews nothing.
    failEval.on = true;
    await vi.advanceTimersByTimeAsync(9_001);
    failEval.on = false;
    expect((await acquireWorkspaceTurnLease(redis, B, undefined, 9_000)).acquired).toBe(true);
  });

  it('aborts the turn when another run is found holding the workspace', async () => {
    const { redis, kv } = fakeRedis();
    const lease = await take(redis, A, 9_000);
    kv.set(KEY, { value: 'somebody-else', expiresAt: Date.now() + 60_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lease.signal.aborted).toBe(true);
    // …and the stale holder's release leaves the new holder's lease alone.
    await lease.release();
    expect(kv.get(KEY)?.value).toBe('somebody-else');
  });

  it('does NOT abort on a Redis error, and takes the key back if it expired unclaimed', async () => {
    const { redis, kv, failEval } = fakeRedis();
    const lease = await take(redis, A, 9_000);
    failEval.on = true;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(lease.signal.aborted).toBe(false);
    expect(kv.get(KEY)!.expiresAt).toBeLessThan(Date.now());
    failEval.on = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lease.signal.aborted).toBe(false);
    expect((await acquireWorkspaceTurnLease(redis, B)).acquired).toBe(false);
    await lease.release();
  });

  it('never throws from release when Redis is down', async () => {
    const { redis, failEval } = fakeRedis();
    const lease = await take(redis, A);
    failEval.on = true;
    await expect(lease.release()).resolves.toBeUndefined();
    // …nor when the client throws before it returns a promise at all.
    const sync = fakeRedis();
    const second = await take(sync.redis, A);
    (sync.redis as { eval: unknown }).eval = () => {
      throw new TypeError('not a function');
    };
    await expect(second.release()).resolves.toBeUndefined();
  });
});
