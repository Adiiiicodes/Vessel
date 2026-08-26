// Guarantee 3b (T33 in DODO_PAYMENTS_INTEGRATION_PLAN.md): renewal must
// grant the credit-ladder rung the user actually bought
// (`subscriptions.credit_tier_credits`), not the plan's base
// `monthly_credits`. "This is the bug that ships if credit_tier_credits is
// missed" — plan §6.2 / T33.
//
// The creation-time half of this guarantee (persisting credit_tier_credits
// at checkout) is covered in billing.service.createSubscription.dodo.test.ts.
//
// Mirrors the mocking style of the existing
// billing.service.handleSubscriptionRenewed.test.ts (Stripe renewal
// coverage) — same repo/WalletService mock shape, driven through the public
// `processBillingEvent` entry point exactly like that file does.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    upsertWebhookEvent:           vi.fn(),
    markWebhookEventProcessed:    vi.fn().mockResolvedValue(undefined),
    markWebhookEventFailed:       vi.fn().mockResolvedValue(undefined),
    findSubscriptionByProviderId: vi.fn(),
    findPlanById:                 vi.fn(),
    findWalletByUserId:           vi.fn(),
    beginTransaction:             vi.fn(),
    commitTransaction:            vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:          vi.fn().mockResolvedValue(undefined),
    activateSubscription:         vi.fn().mockResolvedValue(undefined),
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
    upsertWebhookEvent:           ReturnType<typeof vi.fn>;
    markWebhookEventProcessed:    ReturnType<typeof vi.fn>;
    markWebhookEventFailed:       ReturnType<typeof vi.fn>;
    findSubscriptionByProviderId: ReturnType<typeof vi.fn>;
    findPlanById:                 ReturnType<typeof vi.fn>;
    findWalletByUserId:           ReturnType<typeof vi.fn>;
    beginTransaction:             ReturnType<typeof vi.fn>;
    commitTransaction:            ReturnType<typeof vi.fn>;
    rollbackTransaction:          ReturnType<typeof vi.fn>;
    activateSubscription:         ReturnType<typeof vi.fn>;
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

// User is subscribed to Pro's 400-credit ladder rung — NOT the plan's base
// 100-credit grant. `credit_tier_credits` is what §6.2 added specifically so
// a renewal knows this.
const LADDER_SUB = {
  id: 'sub-ladder-1',
  user_id: 'user-1',
  plan_id: 'plan-pro',
  billing_mode: 'prepaid',
  provider: 'dodo',
  status: 'active',
  payg_enabled: false,
  payg_monthly_cap_cents: 0,
  current_period_start: new Date('2026-06-01'),
  current_period_end: new Date('2026-07-01'),
  credit_tier_credits: 400,
  dodo_subscription_id: 'dodo-sub-1',
};

const BASE_PRO_PLAN = {
  id: 'plan-pro',
  code: 'pro',
  name: 'Pro',
  monthly_credits: 100, // the PLAN's base rung — NOT what this user bought
  monthly_price_usd: 2500,
  supports_payg: true,
  payg_dollar_rate_cents: 38,
  credit_rollover_months: 0, // Pro = no rollover; Business overrides to 1 below
};

const DODO_RENEWAL_EVENT = {
  provider: 'dodo' as const,
  providerEventId: 'evt-dodo-renewal-1',
  eventType: 'subscription.renewed',
  payload: {
    subscription_id: 'dodo-sub-1',
    previous_billing_date: '2026-07-01T00:00:00.000Z',
    next_billing_date: '2026-08-01T00:00:00.000Z',
  } as Record<string, unknown>,
};

describe('BillingService.handleSubscriptionRenewed — Dodo credit-ladder renewal grant (plan §6.2 / T33)', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;

    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'webhook-id' });
    repo.findSubscriptionByProviderId.mockResolvedValue(LADDER_SUB);
    repo.findPlanById.mockResolvedValue(BASE_PRO_PLAN);
    repo.findWalletByUserId.mockResolvedValue({
      id: 'wallet-id-1',
      user_id: 'user-1',
      monthly_credits_remaining: 12,
      topup_credits_remaining: 0,
    });
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('THE GAP: grants the credit_tier_credits rung (400) on renewal, not the plan base (100)', async () => {
    await service.processBillingEvent(DODO_RENEWAL_EVENT);

    expect(getMockWalletSvc().resetMonthlyCredits).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        subscriptionId: 'sub-ladder-1',
        credits: 400,
      }),
    );
  });

  it('base-rung subscribers (credit_tier_credits null) still get the plan base grant', async () => {
    getMockRepo().findSubscriptionByProviderId.mockResolvedValue({ ...LADDER_SUB, credit_tier_credits: null });

    await service.processBillingEvent(DODO_RENEWAL_EVENT);

    expect(getMockWalletSvc().resetMonthlyCredits).toHaveBeenCalledWith(
      expect.objectContaining({ credits: 100 }),
    );
  });

  // PM5 rollover is implemented inside WalletService, but it only engages when
  // the caller passes creditRolloverMonths. The parameter defaults to 0
  // (discard), so forgetting to thread it through leaves the whole feature
  // inert with every test still green — Business customers would silently keep
  // losing their unused credits. These two pin the wiring, not the behaviour.
  it('forwards the plan credit_rollover_months so Business actually carries credits', async () => {
    getMockRepo().findPlanById.mockResolvedValue({
      ...BASE_PRO_PLAN,
      code: 'business',
      monthly_credits: 300,
      credit_rollover_months: 1,
    });

    await service.processBillingEvent(DODO_RENEWAL_EVENT);

    expect(getMockWalletSvc().resetMonthlyCredits).toHaveBeenCalledWith(
      expect.objectContaining({ creditRolloverMonths: 1 }),
    );
  });

  it('forwards 0 for plans without rollover, preserving the discard path', async () => {
    await service.processBillingEvent(DODO_RENEWAL_EVENT);

    expect(getMockWalletSvc().resetMonthlyCredits).toHaveBeenCalledWith(
      expect.objectContaining({ creditRolloverMonths: 0 }),
    );
  });
});
