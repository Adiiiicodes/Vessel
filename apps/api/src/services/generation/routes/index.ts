// Generation routes barrel export

import type { FastifyInstance } from 'fastify';
import { generationRoutes } from './generation.routes.js';
import { partialGenRoutes } from './partial-gen.routes.js';
import { questionsRoutes } from './questions.routes.js';

export async function registerGenerationRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(generationRoutes, { prefix: '/generate' });
  // Astra clarifying questions — POST /generate/questions/:questionSetId/answers.
  // Separate plugin (CONTRACT.md is the FE/BE contract) rather than folding
  // into generation.routes.ts, which the SSE-emitting flows already use.
  await fastify.register(questionsRoutes, { prefix: '/generate' });
  // Partial App Generation flow (/generate/partial/*). Separate plugin to keep
  // the 1700-line generation.routes.ts cohesive.
  await fastify.register(partialGenRoutes, { prefix: '/generate/partial' });
  // The Anton -> CoreService internal callback routes (POST
  // /internal/generation/:id/event|complete) were removed in the Astra
  // migration (P4) — they were already dormant (no caller; see the removed
  // anton-callbacks.routes.ts header note) since generation completion is
  // driven entirely by how the engine's SSE stream ends.
}

export { generationRoutes };
