import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findPlanByCode:                  vi.fn(),
    createSubscription:              vi.fn(),
    createWallet:                    vi.fn(),
    insertLedgerTransaction:         vi.fn(),
    findSubscriptionById:            vi.fn(),
    findExistingSubscriptionByUserId: vi.fn(),
    findWalletByUserId:              vi.fn(),
    updateSubscriptionStatus:        vi.fn().mockResolvedValue(undefined),
    attachGatewayIdsToSubscription:  vi.fn().mockResolvedValue(undefined),
    countryCodeExists:               vi.fn().mockResolvedValue(true),
    beginTransaction:                vi.fn(),
    commitTransaction:               vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:             vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({
    assignGatewayForUser: vi.fn().mockResolvedValue('dodo'),
  })),
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';

function getMockRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as {
    findPlanByCode:                  ReturnType<typeof vi.fn>;
    createSubscription:              ReturnType<typeof vi.fn>;
    createWallet:                    ReturnType<typeof vi.fn>;
    insertLedgerTransaction:         ReturnType<typeof vi.fn>;
    findSubscriptionById:            ReturnType<typeof vi.fn>;
    findExistingSubscriptionByUserId: ReturnType<typeof vi.fn>;
    findWalletByUserId:              ReturnType<typeof vi.fn>;
    updateSubscriptionStatus:        ReturnType<typeof vi.fn>;
    attachGatewayIdsToSubscription:  ReturnType<typeof vi.fn>;
    countryCodeExists:               ReturnType<typeof vi.fn>;
    beginTransaction:                ReturnType<typeof vi.fn>;
    commitTransaction:               ReturnType<typeof vi.fn>;
    rollbackTransaction:             ReturnType<typeof vi.fn>;
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const FREE_PLAN = {
  id: 'plan-free-id',
  code: 'free',
  name: 'Free',
  monthly_credits: 30,
  monthly_price_usd: 0,
  supports_payg: false,
  payg_dollar_rate_cents: 0,
};

const PAID_PLAN = {
  id: 'plan-pro-id',
  code: 'pro',
  name: 'Pro',
  monthly_credits: 100,
  monthly_price_usd: 2500,
  supports_payg: true,
  payg_dollar_rate_cents: 38,
};

const FAKE_SUB = {
  id: 'sub-id-1',
  user_id: 'user-1',
  plan_id: 'plan-free-id',
  billing_mode: 'prepaid',
  provider: 'dodo',
  status: 'active',
  payg_enabled: false,
  payg_monthly_cap_cents: 0,
  current_period_start: new Date(),
  current_period_end: new Date(),
};

const FAKE_WALLET = {
  id: 'wallet-id-1',
  user_id: 'user-1',
  monthly_credits_remaining: 30,
  topup_credits_remaining: 0,
  updated_at: new Date(),
};

describe('BillingService.createSubscription — free plan atomicity', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;

    const repo = getMockRepo();
    repo.findPlanByCode.mockResolvedValue(FREE_PLAN);
    repo.createSubscription.mockResolvedValue(FAKE_SUB);
    repo.createWallet.mockResolvedValue(FAKE_WALLET);
    repo.insertLedgerTransaction.mockResolvedValue({});
    repo.findSubscriptionById.mockResolvedValue(FAKE_SUB);
    repo.findExistingSubscriptionByUserId.mockResolvedValue(null);
    repo.findWalletByUserId.mockResolvedValue(null);
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('wraps createWallet and insertLedgerTransaction in a single transaction', async () => {
    await service.createSubscription('user-1', {
      plan_code: 'free',
      billing_mode: 'prepaid',
      country_code: 'IN',
    });

    const repo = getMockRepo();
    expect(repo.beginTransaction).toHaveBeenCalledOnce();
    expect(repo.createWallet).toHaveBeenCalledWith('user-1', FREE_PLAN.monthly_credits, fakeClient);
    expect(repo.insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        walletId: FAKE_WALLET.id,
        subscriptionId: FAKE_SUB.id,
        amountCredits: FREE_PLAN.monthly_credits,
        direction: 'credit',
        transactionType: 'subscription_credit_reset',
        creditSource: 'monthly',
        client: fakeClient,
      }),
    );
    expect(repo.commitTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.rollbackTransaction).not.toHaveBeenCalled();
  });

  it('rolls back and throws when insertLedgerTransaction fails, leaving no orphaned wallet', async () => {
    getMockRepo().insertLedgerTransaction.mockRejectedValue(new Error('ledger write failed'));

    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toThrow('ledger write failed');

    const repo = getMockRepo();
    expect(repo.rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.commitTransaction).not.toHaveBeenCalled();
  });

  it('rolls back and throws when createWallet fails', async () => {
    getMockRepo().createWallet.mockRejectedValue(new Error('wallet write failed'));

    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toThrow('wallet write failed');

    const repo = getMockRepo();
    expect(repo.rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.commitTransaction).not.toHaveBeenCalled();
    expect(repo.insertLedgerTransaction).not.toHaveBeenCalled();
  });

  it('does not open a transaction for paid plans', async () => {
    getMockRepo().findPlanByCode.mockResolvedValue(PAID_PLAN);

    await service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'IN' });

    const repo = getMockRepo();
    expect(repo.beginTransaction).not.toHaveBeenCalled();
    expect(repo.createWallet).not.toHaveBeenCalled();
    expect(repo.insertLedgerTransaction).not.toHaveBeenCalled();
  });
});

