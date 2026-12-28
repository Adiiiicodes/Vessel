// A wallet without a subscription, and a charge that only lands once.
//
// The first real generation this project ever ran (2026-08-27, $0.89 across 29
// LLM calls) finished with `NOT_ENOUGH_CREDITS` against a wallet holding
// 100,000 credits, and wrote no ledger row and no usage event. The user had no
// `subscriptions` row, and both layers of the deduction refused on that alone —
// `BillingService.deductCreditsForAction` before it read the wallet at all, and
// `WalletService.deductCredits` again inside the transaction.
//
// A subscription REFILLS a wallet. It is not what authorises spending one. The
// only thing it withholds when absent is PAYG overflow, which is a postpaid
// arrangement and needs a plan, a period and a cap. These tests pin that split,
// and pin the guard that still has to reject a genuinely empty wallet.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { Pool, PoolClient } from 'pg';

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
    findUsageEventForGenerationLocked:        vi.fn().mockResolvedValue(null),
    acquireRevisionAdvisoryLock:              vi.fn().mockResolvedValue(undefined),
    countRevisionsForAppLocked:               vi.fn().mockResolvedValue(0),
    deductMonthlyCredits:                     vi.fn().mockResolvedValue(undefined),
    deductRolloverCredits:                    vi.fn().mockResolvedValue(undefined),
    deductTopupCredits:                       vi.fn().mockResolvedValue(undefined),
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

/** The shape the T106 wallet actually had: credits in monthly, nothing else. */
function makeWalletRecord(monthly: number, topup = 0, rollover = 0) {
  return {
    id: 'wallet-id-1',
    user_id: 'user-1',
    monthly_credits_remaining: monthly,
    topup_credits_remaining: topup,
    rollover_credits_remaining: rollover,
    rollover_expires_at: rollover > 0 ? new Date('2026-10-01') : null,
    frozen: false,
    updated_at: new Date(),
  };
}

function makeSubRecord(status = 'active') {
  return {
    id: 'sub-id-1',
    user_id: 'user-1',
    plan_id: 'plan-pro',
    billing_mode: 'prepaid',
    provider: 'dodo',
    rzp_customer_id: null,
    rzp_subscription_id: null,
    rzp_payment_link_id: null,
    status,
    current_period_start: new Date('2026-08-01'),
    current_period_end: new Date('2026-09-01'),
    payg_enabled: false,
    payg_monthly_cap_cents: 0,
    cancel_at_period_end: false,
    created_at: new Date(),
    updated_at: new Date(),
  };
}

function makeSubscription(): Subscription {
  return { id: 'sub-id-1', userId: 'user-1', planId: 'plan-pro' } as unknown as Subscription;
}

function makeProPlan(): Plan {
  return {
    id: 'plan-pro',
    code: 'pro',
    supportsPayg: true,
    paygMultiplier: 1.5,
    paygDollarRateCents: 38,
  } as unknown as Plan;
}

/** A settled `usage_events` row — what a retried finalize must find. */
function makeSettledUsageEvent() {
  return {
    id: 'usage-already-there',
    user_id: 'user-1',
    app_id: null,
    project_id: 'proj-1',
    generation_id: 'gen-1',
    action_type: 'full_web_app',
    revision_number: null,
    base_credits: 7,
    payg_multiplier_applied: 1.0,
    credits_charged: 7,
    billed_via: 'monthly',
    llm_main_cost_cents: 20,
    llm_summary_cost_cents: null,
    llm_classifier_cost_cents: null,
    tokens_in: null,
    tokens_out: null,
    estimate_cents: null,
    estimate_source: null,
    created_at: new Date('2026-08-28T01:00:00Z'),
  };
}

function getMockRepo(): Record<string, ReturnType<typeof vi.fn>> {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1]!;
  return result.value as Record<string, ReturnType<typeof vi.fn>>;
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

// ── A wallet with no subscription is still spendable ─────────────────────────

