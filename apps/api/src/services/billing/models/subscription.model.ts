// Subscription domain model — user's active subscription
import type {
  SubscriptionRecord,
  BillingMode,
  PaymentGateway,
  SubscriptionStatus,
} from '../types/billing.types.js';

export class Subscription {
  private constructor(
    public readonly id: string,
    public readonly userId: string,
    public readonly planId: string,
    public readonly billingMode: BillingMode,
    public readonly provider: PaymentGateway,
    public readonly rzpCustomerId: string | null,
    public readonly rzpSubscriptionId: string | null,
    public readonly stripeCustomerId: string | null,
    public readonly stripeSubscriptionId: string | null,
    public readonly status: SubscriptionStatus,
    public readonly currentPeriodStart: Date,
    public readonly currentPeriodEnd: Date,
    public readonly paygEnabled: boolean,
    public readonly paygMonthlyCap: number,
    public readonly cancelAtPeriodEnd: boolean,
    public readonly createdAt: Date,
    public readonly updatedAt: Date,
  ) {
    Object.freeze(this);
  }

  static fromRecord(r: SubscriptionRecord): Subscription {
    return new Subscription(
      r.id,
      r.user_id,
      r.plan_id,
      r.billing_mode,
      r.provider,
      r.rzp_customer_id,
      r.rzp_subscription_id,
      // Stripe is removed (D1) — billing.repository.ts's SUBSCRIPTION_COLUMNS
      // no longer selects stripe_customer_id/stripe_subscription_id, so
      // these are hardcoded null rather than read off a field the query no
      // longer returns.
      null,
      null,
      r.status,
      r.current_period_start,
      r.current_period_end,
      r.payg_enabled,
      r.payg_monthly_cap_cents,
      r.cancel_at_period_end,
      r.created_at,
      r.updated_at,
    );
  }

  isActive(): boolean {
    return this.status === 'active';
  }

  isPrepaid(): boolean {
    return this.billingMode === 'prepaid';
  }

  isPostpaid(): boolean {
    return this.billingMode === 'postpaid';
  }

  isExpired(): boolean {
    return new Date() > this.currentPeriodEnd;
  }
}
