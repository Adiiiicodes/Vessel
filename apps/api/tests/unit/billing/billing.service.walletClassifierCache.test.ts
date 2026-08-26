// Unit tests for BACKEND.md entry 20 — Redis-backed classifier caching +
// per-user rate limit inside BillingService.estimateAndCheckWallet. Uses a
// minimal in-memory fake Redis (get/set/incr/expire only — all this feature
// needs) rather than mocking ioredis wholesale.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findWalletByUserId:                vi.fn().mockResolvedValue({
      id: 'wallet-1', user_id: 'user-1',
      monthly_credits_remaining: 50, topup_credits_remaining: 0,
      frozen: false, updated_at: new Date(),
    }),
    findActiveSubscriptionByUserId:    vi.fn().mockResolvedValue(null),
    getProjectHistoricalAvgCostCents:  vi.fn().mockResolvedValue({ avgCostCents: null, sampleSize: 0 }),
    getProjectRecentOutlierCount:      vi.fn().mockResolvedValue(0),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

const classifyPromptCostMock = vi.fn();
vi.mock('../../../src/services/billing/utils/prompt-classifier.util.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/services/billing/utils/prompt-classifier.util.js')
  >('../../../src/services/billing/utils/prompt-classifier.util.js');
  return {
    ...actual,
    classifyPromptCost: (...args: unknown[]) => classifyPromptCostMock(...args),
  };
});

import { BillingService } from '../../../src/services/billing/billing.service.js';

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

/** Minimal in-memory fake covering only the ioredis calls this feature uses. */
class FakeRedis {
  private store = new Map<string, string>();
  private counters = new Map<string, number>();
  private ttls = new Map<string, number>(); // key -> seconds set via expire(); absent = no TTL (-1)

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.store.get(key) ?? null);
  }
  set(key: string, value: string, ..._rest: unknown[]): Promise<'OK'> {
    this.store.set(key, value);
    return Promise.resolve('OK');
  }
  incr(key: string): Promise<number> {
    const next = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, next);
    return Promise.resolve(next);
  }
  expire(key: string, seconds: number): Promise<number> {
    this.ttls.set(key, seconds);
    return Promise.resolve(1);
  }
  ttl(key: string): Promise<number> {
    return Promise.resolve(this.ttls.get(key) ?? -1);
  }
}

function classifierResult(overrides: Partial<{ estimatedCostCents: number; classifierCostCents: number }> = {}) {
  return {
    estimatedCostCents: 100,
    classifierCostCents: 1,
    complexity: 'medium' as const,
    parseFailed: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('BillingService.estimateAndCheckWallet — classifier cache (BACKEND.md entry 20)', () => {
  it('two identical prompts within TTL produce exactly one classifier invocation', async () => {
    classifyPromptCostMock.mockResolvedValue(classifierResult());
    const redis = new FakeRedis();
    const service = new BillingService({} as any, fakeLogger, redis as any);

    const first = await service.estimateAndCheckWallet({
      userId: 'user-1', projectId: 'proj-1', prompt: 'build me a todo app',
    });
    const second = await service.estimateAndCheckWallet({
      userId: 'user-1', projectId: 'proj-1', prompt: '  build me a todo app  ', // normalized-equal
    });

    expect(classifyPromptCostMock).toHaveBeenCalledTimes(1);
    expect(first.estimate_source).toBe('classifier');
    expect(second.estimate_source).toBe('classifier');
    expect(second.estimated_credits).toBe(first.estimated_credits);
  });

  it('a differing prompt still classifies (separate cache key)', async () => {
    classifyPromptCostMock.mockResolvedValue(classifierResult());
    const redis = new FakeRedis();
    const service = new BillingService({} as any, fakeLogger, redis as any);

    await service.estimateAndCheckWallet({ userId: 'user-1', projectId: 'proj-1', prompt: 'prompt A' });
    await service.estimateAndCheckWallet({ userId: 'user-1', projectId: 'proj-1', prompt: 'prompt B' });

    expect(classifyPromptCostMock).toHaveBeenCalledTimes(2);
  });

  it('response shape is unchanged on a cache hit (same fields as a fresh classify)', async () => {
    classifyPromptCostMock.mockResolvedValue(classifierResult({ estimatedCostCents: 400, classifierCostCents: 2 }));
    const redis = new FakeRedis();
    const service = new BillingService({} as any, fakeLogger, redis as any);

    await service.estimateAndCheckWallet({ userId: 'user-1', projectId: 'proj-1', prompt: 'same prompt' });
    const cached = await service.estimateAndCheckWallet({ userId: 'user-1', projectId: 'proj-1', prompt: 'same prompt' });

    expect(cached).toMatchObject({
      has_enough_balance: expect.any(Boolean),
      estimated_credits: expect.any(Number),
      estimated_cost_cents: expect.any(Number),
      estimate_source: 'classifier',
      sample_size: expect.any(Number),
      wallet_total_credits: expect.any(Number),
      payg_enabled: expect.any(Boolean),
      classifier_cost_cents: 2,
    });
  });

  it('without redis, behaves exactly as before this entry (classifies every call)', async () => {
    classifyPromptCostMock.mockResolvedValue(classifierResult());
    const service = new BillingService({} as any, fakeLogger); // no redis arg

    await service.estimateAndCheckWallet({ userId: 'user-1', projectId: 'proj-1', prompt: 'same prompt' });
    await service.estimateAndCheckWallet({ userId: 'user-1', projectId: 'proj-1', prompt: 'same prompt' });

    expect(classifyPromptCostMock).toHaveBeenCalledTimes(2);
  });
});

describe('BillingService.estimateAndCheckWallet — classifier per-user rate limit (BACKEND.md entry 20)', () => {
  it('falls back to a constant estimate (not an error) once the per-user limit is exceeded', async () => {
    classifyPromptCostMock.mockResolvedValue(classifierResult());
    const redis = new FakeRedis();
    const service = new BillingService({} as any, fakeLogger, redis as any);

    // 10 distinct prompts (distinct cache keys) exhaust the 10/min budget;
    // the 11th must not call the classifier and must not throw.
    for (let i = 0; i < 10; i++) {
      await service.estimateAndCheckWallet({ userId: 'user-1', projectId: 'proj-1', prompt: `prompt ${i}` });
    }
    expect(classifyPromptCostMock).toHaveBeenCalledTimes(10);

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1', projectId: 'proj-1', prompt: 'prompt 11 (rate limited)',
    });

    expect(classifyPromptCostMock).toHaveBeenCalledTimes(10); // not called an 11th time
    expect(result.estimate_source).toBe('fallback'); // no history + no classifier → constant fallback
    expect(result.classifier_cost_cents).toBe(0);
  });

  it('a different user has an independent rate-limit budget', async () => {
    classifyPromptCostMock.mockResolvedValue(classifierResult());
    const redis = new FakeRedis();
    const service = new BillingService({} as any, fakeLogger, redis as any);

    for (let i = 0; i < 10; i++) {
      await service.estimateAndCheckWallet({ userId: 'user-1', projectId: 'proj-1', prompt: `prompt ${i}` });
    }
    const result = await service.estimateAndCheckWallet({
      userId: 'user-2', projectId: 'proj-2', prompt: 'a fresh prompt for a different user',
    });

    expect(result.estimate_source).toBe('classifier');
    expect(classifyPromptCostMock).toHaveBeenCalledTimes(11);
  });
});
