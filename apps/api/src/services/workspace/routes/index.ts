// Workspace routes barrel.

import type { FastifyInstance } from 'fastify';
import { workspaceRoutes } from './workspace.routes.js';

export async function registerWorkspaceRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(workspaceRoutes, { prefix: '/workspaces' });
}
