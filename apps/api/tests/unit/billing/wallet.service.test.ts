// Unit tests for WalletService — credit deduction priority, PAYG logic, cap enforcement

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

// ── Mock BillingRepository ────────────────────────────────────────────────────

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
    deductTopupCredits:                       vi.fn().mockResolvedValue(undefined),
    addTopupCredits:                          vi.fn().mockResolvedValue(undefined),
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

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeProPlan(overrides?: Partial<{
  supportsPayg: boolean;
  paygMultiplier: number;
  paygDollarRateCents: number;
}>): Plan {
  return {
    id: 'plan-pro',
    code: 'pro',
    name: 'Pro',
    monthlyPriceUsd: 2500,
    annualMonthlyPriceUsd: 2000,
    monthlyCredits: 100,
    topupRateTier: 'mid',
    paygMultiplier: overrides?.paygMultiplier ?? 1.5,
    paygDollarRateCents: overrides?.paygDollarRateCents ?? 38,
    supportsMobile: true,
    supportsPrivateProjects: true,
    supportsPayg: overrides?.supportsPayg ?? true,
    maxDomains: 3,
    maxTeamMembers: 3,
    hasAdminPanel: true,
    hasAdvancedAdminPanel: false,
    hasRbac: false,
    hasAdvancedAnalytics: false,
    isActive: true,
    createdAt: new Date(),
    toDto: vi.fn(),
    topupRateCentsPerCredit: vi.fn().mockReturnValue(28),
  } as unknown as Plan;
}

function makeFreePlan(): Plan {
  return {
    ...makeProPlan(),
    code: 'free',
    name: 'Free',
    supportsPayg: false,
    paygMultiplier: 2.0,
    paygDollarRateCents: 50,
  } as unknown as Plan;
}

function makeSubscription(overrides?: Partial<{
  billingMode: 'prepaid' | 'postpaid';
  paygEnabled: boolean;
  paygMonthlyCap: number;
  status: string;
}>): Subscription {
  return {
    id: 'sub-id-1',
    userId: 'user-1',
    planId: 'plan-pro',
    billingMode: overrides?.billingMode ?? 'prepaid',
    provider: 'dodo',
    status: overrides?.status ?? 'active',
    currentPeriodStart: new Date('2026-03-01'),
    currentPeriodEnd: new Date('2026-04-01'),
    paygEnabled: overrides?.paygEnabled ?? false,
    paygMonthlyCap: overrides?.paygMonthlyCap ?? 0,
    cancelAtPeriodEnd: false,
    rzpCustomerId: null,
    rzpSubscriptionId: null,
    stripeCustomerId: 'cus_test',
    stripeSubscriptionId: 'sub_test',
    createdAt: new Date(),
    updatedAt: new Date(),
    isActive: () => true,
    isPrepaid: () => (overrides?.billingMode ?? 'prepaid') === 'prepaid',
    isPostpaid: () => (overrides?.billingMode ?? 'prepaid') === 'postpaid',
    isExpired: () => false,
  } as unknown as Subscription;
}

function makeWalletRecord(monthly: number, topup: number, frozen = false) {
  return {
    id: 'wallet-id-1',
    user_id: 'user-1',
    monthly_credits_remaining: monthly,
    topup_credits_remaining: topup,
    frozen,
    updated_at: new Date(),
  };
}

