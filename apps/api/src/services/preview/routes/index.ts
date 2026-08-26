// Preview routes barrel export.
//
// Registered WITHOUT a prefix: the internal callback lives at /internal/dax/preview
// and the discovery routes at /preview/:projectId/* (no extra nesting).

import type { FastifyInstance } from 'fastify';
import { previewRoutes } from './preview.routes.js';

export async function registerPreviewRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(previewRoutes);
}
