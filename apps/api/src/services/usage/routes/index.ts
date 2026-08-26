// Usage routes barrel — per-call LLM token+cost dashboard.

import type { FastifyInstance } from 'fastify';
import { usageRoutes } from './usage.routes.js';

export async function registerUsageRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(usageRoutes, { prefix: '/usage' });
}

export { usageRoutes };