function makeSubRecord(overrides: Partial<{
  paygMonthlyCap: number;
  billingMode: 'prepaid' | 'postpaid';
  paygEnabled: boolean;
}> = {}) {
  return {
    id: 'sub-id-1',
    user_id: 'user-1',
    plan_id: 'plan-pro',
    billing_mode: overrides.billingMode ?? 'prepaid',
    provider: 'dodo',
    rzp_customer_id: null,
    rzp_subscription_id: null,
    rzp_payment_link_id: null,
    stripe_customer_id: 'cus_test',
    stripe_subscription_id: 'sub_test',
    stripe_checkout_session_id: null,
    stripe_default_payment_method_id: null,
    status: 'active' as const,
    current_period_start: new Date('2026-03-01'),
    current_period_end: new Date('2026-04-01'),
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

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('WalletService.deductCredits', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as any, fakeLogger);
    fakeClient = makeFakeClient();
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
    // I4: every deduction now re-reads the subscription with FOR UPDATE so the
    // PAYG cap check is atomic. Default to a generic prepaid record; PAYG tests
    // override with non-zero cap / postpaid mode below.
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(makeSubRecord());
  });

  // ── Happy path: monthly credits ─────────────────────────────────────────────

  it('deducts from monthly credits when balance is sufficient', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(50, 0));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'new_page', // base cost = 3
      baseCreditCost: 3,
    });

    expect(result.success).toBe(true);
    expect(result.credits_deducted).toBe(3);
    expect(result.billed_via).toBe('monthly');
    expect(result.monthly_used).toBe(3);
    expect(result.topup_used).toBe(0);
    expect(getMockRepo().deductMonthlyCredits).toHaveBeenCalledWith('user-1', 3, fakeClient);
    expect(getMockRepo().commitTransaction).toHaveBeenCalled();
  });

  // ── Happy path: topup credits only ─────────────────────────────────────────

  it('deducts from topup credits when monthly is empty', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 50));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'new_page',
      baseCreditCost: 3,
    });

    expect(result.success).toBe(true);
    expect(result.billed_via).toBe('topup');
    expect(result.topup_used).toBe(3);
    expect(getMockRepo().deductTopupCredits).toHaveBeenCalledWith('user-1', 3, fakeClient);
  });

  // ── Happy path: partial monthly + topup ────────────────────────────────────

  it('splits deduction across monthly and topup when monthly is partial', async () => {
    // Monthly has 2, topup has 10, need 5 → use 2 monthly + 3 topup
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(2, 10));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(true);
    expect(result.billed_via).toBe('topup');
    expect(result.monthly_used).toBe(2);
    expect(result.topup_used).toBe(3);
    expect(getMockRepo().deductMonthlyCredits).toHaveBeenCalledWith('user-1', 2, fakeClient);
    expect(getMockRepo().deductTopupCredits).toHaveBeenCalledWith('user-1', 3, fakeClient);
  });

  // ── Insufficient credits: prepaid ───────────────────────────────────────────

  it('returns NOT_ENOUGH_CREDITS for prepaid user with zero balance', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 0));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription({ billingMode: 'prepaid' }),
      plan: makeProPlan({ supportsPayg: false }),
      actionType: 'new_component',
      baseCreditCost: 2,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('NOT_ENOUGH_CREDITS');
    expect(getMockRepo().rollbackTransaction).toHaveBeenCalled();
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
  });

  // ── Insufficient credits: free plan PAYG not available ─────────────────────

  it('returns PAYG_NOT_AVAILABLE for free plan when credits are exhausted', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 0));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription({ billingMode: 'prepaid', paygEnabled: false }),
      plan: makeFreePlan(),
      actionType: 'new_component',
      baseCreditCost: 2,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('PAYG_NOT_AVAILABLE');
  });

  // ── PAYG overflow: postpaid ─────────────────────────────────────────────────

  it('uses PAYG overflow for postpaid user when credits exhausted', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 0));
    getMockRepo().sumPaygCreditsInPeriod.mockResolvedValue(0); // no prior PAYG usage
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(
      makeSubRecord({ billingMode: 'postpaid', paygEnabled: true, paygMonthlyCap: 100000 }),
    );

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription({ billingMode: 'postpaid', paygEnabled: true, paygMonthlyCap: 100000 }),
      plan: makeProPlan({ paygMultiplier: 1.5 }),
      actionType: 'new_page', // base = 3, PAYG = ceil(3 * 1.5) = 5
      baseCreditCost: 3,
    });

    expect(result.success).toBe(true);
    expect(result.billed_via).toBe('payg');
    expect(result.payg_used).toBe(5); // ceil(3 * 1.5)
    expect(result.payg_multiplier).toBe(1.5);
  });

  // ── PAYG cap enforcement ────────────────────────────────────────────────────

  it('returns PAYG_CAP_EXCEEDED when postpaid cap is reached', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 0));

    // Already used 100 PAYG credits at 38 cents = 3800 cents
    // Cap is 4000 cents; new action needs ceil(5*1.5)=8 credits = 304 cents, total would be 4104 > 4000
    getMockRepo().sumPaygCreditsInPeriod.mockResolvedValue(100);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(
      makeSubRecord({ billingMode: 'postpaid', paygEnabled: true, paygMonthlyCap: 4000 }),
    );

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription({
        billingMode: 'postpaid',
        paygEnabled: true,
        paygMonthlyCap: 4000, // $40.00 cap
      }),
      plan: makeProPlan({ paygMultiplier: 1.5, paygDollarRateCents: 38 }),
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('PAYG_CAP_EXCEEDED');
  });

  // Audit-2026-05-06 HIGH: cap=0 means "PAYG disabled" (deny), not "unlimited".
  // Previously the cap check was `cap > 0 && used + new > cap`, which let
  // `cap = 0` skip the check entirely and grant uncapped PAYG charges. Now we
  // treat cap=0 as an explicit deny so a postpaid user who never configured a
  // cap (the default at creation time) cannot rack up unbounded charges.
  it('rejects PAYG when cap is 0 (cap=0 means disabled, not unlimited)', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 0));
    getMockRepo().sumPaygCreditsInPeriod.mockResolvedValue(0);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(
      makeSubRecord({ billingMode: 'postpaid', paygEnabled: true, paygMonthlyCap: 0 }),
    );

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription({
        billingMode: 'postpaid',
        paygEnabled: true,
        paygMonthlyCap: 0,
      }),
      plan: makeProPlan({ paygMultiplier: 1.5 }),
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('PAYG_CAP_EXCEEDED');
    expect(getMockRepo().rollbackTransaction).toHaveBeenCalled();
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
  });

  it('allows PAYG when cap is positive and usage is below cap', async () => {
    // Sanity: positive cap still admits PAYG so the deny only triggers on cap=0.
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 0));
    getMockRepo().sumPaygCreditsInPeriod.mockResolvedValue(0);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(
      makeSubRecord({ billingMode: 'postpaid', paygEnabled: true, paygMonthlyCap: 50000 }),
    );

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription({ billingMode: 'postpaid', paygEnabled: true, paygMonthlyCap: 50000 }),
      plan: makeProPlan({ paygMultiplier: 1.5 }),
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(true);
    expect(result.billed_via).toBe('payg');
  });

  // ── Wallet not found ────────────────────────────────────────────────────────

  it('returns NOT_ENOUGH_CREDITS when wallet does not exist', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(null);

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'small_edit',
      baseCreditCost: 1,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('NOT_ENOUGH_CREDITS');
  });

  // ── Transaction safety ──────────────────────────────────────────────────────

  it('rolls back on DB error during deduction', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(50, 0));
    getMockRepo().deductMonthlyCredits.mockRejectedValue(new Error('DB error'));

    await expect(
      service.deductCredits({
        userId: 'user-1',
        subscription: makeSubscription(),
        plan: makeProPlan(),
        actionType: 'small_edit',
        baseCreditCost: 1,
      }),
    ).rejects.toThrow('DB error');

    expect(getMockRepo().rollbackTransaction).toHaveBeenCalled();
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
  });

  // ── Ledger and usage event recording ───────────────────────────────────────

  it('inserts a ledger transaction and usage event on successful deduction', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(50, 0));

    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'new_component',
      baseCreditCost: 2,
      appId: 'app-uuid-1',
    });

    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        amountCredits: 2,
        direction: 'debit',
        creditSource: 'monthly',
        client: fakeClient,
      }),
    );

    expect(getMockRepo().insertUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        actionType: 'new_component',
        baseCredits: 2,
        creditsCharged: 2,
        billedVia: 'monthly',
        client: fakeClient,
      }),
    );
  });

  // ── What the charge was FOR ────────────────────────────────────────────────
  //
  // Every generation charge in production was written with reference_type and
  // reference_id BOTH NULL — 122 of 122 rows on 2026-08-02. The ledger recorded
  // that money moved and nothing about what it bought, and the usage panel had
  // to guess a generation's credits from a project + time-window correlation.

  it('references the GENERATION a generation charge paid for', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(50, 0));

    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'full_web_app',
      baseCreditCost: 2,
      projectId: 'proj-uuid-1',
      generationId: 'gen-uuid-1',
    });

    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceType: 'generation',
        referenceId: 'gen-uuid-1',
      }),
    );
    // And the same id on usage_events, which is what makes the panel's credits
    // figure an exact join instead of a correlation.
    expect(getMockRepo().insertUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({ generationId: 'gen-uuid-1' }),
    );
  });

  it('references the generation for a REVISION charge too, not just a fresh build', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(50, 0));

    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'revision',
      baseCreditCost: 2,
      projectId: 'proj-uuid-1',
      generationId: 'gen-uuid-2',
    });

    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceType: 'generation',
        referenceId: 'gen-uuid-2',
      }),
    );
    expect(getMockRepo().insertUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({ generationId: 'gen-uuid-2' }),
    );
  });

  it('keeps the app reference when there is no generation, and never loses the app', async () => {
    // The generation is the more specific unit of work, so it wins the
    // reference columns — but an app-scoped charge must not become
    // unattributable, and an app that had one must still be recoverable.
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(50, 0));

    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'new_component',
      baseCreditCost: 2,
      appId: 'app-uuid-1',
    });

    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ referenceType: 'app', referenceId: 'app-uuid-1' }),
    );

    getMockRepo().insertLedgerTransaction.mockClear();
    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'new_component',
      baseCreditCost: 2,
      appId: 'app-uuid-1',
      generationId: 'gen-uuid-3',
    });

    const args = getMockRepo().insertLedgerTransaction.mock.calls[0]![0] as {
      referenceType: string;
      referenceId: string;
      metadata: Record<string, unknown>;
    };
    expect(args.referenceType).toBe('generation');
    expect(args.referenceId).toBe('gen-uuid-3');
    expect(args.metadata.app_id).toBe('app-uuid-1');
  });
});

