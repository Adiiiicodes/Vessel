// Sandbox routes barrel export

import type { FastifyInstance } from 'fastify';
import { sandboxRoutes } from './sandbox.routes.js';

export async function registerSandboxRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(sandboxRoutes, { prefix: '/sandbox' });
}
