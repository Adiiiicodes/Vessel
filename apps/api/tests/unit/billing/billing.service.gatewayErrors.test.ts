// Audit-Pass2-2026-05-06 LOW: BillingService.initiateTopup and
// createSubscription wrap the gateway call in `try { } catch (err) { log.error }`
// so a transient `dodo_api_error` doesn't crash the request and the user
// gets a pending row to retry against. But the same catch ALSO silently
// swallows `APP_BASE_URL is not configured` — a deployer-misconfig that
// should surface as a 500 with a clear error, not a degraded UX where the
// frontend gets a topup with no `payment_url` and no idea why.
//
// The fix: only soft-suppress recognised gateway errors
// (dodo_not_configured, dodo_api_error, razorpay_not_configured,
// razorpay_api_error). Anything else propagates.
//
// DODO_PAYMENTS_INTEGRATION_PLAN.md D1 (2026-07-27): originally pinned via
// Stripe (stripe_not_configured / stripe_api_error) — retargeted to Dodo now
// that Stripe is deleted (no live customers). The classification behaviour
// itself is unchanged, just exercised through the gateway that replaced it.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findPlanByCode:                  vi.fn(),
    findPlanById:                    vi.fn(),
    createSubscription:              vi.fn(),
    createWallet:                    vi.fn(),
    insertLedgerTransaction:         vi.fn(),
    findSubscriptionById:            vi.fn(),
    findExistingSubscriptionByUserId: vi.fn().mockResolvedValue(null),
    findActiveSubscriptionByUserId:  vi.fn(),
    findWalletByUserId:              vi.fn(),
    createTopupPurchase:             vi.fn(),
    attachGatewayIdsToTopup:         vi.fn().mockResolvedValue(undefined),
    attachDodoIdsToTopup:            vi.fn().mockResolvedValue(undefined),
    attachGatewayIdsToSubscription:  vi.fn().mockResolvedValue(undefined),
    attachDodoIdsToSubscription:     vi.fn().mockResolvedValue(undefined),
    countryCodeExists:               vi.fn().mockResolvedValue(true),
    findUserEmailById:               vi.fn().mockResolvedValue('user@test.com'),
    findUserIdentityById:            vi.fn().mockResolvedValue({ email: 'user@test.com', name: 'User Test' }),
    setDodoCustomerId:               vi.fn().mockResolvedValue(undefined),
    updateSubscriptionStatus:        vi.fn().mockResolvedValue(undefined),
    findDodoProduct:                 vi.fn().mockResolvedValue({ dodo_product_id: 'prod_test_123' }),
    findPaymentPreferencesByUserId:  vi.fn().mockResolvedValue({ dodo_customer_id: 'cus_test', country_code: 'US' }),
    findCreditTiersByPlanCode:       vi.fn().mockResolvedValue([]),
    beginTransaction:                vi.fn(),
    commitTransaction:               vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:             vi.fn().mockResolvedValue(undefined),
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
    isConfigured: vi.fn().mockReturnValue(true),
    createTopupCheckout:        vi.fn(),
    createSubscriptionCheckout: vi.fn(),
    createCustomer:             vi.fn(),
  },
}));

// Partial mock — `resolveRazorpayCredentials` is passed through from the real
// module. It is a pure process.env read that BillingService's constructor calls
// to pick the test-vs-live key pair, so stubbing it out would test a different
// constructor than the one that ships.
vi.mock('../../../src/services/billing/gateway/razorpay.client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/billing/gateway/razorpay.client.js')>()),
  RazorpayClient: vi.fn().mockImplementation(() => ({
    createSubscriptionCheckoutSession: vi.fn(),
    createTopupPaymentLink: vi.fn(),
  })),
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { dodoGateway } from '../../../src/services/billing/gateway/dodo.client.js';

