// Unit tests for BillingService.deductCreditsForAction.
// Focus: cost-based path vs action-type fallback path. Verifies that
// cost_inputs flips the credit calculation from the static table to the
// formula and that cost/token/estimate breadcrumbs are forwarded to the
// wallet service for storage on usage_events.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findActiveSubscriptionByUserId: vi.fn(),
    findPlanById:                   vi.fn(),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({
    deductCredits: vi.fn(),
  })),
}));

vi.mock('../../../src/services/billing/gateway.service.js', () => ({
  GatewayService: vi.fn().mockImplementation(() => ({})),
}));

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { WalletService } from '../../../src/services/billing/wallet.service.js';

function getMockRepo() {
  const Mock = vi.mocked(BillingRepository);
  return Mock.mock.results[Mock.mock.results.length - 1]!.value as {
    findActiveSubscriptionByUserId: ReturnType<typeof vi.fn>;
    findPlanById:                   ReturnType<typeof vi.fn>;
  };
}

function getMockWallet() {
  const Mock = vi.mocked(WalletService);
  return Mock.mock.results[Mock.mock.results.length - 1]!.value as {
    deductCredits: ReturnType<typeof vi.fn>;
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const FAKE_SUB = {
  id: 'sub-1',
  user_id: 'user-1',
  plan_id: 'plan-pro-id',
  status: 'active',
  billing_mode: 'prepaid',
  provider: 'dodo',
  current_period_start: new Date(),
  current_period_end: new Date(),
  payg_enabled: false,
  payg_monthly_cap_cents: 0,
  cancel_at_period_end: false,
  created_at: new Date(),
  updated_at: new Date(),
};

const FAKE_PLAN = {
  id: 'plan-pro-id',
  code: 'pro',
  name: 'Pro',
  monthly_credits: 100,
  monthly_price_usd: 2500,
  annual_monthly_price_usd: 2000,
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
  created_at: new Date(),
};

// Only the "cost-based path" describe below reads pricing via
// loadPricingConfigFromEnv() (through deductCreditsForAction's cost_inputs
// branch); the "action-type fallback path" describe never touches the
// formula. Snapshot + restore process.env around every test regardless, so
// pinning the basis here can't leak into another test file sharing this
// worker.
const ORIGINAL_PROCESS_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_PROCESS_ENV };
});

const FAKE_DEDUCTION_RESULT = {
  success: true,
  credits_deducted: 13,
  billed_via: 'monthly' as const,
  monthly_used: 13,
  topup_used: 0,
  payg_used: 0,
  payg_multiplier: 1.0,
};

