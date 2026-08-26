// Tests for BILLING_FIXES.md B2: monthly PAYG billing cron.
// The job iterates active postpaid subs whose period has closed and asks
// BillingService to materialise an overflow charge. Razorpay subs are
// skipped — PAYG billing for Razorpay/India users is not yet supported.
//
// DODO_PAYMENTS_INTEGRATION_PLAN.md D1 (2026-07-27): Stripe is removed (no
// live customers) — the job's Stripe off-session-charge branch is deleted
// along with it, so the tests that exercised that branch (charging via
// stripeGateway.chargeOverflowOffSession, the missing-payment-method /
// gateway-not-configured paths) are deleted too; they pinned logic that no
// longer exists. What remains: every actual overflow charge now falls into
// the generic `unknown_provider_skipping` branch (Dodo's month-end PAYG
// charge isn't wired into this job yet — see BillingService.enablePaygMandate's
// doc comment), which this file pins explicitly below.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const { mockRepo, mockSvc } = vi.hoisted(() => ({
  mockRepo: {
    findActivePostpaidSubscriptionsDuePeriodEnd: vi.fn(),
    updateOverflowChargeStatus:                  vi.fn(),
  },
  mockSvc: {
    createMonthEndOverflowCharge: vi.fn(),
  },
}));

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => mockRepo),
}));
vi.mock('../../../src/services/billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => mockSvc),
}));

import { runMonthlyPaygBilling } from '../../../src/services/billing/jobs/monthly-payg-billing.job.js';

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const DODO_SUB = {
  id: 'sub-dodo-1', user_id: 'user-1', plan_id: 'plan-pro-id',
  billing_mode: 'postpaid', provider: 'dodo', status: 'active',
  dodo_customer_id: 'cus_test', dodo_subscription_id: 'sub_test',
  current_period_start: new Date('2026-04-01'),
  current_period_end:   new Date('2026-05-01'),
};
const RZP_SUB = {
  ...DODO_SUB,
  id: 'sub-rzp-1', provider: 'razorpay',
  dodo_customer_id: null,
};
const FAKE_CHARGE = {
  id: 'overflow-uuid', user_id: 'user-1', subscription_id: DODO_SUB.id,
  total_amount_cents: 1000, total_payg_credits: 10, status: 'pending',
};

describe('runMonthlyPaygBilling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRepo.findActivePostpaidSubscriptionsDuePeriodEnd.mockResolvedValue([]);
    mockRepo.updateOverflowChargeStatus.mockResolvedValue(undefined);
  });

  it('returns zero counts when no candidates are due', async () => {
    const report = await runMonthlyPaygBilling({} as any, fakeLogger);
    expect(report).toEqual({ candidates: 0, charged: 0, skipped: 0, failed: 0 });
  });

  it('skips a candidate with no PAYG usage in the closed period', async () => {
    mockRepo.findActivePostpaidSubscriptionsDuePeriodEnd.mockResolvedValueOnce([DODO_SUB]);
    mockSvc.createMonthEndOverflowCharge.mockResolvedValueOnce(null);

    const report = await runMonthlyPaygBilling({} as any, fakeLogger);

    expect(report.candidates).toBe(1);
    expect(report.skipped).toBe(1);
  });

  it('skips Razorpay postpaid subs — PAYG billing not yet supported for Razorpay', async () => {
    mockRepo.findActivePostpaidSubscriptionsDuePeriodEnd.mockResolvedValueOnce([RZP_SUB]);
    mockSvc.createMonthEndOverflowCharge.mockResolvedValueOnce({ ...FAKE_CHARGE, subscription_id: RZP_SUB.id });

    const report = await runMonthlyPaygBilling({} as any, fakeLogger);

    // The job logs a warning and continues (does not increment charged/skipped/failed)
    expect(report.charged).toBe(0);
    expect(report.skipped).toBe(0);
    expect(report.failed).toBe(0);
  });

  it('Dodo postpaid subs with usage fall through to unknown_provider_skipping (month-end Dodo charge not wired in yet)', async () => {
    mockRepo.findActivePostpaidSubscriptionsDuePeriodEnd.mockResolvedValueOnce([DODO_SUB]);
    mockSvc.createMonthEndOverflowCharge.mockResolvedValueOnce(FAKE_CHARGE);

    const report = await runMonthlyPaygBilling({} as any, fakeLogger);

    expect(report.candidates).toBe(1);
    expect(report.skipped).toBe(1);
    expect(report.charged).toBe(0);
    expect(report.failed).toBe(0);
  });

  it('counts a thrown error from createMonthEndOverflowCharge as failed', async () => {
    mockRepo.findActivePostpaidSubscriptionsDuePeriodEnd.mockResolvedValueOnce([DODO_SUB]);
    mockSvc.createMonthEndOverflowCharge.mockRejectedValueOnce(new Error('db down'));

    const report = await runMonthlyPaygBilling({} as any, fakeLogger);

    expect(report.failed).toBe(1);
  });
});
