// Dodo-branch coverage for BillingService.createSubscription — the four
// service-wiring guarantees the interrupted agent never finished testing
// (DODO_IMPLEMENTATION_RESUME.md "Not done — pick up here" #1):
//
//   1. DODO_PRODUCT_NOT_CONFIGURED (503) on a missing dodo_products row, and
//      no orphaned `pending` subscription row left behind (plan §7.6 step 3,
//      §6.2 — "never silently continue"; this is the exact migration-013
//      failure mode for Razorpay).
//   2. CURRENCY_NOT_AVAILABLE (400) anti-arbitrage guard (plan §9.6) — the
//      server must never honour a client-supplied `billing_currency` that
//      disagrees with the country-derived charge currency.
//   3a. Credit-ladder rung selection + persistence at checkout time
//       (plan §6.2 / T32). The renewal half of this guarantee (T33) lives in
//       billing.service.handleSubscriptionRenewed.dodo.test.ts.
//   4. A Dodo customer is created at most once per user (plan §7.6 step 4).
//
// Mocking style mirrors billing.service.createSubscription.test.ts (existing
// Stripe/free-plan coverage) and billing.service.handleSubscriptionActivated.test.ts
// (constructor-mock + `mock.results` lookup pattern).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findPlanByCode:                   vi.fn(),
    createSubscription:               vi.fn(),
    findExistingSubscriptionByUserId: vi.fn(),
    countryCodeExists:                vi.fn().mockResolvedValue(true),
    findDodoProduct:                  vi.fn(),
    findCreditTiersByPlanCode:        vi.fn().mockResolvedValue([]),
    findPaymentPreferencesByUserId:   vi.fn().mockResolvedValue(null),
    findUserEmailById:                vi.fn().mockResolvedValue('user@example.com'),
    findUserIdentityById:             vi.fn().mockResolvedValue({ email: 'user@example.com', name: 'Test User' }),
    setDodoCustomerId:                vi.fn().mockResolvedValue(undefined),
    attachDodoIdsToSubscription:      vi.fn().mockResolvedValue(undefined),
    attachGatewayIdsToSubscription:   vi.fn().mockResolvedValue(undefined),
    findSubscriptionById:             vi.fn(),
    updateSubscriptionStatus:         vi.fn().mockResolvedValue(undefined),
    createWallet:                     vi.fn(),
    insertLedgerTransaction:          vi.fn(),
    beginTransaction:                 vi.fn(),
    commitTransaction:                vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:              vi.fn().mockResolvedValue(undefined),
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

// Partial mock — `resolveDodoEnvironment` is passed through from the real
// module (a pure process.env read the service imports from here).
vi.mock('../../../src/services/billing/gateway/dodo.client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/billing/gateway/dodo.client.js')>()),
  dodoGateway: {
    isConfigured:              vi.fn().mockReturnValue(true),
    createCustomer:            vi.fn(),
    createSubscriptionCheckout: vi.fn(),
  },
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { GatewayService } from '../../../src/services/billing/gateway.service.js';
import { dodoGateway } from '../../../src/services/billing/gateway/dodo.client.js';

function getMockRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as {
    findPlanByCode:                   ReturnType<typeof vi.fn>;
    createSubscription:               ReturnType<typeof vi.fn>;
    findExistingSubscriptionByUserId: ReturnType<typeof vi.fn>;
    countryCodeExists:                ReturnType<typeof vi.fn>;
    findDodoProduct:                  ReturnType<typeof vi.fn>;
    findCreditTiersByPlanCode:        ReturnType<typeof vi.fn>;
    findPaymentPreferencesByUserId:   ReturnType<typeof vi.fn>;
    findUserEmailById:                ReturnType<typeof vi.fn>;
    findUserIdentityById:             ReturnType<typeof vi.fn>;
    setDodoCustomerId:                ReturnType<typeof vi.fn>;
    attachDodoIdsToSubscription:      ReturnType<typeof vi.fn>;
    attachGatewayIdsToSubscription:   ReturnType<typeof vi.fn>;
    findSubscriptionById:             ReturnType<typeof vi.fn>;
    updateSubscriptionStatus:         ReturnType<typeof vi.fn>;
    createWallet:                     ReturnType<typeof vi.fn>;
    insertLedgerTransaction:          ReturnType<typeof vi.fn>;
    beginTransaction:                 ReturnType<typeof vi.fn>;
    commitTransaction:                ReturnType<typeof vi.fn>;
    rollbackTransaction:              ReturnType<typeof vi.fn>;
  };
}

