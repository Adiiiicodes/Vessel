// Checkout reconciliation — settle a `pending` subscription from the gateway's
// own record when the webhook is late, lost, or misconfigured.
//
// This matters more than "the spinner resolves faster": a row stuck at
// `pending` trips the partial unique index that allows one non-terminal
// subscription per user, so the customer cannot start another checkout at all.
// Production had exactly that (one row pending since 2026-08-06, and
// `billing_webhook_events` empty — the webhook path had never delivered).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findExistingSubscriptionByUserId: vi.fn(),
    findSubscriptionById:             vi.fn(),
    upsertWebhookEvent:               vi.fn().mockResolvedValue({ alreadyProcessed: false, id: 'wh-1' }),
    markWebhookEventProcessed:        vi.fn().mockResolvedValue(undefined),
    markWebhookEventFailed:           vi.fn().mockResolvedValue(undefined),
    findSubscriptionByProviderId:     vi.fn().mockResolvedValue(null),
    attachProviderIdsToSubscription:  vi.fn().mockResolvedValue(undefined),
    activateSubscription:             vi.fn().mockResolvedValue(undefined),
    findPlanById:                     vi.fn(),
    findWalletByUserId:               vi.fn().mockResolvedValue(null),
    createWallet:                     vi.fn().mockResolvedValue({ id: 'wallet-1' }),
    insertLedgerTransaction:          vi.fn().mockResolvedValue({}),
    beginTransaction:                 vi.fn().mockResolvedValue({}),
    commitTransaction:                vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:              vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({
    resetMonthlyCredits: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({
    assignGatewayForUser: vi.fn().mockResolvedValue('dodo'),
  })),
}));

vi.mock('../../../src/services/billing/gateway/dodo.client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/billing/gateway/dodo.client.js')>()),
  dodoGateway: {
    isConfigured:       vi.fn().mockReturnValue(true),
    getCheckoutSession: vi.fn(),
    getPayment:         vi.fn(),
    getSubscription:    vi.fn(),
  },
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { dodoGateway } from '../../../src/services/billing/gateway/dodo.client.js';

function getMockRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as Record<string, ReturnType<typeof vi.fn>>;
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const PENDING_SUB = {
  id: 'sub-pending-1',
  user_id: 'user-1',
  plan_id: 'plan-pro-id',
  provider: 'dodo' as const,
  status: 'pending' as const,
  dodo_subscription_id: null,
  dodo_checkout_session_id: 'cks_test_abc',
  rzp_subscription_id: null,
  credit_tier_credits: null,
  billing_mode: 'prepaid' as const,
  current_period_start: new Date(),
  current_period_end: new Date(),
};

const PRO_PLAN = {
  id: 'plan-pro-id',
  code: 'pro',
  name: 'Pro',
  monthly_credits: 100,
  monthly_price_usd: 2500,
  credit_rollover_months: 0,
};

