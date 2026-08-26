// Tests for the I3 handlers — refund and dispute. Refund must debit the
// topup credits down to zero (never below) and write a ledger reversal entry.
// Dispute must freeze the wallet without auto-debiting.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    upsertWebhookEvent:                       vi.fn(),
    markWebhookEventProcessed:                vi.fn().mockResolvedValue(undefined),
    markWebhookEventFailed:                   vi.fn().mockResolvedValue(undefined),
    findTopupPurchaseByProviderPaymentId: vi.fn(),
    findTopupPurchaseByRzpPaymentLinkId:      vi.fn(),
    findWalletByUserId:                       vi.fn(),
    findWalletByUserIdForUpdate:              vi.fn(),
    getTopupRefundedCreditsForUpdate:         vi.fn().mockResolvedValue(0),
    debitTopupCreditsCapped:                  vi.fn(),
    addTopupCredits:                          vi.fn().mockResolvedValue(undefined),
    recordTopupRefund:                        vi.fn().mockResolvedValue(undefined),
    setWalletFrozen:                          vi.fn().mockResolvedValue(undefined),
    insertLedgerTransaction:                  vi.fn().mockResolvedValue({}),
    beginTransaction:                         vi.fn(),
    commitTransaction:                        vi.fn().mockResolvedValue(undefined),
    rollbackTransaction:                      vi.fn().mockResolvedValue(undefined),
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
  const M = vi.mocked(BillingRepository);
  return M.mock.results[M.mock.results.length - 1].value as Record<string, ReturnType<typeof vi.fn>>;
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const FAKE_TOPUP = {
  id: 'topup-uuid',
  user_id: 'user-1',
  credits_purchased: 100,
  amount_paid_cents: 2800,
  rate_per_credit_cents: 28,
  provider: 'dodo',
  dodo_payment_id: 'pay_x',
  status: 'paid',
};
const FAKE_WALLET = {
  id: 'wallet-uuid', user_id: 'user-1',
  monthly_credits_remaining: 0, topup_credits_remaining: 100,
  frozen: false, updated_at: new Date(),
};

describe('handlePaymentRefunded — Dodo (I3)', () => {
  let svc: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wid' });
    repo.findTopupPurchaseByProviderPaymentId.mockResolvedValue(FAKE_TOPUP);
    repo.findWalletByUserId.mockResolvedValue(FAKE_WALLET);
    repo.beginTransaction.mockResolvedValue(fakeClient);
    repo.debitTopupCreditsCapped.mockResolvedValue(100);
  });

  it('debits topup credits proportionally for a full refund and writes payment_refunded ledger entry', async () => {
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-refund-1',
      eventType: 'refund.succeeded',
      payload: {
        id: 'ch_x',
        payment_id: 'pay_x',
        amount: 2800,
        amount_refunded: 2800,
        refunded: true,
      },
    });

    const repo = getMockRepo();
    expect(repo.debitTopupCreditsCapped).toHaveBeenCalledWith('user-1', 100, fakeClient);
    expect(repo.insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'debit',
        transactionType: 'payment_refunded',
        amountCredits: 100,
        creditSource: 'topup',
      }),
    );
    expect(repo.recordTopupRefund).toHaveBeenCalledWith('topup-uuid', 100, fakeClient);
    expect(repo.commitTransaction).toHaveBeenCalled();
  });

  it('debits proportionally for a partial refund (50% → 50 credits)', async () => {
    getMockRepo().debitTopupCreditsCapped.mockResolvedValue(50);
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-refund-half',
      eventType: 'refund.succeeded',
      payload: {
        payment_id: 'pay_x',
        amount: 2800,
        amount_refunded: 1400, // half
      },
    });

    expect(getMockRepo().debitTopupCreditsCapped).toHaveBeenCalledWith('user-1', 50, fakeClient);
    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ amountCredits: 50 }),
    );
  });

  it('is a no-op when refund event has no payment id', async () => {
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-refund-no-pi',
      eventType: 'refund.succeeded',
      payload: { amount_refunded: 100 },
    });

    expect(getMockRepo().debitTopupCreditsCapped).not.toHaveBeenCalled();
    expect(fakeLogger.warn).toHaveBeenCalled();
  });

  it('is a no-op when no matching topup row is found', async () => {
    getMockRepo().findTopupPurchaseByProviderPaymentId.mockResolvedValue(null);
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-refund-orphan',
      eventType: 'refund.succeeded',
      payload: { payment_id: 'pay_orphan', amount: 100, amount_refunded: 100 },
    });

    expect(getMockRepo().debitTopupCreditsCapped).not.toHaveBeenCalled();
  });
});