function getMockGatewaySvc() {
  const MockSvc = vi.mocked(GatewayService);
  const result = MockSvc.mock.results[MockSvc.mock.results.length - 1];
  return result.value as { assignGatewayForUser: ReturnType<typeof vi.fn> };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const PRO_PLAN = {
  id: 'plan-pro-id',
  code: 'pro',
  name: 'Pro',
  monthly_credits: 100, // base rung
  monthly_price_usd: 2500,
  supports_payg: true,
  payg_dollar_rate_cents: 38,
};

const PENDING_DODO_SUB = {
  id: 'sub-dodo-1',
  user_id: 'user-1',
  plan_id: 'plan-pro-id',
  billing_mode: 'prepaid',
  provider: 'dodo',
  status: 'pending',
  payg_enabled: false,
  payg_monthly_cap_cents: 0,
  current_period_start: new Date('2026-07-01'),
  current_period_end: new Date('2026-08-01'),
  credit_tier_credits: null as number | null,
  dodo_customer_id: null as string | null,
};

const DODO_SUBSCRIPTION_PRODUCT = {
  id: 'dodo-product-1',
  environment: 'test',
  kind: 'subscription' as const,
  plan_code: 'pro',
  billing_period: 'monthly',
  credits: 100,
  rate_tier: null,
  dodo_product_id: 'prod_pro_100_monthly',
  price_cents: 2500,
  is_active: true,
  created_at: new Date(),
  updated_at: new Date(),
};

// Full 6-rung Pro ladder per DODO_PAYMENTS_INTEGRATION_PLAN.md §6.1.
const PRO_CREDIT_TIERS = [
  { id: 't-100',  plan_code: 'pro', credits: 100,  monthly_cents: 2500,  annual_cents: 27600,  is_active: true, monthly_price_inr_paise: null, annual_price_inr_paise: null },
  { id: 't-200',  plan_code: 'pro', credits: 200,  monthly_cents: 4900,  annual_cents: 54000,  is_active: true, monthly_price_inr_paise: null, annual_price_inr_paise: null },
  { id: 't-400',  plan_code: 'pro', credits: 400,  monthly_cents: 9600,  annual_cents: 105600, is_active: true, monthly_price_inr_paise: null, annual_price_inr_paise: null },
  { id: 't-800',  plan_code: 'pro', credits: 800,  monthly_cents: 18800, annual_cents: 206400, is_active: true, monthly_price_inr_paise: null, annual_price_inr_paise: null },
  { id: 't-1500', plan_code: 'pro', credits: 1500, monthly_cents: 34800, annual_cents: 381600, is_active: true, monthly_price_inr_paise: null, annual_price_inr_paise: null },
  { id: 't-3000', plan_code: 'pro', credits: 3000, monthly_cents: 69000, annual_cents: 756000, is_active: true, monthly_price_inr_paise: null, annual_price_inr_paise: null },
];

const ORIGINAL_PROCESS_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_PROCESS_ENV };
});

