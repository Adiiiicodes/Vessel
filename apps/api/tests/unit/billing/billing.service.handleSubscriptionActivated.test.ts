import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    upsertWebhookEvent:         vi.fn(),
    markWebhookEventProcessed:  vi.fn().mockResolvedValue(undefined),
    markWebhookEventFailed:     vi.fn().mockResolvedValue(undefined),
    findSubscriptionByProviderId:    vi.fn(),
    attachProviderIdsToSubscription: vi.fn().mockResolvedValue(undefined),
    findPlanById:               vi.fn(),
    activateSubscription:       vi.fn().mockResolvedValue(undefined),
    createWallet:               vi.fn(),
    findWalletByUserId:         vi.fn(),
    insertLedgerTransaction:    vi.fn(),
    beginTransaction:           vi.fn(),
    commitTransaction:          vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:        vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({
    resetMonthlyCredits: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { WalletService } from '../../../src/services/billing/wallet.service.js';

function getMockRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as {
    upsertWebhookEvent:         ReturnType<typeof vi.fn>;
    markWebhookEventProcessed:  ReturnType<typeof vi.fn>;
    markWebhookEventFailed:     ReturnType<typeof vi.fn>;
    findSubscriptionByProviderId:    ReturnType<typeof vi.fn>;
    attachProviderIdsToSubscription: ReturnType<typeof vi.fn>;
    findPlanById:               ReturnType<typeof vi.fn>;
    activateSubscription:       ReturnType<typeof vi.fn>;
    createWallet:               ReturnType<typeof vi.fn>;
    findWalletByUserId:         ReturnType<typeof vi.fn>;
    insertLedgerTransaction:    ReturnType<typeof vi.fn>;
    beginTransaction:           ReturnType<typeof vi.fn>;
    commitTransaction:          ReturnType<typeof vi.fn>;
    rollbackTransaction:        ReturnType<typeof vi.fn>;
  };
}

function getMockWalletSvc() {
  const M = vi.mocked(WalletService);
  return M.mock.results[M.mock.results.length - 1].value as {
    resetMonthlyCredits: ReturnType<typeof vi.fn>;
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

// DODO_PAYMENTS_INTEGRATION_PLAN.md D1 (2026-07-27): originally a Stripe
// `checkout.session.completed` event; retargeted to Dodo's
// `subscription.active` now that Stripe is removed (no live customers). The
// transactional-atomicity behaviour under test is provider-agnostic.
const DODO_ACTIVATION_EVENT = {
  provider: 'dodo' as const,
  providerEventId: 'evt-activated-1',
  eventType: 'subscription.active',
  payload: { subscription_id: 'dodo-sub-id' } as Record<string, unknown>,
};

const FAKE_SUB = {
  id: 'sub-id-1',
  user_id: 'user-1',
  plan_id: 'plan-pro',
  billing_mode: 'prepaid',
  provider: 'dodo',
  status: 'pending',
  payg_enabled: false,
  payg_monthly_cap_cents: 0,
  current_period_start: new Date('2026-03-01'),
  current_period_end: new Date('2026-04-01'),
};

const FAKE_PLAN = {
  id: 'plan-pro',
  code: 'pro',
  name: 'Pro',
  monthly_credits: 100,
  monthly_price_usd: 2500,
  supports_payg: true,
  payg_dollar_rate_cents: 38,
};

const FAKE_WALLET = {
  id: 'wallet-id-1',
  user_id: 'user-1',
  monthly_credits_remaining: 100,
  topup_credits_remaining: 0,
  updated_at: new Date(),
};

describe('BillingService.handleSubscriptionActivated — transactional atomicity', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;

    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'webhook-id' });
    repo.findSubscriptionByProviderId.mockResolvedValue(FAKE_SUB);
    repo.findPlanById.mockResolvedValue(FAKE_PLAN);
    repo.createWallet.mockResolvedValue(FAKE_WALLET);
    repo.findWalletByUserId.mockResolvedValue(null); // first-time activation: no prior wallet
    repo.insertLedgerTransaction.mockResolvedValue({});
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('calls createWallet with the transaction client so it is part of the atomic unit', async () => {
    await service.processBillingEvent(DODO_ACTIVATION_EVENT);

    const repo = getMockRepo();
    expect(repo.beginTransaction).toHaveBeenCalledOnce();
    expect(repo.createWallet).toHaveBeenCalledWith('user-1', FAKE_PLAN.monthly_credits, fakeClient);
  });

  it('calls insertLedgerTransaction with the wallet id returned by createWallet and the transaction client', async () => {
    await service.processBillingEvent(DODO_ACTIVATION_EVENT);

    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        walletId: FAKE_WALLET.id,
        subscriptionId: FAKE_SUB.id,
        amountCredits: FAKE_PLAN.monthly_credits,
        direction: 'credit',
        transactionType: 'subscription_credit_reset',
        creditSource: 'monthly',
        client: fakeClient,
      }),
    );
    expect(getMockRepo().commitTransaction).toHaveBeenCalledWith(fakeClient);
    expect(getMockRepo().rollbackTransaction).not.toHaveBeenCalled();
  });

  it('rolls back the entire unit when createWallet fails — subscription stays pending', async () => {
    getMockRepo().createWallet.mockRejectedValue(new Error('wallet insert failed'));

    await expect(service.processBillingEvent(DODO_ACTIVATION_EVENT)).rejects.toThrow('wallet insert failed');

    const repo = getMockRepo();
    expect(repo.rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.commitTransaction).not.toHaveBeenCalled();
    expect(repo.insertLedgerTransaction).not.toHaveBeenCalled();
  });

  it('rolls back the entire unit when insertLedgerTransaction fails — no orphaned wallet write', async () => {
    getMockRepo().insertLedgerTransaction.mockRejectedValue(new Error('ledger insert failed'));

    await expect(service.processBillingEvent(DODO_ACTIVATION_EVENT)).rejects.toThrow('ledger insert failed');

    const repo = getMockRepo();
    expect(repo.rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.commitTransaction).not.toHaveBeenCalled();
  });

  it('activateSubscription is also called within the same transaction client', async () => {
    await service.processBillingEvent(DODO_ACTIVATION_EVENT);

    expect(getMockRepo().activateSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionId: FAKE_SUB.id, client: fakeClient }),
    );
  });
});