describe('WalletService.deductCredits — wallet without a subscription', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as unknown as Pool, fakeLogger);
    fakeClient = {} as PoolClient;
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
    // The whole point: there is no subscriptions row for this user.
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(null);
    getMockRepo().findUsageEventForGenerationLocked.mockResolvedValue(null);
  });

  it('debits the monthly bucket — the T106 wallet, charged at last', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(100000));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'full_web_app',
      baseCreditCost: 5,
      projectId: 'proj-1',
      generationId: 'gen-1',
    });

    expect(result.success).toBe(true);
    expect(result.error_code).toBeUndefined();
    expect(result.credits_deducted).toBe(5);
    expect(result.billed_via).toBe('monthly');
    expect(result.monthly_used).toBe(5);
    expect(getMockRepo().deductMonthlyCredits).toHaveBeenCalledWith('user-1', 5, fakeClient);
    expect(getMockRepo().commitTransaction).toHaveBeenCalled();
  });

  it('drains a short wallet for a post-paid charge instead of charging nothing', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(4));

    const result = await service.deductCredits({
      userId: 'user-1', subscription: null, plan: null,
      actionType: 'full_web_app', baseCreditCost: 29, generationId: 'gen-1',
      allowPartial: true,
    });

    expect(result.success).toBe(true);
    expect(result.credits_deducted).toBe(4);
    expect(getMockRepo().deductMonthlyCredits).toHaveBeenCalledWith('user-1', 4, fakeClient);
  });

  it('still refuses a short wallet when the caller did not ask for a partial charge', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(4));

    const result = await service.deductCredits({
      userId: 'user-1', subscription: null, plan: null,
      actionType: 'full_web_app', baseCreditCost: 29, generationId: 'gen-1',
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('NOT_ENOUGH_CREDITS');
    expect(getMockRepo().deductMonthlyCredits).not.toHaveBeenCalled();
  });

  it('writes the ledger row with a NULL subscription, referencing the generation', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(100000));

    await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'full_web_app',
      baseCreditCost: 5,
      generationId: 'gen-1',
    });

    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        walletId: 'wallet-id-1',
        // Nullable column, and the FK would reject anything invented here.
        subscriptionId: null,
        amountCredits: 5,
        direction: 'debit',
        transactionType: 'generation_charge',
        creditSource: 'monthly',
        referenceType: 'run',
        referenceId: 'gen-1',
        client: fakeClient,
      }),
    );
  });

  it('writes the usage event — the ledger is never skipped for a real debit', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(100000));

    await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'full_web_app',
      baseCreditCost: 5,
      projectId: 'proj-1',
      generationId: 'gen-1',
      llmMainCostCents: 89,
    });

    expect(getMockRepo().insertUsageEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        projectId: 'proj-1',
        generationId: 'gen-1',
        actionType: 'full_web_app',
        baseCredits: 5,
        creditsCharged: 5,
        billedVia: 'monthly',
        llmMainCostCents: 89,
        client: fakeClient,
      }),
    );
  });

  it('draws from topup when that is the only bucket with money', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 40));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'new_page',
      baseCreditCost: 3,
    });

    expect(result.success).toBe(true);
    expect(result.billed_via).toBe('topup');
    expect(result.topup_used).toBe(3);
    expect(getMockRepo().deductTopupCredits).toHaveBeenCalledWith('user-1', 3, fakeClient);
    expect(getMockRepo().deductMonthlyCredits).not.toHaveBeenCalled();
  });

  it('keeps the soonest-to-expire-first cascade: monthly, then rollover, then topup', async () => {
    // 2 monthly + 3 rollover + 10 topup, charge 8 → 2 + 3 + 3.
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(2, 10, 3));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'full_mobile_app',
      baseCreditCost: 8,
    });

    expect(result.success).toBe(true);
    expect(result.monthly_used).toBe(2);
    expect(result.rollover_used).toBe(3);
    expect(result.topup_used).toBe(3);
    expect(result.billed_via).toBe('topup');
  });
});

// ── The guard that must NOT be weakened ──────────────────────────────────────

describe('WalletService.deductCredits — an empty wallet is still refused', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as unknown as Pool, fakeLogger);
    fakeClient = {} as PoolClient;
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(null);
    getMockRepo().findUsageEventForGenerationLocked.mockResolvedValue(null);
  });

  it('rejects a drained wallet with NOT_ENOUGH_CREDITS and writes nothing', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 0));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('NOT_ENOUGH_CREDITS');
    expect(result.credits_deducted).toBe(0);
    expect(getMockRepo().insertLedgerTransaction).not.toHaveBeenCalled();
    expect(getMockRepo().insertUsageEvent).not.toHaveBeenCalled();
    expect(getMockRepo().rollbackTransaction).toHaveBeenCalled();
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
  });

  it('rejects a wallet that is short by one credit — no partial draw', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(4, 0));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('NOT_ENOUGH_CREDITS');
    expect(getMockRepo().deductMonthlyCredits).not.toHaveBeenCalled();
  });

  it('still rejects when there is no wallet row at all', async () => {
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(null);

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('NOT_ENOUGH_CREDITS');
    expect(getMockRepo().rollbackTransaction).toHaveBeenCalled();
  });

  it('does not hand a subscription-less user PAYG overflow', async () => {
    // Empty wallet, and a plan that WOULD support PAYG if one were resolvable.
    // Without a subscription there is no period and no cap to charge against,
    // so the answer is the rejection, never an uncapped overflow charge.
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(0, 0));

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: makeProPlan(),
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('NOT_ENOUGH_CREDITS');
    expect(result.payg_used).toBe(0);
    expect(getMockRepo().sumPaygCreditsInPeriod).not.toHaveBeenCalled();
    expect(getMockRepo().insertLedgerTransaction).not.toHaveBeenCalled();
  });

  it('still rejects a past_due subscription, wallet balance or not', async () => {
    // The dispute/failed-card guard is orthogonal to this change and stays.
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(100000));
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(
      makeSubRecord('past_due'),
    );

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: makeSubscription(),
      plan: makeProPlan(),
      actionType: 'full_web_app',
      baseCreditCost: 5,
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('SUBSCRIPTION_PAST_DUE');
    expect(getMockRepo().deductMonthlyCredits).not.toHaveBeenCalled();
  });
});

