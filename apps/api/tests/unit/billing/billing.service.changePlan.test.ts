import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findExistingSubscriptionByUserId: vi.fn(),
    findPlanByCode:                   vi.fn(),
    findSubscriptionById:             vi.fn(),
    findUserEmailById:                vi.fn().mockResolvedValue('user@example.com'),
    findDodoProduct:                  vi.fn().mockResolvedValue({ dodo_product_id: 'prod_test_123' }),
    findCreditTiersByPlanCode:        vi.fn().mockResolvedValue([]),
    createSubscription:               vi.fn(),
    updateSubscriptionStatus:         vi.fn().mockResolvedValue(undefined),
    createWallet:                     vi.fn(),
    insertLedgerTransaction:          vi.fn(),
    attachGatewayIdsToSubscription:   vi.fn().mockResolvedValue(undefined),
    attachDodoIdsToSubscription:      vi.fn().mockResolvedValue(undefined),
    clearPlanChange:                  vi.fn().mockResolvedValue(undefined),
    countryCodeExists:                vi.fn().mockResolvedValue(true),
    findPaymentPreferencesByUserId:   vi.fn().mockResolvedValue({ dodo_customer_id: 'cus_test_1' }),
    upsertPaymentPreferences:         vi.fn().mockResolvedValue(undefined),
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
    isConfigured:      vi.fn().mockReturnValue(true),
    changePlan:        vi.fn().mockResolvedValue(undefined),
    createCustomer:    vi.fn(),
    createSubscriptionCheckout: vi.fn().mockResolvedValue({
      session_id:   'cks_test_fresh',
      checkout_url: 'https://test.checkout.dodopayments.com/session/cks_test_fresh',
    }),
  },
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { dodoGateway } from '../../../src/services/billing/gateway/dodo.client.js';

function getMockRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as {
    findExistingSubscriptionByUserId: ReturnType<typeof vi.fn>;
    findPlanByCode:                   ReturnType<typeof vi.fn>;
    findSubscriptionById:             ReturnType<typeof vi.fn>;
    findUserEmailById:                ReturnType<typeof vi.fn>;
    findDodoProduct:                  ReturnType<typeof vi.fn>;
    findCreditTiersByPlanCode:        ReturnType<typeof vi.fn>;
    createSubscription:               ReturnType<typeof vi.fn>;
    updateSubscriptionStatus:         ReturnType<typeof vi.fn>;
    createWallet:                     ReturnType<typeof vi.fn>;
    insertLedgerTransaction:          ReturnType<typeof vi.fn>;
    attachGatewayIdsToSubscription:   ReturnType<typeof vi.fn>;
    attachDodoIdsToSubscription:      ReturnType<typeof vi.fn>;
    clearPlanChange:                  ReturnType<typeof vi.fn>;
    countryCodeExists:                ReturnType<typeof vi.fn>;
    findPaymentPreferencesByUserId:   ReturnType<typeof vi.fn>;
    upsertPaymentPreferences:         ReturnType<typeof vi.fn>;
    beginTransaction:                 ReturnType<typeof vi.fn>;
    commitTransaction:                ReturnType<typeof vi.fn>;
    rollbackTransaction:              ReturnType<typeof vi.fn>;
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const FREE_PLAN = {
  id: 'plan-free-id',
  code: 'free',
  name: 'Free',
  monthly_credits: 30,
  monthly_price_usd: 0,
  supports_payg: false,
};

const PRO_PLAN = {
  id: 'plan-pro-id',
  code: 'pro',
  name: 'Pro',
  monthly_credits: 100,
  monthly_price_usd: 2500,
  supports_payg: true,
};

const BUSINESS_PLAN = {
  id: 'plan-business-id',
  code: 'business',
  name: 'Business',
  monthly_credits: 300,
  monthly_price_usd: 5900,
  supports_payg: true,
};

// Free never went through a Dodo checkout, so it deliberately has NO
// dodo_subscription_id — see the "free → paid Dodo" test below, which pins the
// fresh-checkout path this now takes.
const FREE_SUB = {
  id: 'sub-free-id',
  user_id: 'user-1',
  plan_id: 'plan-free-id',
  billing_mode: 'prepaid',
  provider: 'dodo',
  rzp_subscription_id: null,
  dodo_subscription_id: null,
  status: 'active',
  payg_enabled: false,
  payg_monthly_cap_cents: 0,
  current_period_start: new Date(),
  current_period_end: new Date(),
};

const PRO_SUB = {
  id: 'sub-pro-id',
  user_id: 'user-1',
  plan_id: 'plan-pro-id',
  billing_mode: 'prepaid',
  provider: 'dodo',
  dodo_subscription_id: 'dsub_test_123',
  status: 'active',
  payg_enabled: false,
  payg_monthly_cap_cents: 0,
  current_period_start: new Date(),
  current_period_end: new Date(),
};

const FAKE_WALLET = {
  id: 'wallet-id-1',
  user_id: 'user-1',
  monthly_credits_remaining: 30,
  topup_credits_remaining: 0,
};

const CHANGE_PLAN_BODY = {
  plan_code: 'pro' as const,
  billing_mode: 'prepaid' as const,
  country_code: 'US',
};

describe('BillingService.changePlan — happy paths', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;

    const repo = getMockRepo();
    repo.findExistingSubscriptionByUserId.mockResolvedValue(FREE_SUB);
    repo.findPlanByCode.mockResolvedValue(PRO_PLAN);
    repo.createWallet.mockResolvedValue(FAKE_WALLET);
    repo.insertLedgerTransaction.mockResolvedValue({});
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  /**
   * DODO_PAYMENTS_INTEGRATION_PLAN.md D1 (2026-07-27) removed Stripe, whose
   * create-then-cancel flow used to start a brand-new subscription from
   * nothing. Dodo's `handleDodoPlanChange` PATCHes an EXISTING
   * `dodo_subscription_id` in place (§7.7), and Free never has one — so from
   * D1 until 2026-08-23 this threw DODO_SUBSCRIPTION_NOT_FOUND, and upgrading
   * off Free was impossible from the UI (the frontend sends PATCH for anyone
   * who already has a subscription row, and every account has one). Production
   * logs show real users hitting exactly that 400.
   *
   * `changePlan` now detects a row the gateway has never heard of and runs a
   * fresh checkout instead. This test pins that.
   */
  /**
   * `findExistingSubscriptionByUserId` filters on
   * `status IN ('active','past_due','pending')`, so once a row is canceled the
   * real query stops returning it. The default mock returns FREE_SUB
   * unconditionally, which would make the re-read inside `createSubscription`
   * 409 on a row this flow just retired — model the filter instead.
   */
  function cancelIsVisibleToSubsequentReads(repo: ReturnType<typeof getMockRepo>): void {
    repo.updateSubscriptionStatus.mockImplementation(async (_id: string, status: string) => {
      repo.findExistingSubscriptionByUserId.mockResolvedValue(
        status === 'canceled' ? null : FREE_SUB,
      );
    });
  }

  it('free → paid Dodo: runs a fresh checkout and returns a payment_url', async () => {
    const repo = getMockRepo();
    cancelIsVisibleToSubsequentReads(repo);
    repo.createSubscription.mockResolvedValue({ ...FREE_SUB, id: 'sub-new-pending', plan_id: 'plan-pro-id', status: 'pending' });
    repo.findSubscriptionById.mockResolvedValue({ ...FREE_SUB, id: 'sub-new-pending', plan_id: 'plan-pro-id', status: 'pending' });

    const result = await service.changePlan('user-1', CHANGE_PLAN_BODY);

    // The free placeholder is retired so the partial unique index permits the
    // new row, and a real Dodo checkout is created for the user to pay at.
    expect(repo.updateSubscriptionStatus).toHaveBeenCalledWith('sub-free-id', 'canceled');
    expect(dodoGateway.createSubscriptionCheckout).toHaveBeenCalled();
    expect(dodoGateway.changePlan).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      payment_url: 'https://test.checkout.dodopayments.com/session/cks_test_fresh',
    });
  });

  it('free → paid Dodo: restores the free subscription when checkout fails', async () => {
    const repo = getMockRepo();
    cancelIsVisibleToSubsequentReads(repo);
    // The catalogue lookup is the realistic failure here (DODO_PRODUCT_NOT_CONFIGURED).
    repo.findDodoProduct.mockRejectedValue(new Error('DODO_PRODUCT_NOT_CONFIGURED'));

    await expect(service.changePlan('user-1', CHANGE_PLAN_BODY)).rejects.toThrow();

    // Cancelled to make room for the INSERT, then put back — the user must not
    // be left with no subscription at all because a gateway call errored.
    expect(repo.updateSubscriptionStatus).toHaveBeenCalledWith('sub-free-id', 'canceled');
    expect(repo.updateSubscriptionStatus).toHaveBeenLastCalledWith('sub-free-id', 'active');
  });

  it('paid Dodo → paid Dodo: patches the existing subscription in place (no checkout session, no payment_url)', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue(PRO_SUB);
    getMockRepo().findPlanByCode.mockResolvedValue(BUSINESS_PLAN);

    const result = await service.changePlan('user-1', { plan_code: 'business', billing_mode: 'prepaid', country_code: 'US' });

    const repo = getMockRepo();
    // No shadow subscription — the SAME subscription row is patched in place.
    expect(repo.updateSubscriptionStatus).not.toHaveBeenCalled();
    expect(repo.createSubscription).not.toHaveBeenCalled();
    expect(dodoGateway.changePlan).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionId: PRO_SUB.dodo_subscription_id, productId: 'prod_test_123' }),
    );
    expect(repo.attachDodoIdsToSubscription).toHaveBeenCalledWith(
      PRO_SUB.id,
      expect.objectContaining({ creditTierCredits: BUSINESS_PLAN.monthly_credits }),
    );
    // Dodo charges the saved mandate directly — no redirect/payment_url.
    expect(result.payment_url).toBeUndefined();
    expect(result.id).toBe(PRO_SUB.id);
  });

  it('paid → free: cancels paid sub, creates active free sub, writes wallet + ledger in same tx', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue(PRO_SUB);
    getMockRepo().findPlanByCode.mockResolvedValue(FREE_PLAN);
    const newFreeSub = { ...PRO_SUB, id: 'sub-new-free', plan_id: 'plan-free-id', status: 'active' };
    getMockRepo().createSubscription.mockResolvedValue(newFreeSub);

    await service.changePlan('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'US' });

    const repo = getMockRepo();
    expect(repo.updateSubscriptionStatus).toHaveBeenCalledWith(PRO_SUB.id, 'canceled', fakeClient);
    expect(repo.createSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ planId: FREE_PLAN.id, initialStatus: 'active', client: fakeClient }),
    );
    expect(repo.createWallet).toHaveBeenCalledWith('user-1', FREE_PLAN.monthly_credits, fakeClient);
    expect(repo.insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionType: 'subscription_credit_reset',
        client: fakeClient,
      }),
    );
    expect(repo.commitTransaction).toHaveBeenCalledWith(fakeClient);
    // Must NOT call the gateway plan-change patch for a downgrade to free
    expect(dodoGateway.changePlan).not.toHaveBeenCalled();
  });
});

