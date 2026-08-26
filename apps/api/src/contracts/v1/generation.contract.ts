// Generation API contract v1 — schema-first
// Defines plan, stream, and refine endpoints (all require auth)

import {
  PlanBodySchema,
  StreamBodySchema,
  ResumeBodySchema,
  RefineBodySchema,
  ProjectResponseSchema,
} from '../../services/generation/types/generation.dto.js';
import { ErrorResponseSchema } from '@vessel/shared';

export const GenerationContract = {
  plan: {
    method: 'POST' as const,
    path: '/generate/plan',
    body: PlanBodySchema,
    response: {
      200: ProjectResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema,
      500: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Run the full multi-agent pipeline synchronously',
  },

  stream: {
    method: 'POST' as const,
    path: '/generate/plan/stream',
    body: StreamBodySchema,
    requiresAuth: true,
    description: 'Run the full multi-agent pipeline with SSE streaming',
  },

  resume: {
    method: 'POST' as const,
    path: '/generate/plan/resume',
    body: ResumeBodySchema,
    requiresAuth: true,
    description: 'Resume a paused pipeline from its HITL checkpoint via SSE streaming',
  },

  refine: {
    method: 'POST' as const,
    path: '/generate/refine',
    body: RefineBodySchema,
    response: {
      200: ProjectResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema,
      500: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Refine an existing project based on feedback',
  },
} as const;
