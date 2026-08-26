// Database-viewer routes barrel — registers /projects/:id/database/* routes
// under the same /projects prefix as project.routes.ts. Wire in app.ts with:
//   await app.register(registerDbViewerRoutes);

import type { FastifyInstance } from 'fastify';
import { dbViewerRoutes } from './dbviewer.routes.js';

export async function registerDbViewerRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(dbViewerRoutes, { prefix: '/projects' });
}

export { dbViewerRoutes };