describe('BillingService.changePlan — guard cases', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);

    const repo = getMockRepo();
    repo.findExistingSubscriptionByUserId.mockResolvedValue(FREE_SUB);
    repo.findPlanByCode.mockResolvedValue(PRO_PLAN);
    repo.beginTransaction.mockResolvedValue({} as PoolClient);
  });

  it('throws 404 NO_SUBSCRIPTION when user has no existing subscription', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue(null);

    await expect(
      service.changePlan('user-1', CHANGE_PLAN_BODY),
    ).rejects.toMatchObject({ code: 'NO_SUBSCRIPTION', statusCode: 404 });

    expect(getMockRepo().createSubscription).not.toHaveBeenCalled();
    expect(getMockRepo().updateSubscriptionStatus).not.toHaveBeenCalled();
  });

  it('throws 400 PLAN_NOT_FOUND when plan_code is unknown', async () => {
    getMockRepo().findPlanByCode.mockResolvedValue(null);

    await expect(
      service.changePlan('user-1', CHANGE_PLAN_BODY),
    ).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND', statusCode: 400 });

    expect(getMockRepo().createSubscription).not.toHaveBeenCalled();
    expect(getMockRepo().updateSubscriptionStatus).not.toHaveBeenCalled();
  });

  it('throws 400 ALREADY_ON_PLAN when plan_id and billing_mode are unchanged', async () => {
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue(PRO_SUB);
    getMockRepo().findPlanByCode.mockResolvedValue(PRO_PLAN);

    await expect(
      service.changePlan('user-1', { plan_code: 'pro', billing_mode: 'prepaid', country_code: 'US' }),
    ).rejects.toMatchObject({ code: 'ALREADY_ON_PLAN', statusCode: 400 });

    expect(getMockRepo().createSubscription).not.toHaveBeenCalled();
    expect(getMockRepo().updateSubscriptionStatus).not.toHaveBeenCalled();
  });

  it('throws 400 PAYG_NOT_AVAILABLE when postpaid requested on non-PAYG plan', async () => {
    getMockRepo().findPlanByCode.mockResolvedValue(FREE_PLAN); // supports_payg: false

    await expect(
      service.changePlan('user-1', { plan_code: 'free', billing_mode: 'postpaid', country_code: 'US' }),
    ).rejects.toMatchObject({ code: 'PAYG_NOT_AVAILABLE', statusCode: 400 });

    expect(getMockRepo().createSubscription).not.toHaveBeenCalled();
  });

  it('translates 23505 unique-violation on INSERT into 409 SUBSCRIPTION_EXISTS (paid→free path)', async () => {
    const fakeClient = {} as PoolClient;
    getMockRepo().beginTransaction.mockResolvedValue(fakeClient);
    getMockRepo().findExistingSubscriptionByUserId.mockResolvedValue(PRO_SUB);
    getMockRepo().findPlanByCode.mockResolvedValue(FREE_PLAN);
    const pgError = Object.assign(
      new Error('duplicate key value violates unique constraint "idx_subscriptions_user_id_active_unique"'),
      { code: '23505', constraint: 'idx_subscriptions_user_id_active_unique' },
    );
    getMockRepo().createSubscription.mockRejectedValue(pgError);

    await expect(
      service.changePlan('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'US' }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_EXISTS', statusCode: 409 });
  });
});

