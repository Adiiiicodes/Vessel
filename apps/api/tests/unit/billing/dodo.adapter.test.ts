// Unit tests for the Dodo Payments provider event-adapter.
// DODO_PAYMENTS_INTEGRATION_PLAN.md §8 (event mapping) — every row of that
// table is covered here, with special emphasis on the `payment.succeeded`
// variants: the plan's own callout names this "the single most dangerous
// line in this integration" because copying Stripe's default-to-topup
// behaviour would mint top-up credits on every subscription payment and
// renewal. This suite pins the ignore-by-default behaviour so a future edit
// can't silently reintroduce that bug.

import { describe, it, expect } from 'vitest';
import { dodoAdapter } from '../../../src/services/billing/gateway/adapters/dodo.adapter.js';

describe('dodoAdapter.normalizeEventType — plan §8 event mapping', () => {
  describe('subscription.* events', () => {
    it('subscription.active (no metadata.kind) → subscription_activated', () => {
      expect(dodoAdapter.normalizeEventType('subscription.active', {})).toBe('subscription_activated');
    });

    it('subscription.active (metadata.kind = "subscription") → subscription_activated', () => {
      expect(
        dodoAdapter.normalizeEventType('subscription.active', { metadata: { kind: 'subscription' } }),
      ).toBe('subscription_activated');
    });

    it('subscription.active (metadata.kind = "payg") → payg_mandate_active', () => {
      expect(
        dodoAdapter.normalizeEventType('subscription.active', { metadata: { kind: 'payg' } }),
      ).toBe('payg_mandate_active');
    });

    it('subscription.renewed → subscription_renewed', () => {
      expect(dodoAdapter.normalizeEventType('subscription.renewed', {})).toBe('subscription_renewed');
    });

    it('subscription.on_hold → subscription_payment_failed', () => {
      expect(dodoAdapter.normalizeEventType('subscription.on_hold', {})).toBe('subscription_payment_failed');
    });

    it('subscription.failed (terminal) → subscription_payment_failed', () => {
      expect(dodoAdapter.normalizeEventType('subscription.failed', {})).toBe('subscription_payment_failed');
    });

    it('subscription.cancelled → subscription_cancelled', () => {
      expect(dodoAdapter.normalizeEventType('subscription.cancelled', {})).toBe('subscription_cancelled');
    });

    it('subscription.expired → subscription_cancelled', () => {
      expect(dodoAdapter.normalizeEventType('subscription.expired', {})).toBe('subscription_cancelled');
    });

    it('subscription.plan_changed → subscription_plan_changed', () => {
      expect(dodoAdapter.normalizeEventType('subscription.plan_changed', {})).toBe('subscription_plan_changed');
    });

    it('subscription.updated → subscription_updated', () => {
      expect(dodoAdapter.normalizeEventType('subscription.updated', {})).toBe('subscription_updated');
    });

    it('subscription.update_payment_method → ignored (null)', () => {
      expect(dodoAdapter.normalizeEventType('subscription.update_payment_method', {})).toBeNull();
    });

    it('subscription.paused / subscription.resumed have no Dodo equivalent → null', () => {
      // Plan §8: "Events with no Dodo equivalent: subscription.paused /
      // subscription.resumed." Dodo never actually emits these strings, but
      // pin the safe (non-guessing) fallback behaviour if it ever did.
      expect(dodoAdapter.normalizeEventType('subscription.paused', {})).toBeNull();
      expect(dodoAdapter.normalizeEventType('subscription.resumed', {})).toBeNull();
    });
  });

  describe('payment.succeeded — the dangerous row (plan §8 callout)', () => {
    it('metadata.kind = "topup" → topup_payment_success', () => {
      expect(
        dodoAdapter.normalizeEventType('payment.succeeded', { metadata: { kind: 'topup' } }),
      ).toBe('topup_payment_success');
    });

    it('metadata.kind = "payg" → payg_payment_success', () => {
      expect(
        dodoAdapter.normalizeEventType('payment.succeeded', { metadata: { kind: 'payg' } }),
      ).toBe('payg_payment_success');
    });

    it('metadata.kind = "subscription" → null (ignored — credits come from subscription.active/.renewed)', () => {
      expect(
        dodoAdapter.normalizeEventType('payment.succeeded', { metadata: { kind: 'subscription' } }),
      ).toBeNull();
    });

    it('CRITICAL: no metadata at all → null, NOT topup_payment_success', () => {
      // This is the exact scenario the plan warns about: a subscription
      // renewal's payment.succeeded event arrives with no (or unrecognised)
      // metadata.kind. Defaulting to topup here would mint top-up credits on
      // every renewal.
      expect(dodoAdapter.normalizeEventType('payment.succeeded', {})).toBeNull();
    });

    it('CRITICAL: metadata present but no kind field → null, NOT topup_payment_success', () => {
      expect(
        dodoAdapter.normalizeEventType('payment.succeeded', { metadata: { user_id: 'user-1' } }),
      ).toBeNull();
    });

    it('CRITICAL: unrecognised metadata.kind value → null, NOT topup_payment_success', () => {
      expect(
        dodoAdapter.normalizeEventType('payment.succeeded', { metadata: { kind: 'something_else' } }),
      ).toBeNull();
    });
  });

  describe('payment.failed', () => {
    it('metadata.kind = "topup" → topup_payment_failed', () => {
      expect(
        dodoAdapter.normalizeEventType('payment.failed', { metadata: { kind: 'topup' } }),
      ).toBe('topup_payment_failed');
    });

    it('metadata.kind = "subscription" → subscription_payment_failed', () => {
      expect(
        dodoAdapter.normalizeEventType('payment.failed', { metadata: { kind: 'subscription' } }),
      ).toBe('subscription_payment_failed');
    });

    it('metadata.kind = "payg" → subscription_payment_failed', () => {
      expect(
        dodoAdapter.normalizeEventType('payment.failed', { metadata: { kind: 'payg' } }),
      ).toBe('subscription_payment_failed');
    });

    it('unclassified (no metadata.kind) → null, same no-guessing discipline as payment.succeeded', () => {
      expect(dodoAdapter.normalizeEventType('payment.failed', {})).toBeNull();
    });
  });

  describe('refund.* events', () => {
    it('refund.succeeded → payment_refunded', () => {
      expect(dodoAdapter.normalizeEventType('refund.succeeded', {})).toBe('payment_refunded');
    });

    it('refund.failed → ignored (null)', () => {
      expect(dodoAdapter.normalizeEventType('refund.failed', {})).toBeNull();
    });
  });

  describe('dispute.* events', () => {
    it('dispute.opened → payment_disputed', () => {
      expect(dodoAdapter.normalizeEventType('dispute.opened', {})).toBe('payment_disputed');
    });

    it('dispute.won → dispute_won (new action)', () => {
      expect(dodoAdapter.normalizeEventType('dispute.won', {})).toBe('dispute_won');
    });

    it.each(['dispute.lost', 'dispute.accepted', 'dispute.expired', 'dispute.cancelled', 'dispute.challenged'])(
      '%s → ignored (null, log only)',
      (eventType) => {
        expect(dodoAdapter.normalizeEventType(eventType, {})).toBeNull();
      },
    );
  });

  describe('dunning / abandoned_checkout — telemetry only', () => {
    it.each([
      'dunning.started',
      'dunning.recovered',
      'abandoned_checkout.detected',
      'abandoned_checkout.recovered',
    ])('%s → ignored (null)', (eventType) => {
      expect(dodoAdapter.normalizeEventType(eventType, {})).toBeNull();
    });
  });

  it('unknown/unrecognised event type → null (never falls through to a guessed action)', () => {
    expect(dodoAdapter.normalizeEventType('something.totally_unknown', {})).toBeNull();
  });
});

