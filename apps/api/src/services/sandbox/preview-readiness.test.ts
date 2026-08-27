// The preview-readiness contract — known defect #3.
//
// THE DEFECT THIS GUARDS. `sandbox:ready:{projectId}` had one reader (the 503
// body a user sees when a preview is not up) and exactly one writer: the mobile
// preview callback. Every WEB preview therefore left it unwritten, and the body
// reported `state: "unknown"`, `reason: null`, `strategy: null` — forever, for
// every project. The reader's docblock even named a writer (`ContainerService`)
// that never wrote anything.
//
// So these tests pin two things: that the payload survives a round trip
// unchanged, and that publishing can never break the operation it reports on.

import { describe, it, expect, vi, type Mock } from 'vitest';

import {
  previewReadinessKey,
  publishPreviewReadiness,
  clearPreviewReadiness,
  PREVIEW_READINESS_TTL_S,
  type PreviewReadinessPayload,
  type ReadinessWriter,
  type ReadinessDeleter,
} from './preview-readiness.js';

type FakeRedis = ReadinessWriter & ReadinessDeleter & {
  store: Map<string, string>;
  setex: Mock;
  del: Mock;
};

function fakeRedis(): FakeRedis {
  const store = new Map<string, string>();
  return {
    store,
    setex: vi.fn((k: string, _ttl: number, v: string) => {
      store.set(k, v);
      return Promise.resolve('OK');
    }),
    del: vi.fn((k: string) => Promise.resolve(store.delete(k) ? 1 : 0)),
  };
}

describe('preview readiness — the key', () => {
  it('is namespaced per project', () => {
    expect(previewReadinessKey('p1')).toBe('sandbox:ready:p1');
    expect(previewReadinessKey('p2')).not.toBe(previewReadinessKey('p1'));
  });
});

describe('publishPreviewReadiness', () => {
  it('round-trips everything the 503 body needs', async () => {
    const redis = fakeRedis();

    await publishPreviewReadiness(redis, 'p1', {
      state: 'failed',
      reason: 'dev_server_never_answered',
      strategyLabel: 'npm-dev',
      devLogTail: 'Error: listen EADDRINUSE :::3000',
      previewPort: 8100,
    });

    const stored = JSON.parse(redis.store.get('sandbox:ready:p1')!) as PreviewReadinessPayload;
    // Each of these is a field the 503 body renders. Before T029 every one of
    // them was null because nothing had written the key.
    expect(stored.state).toBe('failed');
    expect(stored.reason).toBe('dev_server_never_answered');
    expect(stored.strategyLabel).toBe('npm-dev');
    expect(stored.devLogTail).toContain('EADDRINUSE');
    expect(stored.previewPort).toBe(8100);
    expect(stored.publishedAt).toBeGreaterThan(0);
  });

  it('defaults to a TTL that outlives the preview registration it explains', async () => {
    const redis = fakeRedis();
    await publishPreviewReadiness(redis, 'p1', { state: 'ready' });
    expect(redis.setex).toHaveBeenCalledWith('sandbox:ready:p1', PREVIEW_READINESS_TTL_S, expect.any(String));
  });

  it('accepts an explicit TTL (the mobile callback matches the target TTL)', async () => {
    const redis = fakeRedis();
    await publishPreviewReadiness(redis, 'p1', { state: 'ready' }, 90);
    expect(redis.setex).toHaveBeenCalledWith('sandbox:ready:p1', 90, expect.any(String));
  });

  // Reporting status must never break the thing whose status it reports.
  it('never throws when Redis is down', async () => {
    const redis = { setex: vi.fn().mockRejectedValue(new Error('redis down')) };
    await expect(publishPreviewReadiness(redis, 'p1', { state: 'ready' })).resolves.toBeUndefined();
  });
});

describe('clearPreviewReadiness', () => {
  it('removes the key', async () => {
    const redis = fakeRedis();
    await publishPreviewReadiness(redis, 'p1', { state: 'ready' });
    expect(redis.store.has('sandbox:ready:p1')).toBe(true);

    await clearPreviewReadiness(redis, 'p1');

    // A stopped container claiming `ready` from a stale key is worse than
    // `unknown`: it points the user at a preview that is definitely gone.
    expect(redis.store.has('sandbox:ready:p1')).toBe(false);
  });

  it('never throws when Redis is down', async () => {
    const redis = { del: vi.fn().mockRejectedValue(new Error('redis down')) };
    await expect(clearPreviewReadiness(redis, 'p1')).resolves.toBeUndefined();
  });
});
