// Unit tests for WalletService's credit-rollover behaviour (plan §14.5):
// resetMonthlyCredits carrying leftover monthly credits into the rollover
// bucket for rollover-eligible plans (Business, credit_rollover_months=1),
// and deductCredits drawing monthly -> rollover -> topup -> PAYG in order.
//
// Mirrors the mock structure in wallet.service.test.ts (BillingRepository is
// mocked wholesale; this file adds the two new rollover repo methods to that
// mock so it stays independent of the existing file).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  InsufficientCreditsError: class InsufficientCreditsError extends Error {
    constructor(source: string) {
      super(`Insufficient ${source} credits`);
      this.name = 'InsufficientCreditsError';
    }
  },
  BillingRepository: vi.fn().mockImplementation(() => ({
    findWalletByUserIdForUpdate:              vi.fn(),
    findActiveSubscriptionByUserIdForUpdate:  vi.fn(),
    // Idempotency probe (see WalletService.deductCredits). Null = nothing has
    // been charged for this generation yet, which is every case in this file.
    findUsageEventForGenerationLocked:        vi.fn().mockResolvedValue(null),
    acquireRevisionAdvisoryLock:              vi.fn().mockResolvedValue(undefined),
    countRevisionsForAppLocked:               vi.fn().mockResolvedValue(0),
    deductMonthlyCredits:                     vi.fn().mockResolvedValue(undefined),
    deductRolloverCredits:                    vi.fn().mockResolvedValue(undefined),
    deductTopupCredits:                       vi.fn().mockResolvedValue(undefined),
    addTopupCredits:                          vi.fn().mockResolvedValue(undefined),
    addRolloverCredits:                       vi.fn().mockResolvedValue(undefined),
    resetMonthlyCredits:                      vi.fn().mockResolvedValue(undefined),
    insertLedgerTransaction:                  vi.fn().mockResolvedValue({ id: 'ledger-id' }),
    insertUsageEvent:                         vi.fn().mockResolvedValue({ id: 'usage-id' }),
    sumPaygCreditsInPeriod:                   vi.fn().mockResolvedValue(0),
    beginTransaction:                         vi.fn(),
    commitTransaction:                        vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:                      vi.fn().mockResolvedValue(undefined),
  })),
}));

import { WalletService } from '../../../src/services/billing/wallet.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import type { Plan } from '../../../src/services/billing/models/plan.model.js';
import type { Subscription } from '../../../src/services/billing/models/subscription.model.js';

// ── Fixtures (same shapes as wallet.service.test.ts) ──────────────────────────

function makePlan(overrides?: Partial<{ supportsPayg: boolean; paygMultiplier: number; paygDollarRateCents: number }>): Plan {
  return {
    id: 'plan-business',
    code: 'business',
    name: 'Business',
    monthlyPriceUsd: 5900,
    annualMonthlyPriceUsd: 5400,
    monthlyCredits: 300,
    topupRateTier: 'low',
    paygMultiplier: overrides?.paygMultiplier ?? 1.3,
    paygDollarRateCents: overrides?.paygDollarRateCents ?? 30,
    supportsMobile: true,
    supportsPrivateProjects: true,
    supportsPayg: overrides?.supportsPayg ?? true,
    maxDomains: 10,
    maxTeamMembers: 10,
    hasAdminPanel: true,
    hasAdvancedAdminPanel: true,
    hasRbac: true,
    hasAdvancedAnalytics: true,
    isActive: true,
    createdAt: new Date(),
    toDto: vi.fn(),
    topupRateCentsPerCredit: vi.fn().mockReturnValue(20),
  } as unknown as Plan;
}

function makeSubscription(overrides?: Partial<{ billingMode: 'prepaid' | 'postpaid'; paygEnabled: boolean; paygMonthlyCap: number }>): Subscription {
  return {
    id: 'sub-id-1',
    userId: 'user-1',
    planId: 'plan-business',
    billingMode: overrides?.billingMode ?? 'prepaid',
    provider: 'dodo',
    status: 'active',
    currentPeriodStart: new Date('2026-07-01'),
    currentPeriodEnd: new Date('2026-08-01'),
    paygEnabled: overrides?.paygEnabled ?? false,
    paygMonthlyCap: overrides?.paygMonthlyCap ?? 0,
    cancelAtPeriodEnd: false,
    rzpCustomerId: null,
    rzpSubscriptionId: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    isActive: () => true,
    isPrepaid: () => (overrides?.billingMode ?? 'prepaid') === 'prepaid',
    isPostpaid: () => (overrides?.billingMode ?? 'prepaid') === 'postpaid',
    isExpired: () => false,
  } as unknown as Subscription;
}

