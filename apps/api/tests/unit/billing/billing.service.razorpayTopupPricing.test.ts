// Phase 4 / BACKEND.md entry 4: Razorpay top-ups used to pass the USD-cents
// top-up rate straight through as `amountPaise`, undercharging Indian
// purchasers ~85-90x. No USD->INR rate source exists anywhere in this
// codebase, so `initiateTopup` now fails closed (503) for Razorpay top-ups
// until RAZORPAY_TOPUP_PAISE_PER_CREDIT_* is explicitly configured, instead
// of silently charging the wrong amount.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findActiveSubscriptionByUserId: vi.fn(),
    findPlanById:                   vi.fn(),
    createTopupPurchase:            vi.fn(),
    attachGatewayIdsToTopup:        vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({
    assignGatewayForUser: vi.fn().mockResolvedValue('razorpay'),
  })),
}));

const createTopupPaymentLink = vi.fn().mockResolvedValue({
  payment_url: 'https://rzp.example/pay/123',
  rzp_payment_link_id: 'plink_123',
});

// Partial mock — see the note in billing.service.gatewayErrors.test.ts:
// `resolveRazorpayCredentials` must stay real so the constructor picks
// credentials the way it does in production.
vi.mock('../../../src/services/billing/gateway/razorpay.client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/billing/gateway/razorpay.client.js')>()),
  RazorpayClient: vi.fn().mockImplementation(() => ({
    createTopupPaymentLink,
  })),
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

const MID_PLAN = {
  id: 'plan-pro-id',
  code: 'pro',
  name: 'Pro',
  monthly_credits: 100,
  topup_rate_tier: 'mid',
};

const ENV_KEYS = [
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_TOPUP_PAISE_PER_CREDIT_BEST',
  'RAZORPAY_TOPUP_PAISE_PER_CREDIT_MID',
  'RAZORPAY_TOPUP_PAISE_PER_CREDIT_HIGH',
  // The topup callback URL is built from this (billing.service.ts frontendUrl).
  // It used to be interpolated unguarded, so an unset var produced the literal
  // string "undefined/billing/topup/return?..." and handed it to Razorpay as a
  // callback; that now throws instead, which this suite has to satisfy.
  'APP_FRONTEND_URL',
] as const;
const savedEnv: Record<string, string | undefined> = {};

describe('BillingService.initiateTopup — Razorpay INR-paise pricing (fail closed)', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
    process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';
    process.env.APP_FRONTEND_URL = 'https://app.example.test';
    delete process.env.RAZORPAY_TOPUP_PAISE_PER_CREDIT_BEST;
    delete process.env.RAZORPAY_TOPUP_PAISE_PER_CREDIT_MID;
    delete process.env.RAZORPAY_TOPUP_PAISE_PER_CREDIT_HIGH;

    service = new BillingService({} as any, fakeLogger);
    const repo = getMockRepo();
    repo.findActiveSubscriptionByUserId.mockResolvedValue({ id: 'sub-1', plan_id: MID_PLAN.id, provider: 'razorpay' });
    repo.findPlanById.mockResolvedValue(MID_PLAN);
    repo.createTopupPurchase.mockImplementation((args: Record<string, unknown>) => ({
      id: 'topup-uuid',
      user_id: 'user-1',
      credits_purchased: args.creditsPurchased,
      amount_paid_cents: args.amountPaidCents,
      rate_per_credit_cents: args.ratePerCreditCents,
      provider: args.provider,
      status: 'pending',
    }));
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('rejects with RAZORPAY_TOPUP_PRICING_NOT_CONFIGURED when no INR rate is set (no DB row created)', async () => {
    const repo = getMockRepo();

    await expect(
      service.initiateTopup('user-1', { credits: 100 }),
    ).rejects.toMatchObject({ code: 'RAZORPAY_TOPUP_PRICING_NOT_CONFIGURED', statusCode: 503 });

    expect(repo.createTopupPurchase).not.toHaveBeenCalled();
    expect(createTopupPaymentLink).not.toHaveBeenCalled();
  });

  it('charges credits × the configured INR-paise rate (not the USD-cents rate) once configured', async () => {
    process.env.RAZORPAY_TOPUP_PAISE_PER_CREDIT_MID = '2400'; // ₹24.00/credit, a real INR figure

    const result = await service.initiateTopup('user-1', { credits: 100 });

    expect(result.amount_cents).toBe(240000); // 100 credits × 2400 paise, NOT 100 × 28¢ = 2800
    expect(createTopupPaymentLink).toHaveBeenCalledWith(
      expect.objectContaining({
        amountPaise: 240000,
        // The callback must point at the FRONTEND return page, not the API
        // origin — a paying customer redirected to the API host lands on a 404.
        callbackUrl: expect.stringContaining('https://app.example.test/billing/topup/return'),
      }),
    );
  });
});