// Audit-2026-05-06 MEDIUM: Dodo `refund.succeeded` events are assumed (GUESS,
// unverified — plan §3 V5) to expose `amount_refunded` as the *cumulative*
// total refunded for the charge so far, mirroring Stripe's old behaviour
// (Stripe itself is removed — DODO_PAYMENTS_INTEGRATION_PLAN.md D1). Two
// partial refunds fire two events (different provider ids, so idempotency
// dedupe at the webhook layer does not collapse them). The handler must debit
// only the DELTA against what's already been recorded on
// `topup_purchases.refunded_credits`, not the cumulative amount, otherwise it
// over-deducts.
describe('handlePaymentRefunded — Dodo cumulative-refund delta (Audit-2026-05-06)', () => {
  let svc: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wid' });
    repo.findTopupPurchaseByProviderPaymentId.mockResolvedValue(FAKE_TOPUP);
    repo.findWalletByUserId.mockResolvedValue(FAKE_WALLET);
    repo.beginTransaction.mockResolvedValue(fakeClient);
    repo.debitTopupCreditsCapped.mockImplementation(async (_u: string, n: number) => n);
  });

  it('first event (cumulative $14, prior refunded 0): debits the full 50 credits', async () => {
    getMockRepo().getTopupRefundedCreditsForUpdate.mockResolvedValue(0);

    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-refund-partial-1',
      eventType: 'refund.succeeded',
      payload: {
        payment_id: 'pay_x',
        amount: 2800,
        amount_refunded: 1400, // cumulative $14 → 50 credits
      },
    });

    expect(getMockRepo().debitTopupCreditsCapped).toHaveBeenCalledWith('user-1', 50, fakeClient);
    expect(getMockRepo().recordTopupRefund).toHaveBeenCalledWith('topup-uuid', 50, fakeClient);
  });

  it('second event (cumulative $28, prior refunded 50): debits only the 50-credit delta, NOT 100', async () => {
    // Dodo's amount_refunded is assumed cumulative across both partial refunds; without
    // a delta calculation we would debit 100 here on top of the 50 already debited
    // by event 1, totalling 150 credits debited for $28 actually refunded.
    getMockRepo().getTopupRefundedCreditsForUpdate.mockResolvedValue(50);

    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-refund-partial-2',
      eventType: 'refund.succeeded',
      payload: {
        payment_id: 'pay_x',
        amount: 2800,
        amount_refunded: 2800, // cumulative now $28 → 100 credits cumulative
      },
    });

    expect(getMockRepo().debitTopupCreditsCapped).toHaveBeenCalledWith('user-1', 50, fakeClient);
    expect(getMockRepo().recordTopupRefund).toHaveBeenCalledWith('topup-uuid', 50, fakeClient);
  });

  // Audit-Pass2-2026-05-06 MEDIUM: Dodo is also assumed to fire `refund.succeeded` when a
  // refund is REVERSED (refund canceled, dispute lost, merchant void). In that
  // case `amount_refunded` decreases between events. The handler must re-credit
  // the wallet for the reversed amount, not silently no-op.
  describe('refund reversal: priorRefundedCredits > refundCredits → re-credit (Audit-Pass2)', () => {
    it('re-credits the wallet for the absolute delta when the cumulative refund decreases', async () => {
      // Customer was previously refunded 100 credits on this topup. New event
      // says cumulative refund is now 50 (the second 50 was reversed). Must
      // give 50 credits back to the user.
      getMockRepo().getTopupRefundedCreditsForUpdate.mockResolvedValue(100);

      await svc.processBillingEvent({
        provider: 'dodo',
        providerEventId: 'evt-refund-reversal',
        eventType: 'refund.succeeded',
        payload: {
          payment_id: 'pay_x',
          amount: 2800,
          amount_refunded: 1400, // cumulative now $14 → 50 credits cumulative
        },
      });

      // Net positive credit of 50 back to the wallet.
      expect(getMockRepo().addTopupCredits).toHaveBeenCalledWith('user-1', 50, fakeClient);
      // recordTopupRefund is called with -50 so refunded_credits goes 100 → 50.
      expect(getMockRepo().recordTopupRefund).toHaveBeenCalledWith('topup-uuid', -50, fakeClient);
      // Ledger entry must be a credit-direction payment_refunded so the
      // auditable ledger remains balanced.
      expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          direction: 'credit',
          transactionType: 'payment_refunded',
          amountCredits: 50,
          creditSource: 'topup',
        }),
      );
      // Must NOT call the debit path during a reversal.
      expect(getMockRepo().debitTopupCreditsCapped).not.toHaveBeenCalled();
    });

    it('full reversal (cumulative back to 0): re-credits 100 and writes the ledger credit', async () => {
      getMockRepo().getTopupRefundedCreditsForUpdate.mockResolvedValue(100);

      await svc.processBillingEvent({
        provider: 'dodo',
        providerEventId: 'evt-refund-full-reversal',
        eventType: 'refund.succeeded',
        payload: { payment_id: 'pay_x', amount: 2800, amount_refunded: 0 },
      });

      expect(getMockRepo().addTopupCredits).toHaveBeenCalledWith('user-1', 100, fakeClient);
      expect(getMockRepo().recordTopupRefund).toHaveBeenCalledWith('topup-uuid', -100, fakeClient);
    });
  });

  it('replay of an already-processed cumulative amount: delta is 0, no debit happens', async () => {
    // If somehow a webhook with the same cumulative arrives after we already
    // recorded everything (e.g., a manual re-fire), debiting must be a no-op
    // and we must not write a ledger entry.
    getMockRepo().getTopupRefundedCreditsForUpdate.mockResolvedValue(100);

    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-refund-replay',
      eventType: 'refund.succeeded',
      payload: {
        payment_id: 'pay_x',
        amount: 2800,
        amount_refunded: 2800, // cumulative $28 → 100 credits, but 100 already refunded
      },
    });

    expect(getMockRepo().debitTopupCreditsCapped).not.toHaveBeenCalled();
    expect(getMockRepo().recordTopupRefund).not.toHaveBeenCalled();
    expect(getMockRepo().insertLedgerTransaction).not.toHaveBeenCalled();
  });

  it('reads refunded_credits via FOR UPDATE inside the transaction (race-free against concurrent refund)', async () => {
    getMockRepo().getTopupRefundedCreditsForUpdate.mockResolvedValue(0);

    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-refund-lock',
      eventType: 'refund.succeeded',
      payload: { payment_id: 'pay_x', amount: 2800, amount_refunded: 700 },
    });

    expect(getMockRepo().getTopupRefundedCreditsForUpdate).toHaveBeenCalledWith('topup-uuid', fakeClient);
  });
});

