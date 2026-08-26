// Project routes barrel — registers /projects routes with prefix.

import type { FastifyInstance } from 'fastify';
import { projectRoutes } from './project.routes.js';

export async function registerProjectRoutes(fastify: FastifyInstance): Promise<void> {
    await fastify.register(projectRoutes, { prefix: '/projects' });
}

export { projectRoutes };
