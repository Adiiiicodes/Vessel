// Adapter registry.
//
// The seam that makes adding a provider a non-event: implement PaymentProvider,
// register it here, and no existing call site changes. Callers ask for a provider
// by id and get the interface — they never import a concrete adapter.

import type { PaymentProvider, ProviderId } from './types.js';
import { UnsupportedProviderError } from './errors.js';
import { StripeProvider, type StripeProviderOptions } from './stripe.provider.js';
import { RazorpayProvider, type RazorpayProviderOptions } from './razorpay.provider.js';

export interface PaymentProviderConfig {
  stripe: StripeProviderOptions;
  razorpay: RazorpayProviderOptions;
}

/**
 * Build the adapter set once per process.
 *
 * Adapters are stateless with respect to tenants — the connected account rides
 * on each call via ConnectContext — so one instance per provider serves every
 * project, and there is no per-request client construction on the hot path.
 */
export class PaymentProviderRegistry {
  private readonly providers: Map<ProviderId, PaymentProvider>;

  constructor(config: PaymentProviderConfig) {
    this.providers = new Map<ProviderId, PaymentProvider>([
      ['stripe', new StripeProvider(config.stripe)],
      ['razorpay', new RazorpayProvider(config.razorpay)],
    ]);
  }

  get(id: ProviderId): PaymentProvider {
    const provider = this.providers.get(id);
    if (provider === undefined) throw new UnsupportedProviderError(id);
    return provider;
  }

  has(id: ProviderId): boolean {
    return this.providers.has(id);
  }

  list(): readonly ProviderId[] {
    return [...this.providers.keys()];
  }
}

/**
 * Which provider serves a merchant in `countryCode`.
 *
 * One rule, one place. India goes to Razorpay because the Partner model settles
 * directly to the sub-merchant and keeps us out of RBI Payment Aggregator scope;
 * everywhere else goes to Stripe Connect.
 */
export function providerForCountry(countryCode: string): ProviderId {
  return countryCode.toUpperCase() === 'IN' ? 'razorpay' : 'stripe';
}
