// Audit-2026-05-06 LOW: webhook handlers used to log `{ payload }` on
// warn paths, dumping full PII (customer details, payment-method last4,
// billing addresses, merchant-side IDs) into application logs. The handlers
// must log a small, explicit allowlist of identifiers — never the entire
// payload — on warn-level events.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    upsertWebhookEvent:                       vi.fn().mockResolvedValue({ alreadyProcessed: false, id: 'wid' }),
    markWebhookEventProcessed:                vi.fn().mockResolvedValue(undefined),
    markWebhookEventFailed:                   vi.fn().mockResolvedValue(undefined),
    findSubscriptionByDodoId:                 vi.fn().mockResolvedValue(null),
    findSubscriptionByRzpId:                  vi.fn().mockResolvedValue(null),
    findTopupPurchaseByDodoPaymentId:         vi.fn().mockResolvedValue(null),
    findTopupPurchaseByRzpPaymentLinkId:      vi.fn().mockResolvedValue(null),
  })),
}));
vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({})),
}));
vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';

const fakeLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const SECRET_PAYLOAD_FIELDS = {
  customer_email: 'alice@example.com',
  payment_method: { last4: '4242', brand: 'visa' },
  billing_address: { line1: '1 Main St', postal_code: '94110' },
};

describe('warn-path redaction: webhook handlers do not log full payload', () => {
  let svc: BillingService;
  let _fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    _fakeClient = {} as PoolClient;
  });

  it('handleSubscriptionActivated warn does NOT include the full payload', async () => {
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-redact-1',
      eventType: 'subscription.active',
      payload: { ...SECRET_PAYLOAD_FIELDS }, // no `subscription_id` field — triggers the warn
    });

    expect(fakeLogger.warn).toHaveBeenCalled();
    const calls = (fakeLogger.warn as ReturnType<typeof vi.fn>).mock.calls;
    const allLoggedJson = JSON.stringify(calls);
    expect(allLoggedJson).not.toContain('alice@example.com');
    expect(allLoggedJson).not.toContain('4242');
    expect(allLoggedJson).not.toContain('1 Main St');
  });

  it('handleTopupPaymentSuccess warn does NOT include the full payload (Razorpay)', async () => {
    await svc.processBillingEvent({
      provider: 'razorpay',
      providerEventId: 'evt-redact-2',
      eventType: 'payment.captured',
      payload: {
        payment_link_id: 'plink_orphan', // resolves to no topup row
        id: 'pay_orphan',
        ...SECRET_PAYLOAD_FIELDS,
      },
    });

    expect(fakeLogger.warn).toHaveBeenCalled();
    const calls = (fakeLogger.warn as ReturnType<typeof vi.fn>).mock.calls;
    const allLoggedJson = JSON.stringify(calls);
    expect(allLoggedJson).not.toContain('alice@example.com');
    expect(allLoggedJson).not.toContain('4242');
    expect(allLoggedJson).not.toContain('1 Main St');
  });

  it('handlePaymentRefunded warn (missing payment_id) does NOT include the full payload', async () => {
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-redact-3',
      eventType: 'refund.succeeded',
      payload: { amount: 100, ...SECRET_PAYLOAD_FIELDS }, // no payment_id
    });

    expect(fakeLogger.warn).toHaveBeenCalled();
    const allLoggedJson = JSON.stringify((fakeLogger.warn as ReturnType<typeof vi.fn>).mock.calls);
    expect(allLoggedJson).not.toContain('alice@example.com');
    expect(allLoggedJson).not.toContain('4242');
  });

  it('handlePaymentDisputed warn (missing payment_id) does NOT include the full payload', async () => {
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-redact-4',
      eventType: 'dispute.opened',
      payload: { ...SECRET_PAYLOAD_FIELDS }, // no payment_id
    });

    expect(fakeLogger.warn).toHaveBeenCalled();
    const allLoggedJson = JSON.stringify((fakeLogger.warn as ReturnType<typeof vi.fn>).mock.calls);
    expect(allLoggedJson).not.toContain('alice@example.com');
    expect(allLoggedJson).not.toContain('4242');
  });
});
