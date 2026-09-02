// Billing routes barrel.
//
// One router now. The Razorpay and Dodo webhook mounts were registered here and
// were removed with the gateway (ADR-0008): they were the only unauthenticated
// endpoints on this API that verified a signature against a secret this
// deployment does not have, which means every request they could ever receive
// was going to be rejected — or, worse, accepted if somebody set the secret.

import type { FastifyInstance } from 'fastify';
import { billingRoutes } from './billing.routes.js';

export async function registerBillingRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(billingRoutes, { prefix: '/billing' });
}

export { billingRoutes };