describe('BillingService.reconcilePendingSubscription', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as never, fakeLogger);
    const repo = getMockRepo();
    repo.findExistingSubscriptionByUserId.mockResolvedValue(PENDING_SUB);
    repo.findPlanById.mockResolvedValue(PRO_PLAN);
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wh-1' });
  });

  it('leaves an unpaid checkout pending and reports payment_status null', async () => {
    vi.mocked(dodoGateway.getCheckoutSession).mockResolvedValue({
      id: 'cks_test_abc',
      payment_id: null,
      payment_status: null,
    });

    const result = await service.reconcilePendingSubscription('user-1');

    expect(result).toEqual({ status: 'pending', reconciled: false, payment_status: null });
    // Nothing was written — the customer may still be on the hosted page.
    expect(getMockRepo().activateSubscription).not.toHaveBeenCalled();
    expect(dodoGateway.getPayment).not.toHaveBeenCalled();
  });

  it('activates the subscription when the checkout was paid', async () => {
    const repo = getMockRepo();
    vi.mocked(dodoGateway.getCheckoutSession).mockResolvedValue({
      id: 'cks_test_abc',
      payment_id: 'pay_test_1',
      payment_status: 'succeeded',
    });
    vi.mocked(dodoGateway.getPayment).mockResolvedValue({
      payment_id: 'pay_test_1',
      subscription_id: 'dsub_test_1',
    });
    vi.mocked(dodoGateway.getSubscription).mockResolvedValue({
      subscription_id: 'dsub_test_1',
      status: 'active',
      metadata: { kind: 'subscription' },
    });
    repo.findSubscriptionById.mockResolvedValue({ ...PENDING_SUB, status: 'active' });

    const result = await service.reconcilePendingSubscription('user-1');

    expect(result).toMatchObject({ reconciled: true, status: 'active', payment_status: 'succeeded' });
    // The Dodo subscription id is finally persisted — every row on production
    // had this NULL, which is what broke plan changes afterwards.
    expect(repo.attachProviderIdsToSubscription).toHaveBeenCalledWith(
      'dodo',
      'sub-pending-1',
      { subscriptionId: 'dsub_test_1' },
      expect.anything(),
    );
    expect(repo.activateSubscription).toHaveBeenCalled();
  });

  it('is a no-op for a subscription that is not pending', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue({
      ...PENDING_SUB,
      status: 'active',
    });

    const result = await service.reconcilePendingSubscription('user-1');

    expect(result).toEqual({ status: 'active', reconciled: false, payment_status: null });
    expect(dodoGateway.getCheckoutSession).not.toHaveBeenCalled();
  });

  it('leaves the row untouched when the gateway lookup fails', async () => {
    vi.mocked(dodoGateway.getCheckoutSession).mockRejectedValue(new Error('502 upstream'));

    const result = await service.reconcilePendingSubscription('user-1');

    expect(result).toEqual({ status: 'pending', reconciled: false, payment_status: null });
    expect(getMockRepo().activateSubscription).not.toHaveBeenCalled();
  });

  it('reports "none" when the user has no subscription at all', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue(null);

    const result = await service.reconcilePendingSubscription('user-1');

    expect(result).toEqual({ status: 'none', reconciled: false, payment_status: null });
  });
});

describe('handleSubscriptionActivated — double-activation guard', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as never, fakeLogger);
    getMockRepo().upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wh-2' });
  });

  /**
   * Event-id dedup in `processBillingEvent` stops the SAME webhook being
   * replayed, but reconciliation and the real webhook are two different events
   * describing one activation. Without a subscription-level guard the second
   * one re-runs the credit grant and the user gets a free extra month.
   */
  it('skips an already-active subscription carrying the same provider id', async () => {
    const repo = getMockRepo();
    repo.findSubscriptionByProviderId.mockResolvedValue({
      ...PENDING_SUB,
      status: 'active',
      dodo_subscription_id: 'dsub_test_1',
    });

    await service.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'wh_real_webhook_after_reconcile',
      eventType: 'subscription.active',
      payload: { subscription_id: 'dsub_test_1', metadata: { kind: 'subscription' } },
    });

    expect(repo.activateSubscription).not.toHaveBeenCalled();
    expect(repo.createWallet).not.toHaveBeenCalled();
    expect(repo.insertLedgerTransaction).not.toHaveBeenCalled();
  });

  it('still activates when the row is active under a DIFFERENT provider id (genuine re-subscribe)', async () => {
    const repo = getMockRepo();
    repo.findSubscriptionByProviderId.mockResolvedValue(null);
    repo.findSubscriptionById.mockResolvedValue({
      ...PENDING_SUB,
      status: 'active',
      dodo_subscription_id: 'dsub_OLD',
    });
    repo.findPlanById.mockResolvedValue(PRO_PLAN);

    await service.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'wh_new_subscription',
      eventType: 'subscription.active',
      payload: {
        subscription_id: 'dsub_NEW',
        metadata: { kind: 'subscription', subscription_id: 'sub-pending-1' },
      },
    });

    expect(repo.activateSubscription).toHaveBeenCalled();
  });
});