function makeWalletRecord(monthly: number, rollover: number, topup: number, frozen = false) {
  return {
    id: 'wallet-id-1',
    user_id: 'user-1',
    monthly_credits_remaining: monthly,
    rollover_credits_remaining: rollover,
    rollover_expires_at: rollover > 0 ? new Date('2026-08-27') : null,
    topup_credits_remaining: topup,
    frozen,
    updated_at: new Date(),
  };
}

function makeSubRecord(overrides: Partial<{ paygMonthlyCap: number; billingMode: 'prepaid' | 'postpaid'; paygEnabled: boolean }> = {}) {
  return {
    id: 'sub-id-1',
    user_id: 'user-1',
    plan_id: 'plan-business',
    billing_mode: overrides.billingMode ?? 'prepaid',
    provider: 'dodo',
    status: 'active' as const,
    current_period_start: new Date('2026-07-01'),
    current_period_end: new Date('2026-08-01'),
    payg_enabled: overrides.paygEnabled ?? false,
    payg_monthly_cap_cents: overrides.paygMonthlyCap ?? 0,
    cancel_at_period_end: false,
    created_at: new Date(),
    updated_at: new Date(),
  };
}

function makeFakeClient(): PoolClient {
  return {} as PoolClient;
}

function getMockRepo(): ReturnType<typeof vi.fn> & Record<string, ReturnType<typeof vi.fn>> {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as any;
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

// ── resetMonthlyCredits — rollover carry (plan §14.5) ─────────────────────────

describe('WalletService.resetMonthlyCredits — credit rollover (plan §14.5)', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as any, fakeLogger);
    fakeClient = makeFakeClient();
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
  });

  it('Business (1-month rollover): carries 40 leftover into rollover instead of discarding, grants 300 new monthly', async () => {
    await service.resetMonthlyCredits({
      userId: 'user-biz',
      subscriptionId: 'sub-biz',
      credits: 300,
      walletId: 'wallet-biz',
      previousMonthlyRemaining: 40,
      creditRolloverMonths: 1,
    });

    // Repo mutations: rollover added (not overwritten), monthly reset to the new grant.
    expect(getMockRepo().addRolloverCredits).toHaveBeenCalledTimes(1);
    const [userId, amount, expiresAt, client] = getMockRepo().addRolloverCredits.mock.calls[0];
    expect(userId).toBe('user-biz');
    expect(amount).toBe(40);
    expect(client).toBe(fakeClient);
    // ~1 month out from "now" (allow a few seconds of test-execution slack).
    const expectedExpiry = new Date();
    expectedExpiry.setUTCMonth(expectedExpiry.getUTCMonth() + 1);
    expect(Math.abs(expiresAt.getTime() - expectedExpiry.getTime())).toBeLessThan(5000);

    expect(getMockRepo().resetMonthlyCredits).toHaveBeenCalledWith('user-biz', 300, fakeClient);

    // Ledger: debit 40 (out of monthly) + credit 40 (into rollover) + credit 300 (new grant).
    const calls = getMockRepo().insertLedgerTransaction.mock.calls;
    expect(calls.length).toBe(3);
    expect(calls[0][0]).toEqual(expect.objectContaining({
      direction: 'debit',
      transactionType: 'monthly_credit_rollover',
      amountCredits: 40,
      creditSource: 'monthly',
    }));
    expect(calls[1][0]).toEqual(expect.objectContaining({
      direction: 'credit',
      transactionType: 'monthly_credit_rollover',
      amountCredits: 40,
    }));
    expect(calls[2][0]).toEqual(expect.objectContaining({
      direction: 'credit',
      transactionType: 'subscription_credit_reset',
      amountCredits: 300,
    }));

    // No monthly_credit_reset_discard entry when rollover applies.
    expect(calls.some((c: any) => c[0].transactionType === 'monthly_credit_reset_discard')).toBe(false);

    // Ledger reconciles: net signed sum equals the real wallet-total delta
    // (monthly 40->300 = +260, rollover +40) = +300.
    const netLedger = calls.reduce((sum: number, c: any) => {
      const entry = c[0];
      return sum + (entry.direction === 'credit' ? entry.amountCredits : -entry.amountCredits);
    }, 0);
    expect(netLedger).toBe(300);
  });

  it('Pro (0-month rollover): discards the 40 leftover exactly as before, no rollover call', async () => {
    await service.resetMonthlyCredits({
      userId: 'user-pro',
      subscriptionId: 'sub-pro',
      credits: 100,
      walletId: 'wallet-pro',
      previousMonthlyRemaining: 40,
      creditRolloverMonths: 0,
    });

    expect(getMockRepo().addRolloverCredits).not.toHaveBeenCalled();

    const calls = getMockRepo().insertLedgerTransaction.mock.calls;
    expect(calls.length).toBe(2);
    expect(calls[0][0]).toEqual(expect.objectContaining({
      direction: 'debit',
      transactionType: 'monthly_credit_reset_discard',
      amountCredits: 40,
      creditSource: 'monthly',
    }));
    expect(calls[1][0]).toEqual(expect.objectContaining({
      direction: 'credit',
      transactionType: 'subscription_credit_reset',
      amountCredits: 100,
    }));
  });

  it('omitting creditRolloverMonths behaves exactly like 0 (backward compatible default)', async () => {
    await service.resetMonthlyCredits({
      userId: 'user-legacy',
      subscriptionId: 'sub-legacy',
      credits: 100,
      walletId: 'wallet-legacy',
      previousMonthlyRemaining: 15,
      // creditRolloverMonths intentionally omitted — existing billing.service.ts
      // call sites don't pass it yet.
    });

    expect(getMockRepo().addRolloverCredits).not.toHaveBeenCalled();
    const calls = getMockRepo().insertLedgerTransaction.mock.calls;
    expect(calls[0][0].transactionType).toBe('monthly_credit_reset_discard');
  });

  it('accumulates rollover across two renewals rather than overwriting, and each carry stays a one-month window', async () => {
    // Fake timers so the two renewals land at deterministic, distinct instants
    // instead of racing real-clock resolution (two `resetMonthlyCredits` calls
    // back-to-back can otherwise both read the same `Date.now()` millisecond).
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-01T00:00:00.000Z'));

      // First renewal: 40 leftover carried.
      await service.resetMonthlyCredits({
        userId: 'user-biz2',
        subscriptionId: 'sub-biz2',
        credits: 300,
        walletId: 'wallet-biz2',
        previousMonthlyRemaining: 40,
        creditRolloverMonths: 1,
      });
      const [, firstAmount, firstExpiry] = getMockRepo().addRolloverCredits.mock.calls[0];
      expect(firstAmount).toBe(40);
      expect((firstExpiry as Date).toISOString()).toBe('2026-08-01T00:00:00.000Z'); // exactly 1 month out

      // Clear call history on the specific mocks only (NOT vi.clearAllMocks() —
      // that would also wipe the BillingRepository constructor mock's
      // `mock.results`, which getMockRepo() depends on to find the current
      // instance without re-constructing `service`).
      getMockRepo().addRolloverCredits.mockClear();
      getMockRepo().insertLedgerTransaction.mockClear();
      getMockRepo().resetMonthlyCredits.mockClear();

      // Second renewal, a month later: another 25 leftover carried. The repo
      // call passes only the NEW increment (25) — accumulation into the
      // existing rollover balance is `addRolloverCredits`'s job
      // (`rollover_credits_remaining + $1`, verified at the SQL level in
      // billing.repository.rollover.test.ts), not something wallet.service.ts
      // computes by re-reading a running total.
      vi.setSystemTime(new Date('2026-08-01T00:00:00.000Z'));
      await service.resetMonthlyCredits({
        userId: 'user-biz2',
        subscriptionId: 'sub-biz2',
        credits: 300,
        walletId: 'wallet-biz2',
        previousMonthlyRemaining: 25,
        creditRolloverMonths: 1,
      });

      expect(getMockRepo().addRolloverCredits).toHaveBeenCalledTimes(1);
      const [, secondAmount, secondExpiry] = getMockRepo().addRolloverCredits.mock.calls[0];
      expect(secondAmount).toBe(25); // increment, not a cumulative 65 — accumulation happens in the DB via `+ $1`
      expect(secondAmount).not.toBe(65);

      // The second carry's expiry is reset to exactly 1 month from ITS OWN
      // renewal time, not extended further out from the first renewal's
      // expiry — "never exceeds one month of carry" per touch.
      expect((secondExpiry as Date).toISOString()).toBe('2026-09-01T00:00:00.000Z');
      expect((secondExpiry as Date).getTime()).not.toBe((firstExpiry as Date).getTime());
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── deductCredits — deduction order: monthly -> rollover -> topup -> PAYG ────

describe('WalletService.deductCredits — rollover deduction order (plan §14.5)', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as any, fakeLogger);
    fakeClient = makeFakeClient();
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(makeSubRecord());
  });

  it('draws monthly -> rollover -> topup in that order: 5/5/5 available, 12 needed -> 5/5/2', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(5, 5, 5));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makePlan(),
      actionType: 'full_web_app',
      baseCreditCost: 12,
    });

    expect(result.success).toBe(true);
    expect(result.monthly_used).toBe(5);
    expect(result.rollover_used).toBe(5);
    expect(result.topup_used).toBe(2);
    expect(result.payg_used).toBe(0);
    expect(result.credits_deducted).toBe(12);

    expect(getMockRepo().deductMonthlyCredits).toHaveBeenCalledWith('user-1', 5, fakeClient);
    expect(getMockRepo().deductRolloverCredits).toHaveBeenCalledWith('user-1', 5, fakeClient);
    expect(getMockRepo().deductTopupCredits).toHaveBeenCalledWith('user-1', 2, fakeClient);
  });

  it('skips rollover entirely when monthly alone covers the cost', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(50, 20, 0));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makePlan(),
      actionType: 'new_page',
      baseCreditCost: 3,
    });

    expect(result.success).toBe(true);
    expect(result.monthly_used).toBe(3);
    expect(result.rollover_used).toBe(0);
    expect(result.billed_via).toBe('monthly');
    expect(getMockRepo().deductRolloverCredits).not.toHaveBeenCalled();
  });

  it('draws from rollover when monthly is empty, before touching topup', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 8, 10));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makePlan(),
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(true);
    expect(result.monthly_used).toBe(0);
    expect(result.rollover_used).toBe(5);
    expect(result.topup_used).toBe(0);
    expect(getMockRepo().deductTopupCredits).not.toHaveBeenCalled();
  });

  it('falls through to PAYG (whole charge, none of the three buckets touched) when combined normal-rate balance is insufficient', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(2, 1, 1)); // total 4 < base 10
    getMockRepo().sumPaygCreditsInPeriod.mockResolvedValue(0);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(
      makeSubRecord({ billingMode: 'postpaid', paygEnabled: true, paygMonthlyCap: 100000 }),
    );

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription({ billingMode: 'postpaid', paygEnabled: true, paygMonthlyCap: 100000 }),
      plan: makePlan({ paygMultiplier: 1.5 }),
      actionType: 'full_mobile_app',
      baseCreditCost: 10, // explicit — overrides the action-type table, isRevision is not set
    });

    expect(result.success).toBe(true);
    expect(result.billed_via).toBe('payg');
    expect(result.monthly_used).toBe(0);
    expect(result.rollover_used).toBe(0);
    expect(result.topup_used).toBe(0);
    expect(result.payg_used).toBe(15); // ceil(10 * 1.5)
    expect(getMockRepo().deductMonthlyCredits).not.toHaveBeenCalled();
    expect(getMockRepo().deductRolloverCredits).not.toHaveBeenCalled();
    expect(getMockRepo().deductTopupCredits).not.toHaveBeenCalled();
  });

  it('records the rollover breakdown in ledger metadata when rollover is used', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(5, 5, 5));

    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makePlan(),
      actionType: 'full_web_app',
      baseCreditCost: 12,
    });

    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCredits: 12,
        direction: 'debit',
        metadata: expect.objectContaining({ rollover_used: 5 }),
      }),
    );
  });
});

