// Tests for the previously-untested handlers: payment_failed, cancelled,
// paused, resumed, plan-change. Covers BILLING_FIXES.md I3 and I8.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    upsertWebhookEvent:                vi.fn(),
    markWebhookEventProcessed:         vi.fn().mockResolvedValue(undefined),
    markWebhookEventFailed:            vi.fn().mockResolvedValue(undefined),
    findSubscriptionByProviderId:      vi.fn(),
    findPlanById:                      vi.fn(),
    findWalletByUserId:                vi.fn(),
    updateSubscriptionStatus:          vi.fn().mockResolvedValue(undefined),
    updateSubscriptionPlan:            vi.fn().mockResolvedValue(undefined),
    beginTransaction:                  vi.fn(),
    commitTransaction:                 vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:               vi.fn().mockResolvedValue(undefined),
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
  const M = vi.mocked(BillingRepository);
  return M.mock.results[M.mock.results.length - 1].value as Record<string, ReturnType<typeof vi.fn>>;
}
function getMockWallet() {
  const M = vi.mocked(WalletService);
  return M.mock.results[M.mock.results.length - 1].value as { resetMonthlyCredits: ReturnType<typeof vi.fn> };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const FAKE_SUB_PRO = {
  id: 'sub-uuid',
  user_id: 'user-1',
  plan_id: 'plan-pro-id',
  billing_mode: 'prepaid',
  provider: 'dodo',
  status: 'active',
  current_period_start: new Date('2026-03-01'),
  current_period_end: new Date('2026-04-01'),
  payg_enabled: false,
  payg_monthly_cap_cents: 0,
};
const FAKE_PLAN_PRO = {
  id: 'plan-pro-id',
  code: 'pro',
  monthly_credits: 100,
};
const FAKE_PLAN_BUSINESS = {
  id: 'plan-business-id',
  code: 'business',
  monthly_credits: 500,
};
const FAKE_WALLET = {
  id: 'wallet-uuid', user_id: 'user-1',
  monthly_credits_remaining: 50, topup_credits_remaining: 0,
  frozen: false, updated_at: new Date(),
};

describe('handleSubscriptionPaymentFailed (I8 — wrapped in transaction)', () => {
  let svc: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wid' });
    repo.findSubscriptionByProviderId.mockResolvedValue(FAKE_SUB_PRO);
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('flips the subscription to past_due inside a transaction', async () => {
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-fail-1',
      eventType: 'subscription.on_hold',
      payload: { subscription_id: 'dodo-sub-id' },
    });

    expect(getMockRepo().beginTransaction).toHaveBeenCalledOnce();
    expect(getMockRepo().updateSubscriptionStatus).toHaveBeenCalledWith('sub-uuid', 'past_due', fakeClient);
    expect(getMockRepo().commitTransaction).toHaveBeenCalledWith(fakeClient);
    expect(getMockRepo().rollbackTransaction).not.toHaveBeenCalled();
  });

  it('rolls back when the status update throws', async () => {
    getMockRepo().updateSubscriptionStatus.mockRejectedValue(new Error('db down'));
    await expect(svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-fail-2',
      eventType: 'subscription.on_hold',
      payload: { subscription_id: 'dodo-sub-id' },
    })).rejects.toThrow('db down');

    expect(getMockRepo().rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
  });
});

describe('handleSubscriptionCancelled (I8 — wrapped in transaction)', () => {
  let svc: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wid' });
    repo.findSubscriptionByProviderId.mockResolvedValue(FAKE_SUB_PRO);
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('flips the subscription to canceled inside a transaction', async () => {
    await svc.processBillingEvent({
      provider: 'razorpay',
      providerEventId: 'evt-cancel-1',
      eventType: 'subscription.cancelled',
      payload: { subscription: { id: 'rzp-sub-1' } },
    });

    expect(getMockRepo().beginTransaction).toHaveBeenCalled();
    expect(getMockRepo().updateSubscriptionStatus).toHaveBeenCalledWith('sub-uuid', 'canceled', fakeClient);
    expect(getMockRepo().commitTransaction).toHaveBeenCalled();
  });
});

describe('handleSubscriptionPaused / Resumed (I3)', () => {
  let svc: BillingService;
  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wid' });
    repo.findSubscriptionByProviderId.mockResolvedValue(FAKE_SUB_PRO);
  });

  it('Razorpay subscription.paused → status=past_due (v2 dropped the paused enum)', async () => {
    await svc.processBillingEvent({
      provider: 'razorpay',
      providerEventId: 'evt-pause-rzp',
      eventType: 'subscription.paused',
      payload: { subscription: { id: 'rzp-sub-1' } },
    });
    expect(getMockRepo().updateSubscriptionStatus).toHaveBeenCalledWith('sub-uuid', 'past_due');
  });

  it('Razorpay subscription.resumed → status=active', async () => {
    await svc.processBillingEvent({
      provider: 'razorpay',
      providerEventId: 'evt-resume-rzp',
      eventType: 'subscription.resumed',
      payload: { subscription: { id: 'rzp-sub-1' } },
    });
    expect(getMockRepo().updateSubscriptionStatus).toHaveBeenCalledWith('sub-uuid', 'active');
  });
});

/**
 * DODO_PAYMENTS_INTEGRATION_PLAN.md D1 (2026-07-27): `handleSubscriptionUpdated`
 * used to diff an inbound Stripe Price ID against the plan on file to detect
 * an out-of-band plan change (Stripe Dashboard / customer portal) — that
 * whole describe block (findSubscriptionByStripeId / findPlanByStripePriceId
 * / swap-plan-and-reset-wallet) tested Stripe-only logic that no longer
 * exists, so it's deleted rather than retargeted (nothing analogous runs for
 * Dodo yet — see the handler's own doc comment in billing.service.ts). This
 * replacement pins the new behaviour: Dodo's `subscription.updated` webhook
 * still reaches the handler (dodoAdapter.normalizeEventType maps it to the
 * `subscription_updated` action) but the handler is now a logged no-op.
 */
describe('handleSubscriptionUpdated — Stripe price-diffing removed (D1)', () => {
  let svc: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wid' });
  });

  it('Dodo subscription.updated reaches the handler but is a logged no-op — no plan swap, no wallet reset', async () => {
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-upd-dodo',
      eventType: 'subscription.updated',
      payload: { subscription_id: 'dodo-sub-id' },
    });

    expect(getMockRepo().updateSubscriptionPlan).not.toHaveBeenCalled();
    expect(getMockWallet().resetMonthlyCredits).not.toHaveBeenCalled();
    expect(fakeLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'dodo', event: 'subscription_updated' }),
      'subscription_updated_unsupported_for_provider',
    );
  });
});