// ─── WalletService.resetMonthlyCredits ───────────────────────────────────────

describe('WalletService.resetMonthlyCredits', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as any, fakeLogger);
    fakeClient = makeFakeClient();
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
  });

  it('resets monthly credits and inserts credit ledger entry', async () => {
    await service.resetMonthlyCredits({
      userId: 'user-1',
      subscriptionId: 'sub-1',
      credits: 100,
      walletId: 'wallet-1',
    });

    expect(getMockRepo().resetMonthlyCredits).toHaveBeenCalledWith('user-1', 100, fakeClient);
    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        amountCredits: 100,
        direction: 'credit',
        transactionType: 'subscription_credit_reset',
        creditSource: 'monthly',
      }),
    );
    expect(getMockRepo().commitTransaction).toHaveBeenCalled();
  });

  it('rolls back on error', async () => {
    getMockRepo().resetMonthlyCredits.mockRejectedValue(new Error('DB fail'));

    await expect(
      service.resetMonthlyCredits({
        userId: 'user-1',
        subscriptionId: 'sub-1',
        credits: 100,
        walletId: 'wallet-1',
      }),
    ).rejects.toThrow('DB fail');

    expect(getMockRepo().rollbackTransaction).toHaveBeenCalled();
  });

  it('uses provided client and skips internal transaction management', async () => {
    const outerClient = makeFakeClient();
    await service.resetMonthlyCredits({
      userId: 'user-2',
      subscriptionId: 'sub-2',
      credits: 50,
      walletId: 'wallet-2',
      client: outerClient,
    });

    expect(getMockRepo().resetMonthlyCredits).toHaveBeenCalledWith('user-2', 50, outerClient);
    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-2', amountCredits: 50, client: outerClient }),
    );
    expect(getMockRepo().beginTransaction).not.toHaveBeenCalled();
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
  });

  // I5: when there are leftover monthly credits the caller passes
  // `previousMonthlyRemaining` and we must write a `monthly_credit_reset_discard`
  // debit before the `subscription_credit_reset` credit. Without the discard,
  // SUM(direction-signed amount_credits) drifts from the wallet balance.
  it('writes a monthly_credit_reset_discard ledger entry for leftover credits before reset', async () => {
    await service.resetMonthlyCredits({
      userId: 'user-3',
      subscriptionId: 'sub-3',
      credits: 100,
      walletId: 'wallet-3',
      previousMonthlyRemaining: 22, // 22 credits leftover from last period
    });

    const calls = getMockRepo().insertLedgerTransaction.mock.calls;
    expect(calls.length).toBe(2);
    // First entry: discard
    expect(calls[0][0]).toEqual(expect.objectContaining({
      direction: 'debit',
      transactionType: 'monthly_credit_reset_discard',
      amountCredits: 22,
      creditSource: 'monthly',
    }));
    // Second entry: new monthly grant
    expect(calls[1][0]).toEqual(expect.objectContaining({
      direction: 'credit',
      transactionType: 'subscription_credit_reset',
      amountCredits: 100,
    }));
  });

  it('does not write a discard entry when previousMonthlyRemaining is 0', async () => {
    await service.resetMonthlyCredits({
      userId: 'user-4',
      subscriptionId: 'sub-4',
      credits: 100,
      walletId: 'wallet-4',
      previousMonthlyRemaining: 0,
    });

    const calls = getMockRepo().insertLedgerTransaction.mock.calls;
    expect(calls.length).toBe(1);
    expect(calls[0][0].transactionType).toBe('subscription_credit_reset');
  });
});

