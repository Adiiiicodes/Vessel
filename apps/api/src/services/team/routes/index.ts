// Team routes barrel. See team.routes.ts for the surface and team.service.ts
// for the role model behind it.

import type { FastifyInstance } from 'fastify';
import { teamRoutes } from './team.routes.js';

export async function registerTeamRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(teamRoutes, { prefix: '/teams' });
}