describe('handlePaymentRefunded — Razorpay refund.created (I3)', () => {
  let svc: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wid' });
    repo.findTopupPurchaseByRzpPaymentLinkId.mockResolvedValue({
      ...FAKE_TOPUP, provider: 'razorpay', dodo_payment_id: null,
      amount_paid_cents: 280000, // 2800 INR in paise
    });
    repo.findWalletByUserId.mockResolvedValue(FAKE_WALLET);
    repo.beginTransaction.mockResolvedValue(fakeClient);
    repo.debitTopupCreditsCapped.mockResolvedValue(100);
  });

  it('processes a refund.created event and debits credits', async () => {
    await svc.processBillingEvent({
      provider: 'razorpay',
      providerEventId: 'evt-refund-rzp-1',
      eventType: 'refund.created',
      payload: {
        payment_link_id: 'plink_rzp_1',
        payment_id: 'pay_rzp_1',
        amount: 280000, // full refund in paise
      },
    });

    expect(getMockRepo().debitTopupCreditsCapped).toHaveBeenCalled();
    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ transactionType: 'payment_refunded' }),
    );
  });

  // Pin the paise convention for Razorpay refunds: 50% refund of a 100-credit topup → 50 credits.
  it('Razorpay refund proration is self-consistent: 50% refund of a 100-credit topup → 50 credits', async () => {
    getMockRepo().findTopupPurchaseByRzpPaymentLinkId.mockResolvedValue({
      ...FAKE_TOPUP,
      provider: 'razorpay',
      dodo_payment_id: null,
      amount_paid_cents: 280000, // 2800 INR in paise
      credits_purchased: 100,
    });
    getMockRepo().debitTopupCreditsCapped.mockImplementation(async (_u: string, n: number) => n);

    await svc.processBillingEvent({
      provider: 'razorpay',
      providerEventId: 'evt-refund-rzp-half',
      eventType: 'refund.created',
      payload: {
        payment_link_id: 'plink_rzp_half',
        payment_id: 'pay_rzp_half',
        amount: 140000, // 50% of 280000 paise
      },
    });

    // Math: (140000 / 280000) * 100 = 50 credits.
    expect(getMockRepo().debitTopupCreditsCapped).toHaveBeenCalledWith('user-1', 50, fakeClient);
    expect(getMockRepo().recordTopupRefund).toHaveBeenCalledWith('topup-uuid', 50, fakeClient);
  });
});

describe('handlePaymentDisputed (I3)', () => {
  let svc: BillingService;
  let fakeClient: PoolClient;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new BillingService({} as any, fakeLogger);
    fakeClient = {} as PoolClient;
    const repo = getMockRepo();
    repo.upsertWebhookEvent.mockResolvedValue({ alreadyProcessed: false, id: 'wid' });
    repo.findTopupPurchaseByProviderPaymentId.mockResolvedValue(FAKE_TOPUP);
    repo.findWalletByUserId.mockResolvedValue(FAKE_WALLET);
    repo.beginTransaction.mockResolvedValue(fakeClient);
  });

  it('freezes the wallet and writes a payment_disputed ledger marker', async () => {
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-dispute-1',
      eventType: 'dispute.opened',
      payload: { charge: 'ch_x', payment_id: 'pay_x' },
    });

    expect(getMockRepo().setWalletFrozen).toHaveBeenCalledWith('user-1', true, fakeClient);
    expect(getMockRepo().insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionType: 'payment_disputed',
        amountCredits: 0,
      }),
    );
    expect(fakeLogger.error).toHaveBeenCalled();
  });

  it('does not auto-debit the wallet on dispute', async () => {
    await svc.processBillingEvent({
      provider: 'dodo',
      providerEventId: 'evt-dispute-2',
      eventType: 'dispute.opened',
      payload: { charge: 'ch_x', payment_id: 'pay_x' },
    });

    expect(getMockRepo().debitTopupCreditsCapped).not.toHaveBeenCalled();
  });
});
