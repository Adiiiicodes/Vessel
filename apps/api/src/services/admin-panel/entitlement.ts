// What each tier may do in the panel — the SERVER side of the capability table.
//
// `admin-runtime/src/lib/tiers.ts` holds the same table, but only as a mirror used
// to render a control as "locked with an upgrade hint": whatever
// `GET /admin/entitlement` returns wins on the client, and every write is checked
// here anyway (spec §2.6 — permissions server-side, not hidden buttons).
//
// Slice 1 (README "Tiers"):
//   content.edit · publish · versions.read · rollback   every tier with a panel
//   content.richtext                                    pro_max and above
//   versions.notes (publish notes)                      business only
//   db.manage                                           every tier with a panel,
//                                                        AND ONLY for a project
//                                                        that has its own database
//
// `db.manage` is NOT in `BASE`: whether a project has a database is a per-project,
// live fact (the same signal `NeonDsnResolver.resolve() !== null` / dbviewer's
// `hasDatabase()` already answer), not something the tier alone can say — a
// static `web` app on a business plan still gets no `db.manage`. Keeping that
// check OUT of this file (pure, no I/O) and passing it in as `hasDatabase` is
// what keeps `capabilitiesForPlan` unit-testable with no database at all; the one
// live check happens once, in `AdminPanelService.authorize()`.
//
// `pro_max` has no plan row yet, so nothing reaches that column today — see
// plan-features.ts for how the tier is derived when it does.

import type { PlanFeatures, PlanTier } from '../billing/plan-features.js';

export const CAP = {
  CONTENT_EDIT: 'content.edit',
  CONTENT_RICHTEXT: 'content.richtext',
  PUBLISH: 'publish',
  VERSIONS_READ: 'versions.read',
  VERSIONS_NOTES: 'versions.notes',
  ROLLBACK: 'rollback',
  DB_MANAGE: 'db.manage',
} as const;

export type Capability = (typeof CAP)[keyof typeof CAP];

const BASE: Capability[] = [CAP.CONTENT_EDIT, CAP.PUBLISH, CAP.VERSIONS_READ, CAP.ROLLBACK];

const CAPABILITIES_BY_TIER: Record<PlanTier, readonly Capability[]> = {
  // free never gets here — the entitlement gate 403s first. Explicit so the table
  // is total rather than defaulted.
  free: [],
  pro: BASE,
  pro_max: [...BASE, CAP.CONTENT_RICHTEXT],
  business: [...BASE, CAP.CONTENT_RICHTEXT, CAP.VERSIONS_NOTES],
};

export function capabilitiesForTier(tier: PlanTier): string[] {
  return [...(CAPABILITIES_BY_TIER[tier] ?? [])];
}

/**
 * Capabilities for a resolved plan. The flags win over the tier NAME where they
 * disagree, so a plan row whose `has_advanced_admin_panel` was flipped on takes
 * effect without waiting for a `pro_max` row to exist.
 *
 * `hasDatabase` is the live, per-project fact the caller already resolved (see
 * this module's header) — `db.manage` is added only when it's true AND the tier
 * is entitled to a panel at all (`granted.size > 0`; free is `[]` and stays `[]`).
 */
export function capabilitiesForPlan(plan: PlanFeatures, hasDatabase: boolean): string[] {
  const granted = new Set(capabilitiesForTier(plan.tier));
  if (plan.features.has_advanced_admin_panel) granted.add(CAP.CONTENT_RICHTEXT);
  if (plan.features.has_rbac) granted.add(CAP.VERSIONS_NOTES);
  if (hasDatabase && granted.size > 0) granted.add(CAP.DB_MANAGE);
  return [...granted];
}

/** The capability a manifest field needs — its explicit hint, else its type. */
export function requiredCapabilityForField(field: { type: string; capability?: string }): string {
  if (field.capability) return field.capability;
  if (field.type === 'richtext') return CAP.CONTENT_RICHTEXT;
  return CAP.CONTENT_EDIT;
}
