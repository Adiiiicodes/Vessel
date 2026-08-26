// Status service DTOs — TypeBox schemas for the public status page
// Shape mirrors status.microdolphin.com: infra rows + grouped integrations

import { Type, type Static } from '@sinclair/typebox';

/** Per-component health state. */
export const ComponentStatusSchema = Type.Union([
  Type.Literal('operational'),
  Type.Literal('degraded'),
  Type.Literal('major_outage'),
]);
export type ComponentStatus = Static<typeof ComponentStatusSchema>;

/** Which section of the status page a component renders under. */
export const StatusGroupSchema = Type.Union([
  Type.Literal('infra'),
  Type.Literal('integrations'),
]);
export type StatusGroup = Static<typeof StatusGroupSchema>;

export const ComponentSchema = Type.Object({
  /** Stable machine key, e.g. 'database'. */
  key: Type.String(),
  /** Human label rendered in the UI, e.g. 'Database'. */
  label: Type.String(),
  group: StatusGroupSchema,
  status: ComponentStatusSchema,
  /** Critical infra down ⇒ whole site down; non-critical down ⇒ degraded only. */
  critical: Type.Boolean(),
  /** Round-trip time of the last check, in milliseconds. */
  latencyMs: Type.Number(),
  /** Optional short note shown beside the row (e.g. 'GitHub App'). */
  detail: Type.Optional(Type.String()),
});
export type Component = Static<typeof ComponentSchema>;

export const StatusSnapshotSchema = Type.Object({
  overall: ComponentStatusSchema,
  /** Process uptime in seconds. */
  uptimeSeconds: Type.Number(),
  version: Type.String(),
  /** ISO timestamp of when the poller last produced this snapshot. */
  checkedAt: Type.String(),
  components: Type.Array(ComponentSchema),
  /** Worst-of rollup per group — convenient for badges/headers. */
  groups: Type.Object({
    infra: ComponentStatusSchema,
    integrations: ComponentStatusSchema,
  }),
});
export type StatusSnapshot = Static<typeof StatusSnapshotSchema>;

export const StatusSummarySchema = Type.Object({
  overall: ComponentStatusSchema,
  checkedAt: Type.String(),
});
export type StatusSummary = Static<typeof StatusSummarySchema>;
