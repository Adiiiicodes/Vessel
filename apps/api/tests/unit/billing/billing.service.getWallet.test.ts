import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findWalletByUserId: vi.fn(),
    findActiveSubscriptionByUserId: vi.fn(),
    findPlanById: vi.fn(),
    createWallet: vi.fn(),
    insertLedgerTransaction: vi.fn().mockResolvedValue(undefined),
    beginTransaction: vi.fn().mockResolvedValue({}),
    commitTransaction: vi.fn().mockResolvedValue(undefined),
    rollbackTransaction: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';

function getMockRepo(): {
  findWalletByUserId: ReturnType<typeof vi.fn>;
  findActiveSubscriptionByUserId: ReturnType<typeof vi.fn>;
  findPlanById: ReturnType<typeof vi.fn>;
  createWallet: ReturnType<typeof vi.fn>;
  insertLedgerTransaction: ReturnType<typeof vi.fn>;
  beginTransaction: ReturnType<typeof vi.fn>;
  commitTransaction: ReturnType<typeof vi.fn>;
  rollbackTransaction: ReturnType<typeof vi.fn>;
} {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as unknown as {
    findWalletByUserId: ReturnType<typeof vi.fn>;
    findActiveSubscriptionByUserId: ReturnType<typeof vi.fn>;
    findPlanById: ReturnType<typeof vi.fn>;
    createWallet: ReturnType<typeof vi.fn>;
    insertLedgerTransaction: ReturnType<typeof vi.fn>;
    beginTransaction: ReturnType<typeof vi.fn>;
    commitTransaction: ReturnType<typeof vi.fn>;
    rollbackTransaction: ReturnType<typeof vi.fn>;
  };
}

function makeWalletRecord(monthly: number, topup: number) {
  return {
    id: 'wallet-id-1',
    user_id: 'user-1',
    monthly_credits_remaining: monthly,
    topup_credits_remaining: topup,
    frozen: false,
    updated_at: new Date(),
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

describe('BillingService.getWallet', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
  });

  it('bootstraps wallet with plan monthly credits for active subscription users (transactional, with ledger entry)', async () => {
    const repo = getMockRepo();

    repo.findWalletByUserId.mockResolvedValueOnce(null);
    repo.findActiveSubscriptionByUserId.mockResolvedValueOnce({ id: 'sub-uuid', plan_id: 'plan-free-id' });
    repo.findPlanById.mockResolvedValueOnce({ monthly_credits: 30 });
    repo.createWallet.mockResolvedValueOnce(makeWalletRecord(30, 0));

    const wallet = await service.getWallet('user-1');

    // I5+I9: bootstrap must run inside a transaction with the ledger entry.
    expect(repo.beginTransaction).toHaveBeenCalledOnce();
    expect(repo.createWallet).toHaveBeenCalledWith('user-1', 30, expect.anything());
    expect(repo.insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        walletId: 'wallet-id-1',
        subscriptionId: 'sub-uuid',
        amountCredits: 30,
        direction: 'credit',
        transactionType: 'subscription_credit_reset',
        creditSource: 'monthly',
      }),
    );
    expect(repo.commitTransaction).toHaveBeenCalled();
    expect(wallet).toEqual({
      monthly_credits_remaining: 30,
      topup_credits_remaining: 0,
      rollover_credits_remaining: 0,
      rollover_expires_at: null,
      total_credits: 30,
    });
  });

  it('keeps zero credits for users without an active subscription (no ledger entry written)', async () => {
    const repo = getMockRepo();

    repo.findWalletByUserId.mockResolvedValueOnce(null);
    repo.findActiveSubscriptionByUserId.mockResolvedValueOnce(null);
    repo.createWallet.mockResolvedValueOnce(makeWalletRecord(0, 0));

    const wallet = await service.getWallet('user-1');

    expect(repo.createWallet).toHaveBeenCalledWith('user-1', 0, expect.anything());
    // Zero credits → nothing to record; no ledger entry should be written.
    expect(repo.insertLedgerTransaction).not.toHaveBeenCalled();
    expect(repo.commitTransaction).toHaveBeenCalled();
    expect(wallet).toEqual({
      monthly_credits_remaining: 0,
      topup_credits_remaining: 0,
      rollover_credits_remaining: 0,
      rollover_expires_at: null,
      total_credits: 0,
    });
  });

  it('returns the existing wallet without bootstrapping when one already exists', async () => {
    const repo = getMockRepo();
    repo.findWalletByUserId.mockResolvedValueOnce(makeWalletRecord(15, 7));

    const wallet = await service.getWallet('user-1');

    expect(repo.beginTransaction).not.toHaveBeenCalled();
    expect(repo.createWallet).not.toHaveBeenCalled();
    expect(wallet).toEqual({
      monthly_credits_remaining: 15,
      topup_credits_remaining: 7,
      rollover_credits_remaining: 0,
      rollover_expires_at: null,
      total_credits: 22,
    });
  });
});
