// Gateway service — resolves which payment gateway to use per country
// Razorpay is used for India (IN) only; Dodo Payments (Merchant of Record)
// handles every other country in USD.
//
// DODO_PAYMENTS_INTEGRATION_PLAN.md §7.5 / D1 (2026-07-27): Stripe is
// removed outright — `pickGateway`'s non-IN branch changed from 'stripe' to
// 'dodo', and the Stripe client/adapter/webhook route are deleted (no live
// customers, so a clean cutover; see §10.3/§7.12).

import type { Pool } from 'pg';
import type { PaymentGateway } from './types/billing.types.js';
import type { ResolveGatewayResponse } from './types/billing.dto.js';
import { BillingRepository } from './billing.repository.js';

const RAZORPAY_METHODS = ['upi', 'card', 'net_banking', 'wallet', 'emi'];
// Dodo is USD-only under D2 (no Adaptive Currency) — card is the sole method
// it exposes to a non-India buyer today.
const DODO_METHODS = ['card'];

/** India uses Razorpay (domestic, INR); every other country uses Dodo (USD, MoR). */
function pickGateway(countryCode: string): PaymentGateway {
  return countryCode.toUpperCase() === 'IN' ? 'razorpay' : 'dodo';
}

export class GatewayService {
  private readonly repo: BillingRepository;

  constructor(db: Pool) {
    this.repo = new BillingRepository(db);
  }

  /**
   * Determine which payment gateway to use for a given country code.
   * India → Razorpay. All other countries → Dodo.
   */
  async resolveGateway(countryCode: string): Promise<ResolveGatewayResponse> {
    const gateway = pickGateway(countryCode);

    return {
      gateway,
      country_code: countryCode.toUpperCase(),
      supported_methods: gateway === 'razorpay' ? RAZORPAY_METHODS : DODO_METHODS,
    };
  }

  /**
   * Get and store gateway preference for a user.
   * Called once at subscription creation.
   *
   * `dodoCustomerId` is optional and forwarded verbatim to the upsert, which
   * COALESCEs it against whatever is already on file — passing it when known
   * (e.g. a caller that already resolved/created the Dodo customer) never
   * clobbers a previously-persisted id, and omitting it is a no-op exactly
   * like the existing `rzpCustomerId`/`stripeCustomerId` optionals below.
   */
  /**
   * `gatewayOverride` exists because the currency the customer picks IS the
   * payment-method choice: INR means Razorpay (domestic Indian rails), USD
   * means Dodo. The frontend no longer collects a country at all, so deriving
   * the gateway from one would route an Indian customer who chose USD to
   * Razorpay — the exact 500 ("Razorpay plan ID not configured") this replaced.
   * We still persist their real country; only the gateway is overridden, so the
   * stored preference doesn't become a lie.
   */
  async assignGatewayForUser(params: {
    userId: string;
    countryCode: string;
    dodoCustomerId?: string;
    gatewayOverride?: PaymentGateway;
  }): Promise<PaymentGateway> {
    const gateway = params.gatewayOverride ?? pickGateway(params.countryCode);

    await this.repo.upsertPaymentPreferences({
      userId: params.userId,
      countryCode: params.countryCode,
      gateway,
      ...(params.dodoCustomerId ? { dodoCustomerId: params.dodoCustomerId } : {}),
    });

    return gateway;
  }

  /**
   * Get the stored gateway for a user.
   * Returns 'dodo' as default if no preference found — 'stripe' is no
   * longer a live routing target (D1), so defaulting to it here would just
   * be a second place a Dodo-eligible user could silently land on the
   * retired gateway.
   */
  async getGatewayForUser(userId: string): Promise<PaymentGateway> {
    const prefs = await this.repo.findPaymentPreferencesByUserId(userId);
    return prefs?.payment_gateway ?? 'dodo';
  }
}
