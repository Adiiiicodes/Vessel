// Guarantee 5: PAYG mandate ceiling (DODO_PAYMENTS_INTEGRATION_PLAN.md §7.9).
//
// `payg_monthly_cap_cents` is enforced in OUR code, but the Dodo mandate
// authorises a SEPARATE ceiling fixed at mandate-creation time
// (`dodo_payg_mandate_cap_cents`). If a user raises their cap above the
// authorised ceiling, the month-end charge is declined by the BANK, not by
// us — invisible until it bounces. `updatePaygCap` must therefore:
//
//   (a) allow lowering freely, applied immediately;
//   (b) allow raising up to (but not past) the already-authorised ceiling,
//       applied immediately;
//   (c) when raising ABOVE the authorised ceiling, require a NEW mandate and
//       leave the ENFORCED cap (`payg_monthly_cap_cents`) unchanged until the
//       new mandate is confirmed `active` — silently accepting the higher
//       cap now would let our code approve spend the bank never approved.
//
// Mocking style mirrors the constructor-mock + `mock.results` lookup pattern
// used throughout tests/unit/billing/ (e.g. billing.service.createSubscription.test.ts).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findActiveSubscriptionByUserId: vi.fn(),
    updatePaygCap:                  vi.fn().mockResolvedValue(undefined),
    findDodoProduct:                vi.fn(),
    findPaymentPreferencesByUserId: vi.fn(),
    findUserEmailById:              vi.fn(),
    setDodoCustomerId:              vi.fn().mockResolvedValue(undefined),
    setDodoPaygMandate:             vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

// Partial mock — `resolveDodoEnvironment` is passed through from the real
// module (a pure process.env read the service imports from here).
vi.mock('../../../src/services/billing/gateway/dodo.client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/billing/gateway/dodo.client.js')>()),
  dodoGateway: {
    isConfigured:          vi.fn().mockReturnValue(true),
    createOnDemandMandate: vi.fn(),
  },
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { dodoGateway } from '../../../src/services/billing/gateway/dodo.client.js';

function getMockRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as {
    findActiveSubscriptionByUserId: ReturnType<typeof vi.fn>;
    updatePaygCap:                  ReturnType<typeof vi.fn>;
    findDodoProduct:                ReturnType<typeof vi.fn>;
    findPaymentPreferencesByUserId: ReturnType<typeof vi.fn>;
    findUserEmailById:              ReturnType<typeof vi.fn>;
    setDodoCustomerId:              ReturnType<typeof vi.fn>;
    setDodoPaygMandate:             ReturnType<typeof vi.fn>;
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const DODO_PAYG_PRODUCT = {
  id: 'dp-payg',
  environment: 'test',
  kind: 'payg_mandate' as const,
  plan_code: null,
  billing_period: null,
  credits: null,
  rate_tier: null,
  dodo_product_id: 'prod_payg_mandate',
  price_cents: 100,
  is_active: true,
  created_at: new Date(),
  updated_at: new Date(),
};

// Enforced cap ($150) and the bank-authorised mandate ceiling ($200) are
// deliberately different, so the boundary between "applies immediately" and
// "needs a new mandate" is unambiguous in every test below.
function dodoPaygSub(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub-payg-1',
    user_id: 'user-1',
    plan_id: 'plan-pro',
    billing_mode: 'postpaid',
    provider: 'dodo',
    status: 'active',
    payg_enabled: true,
    payg_monthly_cap_cents: 15000, // enforced cap currently in force
    dodo_payg_mandate_cap_cents: 20000, // ceiling the bank actually authorised
    current_period_start: new Date(),
    current_period_end: new Date(),
    ...overrides,
  };
}

const ORIGINAL_PROCESS_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_PROCESS_ENV };
});

