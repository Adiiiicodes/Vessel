// P3: tests for handleTopupPaymentSuccess — the most critical untested handler
// in BILLING_FIXES.md. Covers Dodo + Razorpay happy paths, idempotent
// re-deliveries, and the missing-row warning paths. Originally pinned via
// Stripe — retargeted to Dodo now that Stripe is removed
// (DODO_PAYMENTS_INTEGRATION_PLAN.md D1, 2026-07-27, no live customers).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    upsertWebhookEvent:                          vi.fn(),
    markWebhookEventProcessed:                   vi.fn().mockResolvedValue(undefined),
    markWebhookEventFailed:                      vi.fn().mockResolvedValue(undefined),
    findTopupPurchaseByProviderPaymentId:    vi.fn(),
    findTopupPurchaseByRzpPaymentLinkId:         vi.fn(),
    findTopupPurchaseById:                       vi.fn(),
    findWalletByUserId:                          vi.fn(),
    findActiveSubscriptionByUserId:              vi.fn(),
    updateTopupStatus:                           vi.fn(),
    beginTransaction:                            vi.fn(),
    commitTransaction:                           vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:                         vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({
    addTopupCredits: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { WalletService } from '../../../src/services/billing/wallet.service.js';

function getMockRepo() {
  const M = vi.mocked(BillingRepository);
  return M.mock.results[M.mock.results.length - 1].value as {
    upsertWebhookEvent:                          ReturnType<typeof vi.fn>;
    markWebhookEventProcessed:                   ReturnType<typeof vi.fn>;
    markWebhookEventFailed:                      ReturnType<typeof vi.fn>;
    findTopupPurchaseByProviderPaymentId:    ReturnType<typeof vi.fn>;
    findTopupPurchaseByRzpPaymentLinkId:         ReturnType<typeof vi.fn>;
    findTopupPurchaseById:                       ReturnType<typeof vi.fn>;
    findWalletByUserId:                          ReturnType<typeof vi.fn>;
    findActiveSubscriptionByUserId:              ReturnType<typeof vi.fn>;
    updateTopupStatus:                           ReturnType<typeof vi.fn>;
    beginTransaction:                            ReturnType<typeof vi.fn>;
    commitTransaction:                           ReturnType<typeof vi.fn>;
    rollbackTransaction:                         ReturnType<typeof vi.fn>;
  };
}
function getMockWallet() {
  const M = vi.mocked(WalletService);
  return M.mock.results[M.mock.results.length - 1].value as {
    addTopupCredits: ReturnType<typeof vi.fn>;
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const FAKE_TOPUP = {
  id: 'topup-uuid',
  user_id: 'user-1',
  credits_purchased: 100,
  amount_paid_cents: 2800,
  rate_per_credit_cents: 28,
  provider: 'dodo',
  dodo_payment_id: 'pay_test',
  dodo_checkout_session_id: 'cs_test',
  payment_url: null,
  refunded_credits: 0,
  refunded_at: null,
  status: 'pending',
  created_at: new Date(),
};

const FAKE_WALLET = {
  id: 'wallet-uuid',
  user_id: 'user-1',
  monthly_credits_remaining: 30,
  topup_credits_remaining: 0,
  frozen: false,
  updated_at: new Date(),
};

const FAKE_SUB = { id: 'sub-uuid', user_id: 'user-1' };

describe('BillingService.handleTopupPaymentSuccess', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'webhook-id' });
    repo.findWalletByUserId.mockResolvedValue(FAKE_WALLET);
    repo.findActiveSubscriptionByUserId.mockResolvedValue(FAKE_SUB);
    repo.beginTransaction.mockResolvedValue(fakeClient);
    repo.updateTopupStatus.mockResolvedValue(true);
  });

  describe('Dodo', () => {
    it('grants credits, transitions topup to paid, and writes the topup_purchase ledger entry', async () => {
      getMockRepo().findTopupPurchaseByProviderPaymentId.mockResolvedValue(FAKE_TOPUP);

      await service.processBillingEvent({
        provider: 'dodo',
        providerEventId: 'evt-pi-1',
        eventType: 'payment.succeeded',
        // metadata.kind: 'topup' is REQUIRED — Dodo defaults to ignored (null)
        // rather than guessing topup, unlike Stripe's old default (removed, D1).
        payload: { payment_id: 'pay_test', metadata: { kind: 'topup', topup_id: 'topup-uuid' } },
      });

      const repo = getMockRepo();
      expect(repo.findTopupPurchaseByProviderPaymentId).toHaveBeenCalledWith('dodo', 'pay_test');
      expect(repo.updateTopupStatus).toHaveBeenCalledWith('topup-uuid', 'paid', undefined, fakeClient);
      expect(getMockWallet().addTopupCredits).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          walletId: 'wallet-uuid',
          subscriptionId: 'sub-uuid',
          credits: 100,
          client: fakeClient,
        }),
      );
      expect(repo.commitTransaction).toHaveBeenCalledWith(fakeClient);
      expect(repo.rollbackTransaction).not.toHaveBeenCalled();
    });

    it('skips credit grant on a re-delivered event (updateTopupStatus returns false → no double grant)', async () => {
      getMockRepo().findTopupPurchaseByProviderPaymentId.mockResolvedValue(FAKE_TOPUP);
      getMockRepo().updateTopupStatus.mockResolvedValue(false);

      await service.processBillingEvent({
        provider: 'dodo',
        providerEventId: 'evt-pi-redelivery',
        eventType: 'payment.succeeded',
        payload: { payment_id: 'pay_test', metadata: { kind: 'topup' } },
      });

      expect(getMockWallet().addTopupCredits).not.toHaveBeenCalled();
      expect(getMockRepo().commitTransaction).toHaveBeenCalled();
      expect(getMockRepo().rollbackTransaction).not.toHaveBeenCalled();
    });

    it('logs a warning and is a no-op when no matching topup row exists', async () => {
      getMockRepo().findTopupPurchaseByProviderPaymentId.mockResolvedValue(null);

      await service.processBillingEvent({
        provider: 'dodo',
        providerEventId: 'evt-pi-orphan',
        eventType: 'payment.succeeded',
        payload: { payment_id: 'pay_orphan', metadata: { kind: 'topup' } },
      });

      expect(getMockWallet().addTopupCredits).not.toHaveBeenCalled();
      expect(fakeLogger.warn).toHaveBeenCalled();
    });

    it('rolls back the wallet credit when addTopupCredits throws', async () => {
      getMockRepo().findTopupPurchaseByProviderPaymentId.mockResolvedValue(FAKE_TOPUP);
      getMockWallet().addTopupCredits.mockRejectedValue(new Error('wallet update failed'));

      await expect(service.processBillingEvent({
        provider: 'dodo',
        providerEventId: 'evt-pi-fail',
        eventType: 'payment.succeeded',
        payload: { payment_id: 'pay_test', metadata: { kind: 'topup' } },
      })).rejects.toThrow('wallet update failed');

      expect(getMockRepo().rollbackTransaction).toHaveBeenCalledWith(fakeClient);
      expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
    });
  });

  describe('Razorpay', () => {
    it('routes payment.captured via payment_link_id to topup and grants credits', async () => {
      const rzpTopup = { ...FAKE_TOPUP, provider: 'razorpay', dodo_payment_id: null };
      getMockRepo().findTopupPurchaseByRzpPaymentLinkId.mockResolvedValue(rzpTopup);

      await service.processBillingEvent({
        provider: 'razorpay',
        providerEventId: 'evt-rzp-pay-1',
        eventType: 'payment.captured',
        payload: {
          payment_link_id: 'plink_rzp_99',
          id: 'pay_rzp_7',
        },
      });

      expect(getMockRepo().findTopupPurchaseByRzpPaymentLinkId).toHaveBeenCalledWith('plink_rzp_99');
      expect(getMockRepo().updateTopupStatus).toHaveBeenCalledWith(
        rzpTopup.id,
        'paid',
        undefined,
        fakeClient,
      );
      expect(getMockWallet().addTopupCredits).toHaveBeenCalled();
    });

    // Audit-Pass2-2026-05-06 MEDIUM: when a topup payment succeeds for a user
    // with no active subscription (e.g., between cancel and re-subscribe),
    // subscriptionId must be passed as null so the FK on
    // ledger_transactions.subscription_id is satisfied.
    it('passes subscriptionId=null when the user has no active subscription (FK safety)', async () => {
      const rzpTopup = { ...FAKE_TOPUP, provider: 'razorpay', dodo_payment_id: null };
      getMockRepo().findTopupPurchaseByRzpPaymentLinkId.mockResolvedValue(rzpTopup);
      getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(null);

      await service.processBillingEvent({
        provider: 'razorpay',
        providerEventId: 'evt-rzp-pay-no-sub',
        eventType: 'payment.captured',
        payload: {
          payment_link_id: 'plink_rzp_no-sub',
          id: 'pay_rzp_no-sub',
        },
      });

      expect(getMockWallet().addTopupCredits).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          subscriptionId: null,
          credits: 100,
        }),
      );
      // Critical: must NOT be called with the topup UUID as subscriptionId.
      const callArgs = getMockWallet().addTopupCredits.mock.calls[0][0] as { subscriptionId: unknown };
      expect(callArgs.subscriptionId).not.toBe(rzpTopup.id);
    });
  });
});
