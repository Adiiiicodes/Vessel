// Figma routes barrel export — registers the public OAuth routes under /figma,
// the container-facing internal proxy at /internal/figma/*, and the
// workspace-scoped import at /workspaces/:id/import/figma (T107). The latter
// two declare absolute paths, so neither takes a prefix.

import type { FastifyInstance } from 'fastify';
import { figmaRoutes } from './figma.routes.js';
import { figmaInternalRoutes } from './figma-internal.routes.js';
import { figmaImportRoutes } from './figma-import.routes.js';

export async function registerFigmaRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(figmaRoutes, { prefix: '/figma' });
  await fastify.register(figmaInternalRoutes);
  // NO PREFIX: these are `/workspaces/*` URLs. The resource is the workspace and
  // the verb is the integration's, which is why the handler lives in this module
  // and the path lives in the workspace's namespace. The deny-by-default route
  // guard matches the full registered pattern either way, so they are
  // Bearer-gated by existing.
  await fastify.register(figmaImportRoutes);
}

export { figmaRoutes, figmaInternalRoutes, figmaImportRoutes };
