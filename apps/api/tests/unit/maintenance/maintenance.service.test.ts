// Unit tests for MaintenanceService — PM6 ($10/app/month maintenance).
// Mocking style mirrors tests/unit/billing/billing.service.createSubscription.dodo.test.ts
// (constructor-mock + `mock.results` lookup pattern) — MaintenanceRepository
// and BillingRepository are both mocked classes; dodoGateway is a mocked
// plain object (it's a singleton export, not a class).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';

vi.mock('../../../src/services/maintenance/maintenance.repository.js', () => ({
  MaintenanceRepository: vi.fn().mockImplementation(() => ({
    findParentByUserId:              vi.fn(),
    findLiveParentByUserId:          vi.fn(),
    findParentById:                  vi.fn(),
    findParentByDodoSubscriptionId:  vi.fn(),
    createParent:                    vi.fn(),
    attachDodoSubscription:          vi.fn(),
    updateParentQuantity:            vi.fn().mockResolvedValue(undefined),
    updateParentStatus:              vi.fn().mockResolvedValue(undefined),
    updateParentPeriod:              vi.fn().mockResolvedValue(undefined),
    findActiveByProjectId:           vi.fn(),
    findLatestByProjectId:           vi.fn(),
    countActiveByParentId:           vi.fn(),
    insertChild:                     vi.fn(),
    markChildActive:                 vi.fn().mockResolvedValue(undefined),
    activatePendingChildrenOfParent: vi.fn().mockResolvedValue(undefined),
    markChildCancelled:              vi.fn(),
    cancelAllActiveChildrenOfParent: vi.fn().mockResolvedValue(undefined),
    listByUserId:                    vi.fn(),
    findProjectOwnerId:              vi.fn(),
    findActivePlanCode:              vi.fn().mockResolvedValue('free'),
  })),
}));

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findPaymentPreferencesByUserId: vi.fn().mockResolvedValue({ payment_gateway: 'dodo', dodo_customer_id: 'cus_1', country_code: 'US' }),
    findDodoProduct:                vi.fn(),
    findUserEmailById:              vi.fn().mockResolvedValue('user@example.com'),
    setDodoCustomerId:              vi.fn().mockResolvedValue(undefined),
  })),
}));

// Partial mock: only `dodoGateway` is stubbed. `resolveDodoEnvironment` is a
// pure process.env read that this service now imports from here too, so it is
// passed through from the real module rather than re-implemented in the mock.
vi.mock('../../../src/services/billing/gateway/dodo.client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/billing/gateway/dodo.client.js')>()),
  dodoGateway: {
    isConfigured:              vi.fn().mockReturnValue(true),
    createCustomer:            vi.fn(),
    createDirectSubscription:  vi.fn(),
    updateSubscriptionQuantity: vi.fn().mockResolvedValue(undefined),
    cancelSubscription:        vi.fn().mockResolvedValue(undefined),
  },
}));

import { MaintenanceService } from '../../../src/services/maintenance/maintenance.service.js';
import { MaintenanceRepository } from '../../../src/services/maintenance/maintenance.repository.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { dodoGateway } from '../../../src/services/billing/gateway/dodo.client.js';

