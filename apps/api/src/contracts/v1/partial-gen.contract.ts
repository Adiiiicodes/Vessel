// Partial App Generation API contract v1 — schema-first
// The /generate/partial/* flow: create session → analyze (SSE) → understanding →
// interview → confirm → generate (SSE) → deliver. All routes require auth.

import {
  CreateSessionBodySchema,
  AnalyzeStreamBodySchema,
  UnderstandingBodySchema,
  AnswersBodySchema,
  ConfirmBodySchema,
  ConvertConfirmBodySchema,
  GenerateStreamBodySchema,
  DeliverBodySchema,
  CreateSessionResponseSchema,
  SessionResponseSchema,
  InterviewStepResponseSchema,
  ConfirmResponseSchema,
  ConvertConfirmResponseSchema,
  DeliverResponseSchema,
} from '../../services/generation/types/partial-gen.dto.js';
import { ErrorResponseSchema } from '@vessel/shared';

export const PartialGenContract = {
  createSession: {
    method: 'POST' as const,
    path: '/generate/partial/session',
    body: CreateSessionBodySchema,
    response: {
      201: CreateSessionResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema,
      500: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Create a partial-generation session + linked project for a GitHub repo',
  },

  getSession: {
    method: 'GET' as const,
    path: '/generate/partial/session/:id',
    response: {
      200: SessionResponseSchema,
      401: ErrorResponseSchema,
      404: ErrorResponseSchema,
      500: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Rehydrate a partial-generation session (resume the wizard)',
  },

  analyzeStream: {
    method: 'POST' as const,
    path: '/generate/partial/analyze/stream',
    body: AnalyzeStreamBodySchema,
    requiresAuth: true,
    description: 'Clone + statically analyze the repo, streaming phases over SSE',
  },

  understanding: {
    method: 'POST' as const,
    path: '/generate/partial/session/:id/understanding',
    body: UnderstandingBodySchema,
    response: {
      200: InterviewStepResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema,
      404: ErrorResponseSchema,
      500: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Confirm/edit the understanding + gap, returning the first question set',
  },

  answers: {
    method: 'POST' as const,
    path: '/generate/partial/session/:id/answers',
    body: AnswersBodySchema,
    response: {
      200: InterviewStepResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema,
      404: ErrorResponseSchema,
      500: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Submit a round of answers; returns the next questions or the spec summary',
  },

  confirm: {
    method: 'POST' as const,
    path: '/generate/partial/session/:id/confirm',
    body: ConfirmBodySchema,
    response: {
      200: ConfirmResponseSchema,
      401: ErrorResponseSchema,
      402: ErrorResponseSchema,
      404: ErrorResponseSchema,
      500: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Freeze the confirmed spec + preflight balance (402 on insufficient credits)',
  },

  convertConfirm: {
    method: 'POST' as const,
    path: '/generate/partial/session/:id/convert-confirm',
    body: ConvertConfirmBodySchema,
    response: {
      200: ConvertConfirmResponseSchema,
      401: ErrorResponseSchema,
      402: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
      500: ErrorResponseSchema,
    },
    requiresAuth: true,
    description:
      'Convert mode: run the billing preflight and advance analyzed -> scope_confirmed (402 on insufficient credits)',
  },

  generateStream: {
    method: 'POST' as const,
    path: '/generate/partial/generate/stream',
    body: GenerateStreamBodySchema,
    requiresAuth: true,
    description: 'Run the partial/convert generation, streaming the agent feed over SSE',
  },

  cancel: {
    method: 'POST' as const,
    path: '/generate/partial/session/:id/cancel',
    requiresAuth: true,
    description: 'Cancel an active session: abort the stream, mark cancelled, release the container',
  },

  analyzeEvents: {
    method: 'GET' as const,
    path: '/generate/partial/analyze/events/:sessionId',
    requiresAuth: true,
    description: 'Replay buffered analyze SSE frames after Last-Event-ID (reconnect)',
  },

  generateEvents: {
    method: 'GET' as const,
    path: '/generate/partial/generate/events/:sessionId',
    requiresAuth: true,
    description: 'Replay buffered generate SSE frames after Last-Event-ID (reconnect)',
  },

  deliver: {
    method: 'POST' as const,
    path: '/generate/partial/deliver',
    body: DeliverBodySchema,
    response: {
      200: DeliverResponseSchema,
      401: ErrorResponseSchema,
      404: ErrorResponseSchema,
      500: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Collect the change-set, push a branch, and open a PR on the source repo',
  },
} as const;