function getMockRepo() {
  const M = vi.mocked(BillingRepository);
  return M.mock.results[M.mock.results.length - 1].value as Record<string, ReturnType<typeof vi.fn>>;
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const PRO_PLAN = {
  id: 'plan-pro-id',
  code: 'pro',
  name: 'Pro',
  monthly_credits: 100,
  monthly_price_usd: 2500,
  supports_payg: true,
  payg_dollar_rate_cents: 38,
  topup_rate_tier: 'mid',
  payg_multiplier: 1.5,
};

const FAKE_TOPUP = {
  id: 'topup-uuid',
  user_id: 'user-1',
  credits_purchased: 100,
  amount_paid_cents: 2800,
  rate_per_credit_cents: 28,
  provider: 'dodo',
  status: 'pending',
};

describe('BillingService.initiateTopup — gateway error classification (Audit-Pass2 LOW)', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    const repo = getMockRepo();
    repo.findActiveSubscriptionByUserId.mockResolvedValue({ id: 'sub-1', plan_id: PRO_PLAN.id, provider: 'dodo' });
    repo.findPlanById.mockResolvedValue(PRO_PLAN);
    repo.createTopupPurchase.mockResolvedValue(FAKE_TOPUP);
    repo.findDodoProduct.mockResolvedValue({ dodo_product_id: 'prod_test_123' });
    repo.findPaymentPreferencesByUserId.mockResolvedValue({ dodo_customer_id: 'cus_test', country_code: 'US' });
    vi.mocked(dodoGateway.isConfigured).mockReturnValue(true);
  });

  it('soft-suppresses dodo_api_error (transient): returns a pending topup with no payment_url', async () => {
    vi.mocked(dodoGateway.createTopupCheckout).mockRejectedValue(
      new Error('dodo_api_error: 500 internal error'),
    );

    const result = await service.initiateTopup('user-1', { credits: 100 });

    expect(result).toMatchObject({ topup_id: 'topup-uuid', credits: 100 });
    expect(result.payment_url).toBeUndefined();
    expect(fakeLogger.error).toHaveBeenCalled();
  });

  it('soft-suppresses dodo_not_configured: returns a pending topup with no payment_url', async () => {
    vi.mocked(dodoGateway.createTopupCheckout).mockRejectedValue(
      new Error('dodo_not_configured'),
    );

    const result = await service.initiateTopup('user-1', { credits: 100 });

    expect(result.payment_url).toBeUndefined();
  });

  it('PROPAGATES non-gateway errors (e.g., APP_BASE_URL misconfig) instead of swallowing them', async () => {
    vi.mocked(dodoGateway.createTopupCheckout).mockRejectedValue(
      new Error('APP_BASE_URL is not configured — set APP_BASE_URL or pass an override'),
    );

    await expect(
      service.initiateTopup('user-1', { credits: 100 }),
    ).rejects.toThrow(/APP_BASE_URL/);
  });

  it('PROPAGATES generic errors (e.g., DB connection lost during gateway call)', async () => {
    vi.mocked(dodoGateway.createTopupCheckout).mockRejectedValue(
      new Error('database connection lost'),
    );

    await expect(
      service.initiateTopup('user-1', { credits: 100 }),
    ).rejects.toThrow(/database connection lost/);
  });
});

