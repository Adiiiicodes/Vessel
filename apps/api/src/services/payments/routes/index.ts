// App-payments route barrel.
//
// Self-guarding: with PAYMENTS_ENABLED off this registers NOTHING, so every
// /payments path 404s rather than existing in a half-configured state. Same
// posture as registerAdminPanelRoutes.

import type { FastifyInstance } from 'fastify';
import { paymentsRoutes } from './payments.routes.js';

export async function registerPaymentsRoutes(fastify: FastifyInstance): Promise<void> {
  if (!fastify.config.payments.enabled) {
    fastify.log.info('app_payments_routes_disabled');
    return;
  }
  await fastify.register(paymentsRoutes, { prefix: '/payments' });
}

export { paymentsRoutes };
