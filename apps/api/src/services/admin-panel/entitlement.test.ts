// `db.manage` wiring — the one new branch entitlement.ts grew for full database
// management. Pure; no database (the live "does this project have one" check
// lives in AdminPanelService.authorize(), see that module and this file's header).

import { describe, it, expect } from 'vitest';
import { CAP, capabilitiesForPlan, capabilitiesForTier } from './entitlement.js';
import type { PlanFeatures, PlanTier } from '../billing/plan-features.js';

function planFor(tier: PlanTier, overrides: Partial<PlanFeatures['features']> = {}): PlanFeatures {
  return {
    tier,
    planCode: tier,
    planName: tier,
    features: {
      has_admin_panel: tier !== 'free',
      has_advanced_admin_panel: tier === 'pro_max' || tier === 'business',
      has_rbac: tier === 'business',
      has_advanced_analytics: false,
      supports_mobile: false,
      supports_private_projects: false,
      supports_payg: false,
      has_store_publishing: false,
      ...overrides,
    },
  };
}

describe('capabilitiesForPlan — db.manage', () => {
  it('grants db.manage to a paid tier WITH its own database', () => {
    expect(capabilitiesForPlan(planFor('pro'), true)).toContain(CAP.DB_MANAGE);
    expect(capabilitiesForPlan(planFor('business'), true)).toContain(CAP.DB_MANAGE);
  });

  it('withholds db.manage from a paid tier with NO database', () => {
    expect(capabilitiesForPlan(planFor('pro'), false)).not.toContain(CAP.DB_MANAGE);
    expect(capabilitiesForPlan(planFor('business'), false)).not.toContain(CAP.DB_MANAGE);
  });

  it('never grants db.manage to the free tier, even if hasDatabase is somehow true', () => {
    // authorize() never reaches this for free (403s first) — asserted here anyway
    // so the function stays correct if that call order ever changes.
    expect(capabilitiesForPlan(planFor('free'), true)).not.toContain(CAP.DB_MANAGE);
    expect(capabilitiesForPlan(planFor('free'), true)).toEqual([]);
  });

  it('does not disturb the existing content/publish/versions/rollback set', () => {
    const caps = capabilitiesForPlan(planFor('pro'), true);
    expect(caps).toEqual(
      expect.arrayContaining([CAP.CONTENT_EDIT, CAP.PUBLISH, CAP.VERSIONS_READ, CAP.ROLLBACK]),
    );
    expect(caps).not.toContain(CAP.CONTENT_RICHTEXT);
  });

  it('coexists with richtext (pro_max) and notes (business)', () => {
    const proMax = capabilitiesForPlan(planFor('pro_max'), true);
    expect(proMax).toEqual(expect.arrayContaining([CAP.CONTENT_RICHTEXT, CAP.DB_MANAGE]));

    const business = capabilitiesForPlan(planFor('business'), true);
    expect(business).toEqual(
      expect.arrayContaining([CAP.CONTENT_RICHTEXT, CAP.VERSIONS_NOTES, CAP.DB_MANAGE]),
    );
  });

  it('capabilitiesForTier alone never includes db.manage — it is purely the live-DB overlay', () => {
    expect(capabilitiesForTier('pro')).not.toContain(CAP.DB_MANAGE);
    expect(capabilitiesForTier('business')).not.toContain(CAP.DB_MANAGE);
  });
});
