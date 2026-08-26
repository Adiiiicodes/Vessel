// Provider event-adapter contract — DODO_PAYMENTS_INTEGRATION_PLAN.md §7.0.
//
// Before this refactor, every provider branch point in billing.service.ts was
// shaped "is it Razorpay? no? then it must be Stripe" (24 such branch points).
// Adding a third provider without an adapter produced no compile error and no
// runtime error — it produced silent misrouting: a Dodo event parsed with
// Stripe's rules (e.g. Stripe's subscription-id heuristic — Dodo subscription
// IDs also start with `sub_`) returns a plausible-but-wrong value instead of
// null, which is the worst failure mode because nothing logs it.
//
// `adapters` in ./index.ts is typed `Record<PaymentGateway, ProviderEventAdapter>`.
// That Record fails to compile until every member of the `PaymentGateway`
// union has an adapter here — that compile error is the actual safety net
// this interface exists to create, per the plan's §7.0 callout.
export interface ProviderEventAdapter {
  /** Provider-native subscription ID for this webhook payload, or null when absent/unparseable. */
  extractSubscriptionId(payload: Record<string, unknown>): string | null;
  /** Provider-native payment/charge/intent ID for this webhook payload, or null. */
  extractPaymentId(payload: Record<string, unknown>): string | null;
  /**
   * Provider-supplied billing period for this payload, or null when the
   * payload omits it — callers fall back to `fallbackPeriod(now)`
   * (now → now+1mo) in that case, exactly as before this refactor.
   */
  extractPeriod(payload: Record<string, unknown>): { start: Date; end: Date } | null;
  /** Maps a provider's raw webhook event-type string (+ payload) to a stable internal action name, or null to ignore. */
  normalizeEventType(eventType: string, payload: Record<string, unknown>): string | null;
}