describe('BillingService.deductCreditsForAction — cost-based path', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    // Pin the cost basis to the pre-recalibration value (10) so this
    // describe's expected credit counts (13, 1) stay correct and
    // meaningful. This suite exercises the deduction WIRING (does
    // cost_inputs correctly flip the formula path and forward its
    // breadcrumbs), not the credit/cost calibration itself — that is pinned
    // separately in src/services/billing/utils/cost-pricing.util.test.ts.
    process.env.BILLING_COST_CENTS_PER_CREDIT = '10';
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(FAKE_SUB);
    getMockRepo().findPlanById.mockResolvedValue(FAKE_PLAN);
    getMockWallet().deductCredits.mockResolvedValue(FAKE_DEDUCTION_RESULT);
  });

  it('uses the formula when cost_inputs is provided ($1 main → 13 credits)', async () => {
    await service.deductCreditsForAction('user-1', {
      action_type: 'full_web_app',
      app_id: 'app-1',
      project_id: 'proj-1',
      cost_inputs: {
        main_gen_cost_cents: 100,
        summary_cost_cents: null,
        classifier_cost_cents: null,
      },
    });

    const call = getMockWallet().deductCredits.mock.calls[0]![0];
    expect(call.baseCreditCost).toBe(13); // 100c + 30c margin = 130c → 13 credits
    expect(call.isRevision).toBe(false);  // formula path skips revision lock
  });

  it('forwards cost / token / estimate fields to wallet service', async () => {
    await service.deductCreditsForAction('user-1', {
      action_type: 'full_web_app',
      app_id: 'app-1',
      project_id: 'proj-1',
      cost_inputs: {
        main_gen_cost_cents: 200,
        summary_cost_cents: 5,
        classifier_cost_cents: 2,
      },
      tokens_in: 1200,
      tokens_out: 8400,
      estimate_cents: 250,
      estimate_source: 'historical',
    });

    const call = getMockWallet().deductCredits.mock.calls[0]![0];
    expect(call.llmMainCostCents).toBe(200);
    expect(call.llmSummaryCostCents).toBe(5);
    expect(call.llmClassifierCostCents).toBe(2);
    expect(call.tokensIn).toBe(1200);
    expect(call.tokensOut).toBe(8400);
    expect(call.estimateCents).toBe(250);
    expect(call.estimateSource).toBe('historical');
  });

  it('skips the revision advisory-lock path when cost_inputs is provided', async () => {
    // With action_type=revision and an app_id, the legacy path would set
    // isRevision=true and baseCreditCost=0. The cost path must not.
    await service.deductCreditsForAction('user-1', {
      action_type: 'revision',
      app_id: 'app-1',
      revision_number: 2,
      cost_inputs: {
        main_gen_cost_cents: 50,
        summary_cost_cents: null,
        classifier_cost_cents: null,
      },
    });

    const call = getMockWallet().deductCredits.mock.calls[0]![0];
    expect(call.isRevision).toBe(false);
    expect(call.baseCreditCost).toBeGreaterThan(0); // formula computed, not zero
  });

  it('passes null cost fields through without crashing when summary/classifier are null', async () => {
    await service.deductCreditsForAction('user-1', {
      action_type: 'small_edit',
      cost_inputs: {
        main_gen_cost_cents: 10,
        summary_cost_cents: null,
        classifier_cost_cents: null,
      },
    });

    const call = getMockWallet().deductCredits.mock.calls[0]![0];
    expect(call.llmSummaryCostCents).toBeNull();
    expect(call.llmClassifierCostCents).toBeNull();
  });

  it('uses the fallback constant when main_gen_cost_cents is null', async () => {
    await service.deductCreditsForAction('user-1', {
      action_type: 'small_edit',
      cost_inputs: {
        main_gen_cost_cents: null, // Anton returned no cost
        summary_cost_cents: null,
        classifier_cost_cents: null,
      },
    });

    const call = getMockWallet().deductCredits.mock.calls[0]![0];
    // Fallback: 5c + floor(5*0.3) = 6c → 0.6 → ceil → 1 (also hits min floor)
    expect(call.baseCreditCost).toBe(1);
    // The wallet still receives null for the cost field, since that's what
    // the caller actually told us — only the credits were synthesised.
    expect(call.llmMainCostCents).toBeNull();
  });
});

describe('BillingService.deductCreditsForAction — action-type fallback path', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(FAKE_SUB);
    getMockRepo().findPlanById.mockResolvedValue(FAKE_PLAN);
    getMockWallet().deductCredits.mockResolvedValue(FAKE_DEDUCTION_RESULT);
  });

  it('uses action-type table when cost_inputs is absent (small_edit → 1)', async () => {
    await service.deductCreditsForAction('user-1', {
      action_type: 'small_edit',
    });

    const call = getMockWallet().deductCredits.mock.calls[0]![0];
    expect(call.baseCreditCost).toBe(1);
    expect(call.llmMainCostCents).toBeUndefined();
    expect(call.llmSummaryCostCents).toBeUndefined();
  });

  it('uses action-type table when cost_inputs is absent (full_web_app → 5)', async () => {
    await service.deductCreditsForAction('user-1', {
      action_type: 'full_web_app',
    });

    const call = getMockWallet().deductCredits.mock.calls[0]![0];
    expect(call.baseCreditCost).toBe(5);
  });

  it('does NOT trigger revision advisory-lock path (app_id removed in v2 DTO)', async () => {
    // v2 schema dropped app_id from DeductCreditsBody — see billing.dto.ts.
    // The legacy advisory-lock behaviour was gated on body.app_id; with the
    // field gone, isRevision is always false and baseCreditCost is computed
    // up-front from the action-type table.
    await service.deductCreditsForAction('user-1', {
      action_type: 'revision',
      revision_number: 2,
    });

    const call = getMockWallet().deductCredits.mock.calls[0]![0];
    expect(call.isRevision).toBe(false);
    expect(call.baseCreditCost).toBeGreaterThan(0);
  });

  it('returns NOT_ENOUGH_CREDITS when no active subscription exists', async () => {
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(null);

    const result = await service.deductCreditsForAction('user-1', {
      action_type: 'small_edit',
      cost_inputs: {
        main_gen_cost_cents: 10,
        summary_cost_cents: null,
        classifier_cost_cents: null,
      },
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe('NOT_ENOUGH_CREDITS');
    expect(getMockWallet().deductCredits).not.toHaveBeenCalled();
  });
});