// ─── I6: atomic revision number via advisory lock ────────────────────────────

describe('WalletService.deductCredits — I6 atomic revision number', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as any, fakeLogger);
    fakeClient = makeFakeClient();
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(makeSubRecord());
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(100, 0));
  });

  it('takes pg_advisory_xact_lock(hashtext(app_id)) before counting revisions', async () => {
    getMockRepo().countRevisionsForAppLocked.mockResolvedValue(2); // existing revisions: rev 1 and rev 2 → next is 3

    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'revision',
      baseCreditCost: 0,           // service must recompute under lock
      appId: 'app-uuid-X',
      isRevision: true,
    });

    expect(getMockRepo().acquireRevisionAdvisoryLock).toHaveBeenCalledWith('app-uuid-X', fakeClient);
    expect(getMockRepo().countRevisionsForAppLocked).toHaveBeenCalledWith('user-1', 'app-uuid-X', fakeClient);
    expect(getMockRepo().commitTransaction).toHaveBeenCalled();
  });

  it('does not take the advisory lock for non-revision actions', async () => {
    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'new_page',
      baseCreditCost: 3,
    });
    expect(getMockRepo().acquireRevisionAdvisoryLock).not.toHaveBeenCalled();
  });
});

// Audit-2026-05-06 MEDIUM: a past_due subscription must NOT allow further
// deductions. The previous behaviour let a user whose card failed continue
// consuming monthly + topup + PAYG credits indefinitely until ops manually
// flipped the row to expired or a successor webhook arrived.
describe('WalletService.deductCredits — Audit MEDIUM: past_due rejects', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as any, fakeLogger);
    fakeClient = makeFakeClient();
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
  });

  it('returns SUBSCRIPTION_PAST_DUE and rolls back when subscription is past_due', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(100, 50));
    // Subscription row that comes back FOR UPDATE has status=past_due.
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue({
      ...makeSubRecord(),
      status: 'past_due',
    });

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'new_page',
      baseCreditCost: 3,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('SUBSCRIPTION_PAST_DUE');
    expect(getMockRepo().deductMonthlyCredits).not.toHaveBeenCalled();
    expect(getMockRepo().deductTopupCredits).not.toHaveBeenCalled();
    expect(getMockRepo().rollbackTransaction).toHaveBeenCalled();
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
  });

  it('does not write a ledger entry or usage event when past_due short-circuits', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(100, 50));
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue({
      ...makeSubRecord(),
      status: 'past_due',
    });

    await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'small_edit',
      baseCreditCost: 1,
    });

    expect(getMockRepo().insertLedgerTransaction).not.toHaveBeenCalled();
    expect(getMockRepo().insertUsageEvent).not.toHaveBeenCalled();
  });
});

