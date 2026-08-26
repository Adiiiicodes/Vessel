import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    upsertWebhookEvent:         vi.fn(),
    markWebhookEventProcessed:  vi.fn().mockResolvedValue(undefined),
    markWebhookEventFailed:     vi.fn().mockResolvedValue(undefined),
    findSubscriptionByProviderId: vi.fn(),
    findPlanById:               vi.fn(),
    findWalletByUserId:         vi.fn(),
    beginTransaction:           vi.fn(),
    commitTransaction:          vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:        vi.fn().mockResolvedValue(undefined),
    activateSubscription:       vi.fn().mockResolvedValue(undefined),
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
    findSubscriptionByProviderId: ReturnType<typeof vi.fn>;
    findPlanById:               ReturnType<typeof vi.fn>;
    findWalletByUserId:         ReturnType<typeof vi.fn>;
    beginTransaction:           ReturnType<typeof vi.fn>;
    commitTransaction:          ReturnType<typeof vi.fn>;
    rollbackTransaction:        ReturnType<typeof vi.fn>;
    activateSubscription:       ReturnType<typeof vi.fn>;
  };
}

function getMockWalletSvc() {
  const MockSvc = vi.mocked(WalletService);
  const result = MockSvc.mock.results[MockSvc.mock.results.length - 1];
  return result.value as { resetMonthlyCredits: ReturnType<typeof vi.fn> };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

// DODO_PAYMENTS_INTEGRATION_PLAN.md D1 (2026-07-27): originally a Stripe
// `invoice.paid` event; retargeted to Dodo's `subscription.renewed` now that
// Stripe is removed (no live customers). The transactional-atomicity
// behaviour under test is provider-agnostic.
const DODO_RENEWAL_EVENT = {
  provider: 'dodo' as const,
  providerEventId: 'evt-renewal-1',
  eventType: 'subscription.renewed',
  payload: { subscription_id: 'dodo-sub-id' } as Record<string, unknown>,
};

describe('BillingService.handleSubscriptionRenewed — transactional atomicity', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;

    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'webhook-id' });
    repo.findSubscriptionByProviderId.mockResolvedValue({
      id: 'sub-id-1',
      user_id: 'user-1',
      plan_id: 'plan-pro',
      billing_mode: 'prepaid',
      provider: 'dodo',
      status: 'active',
      payg_enabled: false,
      payg_monthly_cap_cents: 0,
      current_period_start: new Date('2026-03-01'),
      current_period_end: new Date('2026-04-01'),
    });
    repo.findPlanById.mockResolvedValue({
      id: 'plan-pro',
      code: 'pro',
      name: 'Pro',
      monthly_credits: 100,
      monthly_price_usd: 2500,
      supports_payg: true,
      payg_dollar_rate_cents: 38,
    });
    repo.findWalletByUserId.mockResolvedValue({
      id: 'wallet-id-1',
      user_id: 'user-1',
      monthly_credits_remaining: 50,
      topup_credits_remaining: 0,
    });
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('wraps credit reset and period update in a single transaction', async () => {
    await service.processBillingEvent(DODO_RENEWAL_EVENT);

    const repo = getMockRepo();
    const walletSvc = getMockWalletSvc();

    expect(repo.beginTransaction).toHaveBeenCalledOnce();
    expect(walletSvc.resetMonthlyCredits).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', credits: 100, client: fakeClient }),
    );
    expect(repo.activateSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionId: 'sub-id-1', client: fakeClient }),
    );
    expect(repo.commitTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.rollbackTransaction).not.toHaveBeenCalled();
  });

  it('rolls back and does not advance the period when credit reset fails', async () => {
    getMockWalletSvc().resetMonthlyCredits.mockRejectedValue(new Error('credit reset failed'));

    await expect(service.processBillingEvent(DODO_RENEWAL_EVENT)).rejects.toThrow('credit reset failed');

    const repo = getMockRepo();
    expect(repo.rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.commitTransaction).not.toHaveBeenCalled();
    expect(repo.activateSubscription).not.toHaveBeenCalled();
  });

  it('rolls back and does not commit when period update fails after credits are reset', async () => {
    getMockRepo().activateSubscription.mockRejectedValue(new Error('period update failed'));

    await expect(service.processBillingEvent(DODO_RENEWAL_EVENT)).rejects.toThrow('period update failed');

    const repo = getMockRepo();
    expect(repo.rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.commitTransaction).not.toHaveBeenCalled();
  });
});
