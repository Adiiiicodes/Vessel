// Figma API contract v1 — schema-first
// Public OAuth routes (JWT user auth, like github) + container-facing
// /internal/figma/* proxy endpoints (X-Internal-Token auth).
//
// The /internal/figma/design 200 body is the FigmaContext object — the same
// schema as the staged /app/.figma/figma-context.json (see
// services/figma/types/figma.types.ts for the canonical TypeScript type).

import {
  FigmaConnectResponseSchema,
  FigmaCallbackQuerySchema,
  FigmaStatusResponseSchema,
  FigmaErrorResponseSchema,
  InternalFigmaDesignBodySchema,
  InternalFigmaNodeBodySchema,
  InternalFigmaImageBodySchema,
  InternalFigmaImageResponseSchema,
} from '../../services/figma/types/figma.dto.js';
import { ErrorResponseSchema } from '@vessel/shared';

export const FigmaContract = {
  connect: {
    method: 'GET' as const,
    path: '/figma/connect',
    response: {
      200: FigmaConnectResponseSchema,
      401: ErrorResponseSchema,
      503: FigmaErrorResponseSchema, // Figma integration not configured
    },
    requiresAuth: true,
    description: 'Begin the Figma OAuth flow — returns the authorize URL',
  },

  callback: {
    method: 'GET' as const,
    path: '/figma/callback',
    query: FigmaCallbackQuerySchema,
    requiresAuth: false, // trust anchor is the single-use OAuth state token
    description: 'Figma OAuth redirect target — exchanges code, stores encrypted tokens',
  },

  status: {
    method: 'GET' as const,
    path: '/figma/status',
    response: {
      200: FigmaStatusResponseSchema,
      401: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Figma connection status for the authenticated user',
  },

  disconnect: {
    method: 'DELETE' as const,
    path: '/figma/connection',
    response: {
      401: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Remove the Figma connection (204 on success)',
  },

  // ── Internal proxy (container → core; X-Internal-Token) ───────────────────

  internalDesign: {
    method: 'POST' as const,
    path: '/internal/figma/design',
    body: InternalFigmaDesignBodySchema,
    response: {
      // 200 body = full FigmaContext JSON (same schema as figma-context.json)
      400: FigmaErrorResponseSchema, // Invalid Figma URL
      401: FigmaErrorResponseSchema, // bad internal token
      422: FigmaErrorResponseSchema, // Figma not connected
      429: FigmaErrorResponseSchema, // rate limited (optional retryAfter)
    },
    requiresAuth: false, // internal-token guard, not user JWT
    description: 'Full design ingestion: distilled IR + tokens + components + re-hosted assets',
  },

  internalNode: {
    method: 'POST' as const,
    path: '/internal/figma/node',
    body: InternalFigmaNodeBodySchema,
    response: {
      // 200 body = distilled subtree (FigmaIrNode shape)
      400: FigmaErrorResponseSchema,
      401: FigmaErrorResponseSchema,
      422: FigmaErrorResponseSchema,
      429: FigmaErrorResponseSchema,
    },
    requiresAuth: false,
    description: 'Hydrate one fetch-on-demand subtree as a distilled IR node',
  },

  internalImage: {
    method: 'POST' as const,
    path: '/internal/figma/image',
    body: InternalFigmaImageBodySchema,
    response: {
      200: InternalFigmaImageResponseSchema,
      400: FigmaErrorResponseSchema,
      401: FigmaErrorResponseSchema,
      422: FigmaErrorResponseSchema,
      429: FigmaErrorResponseSchema,
    },
    requiresAuth: false,
    description: 'Render a node to PNG and re-host it — returns our URL + dimensions',
  },
} as const;