describe('dodoAdapter.extractSubscriptionId', () => {
  it('reads subscription_id directly off the payload', () => {
    expect(dodoAdapter.extractSubscriptionId({ subscription_id: 'sub_dodo_123' })).toBe('sub_dodo_123');
  });

  it('returns null when subscription_id is absent', () => {
    expect(dodoAdapter.extractSubscriptionId({})).toBeNull();
  });

  it('returns null (not a guessed value) when subscription_id is not a string', () => {
    expect(dodoAdapter.extractSubscriptionId({ subscription_id: 12345 })).toBeNull();
  });
});

describe('dodoAdapter.extractPaymentId', () => {
  it('reads payment_id directly off the payload', () => {
    expect(dodoAdapter.extractPaymentId({ payment_id: 'pay_dodo_456' })).toBe('pay_dodo_456');
  });

  it('returns null when payment_id is absent', () => {
    expect(dodoAdapter.extractPaymentId({})).toBeNull();
  });
});

describe('dodoAdapter.extractPeriod', () => {
  it('parses previous_billing_date / next_billing_date into start/end', () => {
    const result = dodoAdapter.extractPeriod({
      previous_billing_date: '2026-03-01T00:00:00Z',
      next_billing_date: '2026-04-01T00:00:00Z',
    });
    expect(result).toEqual({
      start: new Date('2026-03-01T00:00:00Z'),
      end: new Date('2026-04-01T00:00:00Z'),
    });
  });

  it('returns null when either date is missing — caller falls back to fallbackPeriod()', () => {
    expect(dodoAdapter.extractPeriod({ previous_billing_date: '2026-03-01T00:00:00Z' })).toBeNull();
    expect(dodoAdapter.extractPeriod({ next_billing_date: '2026-04-01T00:00:00Z' })).toBeNull();
    expect(dodoAdapter.extractPeriod({})).toBeNull();
  });

  it('returns null (not Invalid Date) when a date field is unparseable', () => {
    expect(
      dodoAdapter.extractPeriod({
        previous_billing_date: 'not-a-date',
        next_billing_date: '2026-04-01T00:00:00Z',
      }),
    ).toBeNull();
  });
});
