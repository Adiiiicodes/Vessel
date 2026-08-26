// Unit tests for GatewayService — India uses Razorpay, everywhere else uses
// Dodo Payments (Merchant of Record, USD). Stripe is no longer a routing
// target (DODO_PAYMENTS_INTEGRATION_PLAN.md §7.5 / D1, 2026-07-27).

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    upsertPaymentPreferences:        vi.fn().mockResolvedValue(undefined),
    findPaymentPreferencesByUserId:  vi.fn(),
  })),
}));

import { GatewayService } from '../../../src/services/billing/gateway.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';

function getMockRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as unknown as {
    upsertPaymentPreferences:       ReturnType<typeof vi.fn>;
    findPaymentPreferencesByUserId: ReturnType<typeof vi.fn>;
  };
}

describe('GatewayService.resolveGateway', () => {
  let service: GatewayService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new GatewayService({} as any);
  });

  it('returns razorpay with UPI methods for IN', async () => {
    const result = await service.resolveGateway('IN');

    expect(result.gateway).toBe('razorpay');
    expect(result.country_code).toBe('IN');
    expect(result.supported_methods).toContain('upi');
    expect(result.supported_methods).toContain('net_banking');
    expect(result.supported_methods).toContain('emi');
  });

  it('returns dodo with card-only for US', async () => {
    const result = await service.resolveGateway('US');

    expect(result.gateway).toBe('dodo');
    expect(result.country_code).toBe('US');
    expect(result.supported_methods).toEqual(['card']);
  });

  it('returns dodo for GB', async () => {
    const result = await service.resolveGateway('GB');
    expect(result.gateway).toBe('dodo');
  });

  it('returns dodo for any unknown country', async () => {
    const result = await service.resolveGateway('ZZ');
    expect(result.gateway).toBe('dodo');
  });

  it('handles lowercase country code — IN still routes to razorpay', async () => {
    const result = await service.resolveGateway('in');
    expect(result.gateway).toBe('razorpay');
    expect(result.country_code).toBe('IN');
  });

  it('handles lowercase international code — us still routes to dodo', async () => {
    const result = await service.resolveGateway('us');
    expect(result.gateway).toBe('dodo');
    expect(result.country_code).toBe('US');
  });
});

describe('GatewayService.assignGatewayForUser', () => {
  let service: GatewayService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new GatewayService({} as any);
  });

  it('assigns razorpay for IN user and persists the preference', async () => {
    const gateway = await service.assignGatewayForUser({ userId: 'user-1', countryCode: 'IN' });

    expect(gateway).toBe('razorpay');
    expect(getMockRepo().upsertPaymentPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', countryCode: 'IN', gateway: 'razorpay' }),
    );
  });

  it('assigns dodo for US user and persists the preference', async () => {
    const gateway = await service.assignGatewayForUser({ userId: 'user-2', countryCode: 'US' });

    expect(gateway).toBe('dodo');
    expect(getMockRepo().upsertPaymentPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-2', countryCode: 'US', gateway: 'dodo' }),
    );
  });

  it('assigns dodo for any non-IN country', async () => {
    for (const cc of ['GB', 'SG', 'AU', 'DE', 'ZZ']) {
      vi.clearAllMocks();
      const gateway = await service.assignGatewayForUser({ userId: 'user-x', countryCode: cc });
      expect(gateway).toBe('dodo');
    }
  });

  it('handles lowercase country code correctly', async () => {
    const gateway = await service.assignGatewayForUser({ userId: 'user-3', countryCode: 'in' });
    expect(gateway).toBe('razorpay');
  });

  it('forwards dodoCustomerId to the upsert when known, without changing the resolved gateway', async () => {
    const gateway = await service.assignGatewayForUser({
      userId: 'user-4',
      countryCode: 'US',
      dodoCustomerId: 'cus_existing_123',
    });

    expect(gateway).toBe('dodo');
    expect(getMockRepo().upsertPaymentPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-4',
        countryCode: 'US',
        gateway: 'dodo',
        dodoCustomerId: 'cus_existing_123',
      }),
    );
  });

  it('omits dodoCustomerId from the upsert call when not supplied', async () => {
    await service.assignGatewayForUser({ userId: 'user-5', countryCode: 'US' });

    const call = getMockRepo().upsertPaymentPreferences.mock.calls[0]![0] as Record<string, unknown>;
    expect(call).not.toHaveProperty('dodoCustomerId');
  });
});

describe('GatewayService.getGatewayForUser', () => {
  let service: GatewayService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new GatewayService({} as any);
  });

  it('returns stored razorpay preference', async () => {
    getMockRepo().findPaymentPreferencesByUserId.mockResolvedValue({
      payment_gateway: 'razorpay',
    });

    const gateway = await service.getGatewayForUser('user-1');
    expect(gateway).toBe('razorpay');
  });

  it('returns stored dodo preference', async () => {
    getMockRepo().findPaymentPreferencesByUserId.mockResolvedValue({
      payment_gateway: 'dodo',
    });

    const gateway = await service.getGatewayForUser('user-2');
    expect(gateway).toBe('dodo');
  });

  it('defaults to dodo when no preference stored', async () => {
    getMockRepo().findPaymentPreferencesByUserId.mockResolvedValue(null);

    const gateway = await service.getGatewayForUser('user-new');
    expect(gateway).toBe('dodo');
  });
});