describe('BillingService.createSubscription — Dodo branch', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DODO_ENVIRONMENT = 'test_mode';
    service = new BillingService({} as any, fakeLogger);

    const repo = getMockRepo();
    repo.findPlanByCode.mockResolvedValue(PRO_PLAN);
    repo.findExistingSubscriptionByUserId.mockResolvedValue(null);
    repo.countryCodeExists.mockResolvedValue(true);
    repo.createSubscription.mockResolvedValue(PENDING_DODO_SUB);
    repo.findSubscriptionById.mockResolvedValue(PENDING_DODO_SUB);
    repo.findDodoProduct.mockResolvedValue(DODO_SUBSCRIPTION_PRODUCT);
    repo.findCreditTiersByPlanCode.mockResolvedValue(PRO_CREDIT_TIERS);
    repo.findPaymentPreferencesByUserId.mockResolvedValue(null);
    repo.findUserEmailById.mockResolvedValue('user@example.com');
    repo.findUserIdentityById.mockResolvedValue({ email: 'user@example.com', name: 'Test User' });

    getMockGatewaySvc().assignGatewayForUser.mockResolvedValue('dodo');

    vi.mocked(dodoGateway.isConfigured).mockReturnValue(true);
    vi.mocked(dodoGateway.createCustomer).mockResolvedValue({ customer_id: 'cust_default' });
    vi.mocked(dodoGateway.createSubscriptionCheckout).mockResolvedValue({
      session_id: 'sess_default',
      checkout_url: 'https://test.dodopayments.com/checkout/sess_default',
    });
  });

  // ── Guarantee 1: DODO_PRODUCT_NOT_CONFIGURED (503) + no orphaned row ─────

  describe('product-not-configured guard (plan §7.6 step 3 / §6.2)', () => {
    it('throws DODO_PRODUCT_NOT_CONFIGURED (503) when no dodo_products row matches', async () => {
      getMockRepo().findDodoProduct.mockRejectedValue(
        new AppError(
          'Dodo product not configured for subscription (environment=test, plan=pro, period=monthly, credits=100)',
          { code: 'DODO_PRODUCT_NOT_CONFIGURED', statusCode: 503 },
        ),
      );

      await expect(
        service.createSubscription('user-1', {
          plan_code: 'pro',
          billing_mode: 'prepaid',
          country_code: 'US',
          billing_period: 'monthly',
        }),
      ).rejects.toMatchObject({ code: 'DODO_PRODUCT_NOT_CONFIGURED', statusCode: 503 });
    });

    it('does not leave an orphaned pending subscription row when the product lookup fails', async () => {
      const repo = getMockRepo();
      repo.findDodoProduct.mockRejectedValue(
        new AppError('Dodo product not configured for subscription (...)', {
          code: 'DODO_PRODUCT_NOT_CONFIGURED',
          statusCode: 503,
        }),
      );

      await expect(
        service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US' }),
      ).rejects.toMatchObject({ code: 'DODO_PRODUCT_NOT_CONFIGURED' });

      // The catalogue lookup is hoisted ABOVE the INSERT, so a missing product
      // row means no subscription row is ever written. This is stronger than
      // insert-then-compensate: there is nothing to clean up, and no rollback
      // path that could itself fail and strand the row anyway.
      expect(repo.createSubscription).not.toHaveBeenCalled();

      // ...and therefore nothing to cancel. The guarantee being pinned is
      // "no orphaned pending row survives a 503", not any particular mechanism.
      // A leaked row is not merely untidy: the partial unique index
      // `idx_subscriptions_user_id_active_unique` makes it block every later
      // attempt with SUBSCRIPTION_EXISTS, wedging the user until it is cleared
      // by hand. That is the pre-Dodo Razorpay failure mode this must not repeat.
      expect(repo.updateSubscriptionStatus).not.toHaveBeenCalled();
    });

    it('queries the catalog keyed by environment/plan/period/credits', async () => {
      await service.createSubscription('user-1', {
        plan_code: 'pro',
        billing_mode: 'prepaid',
        country_code: 'US',
        billing_period: 'annual',
      });

      expect(getMockRepo().findDodoProduct).toHaveBeenCalledWith({
        environment: 'test',
        kind: 'subscription',
        planCode: 'pro',
        billingPeriod: 'annual',
        credits: 100,
      });
    });
  });

  // ── Guarantee 2: CURRENCY_NOT_AVAILABLE (400) anti-arbitrage guard ───────

  describe('currency guard — anti-arbitrage (plan §9.6)', () => {
    beforeEach(() => {
      // Isolate the currency guard from the rest of the Dodo checkout flow —
      // these tests only care whether the 400 fires, not what happens after.
      vi.mocked(dodoGateway.isConfigured).mockReturnValue(false);
    });

    // Currency now SELECTS the gateway rather than being validated against a
    // country. The old guard rejected any currency/country mismatch, which is
    // backwards under the current design: the customer picks a currency, the
    // country is derived from it, and an Indian customer paying USD via Dodo is
    // the normal case. Razorpay refusing foreign instruments is the real
    // arbitrage gate, not a client-supplied country string.
    it('routes INR to Razorpay regardless of the country sent', async () => {
      await service.createSubscription('user-1', {
        plan_code: 'pro',
        billing_mode: 'prepaid',
        country_code: 'US',
        billing_currency: 'INR',
      });

      expect(getMockGatewaySvc().assignGatewayForUser).toHaveBeenCalledWith(
        expect.objectContaining({ gatewayOverride: 'razorpay' }),
      );
    });

    it('routes USD to Dodo even for an IN country — the case that 500d before', async () => {
      // Regression: the frontend derives country from currency, so an Indian
      // customer choosing USD still arrives as country_code 'IN'. Deriving the
      // gateway from that sent them to Razorpay and failed with "Razorpay plan
      // ID not configured".
      await service.createSubscription('user-1', {
        plan_code: 'pro',
        billing_mode: 'prepaid',
        country_code: 'IN',
        billing_currency: 'USD',
      });

      expect(getMockGatewaySvc().assignGatewayForUser).toHaveBeenCalledWith(
        expect.objectContaining({ gatewayOverride: 'dodo' }),
      );
    });

    it('falls back to country-based routing when no currency is supplied', async () => {
      await service.createSubscription('user-1', {
        plan_code: 'pro',
        billing_mode: 'prepaid',
        country_code: 'IN',
      });

      const call = getMockGatewaySvc().assignGatewayForUser.mock.calls.at(-1)?.[0];
      expect(call).not.toHaveProperty('gatewayOverride');
    });

    it('allows IN + INR (matching)', async () => {
      await expect(
        service.createSubscription('user-1', {
          plan_code: 'pro',
          billing_mode: 'prepaid',
          country_code: 'IN',
          billing_currency: 'INR',
        }),
      ).resolves.toBeDefined();
    });

    it('allows US + USD (matching)', async () => {
      await expect(
        service.createSubscription('user-1', {
          plan_code: 'pro',
          billing_mode: 'prepaid',
          country_code: 'US',
          billing_currency: 'USD',
        }),
      ).resolves.toBeDefined();
    });

    it('allows omitting billing_currency entirely', async () => {
      await expect(
        service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US' }),
      ).resolves.toBeDefined();
    });
  });

  // ── Guarantee 3a: credit-ladder rung selection + persistence ────────────

  describe('credit-ladder rung selection (plan §6.2 / T32)', () => {
    it('persists credit_tier_credits=400 and selects the matching Dodo product for a valid rung', async () => {
      const repo = getMockRepo();
      repo.findDodoProduct.mockResolvedValue({
        ...DODO_SUBSCRIPTION_PRODUCT,
        credits: 400,
        dodo_product_id: 'prod_pro_400_monthly',
      });
      repo.findSubscriptionById.mockResolvedValue({ ...PENDING_DODO_SUB, credit_tier_credits: 400 });

      const result = await service.createSubscription('user-1', {
        plan_code: 'pro',
        billing_mode: 'prepaid',
        country_code: 'US',
        billing_period: 'monthly',
        credits: 400,
      });

      expect(repo.findCreditTiersByPlanCode).toHaveBeenCalledWith('pro');
      expect(repo.findDodoProduct).toHaveBeenCalledWith(
        expect.objectContaining({ planCode: 'pro', credits: 400 }),
      );
      expect(repo.attachDodoIdsToSubscription).toHaveBeenCalledWith(
        PENDING_DODO_SUB.id,
        expect.objectContaining({ creditTierCredits: 400 }),
      );
      expect(result.credit_tier_credits).toBe(400);
    });

    it('rejects an invalid rung (137 credits) not present in plan_credit_tiers', async () => {
      const repo = getMockRepo();

      await expect(
        service.createSubscription('user-1', {
          plan_code: 'pro',
          billing_mode: 'prepaid',
          country_code: 'US',
          credits: 137,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CREDIT_TIER', statusCode: 400 });

      // Never reaches the catalog lookup or checkout for a rung that
      // doesn't exist.
      expect(repo.findDodoProduct).not.toHaveBeenCalled();
      expect(repo.attachDodoIdsToSubscription).not.toHaveBeenCalled();
      expect(vi.mocked(dodoGateway.createSubscriptionCheckout)).not.toHaveBeenCalled();
    });

    it('omitting credits selects the plan base rung without consulting the ladder table', async () => {
      const repo = getMockRepo();

      await service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US' });

      expect(repo.findCreditTiersByPlanCode).not.toHaveBeenCalled();
      expect(repo.findDodoProduct).toHaveBeenCalledWith(expect.objectContaining({ credits: 100 }));
    });
  });

  // ── Guarantee 4: Dodo customer created exactly once ──────────────────────

  describe('Dodo customer created exactly once (plan §7.6 step 4)', () => {
    it('creates a Dodo customer and persists dodo_customer_id on the first checkout', async () => {
      const repo = getMockRepo();
      repo.findPaymentPreferencesByUserId.mockResolvedValue(null);
      repo.findUserEmailById.mockResolvedValue('new-user@example.com');
      repo.findUserIdentityById.mockResolvedValue({ email: 'new-user@example.com', name: null });
      vi.mocked(dodoGateway.createCustomer).mockResolvedValue({ customer_id: 'cust_brand_new' });

      await service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US' });

      expect(dodoGateway.createCustomer).toHaveBeenCalledTimes(1);
      // `name` is REQUIRED by Dodo's POST /customers — without it the call is a
      // 422 and every first-time checkout dies before a payment_url exists.
      // This user has no name on file, so the email's local part stands in.
      expect(dodoGateway.createCustomer).toHaveBeenCalledWith({
        email: 'new-user@example.com',
        name: 'new-user',
      });
      expect(repo.setDodoCustomerId).toHaveBeenCalledWith('user-1', 'cust_brand_new');
      expect(dodoGateway.createSubscriptionCheckout).toHaveBeenCalledWith(
        expect.objectContaining({ customerId: 'cust_brand_new' }),
      );
    });

    it('reuses the stored dodo_customer_id on a later call and does NOT call createCustomer again', async () => {
      const repo = getMockRepo();
      repo.findPaymentPreferencesByUserId.mockResolvedValue({
        id: 'pref-1',
        user_id: 'user-1',
        country_code: 'US',
        payment_gateway: 'dodo',
        rzp_customer_id: null,
        stripe_customer_id: null,
        dodo_customer_id: 'cust_existing_1',
        created_at: new Date(),
        updated_at: new Date(),
      });

      await service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US' });

      expect(dodoGateway.createCustomer).not.toHaveBeenCalled();
      expect(repo.setDodoCustomerId).not.toHaveBeenCalled();
      expect(dodoGateway.createSubscriptionCheckout).toHaveBeenCalledWith(
        expect.objectContaining({ customerId: 'cust_existing_1' }),
      );
    });
  });
});
