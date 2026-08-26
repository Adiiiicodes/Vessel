// Billing routes barrel — registers billing, razorpay webhook, dodo webhook

import type { FastifyInstance } from 'fastify';
import { billingRoutes } from './billing.routes.js';
import { razorpayWebhookRoutes } from './webhooks/razorpay.webhook.routes.js';
import { dodoWebhookRoutes } from './webhooks/dodo.webhook.routes.js';
import { maintenanceRoutes } from '../../maintenance/routes/maintenance.routes.js';

export async function registerBillingRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(billingRoutes, { prefix: '/billing' });
  await fastify.register(razorpayWebhookRoutes, { prefix: '/webhooks/razorpay' });
  await fastify.register(dodoWebhookRoutes, { prefix: '/webhooks/dodo' });
  // PM6 — app maintenance (DODO_PAYMENTS_INTEGRATION_PLAN.md §13.1). Owned by
  // src/services/maintenance/**, registered here per the task's scope split.
  await fastify.register(maintenanceRoutes, { prefix: '/maintenance' });
}

export { billingRoutes };
