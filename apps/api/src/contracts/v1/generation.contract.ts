// Generation API contract v1 — schema-first
// Defines the stream endpoint (requires auth).
// NOTE: refinement lives at POST /projects/:id/prompt, not here — a `refine`
// entry was declared in this contract for months without ever being registered.

import { StreamBodySchema } from '../../services/generation/types/generation.dto.js';

export const GenerationContract = {

  stream: {
    method: 'POST' as const,
    path: '/generate/plan/stream',
    body: StreamBodySchema,
    requiresAuth: true,
    description: 'Run the full multi-agent pipeline with SSE streaming',
  },
} as const;
