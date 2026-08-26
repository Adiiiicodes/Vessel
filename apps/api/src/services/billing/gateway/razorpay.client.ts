type FetchFn = typeof fetch;

/**
 * THE SINGLE SOURCE OF TRUTH for which Razorpay credential set is live.
 *
 * Razorpay, unlike Dodo, has no separate test API host — `api.razorpay.com`
 * serves both and the KEY PAIR decides which ledger you touch. That makes a
 * mis-set credential invisible until a real card is charged, so the two sets
 * live side by side in the environment and one variable selects between them,
 * rather than someone editing live keys in and out of `.env.production`.
 *
 * `test_mode` with blank test credentials throws instead of falling back to
 * live. Falling back would be the single worst behaviour available here: an
 * operator who believed they were in test mode would run a test checkout
 * against a real merchant account. Failing loudly costs a boot error; failing
 * quietly costs a real charge.
 *
 * Default is live_mode (see the note in config/env.ts) — the opposite of
 * `resolveDodoEnvironment`, for a documented reason.
 */
export function resolveRazorpayCredentials(): {
  environment: 'test' | 'live';
  keyId: string;
  keySecret: string;
  webhookSecret: string;
} {
  const isTest = process.env.RAZORPAY_ENVIRONMENT === 'test_mode';

  if (!isTest) {
    return {
      environment: 'live',
      keyId: process.env.RAZORPAY_KEY_ID ?? '',
      keySecret: process.env.RAZORPAY_KEY_SECRET ?? '',
      webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? '',
    };
  }

  const keyId = process.env.RAZORPAY_KEY_ID_TEST ?? '';
  const keySecret = process.env.RAZORPAY_KEY_SECRET_TEST ?? '';
  if (!keyId || !keySecret) {
    throw new Error(
      'RAZORPAY_ENVIRONMENT=test_mode but RAZORPAY_KEY_ID_TEST / ' +
        'RAZORPAY_KEY_SECRET_TEST are not set. Refusing to fall back to the ' +
        'live key pair — that would charge real cards during a test.',
    );
  }
  return {
    environment: 'test',
    keyId,
    keySecret,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET_TEST ?? '',
  };
}

interface RazorpayClientOptions {
  keyId: string;
  keySecret: string;
  fetch?: FetchFn;
}

interface CreatePlanArgs {
  name: string;
  amountPaise: number;
  period: 'monthly' | 'yearly';
}

interface CreateSubscriptionArgs {
  userId: string;
  subscriptionId: string;
  razorpayPlanId: string;
  totalCount: number;
}

interface CreateTopupPaymentLinkArgs {
  userId: string;
  topupId: string;
  amountPaise: number;
  callbackUrl: string;
}

export class RazorpayClient {
  private readonly authHeader: string;
  private readonly fetch: FetchFn;

  constructor(opts: RazorpayClientOptions) {
    if (!opts.keyId) throw new Error('RAZORPAY_KEY_ID is not configured. Set it in your .env file.');
    if (!opts.keySecret) throw new Error('RAZORPAY_KEY_SECRET is not configured. Set it in your .env file.');
    this.authHeader = 'Basic ' + Buffer.from(`${opts.keyId}:${opts.keySecret}`).toString('base64');
    this.fetch = opts.fetch ?? globalThis.fetch;
  }

  async createPlan(args: CreatePlanArgs): Promise<{ plan_id: string }> {
    const res = await this.fetch('https://api.razorpay.com/v1/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.authHeader },
      body: JSON.stringify({
        period: args.period,
        interval: 1,
        item: { name: args.name, amount: args.amountPaise, currency: 'INR' },
      }),
    });
    if (!res.ok) {
      const err: unknown = await res.json().catch(() => ({}));
      throw new Error(`Razorpay createPlan failed: ${JSON.stringify(err)}`);
    }
    const data = await res.json() as { id: string };
    return { plan_id: data.id };
  }

  async createSubscriptionCheckoutSession(args: CreateSubscriptionArgs): Promise<{
    payment_url: string;
    rzp_subscription_id: string;
  }> {
    const res = await this.fetch('https://api.razorpay.com/v1/subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.authHeader },
      body: JSON.stringify({
        plan_id: args.razorpayPlanId,
        total_count: args.totalCount,
        quantity: 1,
        customer_notify: 1,
        notes: { user_id: args.userId, subscription_id: args.subscriptionId },
      }),
    });
    if (!res.ok) {
      const err: unknown = await res.json().catch(() => ({}));
      throw new Error(`Razorpay createSubscription failed: ${JSON.stringify(err)}`);
    }
    const data = await res.json() as { id: string; short_url?: string };
    if (!data.short_url) throw new Error('Razorpay subscription response missing short_url');
    return { payment_url: data.short_url, rzp_subscription_id: data.id };
  }

  async createTopupPaymentLink(args: CreateTopupPaymentLinkArgs): Promise<{
    payment_url: string;
    rzp_payment_link_id: string;
  }> {
    const res = await this.fetch('https://api.razorpay.com/v1/payment_links', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.authHeader },
      body: JSON.stringify({
        amount: args.amountPaise,
        currency: 'INR',
        description: 'Credit top-up',
        callback_url: args.callbackUrl,
        callback_method: 'get',
        notes: { topup_id: args.topupId, user_id: args.userId },
      }),
    });
    if (!res.ok) {
      const err: unknown = await res.json().catch(() => ({}));
      throw new Error(`Razorpay createPaymentLink failed: ${JSON.stringify(err)}`);
    }
    const data = await res.json() as { id: string; short_url?: string };
    if (!data.short_url) throw new Error('Razorpay payment link response missing short_url');
    return { payment_url: data.short_url, rzp_payment_link_id: data.id };
  }

  /**
   * Fetch a subscription's current gateway state. Used before cancelling a
   * pending plan-change subscription, to avoid cancelling one the user has
   * already paid for (payment webhook merely hasn't landed yet).
   */
  async fetchSubscription(rzpSubscriptionId: string): Promise<{
    status: string;
    paid_count: number;
  }> {
    const res = await this.fetch(
      `https://api.razorpay.com/v1/subscriptions/${rzpSubscriptionId}`,
      {
        method: 'GET',
        headers: { Authorization: this.authHeader },
      },
    );
    if (!res.ok) {
      const err: unknown = await res.json().catch(() => ({}));
      throw new Error(`Razorpay fetchSubscription failed: ${JSON.stringify(err)}`);
    }
    const data = await res.json() as { status: string; paid_count?: number };
    return { status: data.status, paid_count: data.paid_count ?? 0 };
  }

  async cancelSubscription(rzpSubscriptionId: string): Promise<void> {
    const res = await this.fetch(
      `https://api.razorpay.com/v1/subscriptions/${rzpSubscriptionId}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: this.authHeader },
        body: JSON.stringify({}),
      },
    );
    if (!res.ok) {
      const err: unknown = await res.json().catch(() => ({}));
      throw new Error(`Razorpay cancelSubscription failed: ${JSON.stringify(err)}`);
    }
  }
}
