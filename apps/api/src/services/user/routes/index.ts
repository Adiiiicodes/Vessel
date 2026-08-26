// User routes barrel export

import type { FastifyInstance } from 'fastify';
import { userRoutes } from './user.routes.js';

export async function registerUserRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(userRoutes, { prefix: '/users' });
}

export { userRoutes };
