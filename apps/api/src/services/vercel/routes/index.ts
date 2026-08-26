import type { FastifyInstance } from 'fastify';
import { vercelRoutes } from './vercel.routes.js';

export async function registerVercelRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(vercelRoutes, { prefix: '/vercel' });
}