// ── Ledger reconciliation across carry + deduction (plan §14.5) ──────────────

describe('WalletService — ledger reconciles across a carry and a deduction', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as any, fakeLogger);
    fakeClient = makeFakeClient();
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(makeSubRecord());
  });

  it('SUM(direction-signed amount_credits) equals the real wallet-total delta for a carry followed by a deduction', async () => {
    // Wallet starts at monthly=40, rollover=0, topup=0.
    // Step 1: renewal carries the 40 leftover, grants 300 new monthly.
    await service.resetMonthlyCredits({
      userId: 'user-1',
      subscriptionId: 'sub-1',
      credits: 300,
      walletId: 'wallet-1',
      previousMonthlyRemaining: 40,
      creditRolloverMonths: 1,
    });
    // Real wallet state after step 1: monthly=300, rollover=40, topup=0. Total=340.

    // Step 2: a deduction of 45, wallet now reads monthly=300, rollover=40, topup=0
    // (mock reflects the post-carry state for the FOR UPDATE read).
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(300, 40, 0));
    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makePlan(),
      actionType: 'full_mobile_app',
      baseCreditCost: 45,
    });
    // Real wallet state after step 2: monthly=255, rollover=40, topup=0 (monthly-first). Total=295.

    const allLedgerCalls = getMockRepo().insertLedgerTransaction.mock.calls;
    const netLedger = allLedgerCalls.reduce((sum: number, c: any) => {
      const entry = c[0];
      return sum + (entry.direction === 'credit' ? entry.amountCredits : -entry.amountCredits);
    }, 0);

    // Expected real wallet-total delta across both operations, starting from
    // the pre-carry total of 40 (monthly) + 0 (rollover) + 0 (topup):
    //   after carry:      340 (delta +300 from the initial 40)
    //   after deduction:  295 (delta -45)
    // Net delta from the initial 40 = 300 - 45 = 255. Ledger net (excluding
    // the pre-existing 40, which predates these two calls and was never
    // itself re-recorded) must equal that same 255.
    expect(netLedger).toBe(255);
  });
});
