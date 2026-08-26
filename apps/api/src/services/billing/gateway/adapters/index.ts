// DODO_PAYMENTS_INTEGRATION_PLAN.md §7.0 — the safety net for the whole
// provider-dispatch refactor. `Record<PaymentGateway, ProviderEventAdapter>`
// fails to compile the moment a new provider is added to the `PaymentGateway`
// union until that provider has an adapter here — turning "silently took the
// wrong branch" into a compile-time exhaustiveness check.
import type { PaymentGateway } from '../../types/billing.types.js';
import type { ProviderEventAdapter } from './types.js';
import { razorpayAdapter } from './razorpay.adapter.js';
import { dodoAdapter } from './dodo.adapter.js';

export type { ProviderEventAdapter } from './types.js';

export const adapters: Record<PaymentGateway, ProviderEventAdapter> = {
  razorpay: razorpayAdapter,
  dodo: dodoAdapter,
};
