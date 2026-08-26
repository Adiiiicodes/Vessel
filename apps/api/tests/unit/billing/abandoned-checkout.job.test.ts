// The abandoned-checkout sweep can take a plan away, so the test that matters
// most here is the one proving it does NOT do that to someone who paid.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const reconcilePendingSubscription = vi.fn();

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findStalePendingSubscriptions: vi.fn(),
    findPlanByCode:                vi.fn(),
    revertSubscriptionToFreePlan:  vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => ({ reconcilePendingSubscription })),
}));

import { runAbandonedCheckoutSweep } from '../../../src/services/billing/jobs/abandoned-checkout.job.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';

function getMockRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as Record<string, ReturnType<typeof vi.fn>>;
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const FREE_PLAN = { id: 'plan-free-id', code: 'free' };

function staleSub(id: string) {
  return {
    id,
    user_id: `user-of-${id}`,
    status: 'pending' as const,
    provider: 'dodo' as const,
    created_at: new Date('2026-08-01T00:00:00Z'),
  };
}

const NOW = new Date('2026-08-23T00:00:00Z');

describe('runAbandonedCheckoutSweep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does nothing when there are no stale rows', async () => {
    const db = {} as never;
    const MockRepo = vi.mocked(BillingRepository);
    MockRepo.mockImplementation(() => ({
      findStalePendingSubscriptions: vi.fn().mockResolvedValue([]),
      findPlanByCode:                vi.fn().mockResolvedValue(FREE_PLAN),
      revertSubscriptionToFreePlan:  vi.fn().mockResolvedValue(undefined),
    }) as never);

    const report = await runAbandonedCheckoutSweep(db, fakeLogger, 1000, NOW);

    expect(report.examined).toBe(0);
    expect(report.reverted).toBe(0);
    // Short-circuits before touching the plans table at all.
    expect(getMockRepo().findPlanByCode).not.toHaveBeenCalled();
  });

  it('activates — never reverts — a row whose payment actually went through', async () => {
    const db = {} as never;
    reconcilePendingSubscription.mockResolvedValue({
      status: 'active',
      reconciled: true,
      payment_status: 'succeeded',
    });

    const MockRepo = vi.mocked(BillingRepository);
    MockRepo.mockImplementation(() => ({
      findStalePendingSubscriptions: vi.fn().mockResolvedValue([staleSub('sub-paid')]),
      findPlanByCode:                vi.fn().mockResolvedValue(FREE_PLAN),
      revertSubscriptionToFreePlan:  vi.fn().mockResolvedValue(undefined),
    }) as never);

    const report = await runAbandonedCheckoutSweep(db, fakeLogger, 1000, NOW);

    expect(report.reconciled).toBe(1);
    expect(report.reverted).toBe(0);
    expect(getMockRepo().revertSubscriptionToFreePlan).not.toHaveBeenCalled();
  });

  it('reverts a confirmed-unpaid row back to the free plan', async () => {
    const db = {} as never;
    reconcilePendingSubscription.mockResolvedValue({
      status: 'pending',
      reconciled: false,
      payment_status: null,
    });

    const MockRepo = vi.mocked(BillingRepository);
    MockRepo.mockImplementation(() => ({
      findStalePendingSubscriptions: vi.fn().mockResolvedValue([staleSub('sub-abandoned')]),
      findPlanByCode:                vi.fn().mockResolvedValue(FREE_PLAN),
      revertSubscriptionToFreePlan:  vi.fn().mockResolvedValue(undefined),
    }) as never);

    const report = await runAbandonedCheckoutSweep(db, fakeLogger, 1000, NOW);

    expect(report.reverted).toBe(1);
    expect(getMockRepo().revertSubscriptionToFreePlan).toHaveBeenCalledWith(
      'sub-abandoned',
      'plan-free-id',
      expect.any(Date),
      expect.any(Date),
    );
  });

  it('leaves a row alone when the gateway reports a payment status it cannot interpret', async () => {
    const db = {} as never;
    // Not null (so the checkout was engaged with) and not reconciled — the
    // conservative branch. Reverting here could strip a plan from someone
    // mid-settlement.
    reconcilePendingSubscription.mockResolvedValue({
      status: 'pending',
      reconciled: false,
      payment_status: 'processing',
    });

    const MockRepo = vi.mocked(BillingRepository);
    MockRepo.mockImplementation(() => ({
      findStalePendingSubscriptions: vi.fn().mockResolvedValue([staleSub('sub-inflight')]),
      findPlanByCode:                vi.fn().mockResolvedValue(FREE_PLAN),
      revertSubscriptionToFreePlan:  vi.fn().mockResolvedValue(undefined),
    }) as never);

    const report = await runAbandonedCheckoutSweep(db, fakeLogger, 1000, NOW);

    expect(report.reverted).toBe(0);
    expect(getMockRepo().revertSubscriptionToFreePlan).not.toHaveBeenCalled();
  });

  it('keeps sweeping after one row throws', async () => {
    const db = {} as never;
    reconcilePendingSubscription
      .mockRejectedValueOnce(new Error('gateway exploded'))
      .mockResolvedValueOnce({ status: 'pending', reconciled: false, payment_status: null });

    const MockRepo = vi.mocked(BillingRepository);
    MockRepo.mockImplementation(() => ({
      findStalePendingSubscriptions: vi
        .fn()
        .mockResolvedValue([staleSub('sub-bad'), staleSub('sub-good')]),
      findPlanByCode:                vi.fn().mockResolvedValue(FREE_PLAN),
      revertSubscriptionToFreePlan:  vi.fn().mockResolvedValue(undefined),
    }) as never);

    const report = await runAbandonedCheckoutSweep(db, fakeLogger, 1000, NOW);

    expect(report.errors).toHaveLength(1);
    expect(report.reverted).toBe(1);
  });
});