// ─── Audit-2026-05-06 CRITICAL: block existing-subscription replay ──────────
//
// Without an existing-subscription check, any authenticated user can POST
// /billing/subscription with plan_code=free repeatedly. The free branch calls
// createWallet which UPSERTs ON CONFLICT (user_id) DO UPDATE SET
// monthly_credits_remaining = $3 — overwriting the wallet's monthly balance
// with the plan's full grant on every call. Effect: free users refill monthly
// credits on demand; paid users can downgrade themselves and silently lose
// existing credits with no discard ledger entry.
describe('BillingService.createSubscription — existing-subscription guard (security)', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.findPlanByCode.mockResolvedValue(FREE_PLAN);
    repo.createSubscription.mockResolvedValue(FAKE_SUB);
    repo.createWallet.mockResolvedValue(FAKE_WALLET);
    repo.insertLedgerTransaction.mockResolvedValue({});
    repo.findSubscriptionById.mockResolvedValue(FAKE_SUB);
    repo.findExistingSubscriptionByUserId.mockResolvedValue(null);
    repo.findWalletByUserId.mockResolvedValue(null);
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('rejects when an active subscription already exists', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue({
      ...FAKE_SUB, status: 'active',
    });

    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXISTS', statusCode: 409 });

    const repo = getMockRepo();
    expect(repo.createSubscription).not.toHaveBeenCalled();
    expect(repo.createWallet).not.toHaveBeenCalled();
    expect(repo.insertLedgerTransaction).not.toHaveBeenCalled();
  });

  it('rejects when a past_due subscription already exists', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue({
      ...FAKE_SUB, status: 'past_due',
    });
    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXISTS', statusCode: 409 });
  });

  it('rejects when a pending subscription exists and the new request is also paid', async () => {
    getMockRepo().findPlanByCode.mockResolvedValue(PAID_PLAN);
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue({
      ...FAKE_SUB, status: 'pending',
    });
    await expect(
      service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXISTS', statusCode: 409 });
    expect(getMockRepo().updateSubscriptionStatus).not.toHaveBeenCalled();
  });

  it('cancels a stuck pending subscription when the user selects the free plan', async () => {
    const pendingSub = { ...FAKE_SUB, id: 'pending-sub-id', status: 'pending' };
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue(pendingSub);

    await service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' });

    const repo = getMockRepo();
    expect(repo.updateSubscriptionStatus).toHaveBeenCalledWith('pending-sub-id', 'canceled');
    expect(repo.createSubscription).toHaveBeenCalled();
    expect(repo.createWallet).toHaveBeenCalled();
  });

  it('still blocks free-plan request when existing subscription is active', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue({
      ...FAKE_SUB, status: 'active',
    });
    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXISTS', statusCode: 409 });
    expect(getMockRepo().updateSubscriptionStatus).not.toHaveBeenCalled();
  });

  it('still blocks free-plan request when existing subscription is past_due', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue({
      ...FAKE_SUB, status: 'past_due',
    });
    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXISTS', statusCode: 409 });
    expect(getMockRepo().updateSubscriptionStatus).not.toHaveBeenCalled();
  });

  it('does not block when only a canceled subscription exists (re-subscribe is allowed)', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue(null); // helper returns active/past_due/pending only

    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).resolves.toBeDefined();
    expect(getMockRepo().createSubscription).toHaveBeenCalled();
  });

  it('replay attack: 2nd call with active sub does NOT touch the wallet', async () => {
    // 1st call succeeds — no existing sub.
    await service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' });
    expect(getMockRepo().createWallet).toHaveBeenCalledTimes(1);

    // 2nd call: now an active sub exists (simulating post-step-1 state). Must reject.
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue({ ...FAKE_SUB, status: 'active' });
    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXISTS' });
    // createWallet count must not increase — the wallet was not refilled.
    expect(getMockRepo().createWallet).toHaveBeenCalledTimes(1);
  });
});