// Audit-2026-05-06 HIGH: when a wallet already exists at activation time, the
// handler must go through WalletService.resetMonthlyCredits so the I5
// `monthly_credit_reset_discard` debit is written for any leftover monthly
// balance. The previous code path called createWallet (UPSERT) and silently
// overwrote monthly_credits_remaining, breaking the auditable-ledger invariant.
describe('BillingService.handleSubscriptionActivated — wallet-exists ledger-discard path', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  const PRIOR_WALLET = {
    id: 'wallet-prior-1',
    user_id: 'user-1',
    monthly_credits_remaining: 22, // leftover from a prior period
    topup_credits_remaining: 5,
    frozen: false,
    updated_at: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;

    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'webhook-id' });
    repo.findSubscriptionByProviderId.mockResolvedValue(FAKE_SUB);
    repo.findPlanById.mockResolvedValue(FAKE_PLAN);
    repo.findWalletByUserId.mockResolvedValue(PRIOR_WALLET); // pre-existing wallet
    repo.insertLedgerTransaction.mockResolvedValue({});
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('routes through WalletService.resetMonthlyCredits passing previousMonthlyRemaining', async () => {
    await service.processBillingEvent(DODO_ACTIVATION_EVENT);

    expect(getMockWalletSvc().resetMonthlyCredits).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        subscriptionId: FAKE_SUB.id,
        credits: FAKE_PLAN.monthly_credits,
        walletId: PRIOR_WALLET.id,
        previousMonthlyRemaining: 22,
        client: fakeClient,
      }),
    );
  });

  it('does NOT call repo.createWallet when a wallet already exists (no UPSERT-overwrite)', async () => {
    await service.processBillingEvent(DODO_ACTIVATION_EVENT);

    expect(getMockRepo().createWallet).not.toHaveBeenCalled();
  });

  it('does NOT write the in-line subscription_credit_reset ledger entry directly (resetMonthlyCredits owns that)', async () => {
    // The handler used to call insertLedgerTransaction({ direction: 'credit',
    // transactionType: 'subscription_credit_reset' }) directly. After the fix,
    // that responsibility lives entirely inside WalletService.resetMonthlyCredits.
    await service.processBillingEvent(DODO_ACTIVATION_EVENT);

    const directCalls = getMockRepo().insertLedgerTransaction.mock.calls;
    const subscriptionResetCalls = directCalls.filter((c: any[]) =>
      c[0]?.transactionType === 'subscription_credit_reset',
    );
    expect(subscriptionResetCalls).toHaveLength(0);
  });

  it('first-time activation (no wallet exists) still calls createWallet with the transaction client', async () => {
    getMockRepo().findWalletByUserId.mockResolvedValue(null);
    getMockRepo().createWallet.mockResolvedValue({ ...PRIOR_WALLET, monthly_credits_remaining: FAKE_PLAN.monthly_credits });

    await service.processBillingEvent(DODO_ACTIVATION_EVENT);

    expect(getMockRepo().createWallet).toHaveBeenCalledWith('user-1', FAKE_PLAN.monthly_credits, fakeClient);
    expect(getMockWalletSvc().resetMonthlyCredits).not.toHaveBeenCalled();
  });
});
