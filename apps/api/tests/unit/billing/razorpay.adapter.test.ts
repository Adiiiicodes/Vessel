// Unit tests for the Razorpay provider event-adapter — pins the behaviour
// moved verbatim out of billing.service.ts during the §7.0 provider-dispatch
// refactor. The existing billing.service.normalizeEventType.test.ts /
// providerPeriod.test.ts already exercise this indirectly through the
// service; these tests pin the adapter directly.

import { describe, it, expect } from 'vitest';
import { razorpayAdapter } from '../../../src/services/billing/gateway/adapters/razorpay.adapter.js';

describe('razorpayAdapter.extractSubscriptionId', () => {
  it('prefers subscription.entity.id (the entity wrapper is always present)', () => {
    expect(
      razorpayAdapter.extractSubscriptionId({ subscription: { entity: { id: 'sub_entity_1' }, id: 'sub_top_1' } }),
    ).toBe('sub_entity_1');
  });

  it('falls back to subscription.id when there is no entity wrapper', () => {
    expect(razorpayAdapter.extractSubscriptionId({ subscription: { id: 'sub_top_2' } })).toBe('sub_top_2');
  });

  it('falls back to the root id as a last resort', () => {
    expect(razorpayAdapter.extractSubscriptionId({ id: 'sub_root_3' })).toBe('sub_root_3');
  });

  it('returns null when nothing matches', () => {
    expect(razorpayAdapter.extractSubscriptionId({})).toBeNull();
  });
});

describe('razorpayAdapter.extractPaymentId', () => {
  it('reads payment_id directly off the payload', () => {
    expect(razorpayAdapter.extractPaymentId({ payment_id: 'pay_rzp_1' })).toBe('pay_rzp_1');
  });

  it('returns null when absent', () => {
    expect(razorpayAdapter.extractPaymentId({})).toBeNull();
  });
});

describe('razorpayAdapter.extractPeriod', () => {
  it('parses subscription.entity.current_start/current_end (epoch seconds)', () => {
    const current_start = 1714521600;
    const current_end = 1717200000;
    expect(
      razorpayAdapter.extractPeriod({ subscription: { entity: { current_start, current_end } } }),
    ).toEqual({ start: new Date(current_start * 1000), end: new Date(current_end * 1000) });
  });

  it('returns null when the payload omits the period', () => {
    expect(razorpayAdapter.extractPeriod({})).toBeNull();
  });
});

describe('razorpayAdapter.normalizeEventType', () => {
  it('maps the known Razorpay event-type strings', () => {
    expect(razorpayAdapter.normalizeEventType('subscription.activated', {})).toBe('subscription_activated');
    expect(razorpayAdapter.normalizeEventType('subscription.charged', {})).toBe('subscription_renewed');
    expect(razorpayAdapter.normalizeEventType('subscription.halted', {})).toBe('subscription_payment_failed');
    expect(razorpayAdapter.normalizeEventType('subscription.cancelled', {})).toBe('subscription_cancelled');
    expect(razorpayAdapter.normalizeEventType('subscription.completed', {})).toBe('subscription_cancelled');
    expect(razorpayAdapter.normalizeEventType('subscription.paused', {})).toBe('subscription_paused');
    expect(razorpayAdapter.normalizeEventType('subscription.resumed', {})).toBe('subscription_resumed');
    expect(razorpayAdapter.normalizeEventType('payment.captured', {})).toBe('topup_payment_success');
    expect(razorpayAdapter.normalizeEventType('payment.failed', {})).toBe('topup_payment_failed');
    expect(razorpayAdapter.normalizeEventType('refund.created', {})).toBe('payment_refunded');
  });

  it('returns null for unknown event types (no dispute/PAYG mapping exists)', () => {
    expect(razorpayAdapter.normalizeEventType('some.unknown.event', {})).toBeNull();
    expect(razorpayAdapter.normalizeEventType('dispute.opened', {})).toBeNull();
  });
});