// Audit-Pass2-2026-05-06 HIGH: the application-level guard has a TOCTOU race
// when two POSTs land within milliseconds. Migration 009 adds a unique partial
// index on subscriptions(user_id) WHERE status IN ('active','past_due','pending'),
// so the racing INSERT raises Postgres error 23505 and the service catches it
// and re-emits the same SUBSCRIPTION_EXISTS error.
describe('BillingService.createSubscription — race-condition catch (Audit-Pass2-2026-05-06 HIGH)', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.findPlanByCode.mockResolvedValue(FREE_PLAN);
    repo.createWallet.mockResolvedValue(FAKE_WALLET);
    repo.insertLedgerTransaction.mockResolvedValue({});
    repo.findSubscriptionById.mockResolvedValue(FAKE_SUB);
    // Guard sees no existing sub (the race partner hasn't committed yet).
    repo.findExistingSubscriptionByUserId.mockResolvedValue(null);
    repo.findWalletByUserId.mockResolvedValue(null);
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('translates Postgres 23505 unique-violation into AppError(409, SUBSCRIPTION_EXISTS)', async () => {
    // Simulate the partial index rejecting our INSERT because a concurrent
    // POST inserted moments earlier.
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint "idx_subscriptions_user_id_active_unique"'), {
      code: '23505',
      constraint: 'idx_subscriptions_user_id_active_unique',
    });
    getMockRepo().createSubscription.mockRejectedValue(pgError);

    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXISTS', statusCode: 409 });
  });

  it('does NOT swallow unrelated 23505 errors from other constraints', async () => {
    // A 23505 on a different constraint (e.g., a UUID collision) must not be
    // mis-mapped to SUBSCRIPTION_EXISTS — it should propagate as-is.
    const otherPgError = Object.assign(new Error('duplicate key value violates unique constraint "some_other_table_pkey"'), {
      code: '23505',
      constraint: 'some_other_table_pkey',
    });
    getMockRepo().createSubscription.mockRejectedValue(otherPgError);

    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toThrow(/some_other_table_pkey/);
  });

  it('does NOT swallow generic errors (non-23505)', async () => {
    getMockRepo().createSubscription.mockRejectedValue(new Error('database connection lost'));

    await expect(
      service.createSubscription('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'IN' }),
    ).rejects.toThrow(/database connection lost/);
  });
});
