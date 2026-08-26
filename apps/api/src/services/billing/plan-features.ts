// What the caller's PLAN allows — the first server-side tier enforcement in the
// product.
//
// Until now `has_admin_panel` and its siblings were read in exactly three places,
// all of them display: the plans catalogue rendered them, and nothing checked them.
// A `pro` account could call a `business` endpoint by URL and "enforcement" was a
// hidden button (IMPLEMENTATION-PLAN R5). This module is deliberately a GENERAL
// primitive — resolve a user's plan flags once, cache them briefly, and let any
// route require one — not an admin-panel-specific hack.
//
// TIERS. The plans table seeds `free`, `pro` and `business`; **`pro_max` is not a
// row today** (migrations/002_create_billing_tables.sql), so the spec's three-tier
// model is currently unrepresentable. `tierFromPlan` therefore does not assume the
// code is a tier name: a recognised code wins, and anything else is inferred from
// the flags. Seeding a real `pro_max` plan later needs no change here.

import type { PlanRecord } from './types/billing.types.js';

/** The plan flags any route may require. Additive — never rename one in place. */
export const PLAN_FEATURE_FLAGS = [
  'has_admin_panel',
  'has_advanced_admin_panel',
  'has_rbac',
  'has_advanced_analytics',
  'supports_mobile',
  'supports_private_projects',
  'supports_payg',
  'has_store_publishing',
] as const;
export type PlanFeatureFlag = (typeof PLAN_FEATURE_FLAGS)[number];

/** Tier names the product speaks, including the one with no row yet. */
export const PLAN_TIERS = ['free', 'pro', 'pro_max', 'business'] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];

export interface PlanFeatures {
  tier: PlanTier;
  planCode: string;
  planName: string;
  features: Record<PlanFeatureFlag, boolean>;
}

const NO_FEATURES: Record<PlanFeatureFlag, boolean> = {
  has_admin_panel: false,
  has_advanced_admin_panel: false,
  has_rbac: false,
  has_advanced_analytics: false,
  supports_mobile: false,
  supports_private_projects: false,
  supports_payg: false,
  has_store_publishing: false,
};

/** A user with no subscription at all is a free user, not an error. */
export const FREE_PLAN_FEATURES: PlanFeatures = {
  tier: 'free',
  planCode: 'free',
  planName: 'Free',
  features: { ...NO_FEATURES },
};

function isPlanTier(value: string): value is PlanTier {
  return (PLAN_TIERS as readonly string[]).includes(value);
}

/**
 * The tier a plan record represents. A recognised plan code IS the tier; an
 * unrecognised one is inferred from its flags so a future plan (or a renamed row)
 * degrades sensibly instead of silently becoming `free`.
 */
export function tierFromPlan(code: string, features: Record<PlanFeatureFlag, boolean>): PlanTier {
  if (isPlanTier(code)) return code;
  if (features.has_rbac) return 'business';
  if (features.has_advanced_admin_panel) return 'pro_max';
  if (features.has_admin_panel) return 'pro';
  return 'free';
}

export function planFeaturesFromRecord(plan: PlanRecord): PlanFeatures {
  const features: Record<PlanFeatureFlag, boolean> = {
    has_admin_panel: plan.has_admin_panel === true,
    has_advanced_admin_panel: plan.has_advanced_admin_panel === true,
    has_rbac: plan.has_rbac === true,
    has_advanced_analytics: plan.has_advanced_analytics === true,
    supports_mobile: plan.supports_mobile === true,
    supports_private_projects: plan.supports_private_projects === true,
    supports_payg: plan.supports_payg === true,
    has_store_publishing: plan.has_store_publishing === true,
  };
  return {
    tier: tierFromPlan(plan.code, features),
    planCode: plan.code,
    planName: plan.name,
    features,
  };
}

/** The narrow slice of BillingRepository this needs (so tests can fake it). */
export interface PlanFeatureSource {
  findExistingSubscriptionByUserId(userId: string): Promise<{ plan_id: string } | null>;
  findPlanById(id: string): Promise<PlanRecord | null>;
  findPlanByCode(code: string): Promise<PlanRecord | null>;
}

/** The slice of ioredis this needs. Absent ⇒ no caching, same answers. */
export interface PlanFeatureCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export interface PlanFeatureLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** Short on purpose: an upgrade must take effect in about a minute, not an hour. */
export const PLAN_FEATURES_TTL_S = 60;
export const planFeaturesCacheKey = (userId: string): string => `plan:features:${userId}`;

export class PlanFeatureService {
  constructor(
    private readonly repo: PlanFeatureSource,
    private readonly log?: PlanFeatureLog,
    private readonly cache?: PlanFeatureCache,
  ) {}

  /**
   * The caller's plan flags. Never throws — a billing lookup failure degrades to
   * the free tier, so a broken cache or a slow query denies a premium feature
   * rather than 500ing an unrelated request.
   */
  async forUser(userId: string): Promise<PlanFeatures> {
    const key = planFeaturesCacheKey(userId);
    if (this.cache) {
      try {
        const cached = await this.cache.get(key);
        if (cached) {
          const parsed = JSON.parse(cached) as PlanFeatures;
          if (parsed && typeof parsed.tier === 'string' && parsed.features) return parsed;
        }
      } catch (err) {
        this.log?.warn({ err, userId }, 'plan_features_cache_read_failed');
      }
    }

    let resolved = FREE_PLAN_FEATURES;
    try {
      const sub = await this.repo.findExistingSubscriptionByUserId(userId);
      const plan = sub ? await this.repo.findPlanById(sub.plan_id) : await this.repo.findPlanByCode('free');
      if (plan) resolved = planFeaturesFromRecord(plan);
    } catch (err) {
      this.log?.warn({ err, userId }, 'plan_features_lookup_failed');
      return FREE_PLAN_FEATURES;
    }

    if (this.cache) {
      try {
        await this.cache.set(key, JSON.stringify(resolved), 'EX', PLAN_FEATURES_TTL_S);
      } catch (err) {
        this.log?.warn({ err, userId }, 'plan_features_cache_write_failed');
      }
    }
    return resolved;
  }

  /** Drop the cached entry — call after any plan change. */
  async invalidate(userId: string): Promise<void> {
    if (!this.cache) return;
    await this.cache.del(planFeaturesCacheKey(userId)).catch(() => undefined);
  }
}
