// Unit tests for normalizeEventType — covers BILLING_FIXES.md B3 and B4.
//
// B3: payment_intent.succeeded must split into payg vs topup based on
// metadata (originally Stripe's overflow_charge_id; Stripe itself is removed
// — DODO_PAYMENTS_INTEGRATION_PLAN.md D1 — so this is now pinned via Dodo's
// `payment.succeeded` + `metadata.kind`). The previous Stripe code routed
// every payment_intent.succeeded to topup by default, silently breaking PAYG
// flows; Dodo's adapter goes further and defaults to IGNORED (null) rather
// than guessing — see dodo.adapter.ts's own "single most dangerous line"
// comment.
//
// B4: Razorpay event-type strings — maps subscription.*, payment.captured,
// payment.failed, and refund.created to the canonical internal action names.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({})),
}));
vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({})),
}));
vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

describe('BillingService.normalizeEventType — Dodo (B3)', () => {
  let svc: BillingService;
  beforeEach(() => { svc = new BillingService({} as any, fakeLogger); });

  it('payment.succeeded routes to PAYG when metadata.kind is "payg"', () => {
    expect(svc.normalizeEventType('dodo', 'payment.succeeded', {
      payment_id: 'pay_x',
      metadata: { kind: 'payg' },
    })).toBe('payg_payment_success');
  });

  it('payment.succeeded routes to topup when metadata.kind is "topup"', () => {
    expect(svc.normalizeEventType('dodo', 'payment.succeeded', {
      payment_id: 'pay_x',
      metadata: { kind: 'topup', topup_id: 'topup-123' },
    })).toBe('topup_payment_success');
  });

  it('payment.succeeded is IGNORED (null) by default — never guesses topup for a subscription payment', () => {
    // The "single most dangerous line" in the Dodo integration (dodo.adapter.ts):
    // subscription.active/.renewed ALSO fires payment.succeeded, so defaulting
    // to topup (Stripe's old behaviour, now removed) would mint free credits
    // on every subscription payment and renewal.
    expect(svc.normalizeEventType('dodo', 'payment.succeeded', {
      payment_id: 'pay_x',
      metadata: { kind: 'subscription' },
    })).toBeNull();
    expect(svc.normalizeEventType('dodo', 'payment.succeeded', {
      payment_id: 'pay_x',
    })).toBeNull();
  });

  it('maps subscription lifecycle events', () => {
    expect(svc.normalizeEventType('dodo', 'subscription.active', {})).toBe('subscription_activated');
    expect(svc.normalizeEventType('dodo', 'subscription.renewed', {})).toBe('subscription_renewed');
    expect(svc.normalizeEventType('dodo', 'subscription.on_hold', {})).toBe('subscription_payment_failed');
    expect(svc.normalizeEventType('dodo', 'subscription.cancelled', {})).toBe('subscription_cancelled');
    expect(svc.normalizeEventType('dodo', 'subscription.updated', {})).toBe('subscription_updated');
    // Dodo has no paused/resumed equivalent (plan §8) — see
    // handleSubscriptionPaused's doc comment in billing.service.ts.
  });

  it('maps refund and dispute events (I3)', () => {
    expect(svc.normalizeEventType('dodo', 'refund.succeeded', {})).toBe('payment_refunded');
    expect(svc.normalizeEventType('dodo', 'dispute.opened', {})).toBe('payment_disputed');
  });

  it('returns null for unknown Dodo event types (never guesses)', () => {
    expect(svc.normalizeEventType('dodo', 'foo.bar', {})).toBeNull();
  });
});

describe('BillingService.normalizeEventType — Razorpay (B4)', () => {
  let svc: BillingService;
  beforeEach(() => { svc = new BillingService({} as any, fakeLogger); });

  it('payment.captured maps to topup_payment_success', () => {
    expect(svc.normalizeEventType('razorpay', 'payment.captured', {})).toBe('topup_payment_success');
  });

  it('payment.failed maps to topup_payment_failed', () => {
    expect(svc.normalizeEventType('razorpay', 'payment.failed', {})).toBe('topup_payment_failed');
  });

  it('refund.created maps to payment_refunded', () => {
    expect(svc.normalizeEventType('razorpay', 'refund.created', {})).toBe('payment_refunded');
  });

  it('maps subscription lifecycle (real Razorpay strings)', () => {
    expect(svc.normalizeEventType('razorpay', 'subscription.activated', {})).toBe('subscription_activated');
    expect(svc.normalizeEventType('razorpay', 'subscription.charged', {})).toBe('subscription_renewed');
    expect(svc.normalizeEventType('razorpay', 'subscription.halted', {})).toBe('subscription_payment_failed');
    expect(svc.normalizeEventType('razorpay', 'subscription.cancelled', {})).toBe('subscription_cancelled');
    expect(svc.normalizeEventType('razorpay', 'subscription.completed', {})).toBe('subscription_cancelled');
    expect(svc.normalizeEventType('razorpay', 'subscription.paused', {})).toBe('subscription_paused');
    expect(svc.normalizeEventType('razorpay', 'subscription.resumed', {})).toBe('subscription_resumed');
  });

  it('returns null for unknown Razorpay event types', () => {
    expect(svc.normalizeEventType('razorpay', 'some.unknown.event', {})).toBeNull();
  });
});
