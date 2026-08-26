// Auth routes barrel export — registers all auth routes under prefix

import type { FastifyInstance } from 'fastify';
import { authRoutes } from './auth.routes.js';

export async function registerAuthRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(authRoutes, { prefix: '/auth' });
}

export { authRoutes };