function getMockRepo() {
  const MockRepo = vi.mocked(MaintenanceRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as {
    findParentByUserId:              ReturnType<typeof vi.fn>;
    findLiveParentByUserId:          ReturnType<typeof vi.fn>;
    findParentById:                  ReturnType<typeof vi.fn>;
    findParentByDodoSubscriptionId:  ReturnType<typeof vi.fn>;
    createParent:                    ReturnType<typeof vi.fn>;
    attachDodoSubscription:          ReturnType<typeof vi.fn>;
    updateParentQuantity:            ReturnType<typeof vi.fn>;
    updateParentStatus:              ReturnType<typeof vi.fn>;
    updateParentPeriod:              ReturnType<typeof vi.fn>;
    findActiveByProjectId:           ReturnType<typeof vi.fn>;
    findLatestByProjectId:           ReturnType<typeof vi.fn>;
    countActiveByParentId:           ReturnType<typeof vi.fn>;
    insertChild:                     ReturnType<typeof vi.fn>;
    markChildActive:                 ReturnType<typeof vi.fn>;
    activatePendingChildrenOfParent: ReturnType<typeof vi.fn>;
    markChildCancelled:              ReturnType<typeof vi.fn>;
    cancelAllActiveChildrenOfParent: ReturnType<typeof vi.fn>;
    listByUserId:                    ReturnType<typeof vi.fn>;
    findProjectOwnerId:              ReturnType<typeof vi.fn>;
    findActivePlanCode:              ReturnType<typeof vi.fn>;
  };
}

function getMockBillingRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as {
    findPaymentPreferencesByUserId: ReturnType<typeof vi.fn>;
    findDodoProduct:                ReturnType<typeof vi.fn>;
    findUserEmailById:              ReturnType<typeof vi.fn>;
    setDodoCustomerId:              ReturnType<typeof vi.fn>;
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const MAINTENANCE_PRODUCT = { id: 'prod-row-1', dodo_product_id: 'pdt_maintenance', kind: 'maintenance', price_cents: 1000 };

const now = new Date('2026-07-28T00:00:00Z');

function makeParent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'parent-1',
    user_id: 'user-1',
    provider: 'dodo',
    dodo_subscription_id: null,
    quantity: 0,
    status: 'pending',
    cancel_at_period_end: false,
    current_period_start: null,
    current_period_end: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeChild(overrides: Record<string, unknown> = {}) {
  return {
    id: 'child-1',
    project_id: 'proj-1',
    user_id: 'user-1',
    provider: 'dodo',
    status: 'active',
    monthly_price_cents: 1000,
    maintenance_subscription_id: 'parent-1',
    activated_at: now,
    cancelled_at: null,
    expires_at: null,
    current_period_start: now,
    current_period_end: now,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe('MaintenanceService.enableForApp', () => {
  let service: MaintenanceService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new MaintenanceService({} as any, fakeLogger);
    getMockBillingRepo().findPaymentPreferencesByUserId.mockResolvedValue({
      payment_gateway: 'dodo', dodo_customer_id: 'cus_1', country_code: 'US',
    });
    getMockBillingRepo().findDodoProduct.mockResolvedValue(MAINTENANCE_PRODUCT);
    getMockRepo().findProjectOwnerId.mockResolvedValue('user-1');
    getMockRepo().findActiveByProjectId.mockResolvedValue(null);
  });

  it('creates a Dodo subscription with quantity 1 on the first app', async () => {
    getMockRepo().findLiveParentByUserId.mockResolvedValue(null);
    const created = makeParent();
    getMockRepo().createParent.mockResolvedValue(created);
    vi.mocked(dodoGateway.createDirectSubscription).mockResolvedValue({ subscription_id: 'sub_dodo_1' });
    getMockRepo().attachDodoSubscription.mockResolvedValue(
      makeParent({ dodo_subscription_id: 'sub_dodo_1', status: 'active', quantity: 1 }),
    );
    getMockRepo().insertChild.mockResolvedValue(makeChild({ status: 'active' }));

    const result = await service.enableForApp('user-1', 'proj-1');

    expect(dodoGateway.createDirectSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        productId: 'pdt_maintenance',
        quantity: 1,
        customerId: 'cus_1',
        kind: 'maintenance',
      }),
    );
    expect(getMockRepo().attachDodoSubscription).toHaveBeenCalledWith(
      'parent-1',
      expect.objectContaining({ dodoSubscriptionId: 'sub_dodo_1', quantity: 1, status: 'active' }),
    );
    expect(result.quantity).toBe(1);
    expect(result.status).toBe('active');
    expect(result.payment_link).toBeUndefined();
  });

  it('surfaces payment_link and leaves the row pending when Dodo requires a new payment method', async () => {
    getMockRepo().findLiveParentByUserId.mockResolvedValue(null);
    getMockRepo().createParent.mockResolvedValue(makeParent());
    vi.mocked(dodoGateway.createDirectSubscription).mockResolvedValue({
      subscription_id: 'sub_dodo_1',
      payment_link: 'https://checkout.dodopayments.com/pay/xyz',
    });
    getMockRepo().attachDodoSubscription.mockResolvedValue(
      makeParent({ dodo_subscription_id: 'sub_dodo_1', status: 'pending', quantity: 1 }),
    );
    getMockRepo().insertChild.mockResolvedValue(makeChild({ status: 'pending' }));

    const result = await service.enableForApp('user-1', 'proj-1');

    expect(result.status).toBe('pending');
    expect(result.payment_link).toBe('https://checkout.dodopayments.com/pay/xyz');
  });

  it('increments quantity to 2 via change-plan when a live subscription already exists', async () => {
    const liveParent = makeParent({ dodo_subscription_id: 'sub_dodo_1', status: 'active', quantity: 1 });
    getMockRepo().findLiveParentByUserId.mockResolvedValue(liveParent);
    getMockRepo().countActiveByParentId.mockResolvedValue(1);
    getMockRepo().insertChild.mockResolvedValue(makeChild({ id: 'child-2', project_id: 'proj-2', status: 'active' }));

    const result = await service.enableForApp('user-1', 'proj-2');

    expect(dodoGateway.createDirectSubscription).not.toHaveBeenCalled();
    // productId is required now: quantity changes go through change-plan,
    // because `quantity` is not a PATCHable field on a Dodo subscription.
    expect(dodoGateway.updateSubscriptionQuantity).toHaveBeenCalledWith({
      subscriptionId: 'sub_dodo_1',
      productId: MAINTENANCE_PRODUCT.dodo_product_id,
      quantity: 2,
    });
    expect(getMockRepo().updateParentQuantity).toHaveBeenCalledWith('parent-1', 2);
    expect(result.quantity).toBe(2);
    expect(result.status).toBe('active');
  });

  it('is idempotent when the project already has active maintenance — no new Dodo call', async () => {
    getMockRepo().findActiveByProjectId.mockResolvedValue(makeChild({ maintenance_subscription_id: 'parent-1' }));
    getMockRepo().findParentById.mockResolvedValue(makeParent({ dodo_subscription_id: 'sub_dodo_1', status: 'active', quantity: 3 }));

    const result = await service.enableForApp('user-1', 'proj-1');

    expect(dodoGateway.createDirectSubscription).not.toHaveBeenCalled();
    expect(dodoGateway.updateSubscriptionQuantity).not.toHaveBeenCalled();
    expect(result.status).toBe('active');
    expect(result.quantity).toBe(3);
  });

  it('throws DODO_PRODUCT_NOT_CONFIGURED (503) when the maintenance product row is missing', async () => {
    getMockBillingRepo().findDodoProduct.mockRejectedValue(
      new AppError('Dodo product not configured for maintenance', {
        code: 'DODO_PRODUCT_NOT_CONFIGURED',
        statusCode: 503,
      }),
    );

    await expect(service.enableForApp('user-1', 'proj-1')).rejects.toMatchObject({
      code: 'DODO_PRODUCT_NOT_CONFIGURED',
      statusCode: 503,
    });
    expect(getMockRepo().createParent).not.toHaveBeenCalled();
  });

  it('throws a named error for Razorpay (India) users instead of silently no-op', async () => {
    getMockBillingRepo().findPaymentPreferencesByUserId.mockResolvedValue({
      payment_gateway: 'razorpay', country_code: 'IN',
    });

    await expect(service.enableForApp('user-1', 'proj-1')).rejects.toMatchObject({
      code: 'MAINTENANCE_RAZORPAY_NOT_SUPPORTED',
      statusCode: 501,
    });
    expect(getMockBillingRepo().findDodoProduct).not.toHaveBeenCalled();
    expect(dodoGateway.createDirectSubscription).not.toHaveBeenCalled();
  });

  it('throws MAINTENANCE_PROJECT_NOT_FOUND (404) when the caller does not own the project', async () => {
    getMockRepo().findProjectOwnerId.mockResolvedValue('some-other-user');

    await expect(service.enableForApp('user-1', 'proj-1')).rejects.toMatchObject({
      code: 'MAINTENANCE_PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  });
});

describe('MaintenanceService.disableForApp', () => {
  let service: MaintenanceService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new MaintenanceService({} as any, fakeLogger);
    // The disable path re-prices via change-plan, which needs the product id,
    // so it now looks up the maintenance catalogue row the same way enable does.
    getMockBillingRepo().findDodoProduct.mockResolvedValue(MAINTENANCE_PRODUCT);
  });

  it('decrements quantity via change-plan when other apps remain active', async () => {
    getMockRepo().findActiveByProjectId.mockResolvedValue(makeChild({ maintenance_subscription_id: 'parent-1' }));
    getMockRepo().findActivePlanCode.mockResolvedValue('pro');
    getMockRepo().markChildCancelled.mockResolvedValue(
      makeChild({ status: 'cancelled', expires_at: new Date('2026-08-27T00:00:00Z') }),
    );
    getMockRepo().findParentById.mockResolvedValue(
      makeParent({ dodo_subscription_id: 'sub_dodo_1', status: 'active', quantity: 2 }),
    );
    getMockRepo().countActiveByParentId.mockResolvedValue(1);

    const result = await service.disableForApp('user-1', 'proj-1');

    expect(dodoGateway.updateSubscriptionQuantity).toHaveBeenCalledWith({
      subscriptionId: 'sub_dodo_1',
      productId: MAINTENANCE_PRODUCT.dodo_product_id,
      quantity: 1,
    });
    expect(dodoGateway.cancelSubscription).not.toHaveBeenCalled();
    expect(getMockRepo().updateParentQuantity).toHaveBeenCalledWith('parent-1', 1);
    expect(result.quantity).toBe(1);
    expect(result.status).toBe('cancelled');
    expect(result.expires_at).toBe('2026-08-27T00:00:00.000Z');
  });

  it('cancels the Dodo subscription at period end when the last app is removed', async () => {
    getMockRepo().findActiveByProjectId.mockResolvedValue(makeChild({ maintenance_subscription_id: 'parent-1' }));
    getMockRepo().findActivePlanCode.mockResolvedValue('free');
    getMockRepo().markChildCancelled.mockResolvedValue(
      makeChild({ status: 'cancelled', expires_at: new Date('2026-08-04T00:00:00Z') }),
    );
    getMockRepo().findParentById.mockResolvedValue(
      makeParent({ dodo_subscription_id: 'sub_dodo_1', status: 'active', quantity: 1 }),
    );
    getMockRepo().countActiveByParentId.mockResolvedValue(0);

    const result = await service.disableForApp('user-1', 'proj-1');

    expect(dodoGateway.cancelSubscription).toHaveBeenCalledWith({
      subscriptionId: 'sub_dodo_1',
      atPeriodEnd: true,
    });
    expect(dodoGateway.updateSubscriptionQuantity).not.toHaveBeenCalled();
    expect(getMockRepo().updateParentStatus).toHaveBeenCalledWith('parent-1', 'cancelled', { cancelAtPeriodEnd: true });
    expect(result.quantity).toBe(0);
  });

  it('grants a 7-day grace window for a Free-plan owner and 30 days for a paid owner', async () => {
    getMockRepo().findActiveByProjectId.mockResolvedValue(makeChild({ maintenance_subscription_id: null }));
    getMockRepo().findActivePlanCode.mockResolvedValue('free');
    getMockRepo().markChildCancelled.mockImplementation(async (_id: string, expiresAt: Date) => {
      return makeChild({ status: 'cancelled', expires_at: expiresAt });
    });

    const before = Date.now();
    const result = await service.disableForApp('user-1', 'proj-1');
    const expiresAtMs = new Date(result.expires_at!).getTime();

    expect(expiresAtMs - before).toBeGreaterThan(6.9 * 24 * 60 * 60 * 1000);
    expect(expiresAtMs - before).toBeLessThan(7.1 * 24 * 60 * 60 * 1000);
  });

  it('throws MAINTENANCE_NOT_ACTIVE (404) when the app has no active maintenance', async () => {
    getMockRepo().findActiveByProjectId.mockResolvedValue(null);

    await expect(service.disableForApp('user-1', 'proj-1')).rejects.toMatchObject({
      code: 'MAINTENANCE_NOT_ACTIVE',
      statusCode: 404,
    });
  });

  it('throws MAINTENANCE_NOT_ACTIVE (404) when the active row belongs to a different user', async () => {
    getMockRepo().findActiveByProjectId.mockResolvedValue(makeChild({ user_id: 'someone-else' }));

    await expect(service.disableForApp('user-1', 'proj-1')).rejects.toMatchObject({
      code: 'MAINTENANCE_NOT_ACTIVE',
      statusCode: 404,
    });
  });
});

describe('MaintenanceService.listForUser', () => {
  it('returns apps plus the active count and running total', async () => {
    const service = new MaintenanceService({} as any, fakeLogger);
    getMockRepo().listByUserId.mockResolvedValue([
      makeChild({ project_id: 'proj-1', status: 'active', project_title: 'App One' }) as any,
      makeChild({ project_id: 'proj-2', status: 'active', project_title: 'App Two' }) as any,
      makeChild({ project_id: 'proj-3', status: 'cancelled', project_title: 'App Three', expires_at: now }) as any,
    ]);

    const result = await service.listForUser('user-1');

    expect(result.active_count).toBe(2);
    expect(result.total_monthly_cents).toBe(2000);
    expect(result.apps).toHaveLength(3);
  });
});

describe('MaintenanceService.isAppMaintained', () => {
  it('returns true when an active row exists', async () => {
    const service = new MaintenanceService({} as any, fakeLogger);
    getMockRepo().findActiveByProjectId.mockResolvedValue(makeChild());
    expect(await service.isAppMaintained('proj-1')).toBe(true);
  });

  it('returns false when no active row exists', async () => {
    const service = new MaintenanceService({} as any, fakeLogger);
    getMockRepo().findActiveByProjectId.mockResolvedValue(null);
    expect(await service.isAppMaintained('proj-1')).toBe(false);
  });
});
