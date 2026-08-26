// Dodo Payments provider event-adapter — DODO_PAYMENTS_INTEGRATION_PLAN.md §7.0 / §8.
//
// `payload` here is `event.data` from the Standard Webhooks envelope
// (`{ business_id, type, timestamp, data: { payload_type, ...entity fields } }`
// — plan §2.4); `eventType` is `event.type` (e.g. "subscription.active").
// Field names below (`subscription_id`, `payment_id`, `previous_billing_date`
// / `next_billing_date`) mirror the shapes already assumed by
// gateway/dodo.client.ts's `DodoSubscription` / `DodoChargeResult` types —
// see that file's own GUESS-flagged comments for what is and is not verified
// against a real captured webhook (plan §3 P0 Discovery is still open on the
// exact webhook payload shape).
//
// This adapter implements ONLY payload parsing + event-name mapping (in
// scope for the §7.0 refactor). It does not call the Dodo API and does not
// implement the business logic behind every action it can return — several
// of the actions below (`payg_mandate_active`, `subscription_plan_changed`,
// `dispute_won`, `topup_payment_failed`) have no handler wired in
// billing.service.ts yet; dispatchBillingEvent's `default` branch logs them
// as `unhandled_billing_event_type` until a later change wires the
// corresponding §7.6-§7.11 business logic (createSubscription /
// initiateTopup / PAYG mandate / plan-change / dispute-won unfreeze).
import type { ProviderEventAdapter } from './types.js';

interface DodoMetadata {
  user_id?: string;
  subscription_id?: string;
  topup_id?: string;
  overflow_charge_id?: string;
  kind?: string;
}

interface DodoEventPayload {
  subscription_id?: string;
  payment_id?: string;
  previous_billing_date?: string;
  next_billing_date?: string;
  metadata?: DodoMetadata;
}

function extractSubscriptionId(payload: Record<string, unknown>): string | null {
  const data = payload as DodoEventPayload;
  return typeof data.subscription_id === 'string' ? data.subscription_id : null;
}

function extractPaymentId(payload: Record<string, unknown>): string | null {
  const data = payload as DodoEventPayload;
  return typeof data.payment_id === 'string' ? data.payment_id : null;
}

/**
 * GUESS — flagged for sandbox verification (same discipline as
 * gateway/dodo.client.ts's other GUESS comments). The plan never documents a
 * subscription webhook's period field names directly; this maps the
 * client's already-guessed `previous_billing_date` / `next_billing_date`
 * (`DodoSubscription`) onto start/end. Confirm against a real captured
 * `subscription.active` / `subscription.renewed` webhook before relying on
 * this in production — until then, a payload that omits (or misnames) these
 * fields returns null here and the caller falls back to `fallbackPeriod()`
 * (now → now+1mo), exactly like Stripe/Razorpay do today when their payload
 * omits period dates.
 */
function extractPeriod(payload: Record<string, unknown>): { start: Date; end: Date } | null {
  const data = payload as DodoEventPayload;
  if (!data.previous_billing_date || !data.next_billing_date) return null;
  const start = new Date(data.previous_billing_date);
  const end = new Date(data.next_billing_date);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return { start, end };
}

function normalizeEventType(eventType: string, payload: Record<string, unknown>): string | null {
  const data = payload as DodoEventPayload;
  const kind = data.metadata?.kind;

  // PM6: app-maintenance is a SECOND Dodo subscription per customer (quantity =
  // live app count) and arrives on this same endpoint. Without these branches a
  // maintenance renewal would be mistaken for a PLAN renewal and reset the
  // user's monthly credits — so route it out before the plan cases below.
  if (kind === 'maintenance') {
    switch (eventType) {
      case 'subscription.active':
        return 'maintenance_subscription_activated';
      case 'subscription.renewed':
        return 'maintenance_subscription_renewed';
      case 'subscription.on_hold':
      case 'subscription.failed':
      case 'payment.failed':
        return 'maintenance_payment_failed';
      case 'subscription.cancelled':
      case 'subscription.expired':
        return 'maintenance_subscription_cancelled';
      case 'subscription.updated':
        return 'maintenance_subscription_updated';
      default:
        return null;
    }
  }

  switch (eventType) {
    case 'subscription.active':
      return kind === 'payg' ? 'payg_mandate_active' : 'subscription_activated';
    case 'subscription.renewed':
      return 'subscription_renewed';
    case 'subscription.on_hold':
    case 'subscription.failed': // terminal — never grant access (plan §2.4)
      return 'subscription_payment_failed';
    case 'subscription.cancelled':
    case 'subscription.expired':
      return 'subscription_cancelled';
    case 'subscription.plan_changed':
      return 'subscription_plan_changed';
    case 'subscription.updated':
      return 'subscription_updated';
    case 'subscription.update_payment_method':
      return null; // log only, no state change (plan §8)

    // AUDIT §8 (plan's own callout): "the single most dangerous line in this
    // integration." The Stripe branch (stripe.adapter.ts) defaults an
    // unclassified payment_intent.succeeded to 'topup_payment_success'.
    // Copying that default here would mint top-up credits on EVERY
    // subscription payment and renewal, because Dodo's subscription.active /
    // .renewed flow ALSO fires payment.succeeded (plan §3 V2 — the happy
    // path is subscription.active → payment.succeeded). Dodo payment.succeeded
    // therefore DEFAULTS TO NULL (ignored) and only resolves to an action on
    // an explicit metadata.kind match. Do NOT add a
    // `return 'topup_payment_success'` fallback below this switch.
    case 'payment.succeeded':
      if (kind === 'topup') return 'topup_payment_success';
      if (kind === 'payg') return 'payg_payment_success';
      return null; // kind === 'subscription', or missing/unrecognised kind — ignored

    case 'payment.failed':
      // Same no-guessing discipline as payment.succeeded above — an
      // unclassified payment.failed must not be assumed to be a topup
      // failure (or a subscription failure); require an explicit kind.
      if (kind === 'topup') return 'topup_payment_failed';
      if (kind === 'subscription' || kind === 'payg') return 'subscription_payment_failed';
      return null;

    case 'refund.succeeded':
      return 'payment_refunded';
    case 'refund.failed':
      return null; // log only

    case 'dispute.opened':
      return 'payment_disputed';
    case 'dispute.won':
      return 'dispute_won'; // NEW action — no handler wired yet (later agent, plan §7.10)
    case 'dispute.lost':
    case 'dispute.accepted':
    case 'dispute.expired':
    case 'dispute.cancelled':
    case 'dispute.challenged':
      return null; // log only

    case 'dunning.started':
    case 'dunning.recovered':
    case 'abandoned_checkout.detected':
    case 'abandoned_checkout.recovered':
      return null; // telemetry only, no logic (plan §7.10)

    default:
      // Includes subscription.paused / subscription.resumed, which per plan
      // §8 have no Dodo equivalent — Dodo never emits these event-type
      // strings, so this default never actually needs to handle them, but
      // returning null (rather than guessing) is the safe behaviour either way.
      return null;
  }
}

export const dodoAdapter: ProviderEventAdapter = {
  extractSubscriptionId,
  extractPaymentId,
  extractPeriod,
  normalizeEventType,
};
