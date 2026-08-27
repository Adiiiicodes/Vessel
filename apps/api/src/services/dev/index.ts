// Dev-only routes barrel. See dev.routes.ts for why these exist and why app.ts
// must keep them out of production.

import type { FastifyInstance } from 'fastify';
import { devRoutes } from './dev.routes.js';

export async function registerDevRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(devRoutes, { prefix: '/dev' });
}