// ─── I3: WALLET_FROZEN error code on dispute-frozen wallet ──────────────────

describe('WalletService.deductCredits — I3 frozen wallet', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as any, fakeLogger);
    fakeClient = makeFakeClient();
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(makeSubRecord());
  });

  it('returns WALLET_FROZEN and rolls back when wallet.frozen is true', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(100, 50, true));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'new_page',
      baseCreditCost: 3,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('WALLET_FROZEN');
    expect(getMockRepo().deductMonthlyCredits).not.toHaveBeenCalled();
    expect(getMockRepo().rollbackTransaction).toHaveBeenCalled();
  });
});

// ─── WalletService.addTopupCredits ────────────────────────────────────────────

describe('WalletService.addTopupCredits', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as any, fakeLogger);
    fakeClient = makeFakeClient();
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
  });

  it('adds credits and inserts topup_purchase ledger entry', async () => {
    await service.addTopupCredits({
      userId: 'user-1',
      walletId: 'wallet-1',
      subscriptionId: 'sub-1',
      credits: 50,
    });

    expect(getMockRepo().addTopupCredits).toHaveBeenCalledWith('user-1', 50, fakeClient);
    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        amountCredits: 50,
        direction: 'credit',
        transactionType: 'topup_purchase',
        creditSource: 'topup',
      }),
    );
    expect(getMockRepo().commitTransaction).toHaveBeenCalled();
  });

  it('uses provided client and skips internal transaction management', async () => {
    const outerClient = makeFakeClient();
    await service.addTopupCredits({
      userId: 'user-2',
      walletId: 'wallet-2',
      subscriptionId: 'sub-2',
      credits: 30,
      client: outerClient,
    });

    expect(getMockRepo().addTopupCredits).toHaveBeenCalledWith('user-2', 30, outerClient);
    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-2', amountCredits: 30, client: outerClient }),
    );
    expect(getMockRepo().beginTransaction).not.toHaveBeenCalled();
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
  });
});
