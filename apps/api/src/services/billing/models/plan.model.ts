// Plan domain model — billing plan entity with feature flags
import type { PlanRecord, PlanCode } from '../types/billing.types.js';
import type { PlanDto } from '../types/billing.dto.js';

export class Plan {
  private constructor(
    public readonly id: string,
    public readonly code: PlanCode,
    public readonly name: string,
    public readonly monthlyPriceUsd: number,
    public readonly annualMonthlyPriceUsd: number,
    public readonly monthlyCredits: number,
    public readonly topupRateTier: string,
    public readonly paygMultiplier: number,
    public readonly paygDollarRateCents: number,
    public readonly supportsMobile: boolean,
    public readonly supportsPrivateProjects: boolean,
    public readonly supportsPayg: boolean,
    public readonly maxDomains: number,
    public readonly maxTeamMembers: number,
    public readonly hasAdminPanel: boolean,
    public readonly hasAdvancedAdminPanel: boolean,
    public readonly hasRbac: boolean,
    public readonly hasAdvancedAnalytics: boolean,
    public readonly isActive: boolean,
    public readonly createdAt: Date,
    public readonly monthlyPriceInr: number,
    public readonly annualPriceInr: number,
  ) {
    Object.freeze(this);
  }

  static fromRecord(r: PlanRecord): Plan {
    return new Plan(
      r.id,
      r.code,
      r.name,
      r.monthly_price_usd,
      r.annual_monthly_price_usd,
      r.monthly_credits,
      r.topup_rate_tier,
      Number(r.payg_multiplier),
      r.payg_dollar_rate_cents,
      r.supports_mobile,
      r.supports_private_projects,
      r.supports_payg,
      r.max_domains,
      r.max_team_members,
      r.has_admin_panel,
      r.has_advanced_admin_panel,
      r.has_rbac,
      r.has_advanced_analytics,
      r.is_active,
      r.created_at,
      r.monthly_price_inr,
      r.annual_price_inr,
    );
  }

  toDto(): PlanDto {
    return {
      id: this.id,
      plan_code: this.code,
      name: this.name,
      monthly_price_usd: this.monthlyPriceUsd,
      annual_monthly_price_usd: this.annualMonthlyPriceUsd,
      monthly_credits: this.monthlyCredits,
      supports_mobile: this.supportsMobile,
      supports_private_projects: this.supportsPrivateProjects,
      supports_payg: this.supportsPayg,
      payg_multiplier: this.paygMultiplier,
      max_domains: this.maxDomains,
      max_team_members: this.maxTeamMembers,
      has_admin_panel: this.hasAdminPanel,
      has_rbac: this.hasRbac,
      has_advanced_analytics: this.hasAdvancedAnalytics,
      topup_rate_cents_per_credit: this.topupRateCentsPerCredit(),
      monthly_price_inr: this.monthlyPriceInr,
      annual_price_inr: this.annualPriceInr,
    };
  }

  /** Topup rate in cents per credit based on plan tier */
  topupRateCentsPerCredit(): number {
    switch (this.topupRateTier) {
      case 'best': return 22;
      case 'mid':  return 28;
      default:     return 35; // high
    }
  }
}
