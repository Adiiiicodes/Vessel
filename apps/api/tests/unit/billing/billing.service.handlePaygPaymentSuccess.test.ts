import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    upsertWebhookEvent:          vi.fn(),
    markWebhookEventProcessed:   vi.fn().mockResolvedValue(undefined),
    markWebhookEventFailed:      vi.fn().mockResolvedValue(undefined),
    updateOverflowChargeStatus:  vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';

function getMockRepo() {
  const MockRepo = vi.mocked(BillingRepository);
  const result = MockRepo.mock.results[MockRepo.mock.results.length - 1];
  return result.value as {
    upsertWebhookEvent:         ReturnType<typeof vi.fn>;
    markWebhookEventProcessed:  ReturnType<typeof vi.fn>;
    markWebhookEventFailed:     ReturnType<typeof vi.fn>;
    updateOverflowChargeStatus: ReturnType<typeof vi.fn>;
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

describe('BillingService.handlePaygPaymentSuccess', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'webhook-id' });
  });

  describe('Dodo', () => {
    // Stripe is removed (DODO_PAYMENTS_INTEGRATION_PLAN.md D1) — retargeted to
    // a real Dodo event (`payment.succeeded` + `metadata.kind: 'payg'`, per
    // dodoAdapter.normalizeEventType) rather than the raw internal action
    // string. Dodo's adapter default-cases to null for anything unrecognised
    // (unlike Stripe's old pass-the-string-through fallback), so the action
    // must come from a mapping that genuinely exists.
    it('marks the overflow charge paid using metadata.overflow_charge_id', async () => {
      await service.processBillingEvent({
        provider: 'dodo',
        providerEventId: 'evt-dodo-payg-1',
        eventType: 'payment.succeeded',
        payload: {
          payment_id: 'pay_test_123',
          metadata: { kind: 'payg', overflow_charge_id: 'charge-uuid-dodo' },
        } as Record<string, unknown>,
      });

      expect(getMockRepo().updateOverflowChargeStatus).toHaveBeenCalledWith(
        'charge-uuid-dodo',
        'paid',
        { dodoPaymentId: 'pay_test_123' },
      );
    });

    it('logs a warning and does not update when metadata.overflow_charge_id is absent', async () => {
      await service.processBillingEvent({
        provider: 'dodo',
        providerEventId: 'evt-dodo-payg-missing',
        eventType: 'payment.succeeded',
        payload: { payment_id: 'pay_no_meta', metadata: { kind: 'payg' } } as Record<string, unknown>,
      });

      expect(getMockRepo().updateOverflowChargeStatus).not.toHaveBeenCalled();
      expect(fakeLogger.warn).toHaveBeenCalled();
    });
  });

  describe('Razorpay', () => {
    // PAYG is not supported for Razorpay — there is no Razorpay event type that
    // maps to payg_payment_success, so the handler is never reached.
    it('normalizeEventType returns null for any attempted payg event — PAYG unreachable for Razorpay', () => {
      // Razorpay map does not include any payg_payment_success entry. Unknown
      // events return null, which falls to the default switch branch (log.info,
      // no handler called). This guarantees updateOverflowChargeStatus is never
      // triggered from a Razorpay event.
      expect(service.normalizeEventType('razorpay', 'payment.captured', {})).toBe('topup_payment_success');
      // There is no PAYG event type in the Razorpay map.
      expect(service.normalizeEventType('razorpay', 'payg_payment_success', {})).toBeNull();
      expect(getMockRepo().updateOverflowChargeStatus).not.toHaveBeenCalled();
    });
  });
});
