// Figma routes barrel export — registers the public OAuth routes under /figma
// and the container-facing internal proxy at /internal/figma/* (the internal
// routes declare absolute paths, so no prefix there).

import type { FastifyInstance } from 'fastify';
import { figmaRoutes } from './figma.routes.js';
import { figmaInternalRoutes } from './figma-internal.routes.js';

export async function registerFigmaRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(figmaRoutes, { prefix: '/figma' });
  await fastify.register(figmaInternalRoutes);
}

export { figmaRoutes, figmaInternalRoutes };
