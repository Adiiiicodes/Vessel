// Razorpay provider event-adapter — DODO_PAYMENTS_INTEGRATION_PLAN.md §7.0.
//
// Moved verbatim out of billing.service.ts (module-level `extractProviderPeriod`
// ~line 128, `normalizeEventType`'s Razorpay branch ~line 1428, the Razorpay
// half of the private `extractSubscriptionId` ~line 2202). Behaviour is
// byte-for-byte identical to the pre-refactor code.
import type { ProviderEventAdapter } from './types.js';

function extractSubscriptionId(payload: Record<string, unknown>): string | null {
  // Razorpay subscription.* webhook payload structure: subscription ID is at
  // payload.subscription.entity.id (the entity wrapper is always present).
  const rzpData = payload as unknown as {
    id?: string;
    subscription?: { entity?: { id?: string }; id?: string };
  };
  return rzpData.subscription?.entity?.id ?? rzpData.subscription?.id ?? rzpData.id ?? null;
}

function extractPaymentId(payload: Record<string, unknown>): string | null {
  // Razorpay refund.created / payment.* payloads carry the payment id
  // directly. Note topup correlation for Razorpay goes through
  // `rzp_payment_link_id` (payment_link_id in the payload), NOT this method —
  // this exists for interface completeness and any future caller that needs
  // the raw Razorpay payment id.
  const data = payload as { payment_id?: string };
  return typeof data.payment_id === 'string' ? data.payment_id : null;
}

function extractPeriod(payload: Record<string, unknown>): { start: Date; end: Date } | null {
  const rzpPayload = payload as {
    subscription?: { entity?: { current_start?: number; current_end?: number } };
  };
  const entity = rzpPayload.subscription?.entity;
  if (entity?.current_start && entity?.current_end) {
    return {
      start: new Date(entity.current_start * 1000),
      end: new Date(entity.current_end * 1000),
    };
  }
  return null;
}

function normalizeEventType(eventType: string, _payload: Record<string, unknown>): string | null {
  const map: Record<string, string> = {
    'subscription.activated': 'subscription_activated',
    'subscription.charged': 'subscription_renewed',
    'subscription.halted': 'subscription_payment_failed',
    'subscription.cancelled': 'subscription_cancelled',
    'subscription.completed': 'subscription_cancelled',
    'subscription.paused': 'subscription_paused',
    'subscription.resumed': 'subscription_resumed',
    'payment.captured': 'topup_payment_success',
    'payment.failed': 'topup_payment_failed',
    'refund.created': 'payment_refunded',
  };
  return map[eventType] ?? null;
}

export const razorpayAdapter: ProviderEventAdapter = {
  extractSubscriptionId,
  extractPaymentId,
  extractPeriod,
  normalizeEventType,
};
