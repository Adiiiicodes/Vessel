// Plan-tier resolution — the first real server-side entitlement check.

import { describe, it, expect, vi } from 'vitest';

import {
  FREE_PLAN_FEATURES,
  PLAN_FEATURES_TTL_S,
  PlanFeatureService,
  planFeaturesCacheKey,
  planFeaturesFromRecord,
  tierFromPlan,
  type PlanFeatureCache,
  type PlanFeatureSource,
} from './plan-features.js';
import type { PlanRecord } from './types/billing.types.js';

function planRecord(overrides: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: 'plan-1',
    code: 'pro',
    name: 'Pro',
    monthly_price_usd: 2500,
    annual_monthly_price_usd: 2000,
    monthly_credits: 100,
    topup_rate_tier: 'mid',
    payg_multiplier: 1.5,
    payg_dollar_rate_cents: 38,
    supports_mobile: true,
    supports_private_projects: true,
    supports_payg: true,
    max_domains: 3,
    max_team_members: 3,
    has_admin_panel: true,
    has_advanced_admin_panel: false,
    has_rbac: false,
    has_advanced_analytics: false,
    is_active: true,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    monthly_price_inr: 0,
    annual_price_inr: 0,
    ...overrides,
  } as PlanRecord;
}

function source(overrides: Partial<PlanFeatureSource> = {}): PlanFeatureSource {
  return {
    findExistingSubscriptionByUserId: () => Promise.resolve({ plan_id: 'plan-1' }),
    findPlanById: () => Promise.resolve(planRecord()),
    findPlanByCode: () => Promise.resolve(planRecord({ code: 'free', has_admin_panel: false })),
    ...overrides,
  };
}

describe('tierFromPlan', () => {
  it('uses a recognised plan code as the tier', () => {
    expect(tierFromPlan('free', FREE_PLAN_FEATURES.features)).toBe('free');
    expect(tierFromPlan('pro', FREE_PLAN_FEATURES.features)).toBe('pro');
    expect(tierFromPlan('business', FREE_PLAN_FEATURES.features)).toBe('business');
    // pro_max has NO plan row today; the name still resolves if one is seeded.
    expect(tierFromPlan('pro_max', FREE_PLAN_FEATURES.features)).toBe('pro_max');
  });

  it('infers the tier from the flags for an unrecognised code', () => {
    const flags = { ...FREE_PLAN_FEATURES.features };
    expect(tierFromPlan('startup', flags)).toBe('free');
    expect(tierFromPlan('startup', { ...flags, has_admin_panel: true })).toBe('pro');
    expect(
      tierFromPlan('startup', { ...flags, has_admin_panel: true, has_advanced_admin_panel: true }),
    ).toBe('pro_max');
    expect(tierFromPlan('startup', { ...flags, has_rbac: true })).toBe('business');
  });
});

describe('planFeaturesFromRecord', () => {
  it('maps the seeded pro and business rows the way the product describes them', () => {
    const pro = planFeaturesFromRecord(planRecord());
    expect(pro.tier).toBe('pro');
    expect(pro.features.has_admin_panel).toBe(true);
    expect(pro.features.has_advanced_admin_panel).toBe(false);

    const business = planFeaturesFromRecord(
      planRecord({
        code: 'business',
        name: 'Business',
        has_advanced_admin_panel: true,
        has_rbac: true,
        has_advanced_analytics: true,
      }),
    );
    expect(business.tier).toBe('business');
    expect(business.features.has_rbac).toBe(true);
  });

  it('maps the seeded free row to no features at all', () => {
    const free = planFeaturesFromRecord(
      planRecord({ code: 'free', name: 'Free', has_admin_panel: false, supports_mobile: false, supports_private_projects: false, supports_payg: false }),
    );
    expect(free.tier).toBe('free');
    expect(Object.values(free.features).every((v) => v === false)).toBe(true);
  });
});

describe('PlanFeatureService', () => {
  it('resolves the subscribed plan', async () => {
    const svc = new PlanFeatureService(source());
    const result = await svc.forUser('u1');
    expect(result.tier).toBe('pro');
    expect(result.features.has_admin_panel).toBe(true);
  });

  it('falls back to the free plan row when the user has no subscription', async () => {
    const svc = new PlanFeatureService(
      source({ findExistingSubscriptionByUserId: () => Promise.resolve(null) }),
    );
    const result = await svc.forUser('u1');
    expect(result.tier).toBe('free');
    expect(result.features.has_admin_panel).toBe(false);
  });

  it('degrades to free — never throws — when billing is unreachable', async () => {
    const warn = vi.fn();
    const svc = new PlanFeatureService(
      source({ findExistingSubscriptionByUserId: () => Promise.reject(new Error('down')) }),
      { warn },
    );
    await expect(svc.forUser('u1')).resolves.toEqual(FREE_PLAN_FEATURES);
    expect(warn).toHaveBeenCalled();
  });

  it('caches the answer briefly and serves it without touching the database', async () => {
    const store = new Map<string, string>();
    const cache: PlanFeatureCache = {
      get: (key) => Promise.resolve(store.get(key) ?? null),
      set: (key, value) => {
        store.set(key, value);
        return Promise.resolve('OK');
      },
      del: (key) => {
        store.delete(key);
        return Promise.resolve(1);
      },
    };
    const findPlanById = vi.fn(() => Promise.resolve(planRecord()));
    const svc = new PlanFeatureService(source({ findPlanById }), undefined, cache);

    await svc.forUser('u1');
    await svc.forUser('u1');
    expect(findPlanById).toHaveBeenCalledTimes(1);
    expect(store.has(planFeaturesCacheKey('u1'))).toBe(true);

    await svc.invalidate('u1');
    await svc.forUser('u1');
    expect(findPlanById).toHaveBeenCalledTimes(2);
    expect(PLAN_FEATURES_TTL_S).toBeLessThanOrEqual(300);
  });

  it('ignores an unreadable cache entry rather than failing the request', async () => {
    const cache: PlanFeatureCache = {
      get: () => Promise.resolve('{not json'),
      set: () => Promise.resolve('OK'),
      del: () => Promise.resolve(1),
    };
    const svc = new PlanFeatureService(source(), { warn: vi.fn() }, cache);
    await expect(svc.forUser('u1')).resolves.toMatchObject({ tier: 'pro' });
  });
});