describe('BillingService.createSubscription — gateway error classification (Audit-Pass2 LOW)', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    const repo = getMockRepo();
    repo.findExistingSubscriptionByUserId.mockResolvedValue(null);
    repo.findPlanByCode.mockResolvedValue(PRO_PLAN);
    repo.findUserEmailById.mockResolvedValue('user@test.com');
    repo.findUserIdentityById.mockResolvedValue({ email: 'user@test.com', name: 'User Test' });
    repo.findDodoProduct.mockResolvedValue({ dodo_product_id: 'prod_test_123' });
    repo.findPaymentPreferencesByUserId.mockResolvedValue({ dodo_customer_id: 'cus_test', country_code: 'US' });
    vi.mocked(dodoGateway.isConfigured).mockReturnValue(true);
    repo.createSubscription.mockResolvedValue({
      id: 'sub-new', user_id: 'user-1', plan_id: PRO_PLAN.id, provider: 'dodo', status: 'pending',
      billing_mode: 'prepaid', current_period_start: new Date(), current_period_end: new Date(),
      payg_enabled: false, payg_monthly_cap_cents: 0,
    });
    repo.findSubscriptionById.mockResolvedValue({
      id: 'sub-new', user_id: 'user-1', plan_id: PRO_PLAN.id, provider: 'dodo', status: 'pending',
      billing_mode: 'prepaid', current_period_start: new Date(), current_period_end: new Date(),
      payg_enabled: false, payg_monthly_cap_cents: 0,
    });
  });

  it('soft-suppresses dodo_api_error: returns the pending subscription with no payment_url', async () => {
    vi.mocked(dodoGateway.createSubscriptionCheckout).mockRejectedValue(
      new Error('dodo_api_error: 503 service unavailable'),
    );

    const result = await service.createSubscription('user-1', {
      plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US',
    });

    expect(result.id).toBe('sub-new');
    expect(result.payment_url).toBeUndefined();
    expect(fakeLogger.error).toHaveBeenCalled();
  });

  /**
   * A 4xx from Dodo means WE sent a request it cannot accept — a permanent bug,
   * not a blip. Suppressing it leaves the user with a `pending` row, no
   * payment_url, and a generic "something went wrong" while the real reason
   * sits in a log nobody reads. That is precisely how `POST /customers` failing
   * with 422 "missing field `name`" went unnoticed: every first-time checkout
   * died there and looked like a vague UI error.
   */
  it('PROPAGATES a 4xx dodo_api_error instead of leaving a silent pending row', async () => {
    vi.mocked(dodoGateway.createSubscriptionCheckout).mockRejectedValue(
      new Error('dodo_api_error: 422 Failed to deserialize the JSON body into the target type'),
    );

    await expect(
      service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US' }),
    ).rejects.toThrow(/dodo_api_error: 422/);
  });

  it('keeps 429 soft — rate limiting is transient, not a bad request', async () => {
    vi.mocked(dodoGateway.createSubscriptionCheckout).mockRejectedValue(
      new Error('dodo_api_error: 429 too many requests'),
    );

    const result = await service.createSubscription('user-1', {
      plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US',
    });

    expect(result.id).toBe('sub-new');
    expect(result.payment_url).toBeUndefined();
  });

  /**
   * A hard gateway failure must not leave the row it just INSERTED behind.
   * `idx_subscriptions_user_id_active_unique` permits one non-terminal
   * subscription per user, so a stranded `pending` row locks the customer out
   * of every future checkout — and it made changePlan's rollback collide with
   * it (Postgres 23505) while trying to restore the plan they actually had.
   */
  it('cancels the row it created when the gateway fails hard', async () => {
    const repo = getMockRepo();
    vi.mocked(dodoGateway.createSubscriptionCheckout).mockRejectedValue(
      new Error('dodo_api_error: 422 bad request'),
    );

    await expect(
      service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US' }),
    ).rejects.toThrow();

    expect(repo.updateSubscriptionStatus).toHaveBeenCalledWith('sub-new', 'canceled');
  });

  /**
   * Dodo customer ids are scoped to an ENVIRONMENT; our `dodo_customer_id`
   * column is not. Switching DODO_ENVIRONMENT therefore hands a test-mode
   * `cus_...` to the live API, which answers `404 Customer ... not found` and
   * broke every checkout after the switch.
   */
  it('mints a fresh customer and retries when the stored id is from the other environment', async () => {
    const repo = getMockRepo();
    repo.findPaymentPreferencesByUserId.mockResolvedValue({
      dodo_customer_id: 'cus_from_test_mode',
      country_code: 'US',
    });
    repo.setDodoCustomerId.mockResolvedValue(undefined);
    vi.mocked(dodoGateway.createCustomer).mockResolvedValue({ customer_id: 'cus_fresh_live' });
    vi.mocked(dodoGateway.createSubscriptionCheckout)
      .mockRejectedValueOnce(new Error('dodo_api_error: 404 Customer cus_from_test_mode not found'))
      .mockResolvedValueOnce({ session_id: 'cks_ok', checkout_url: 'https://pay/ok' });

    const result = await service.createSubscription('user-1', {
      plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US',
    });

    expect(dodoGateway.createCustomer).toHaveBeenCalled();
    expect(repo.setDodoCustomerId).toHaveBeenCalledWith('user-1', 'cus_fresh_live');
    expect(result.payment_url).toBe('https://pay/ok');
  });

  it('PROPAGATES APP_BASE_URL misconfig errors', async () => {
    vi.mocked(dodoGateway.createSubscriptionCheckout).mockRejectedValue(
      new Error('APP_BASE_URL is not configured — set APP_BASE_URL or pass an override'),
    );

    await expect(
      service.createSubscription('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US' }),
    ).rejects.toThrow(/APP_BASE_URL/);
  });
});