describe('BillingService.updatePaygCap — Dodo mandate ceiling (plan §7.9)', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DODO_ENVIRONMENT = 'test_mode';
    service = new BillingService({} as any, fakeLogger);

    const repo = getMockRepo();
    repo.findActiveSubscriptionByUserId.mockResolvedValue(dodoPaygSub());
    repo.findDodoProduct.mockResolvedValue(DODO_PAYG_PRODUCT);
    repo.findPaymentPreferencesByUserId.mockResolvedValue({
      id: 'pref-1',
      user_id: 'user-1',
      country_code: 'US',
      payment_gateway: 'dodo',
      rzp_customer_id: null,
      stripe_customer_id: null,
      dodo_customer_id: 'cust_1',
      created_at: new Date(),
      updated_at: new Date(),
    });

    vi.mocked(dodoGateway.isConfigured).mockReturnValue(true);
    vi.mocked(dodoGateway.createOnDemandMandate).mockResolvedValue({
      subscription_id: 'dodo-payg-sub-new',
      payment_link: 'https://test.dodopayments.com/pay/mandate_new',
    });
  });

  it('lowering the cap applies immediately with no new mandate', async () => {
    const repo = getMockRepo();

    const result = await service.updatePaygCap('user-1', 5000);

    expect(repo.updatePaygCap).toHaveBeenCalledWith('sub-payg-1', 5000);
    expect(dodoGateway.createOnDemandMandate).not.toHaveBeenCalled();
    expect(repo.setDodoPaygMandate).not.toHaveBeenCalled();
    expect(result).toEqual({ cap_cents: 5000 });
  });

  it('raising up to (but not past) the already-authorised mandate ceiling applies immediately', async () => {
    const repo = getMockRepo();

    // Exactly equal to dodo_payg_mandate_cap_cents (20000) — the bank already
    // approved this amount, so no new mandate should be required.
    const result = await service.updatePaygCap('user-1', 20000);

    expect(repo.updatePaygCap).toHaveBeenCalledWith('sub-payg-1', 20000);
    expect(dodoGateway.createOnDemandMandate).not.toHaveBeenCalled();
    expect(repo.setDodoPaygMandate).not.toHaveBeenCalled();
    expect(result).toEqual({ cap_cents: 20000 });
  });

  it('raising ABOVE the mandate ceiling requires a new mandate and leaves the enforced cap unchanged', async () => {
    const repo = getMockRepo();

    const result = await service.updatePaygCap('user-1', 30000);

    // A fresh mandate must be requested at the new (higher) ceiling.
    expect(dodoGateway.createOnDemandMandate).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        customerId: 'cust_1',
        productId: 'prod_payg_mandate',
        capCents: 30000,
      }),
    );

    // The newly-authorised ceiling is recorded on dodo_payg_mandate_cap_cents...
    expect(repo.setDodoPaygMandate).toHaveBeenCalledWith('sub-payg-1', {
      subscriptionId: 'dodo-payg-sub-new',
      capCents: 30000,
    });

    // ...but the ENFORCED cap (payg_monthly_cap_cents) must NOT move until
    // the new mandate is confirmed active. Silently promoting it here would
    // let our own code approve spend the bank hasn't authorised yet.
    expect(repo.updatePaygCap).not.toHaveBeenCalled();

    expect(result).toEqual({
      cap_cents: 15000, // OLD enforced cap — still in force
      mandate_required: true,
      payg_subscription_id: 'dodo-payg-sub-new',
      payment_link: 'https://test.dodopayments.com/pay/mandate_new',
    });
  });

  it('never writes the raised amount directly to payg_monthly_cap_cents when a new mandate is required', async () => {
    // Regression guard for the exact failure mode the plan warns about: if
    // updatePaygCap ever starts calling repo.updatePaygCap(sub.id, capCents)
    // unconditionally for a Dodo cap raise, this is what catches it.
    await service.updatePaygCap('user-1', 30000);

    const repo = getMockRepo();
    const wroteNewCapDirectly = repo.updatePaygCap.mock.calls.some(
      (call: unknown[]) => call[1] === 30000,
    );
    expect(wroteNewCapDirectly).toBe(false);
  });

  it('requesting a new mandate always carries the requested cap, never the old one', async () => {
    await service.updatePaygCap('user-1', 45000);

    expect(dodoGateway.createOnDemandMandate).toHaveBeenCalledWith(
      expect.objectContaining({ capCents: 45000 }),
    );
    expect(getMockRepo().setDodoPaygMandate).toHaveBeenCalledWith(
      'sub-payg-1',
      expect.objectContaining({ capCents: 45000 }),
    );
  });
});