// ── One generation, one charge ───────────────────────────────────────────────

describe('WalletService.deductCredits — idempotent per generation', () => {
  let service: WalletService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new WalletService({} as unknown as Pool, fakeLogger);
    fakeClient = {} as PoolClient;
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
    getMockRepo().findActiveSubscriptionByUserIdForUpdate.mockResolvedValue(null);
    getMockRepo().findWalletByUserIdForUpdate.mockResolvedValue(makeWalletRecord(100000));
  });

  it('replays the settled charge instead of debiting a second time', async () => {
    getMockRepo().findUsageEventForGenerationLocked.mockResolvedValue(makeSettledUsageEvent());

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'full_web_app',
      baseCreditCost: 5,
      generationId: 'gen-1',
    });

    // Success: the generation IS paid for. It just wasn't paid for here.
    expect(result.success).toBe(true);
    expect(result.already_deducted).toBe(true);
    expect(result.credits_deducted).toBe(7); // the ORIGINAL charge, not this one
    expect(result.billed_via).toBe('monthly');
    expect(result.monthly_used).toBe(0);
    expect(getMockRepo().deductMonthlyCredits).not.toHaveBeenCalled();
    expect(getMockRepo().deductTopupCredits).not.toHaveBeenCalled();
    expect(getMockRepo().insertLedgerTransaction).not.toHaveBeenCalled();
    expect(getMockRepo().insertUsageEvent).not.toHaveBeenCalled();
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
    expect(getMockRepo().rollbackTransaction).toHaveBeenCalled();
  });

  it('probes with the generation AND the action type, under the wallet lock', async () => {
    getMockRepo().findUsageEventForGenerationLocked.mockResolvedValue(null);

    await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'revision',
      baseCreditCost: 4,
      generationId: 'gen-7',
    });

    // One generation can carry a scroll-video clip charge as well as its own,
    // so the key has to be the pair, not the generation alone.
    expect(getMockRepo().findUsageEventForGenerationLocked).toHaveBeenCalledWith(
      'user-1',
      'gen-7',
      'revision',
      fakeClient,
    );
    // The lock comes first — the probe is only safe behind it.
    const lockOrder = getMockRepo().findWalletByUserIdForUpdate.mock.invocationCallOrder[0]!;
    const probeOrder = getMockRepo().findUsageEventForGenerationLocked.mock.invocationCallOrder[0]!;
    expect(probeOrder).toBeGreaterThan(lockOrder);
  });

  it('charges normally when no generation id is supplied — nothing to key on', async () => {
    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'scroll_video_clip',
      baseCreditCost: 23,
    });

    expect(result.success).toBe(true);
    expect(result.already_deducted).toBeUndefined();
    expect(getMockRepo().findUsageEventForGenerationLocked).not.toHaveBeenCalled();
    expect(getMockRepo().insertUsageEvent).toHaveBeenCalled();
  });

  it('charges a second, DIFFERENT generation for the same user', async () => {
    getMockRepo().findUsageEventForGenerationLocked.mockResolvedValue(null);

    const result = await service.deductCredits({
      userId: 'user-1',
      subscription: null,
      plan: null,
      actionType: 'full_web_app',
      baseCreditCost: 5,
      generationId: 'gen-2',
    });

    expect(result.success).toBe(true);
    expect(result.already_deducted).toBeUndefined();
    expect(result.credits_deducted).toBe(5);
    expect(getMockRepo().insertUsageEvent).toHaveBeenCalled();
  });
});