describe('BillingService.changePlan — atomicity (paid→free path)', () => {
  let service: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;

    const repo = getMockRepo();
    repo.findExistingSubscriptionByUserId.mockResolvedValue(PRO_SUB);
    repo.findPlanByCode.mockResolvedValue(FREE_PLAN);
    repo.createSubscription.mockResolvedValue({ ...PRO_SUB, id: 'sub-new-free', status: 'active' });
    repo.createWallet.mockResolvedValue(FAKE_WALLET);
    repo.insertLedgerTransaction.mockResolvedValue({});
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('rolls back and throws when createSubscription fails — old subscription stays alive', async () => {
    getMockRepo().createSubscription.mockRejectedValue(new Error('insert failed'));

    await expect(
      service.changePlan('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'US' }),
    ).rejects.toThrow('insert failed');

    const repo = getMockRepo();
    expect(repo.rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.commitTransaction).not.toHaveBeenCalled();
  });

  it('rolls back and throws when createWallet fails on free-plan switch', async () => {
    getMockRepo().createWallet.mockRejectedValue(new Error('wallet write failed'));

    await expect(
      service.changePlan('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'US' }),
    ).rejects.toThrow('wallet write failed');

    const repo = getMockRepo();
    expect(repo.rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(repo.commitTransaction).not.toHaveBeenCalled();
  });

  it('rolls back and throws when insertLedgerTransaction fails on free-plan switch', async () => {
    getMockRepo().insertLedgerTransaction.mockRejectedValue(new Error('ledger write failed'));

    await expect(
      service.changePlan('user-1', { plan_code: 'free', billing_mode: 'prepaid', country_code: 'US' }),
    ).rejects.toThrow('ledger write failed');

    expect(getMockRepo().rollbackTransaction).toHaveBeenCalledWith(fakeClient);
    expect(getMockRepo().commitTransaction).not.toHaveBeenCalled();
  });
});
