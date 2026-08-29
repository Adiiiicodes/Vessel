// Database-viewer routes barrel — `/workspaces/:id/database/*`, with
// `/projects/:id/database/*` kept as a deprecated alias for one milestone (T096).
//
// Same plugin, registered twice. Note that `projectId` INSIDE this service is
// Neon's own API vocabulary — `${NEON_API_BASE}/projects/${projectId}/branches`
// is a third-party URL — and none of it is touched by the move. The prefix here
// is Vessel's; the identifier down there is not ours to rename.

import type { FastifyInstance } from 'fastify';
import { dbViewerRoutes } from './dbviewer.routes.js';
import { deprecatedAlias } from '../../../plugins/deprecated-alias.js';

export async function registerDbViewerRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(dbViewerRoutes, { prefix: '/workspaces' });
  await fastify.register(
    deprecatedAlias(dbViewerRoutes, '/projects', '/workspaces'),
    { prefix: '/projects' },
  );
}

export { dbViewerRoutes };
