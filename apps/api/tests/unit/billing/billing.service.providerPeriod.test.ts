// Tests for BILLING_FIXES.md I2: handleSubscriptionActivated /
// handleSubscriptionRenewed must use the period dates the provider sends
// (Dodo `previous_billing_date`/`next_billing_date`, Razorpay's own shape)
// instead of computing now+1mo, which silently shifts the user's billing
// window every cycle when the webhook arrives late. Originally exercised via
// Stripe; retargeted to Dodo when Stripe was removed
// (DODO_PAYMENTS_INTEGRATION_PLAN.md D1, 2026-07-27) — Razorpay's own
// fallback case below is untouched.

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
    findWalletByUserId:         vi.fn(),
    activateSubscription:       vi.fn().mockResolvedValue(undefined),
    createWallet:               vi.fn(),
    insertLedgerTransaction:    vi.fn().mockResolvedValue({}),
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

function getMockRepo() {
  const M = vi.mocked(BillingRepository);
  return M.mock.results[M.mock.results.length - 1].value as Record<string, ReturnType<typeof vi.fn>>;
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const FAKE_SUB = {
  id: 'sub-uuid', user_id: 'user-1', plan_id: 'plan-pro-id',
  billing_mode: 'prepaid', provider: 'dodo', status: 'pending',
  current_period_start: new Date(), current_period_end: new Date(),
  payg_enabled: false, payg_monthly_cap_cents: 0,
};
const FAKE_PLAN = { id: 'plan-pro-id', monthly_credits: 100 };
const FAKE_WALLET = {
  id: 'wallet-uuid', user_id: 'user-1',
  monthly_credits_remaining: 50, topup_credits_remaining: 0,
  frozen: false, updated_at: new Date(),
};

describe('handleSubscriptionActivated — I2 period dates', () => {
  let svc: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wid' });
    repo.findSubscriptionByProviderId.mockResolvedValue(FAKE_SUB);
    repo.findPlanById.mockResolvedValue(FAKE_PLAN);
    repo.createWallet.mockResolvedValue(FAKE_WALLET);
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('uses Dodo previous_billing_date/next_billing_date when present', async () => {
    const start = '2024-05-01T00:00:00.000Z';
    const end   = '2024-06-01T00:00:00.000Z';

    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-act-1',
      eventType: 'subscription.active',
      payload: {
        subscription_id: 'dodo-sub-id',
        previous_billing_date: start,
        next_billing_date: end,
      },
    });

    expect(getMockRepo().activateSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        periodStart: new Date(start),
        periodEnd:   new Date(end),
      }),
    );
  });

  it('falls back to now+1mo when payload omits period', async () => {
    const before = Date.now();
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-act-2',
      eventType: 'subscription.active',
      payload: { subscription_id: 'dodo-sub-id' },
    });
    const after = Date.now();

    const call = getMockRepo().activateSubscription.mock.calls[0][0];
    expect(call.periodStart.getTime()).toBeGreaterThanOrEqual(before);
    expect(call.periodStart.getTime()).toBeLessThanOrEqual(after + 100);
    // periodEnd ≈ +1 month
    const oneMonthMs = 28 * 24 * 60 * 60 * 1000;
    expect(call.periodEnd.getTime() - call.periodStart.getTime()).toBeGreaterThan(oneMonthMs);
  });

  it('Razorpay: falls back to now+1mo when payload omits period dates', async () => {
    getMockRepo().findSubscriptionByProviderId.mockResolvedValue(FAKE_SUB);

    const before = Date.now();
    await svc.processBillingEvent({
      provider: 'razorpay',
      providerEventId: 'evt-act-rzp',
      eventType: 'subscription.activated',
      payload: {
        subscription: { id: 'rzp-sub-1' },
      },
    });
    const after = Date.now();

    const call = getMockRepo().activateSubscription.mock.calls[0][0];
    expect(call.periodStart.getTime()).toBeGreaterThanOrEqual(before);
    expect(call.periodStart.getTime()).toBeLessThanOrEqual(after + 100);
    const oneMonthMs = 28 * 24 * 60 * 60 * 1000;
    expect(call.periodEnd.getTime() - call.periodStart.getTime()).toBeGreaterThan(oneMonthMs);
  });
});
