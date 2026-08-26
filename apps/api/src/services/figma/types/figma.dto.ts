// Figma route DTOs — TypeBox schemas for the public OAuth routes and the
// container-facing /internal/figma/* proxy endpoints.

import { Type, type Static } from '@sinclair/typebox';

// ─── Public routes ───────────────────────────────────────────────────────────

export const FigmaConnectResponseSchema = Type.Object({
  url: Type.String(),
});
export type FigmaConnectResponse = Static<typeof FigmaConnectResponseSchema>;

export const FigmaCallbackQuerySchema = Type.Object({
  code: Type.String(),
  state: Type.String(),
});
export type FigmaCallbackQuery = Static<typeof FigmaCallbackQuerySchema>;

export const FigmaStatusResponseSchema = Type.Object({
  connected: Type.Boolean(),
  figmaHandle: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
export type FigmaStatusResponse = Static<typeof FigmaStatusResponseSchema>;

export const FigmaErrorResponseSchema = Type.Object({
  error: Type.String(),
  retryAfter: Type.Optional(Type.Number()),
});
export type FigmaErrorResponse = Static<typeof FigmaErrorResponseSchema>;

// ─── Internal proxy routes (X-Internal-Token auth) ──────────────────────────
//
// SECURITY: the server resolves userId from the PROJECT row (project
// ownership) — these bodies deliberately carry NO userId field the container
// could spoof. A container-supplied userId is never trusted.

export const InternalFigmaDesignBodySchema = Type.Object({
  projectId: Type.String({ minLength: 1 }),
  generationId: Type.String({ minLength: 1 }),
  /** Full Figma frame URL — alternative to fileKey+nodeId. */
  fileUrl: Type.Optional(Type.String()),
  fileKey: Type.Optional(Type.String()),
  /** Colon form, e.g. "1:23". */
  nodeId: Type.Optional(Type.String()),
});
export type InternalFigmaDesignBody = Static<typeof InternalFigmaDesignBodySchema>;

export const InternalFigmaNodeBodySchema = Type.Object({
  projectId: Type.String({ minLength: 1 }),
  generationId: Type.String({ minLength: 1 }),
  fileKey: Type.String({ minLength: 1 }),
  nodeId: Type.String({ minLength: 1 }),
  include: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal('layout'),
        Type.Literal('styles'),
        Type.Literal('text'),
        Type.Literal('children'),
        Type.Literal('effects'),
      ]),
    ),
  ),
});
export type InternalFigmaNodeBody = Static<typeof InternalFigmaNodeBodySchema>;

export const InternalFigmaImageBodySchema = Type.Object({
  projectId: Type.String({ minLength: 1 }),
  generationId: Type.String({ minLength: 1 }),
  fileKey: Type.String({ minLength: 1 }),
  nodeId: Type.String({ minLength: 1 }),
  scale: Type.Optional(Type.Number({ minimum: 0.01, maximum: 4 })),
  format: Type.Optional(Type.Literal('png')),
});
export type InternalFigmaImageBody = Static<typeof InternalFigmaImageBodySchema>;

export const InternalFigmaImageResponseSchema = Type.Object({
  url: Type.String(),
  width: Type.Number(),
  height: Type.Number(),
});
export type InternalFigmaImageResponse = Static<typeof InternalFigmaImageResponseSchema>;
