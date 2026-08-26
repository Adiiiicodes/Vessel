// GitHub routes barrel export — registers all GitHub routes under prefix

import type { FastifyInstance } from 'fastify';
import { githubRoutes } from './github.routes.js';

export async function registerGitHubRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(githubRoutes, { prefix: '/github' });
}

export { githubRoutes };
