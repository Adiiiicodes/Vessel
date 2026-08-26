// Maintenance route DTOs — TypeBox schemas for request/response validation.
// Mirrors the convention in services/billing/types/billing.dto.ts.
//
// CAREFUL (billing.dto.ts's own callout, repeated here): a response-schema
// mismatch makes Fastify 500 the response AFTER the handler already
// succeeded. Every field the service can omit is Type.Optional / nullable
// below rather than required.

import { Type, type Static } from '@sinclair/typebox';

// ─── Enable ───────────────────────────────────────────────────────────────────

export const EnableMaintenanceBodySchema = Type.Object({
  project_id: Type.String({ format: 'uuid' }),
});
export type EnableMaintenanceBody = Static<typeof EnableMaintenanceBodySchema>;

export const EnableMaintenanceResponseSchema = Type.Object({
  project_id: Type.String({ format: 'uuid' }),
  status: Type.Union([Type.Literal('pending'), Type.Literal('active'), Type.Literal('cancelled')]),
  monthly_price_cents: Type.Integer(),
  quantity: Type.Integer(),
  /** Present when Dodo needs a new payment method before the subscription can activate. */
  payment_link: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
export type EnableMaintenanceResponse = Static<typeof EnableMaintenanceResponseSchema>;

// ─── Disable ──────────────────────────────────────────────────────────────────

export const DisableMaintenanceParamsSchema = Type.Object({
  projectId: Type.String({ format: 'uuid' }),
});
export type DisableMaintenanceParams = Static<typeof DisableMaintenanceParamsSchema>;

export const DisableMaintenanceResponseSchema = Type.Object({
  project_id: Type.String({ format: 'uuid' }),
  status: Type.Literal('cancelled'),
  quantity: Type.Integer(),
  expires_at: Type.Union([Type.String(), Type.Null()]),
});
export type DisableMaintenanceResponse = Static<typeof DisableMaintenanceResponseSchema>;

// ─── List ─────────────────────────────────────────────────────────────────────

export const MaintainedAppDtoSchema = Type.Object({
  project_id: Type.String({ format: 'uuid' }),
  project_title: Type.Union([Type.String(), Type.Null()]),
  status: Type.Union([Type.Literal('pending'), Type.Literal('active'), Type.Literal('cancelled')]),
  monthly_price_cents: Type.Integer(),
  activated_at: Type.String(),
  cancelled_at: Type.Union([Type.String(), Type.Null()]),
  expires_at: Type.Union([Type.String(), Type.Null()]),
});
export type MaintainedAppDto = Static<typeof MaintainedAppDtoSchema>;

export const MaintenanceListResponseSchema = Type.Object({
  apps: Type.Array(MaintainedAppDtoSchema),
  active_count: Type.Integer(),
  total_monthly_cents: Type.Integer(),
});
export type MaintenanceListResponse = Static<typeof MaintenanceListResponseSchema>;

// ─── Errors (shape only, matches error-handler.ts's ErrorResponse) ────────────

export const MaintenanceErrorSchema = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
  }),
});
