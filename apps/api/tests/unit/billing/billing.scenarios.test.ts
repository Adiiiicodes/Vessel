// Cross-component scenario tests for the cost-based billing pipeline.
//
// Existing tests cover each piece in isolation (formula, classifier, service,
// route). These chain multiple service calls together to verify that the
// system reaches the expected state across realistic user flows. They use
// the real BillingService with mocked dependencies — the goal is to catch
// drift between the pre-check formula and the post-deduct formula, between
// classifier and historical paths, and between estimate-vs-actual.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findWalletByUserId:                vi.fn(),
    findActiveSubscriptionByUserId:    vi.fn(),
    findPlanById:                      vi.fn(),
    getProjectHistoricalAvgCostCents:  vi.fn(),
    getProjectRecentOutlierCount:      vi.fn().mockResolvedValue(0),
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

vi.mock('../../../src/services/billing/utils/prompt-classifier.util.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/services/billing/utils/prompt-classifier.util.js')
  >('../../../src/services/billing/utils/prompt-classifier.util.js');
  return {
    ...actual,
    classifyPromptCost: vi.fn(),
  };
});

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { WalletService } from '../../../src/services/billing/wallet.service.js';
import { classifyPromptCost } from '../../../src/services/billing/utils/prompt-classifier.util.js';

function getMockRepo() {
  const Mock = vi.mocked(BillingRepository);
  return Mock.mock.results[Mock.mock.results.length - 1]!.value as {
    findWalletByUserId:               ReturnType<typeof vi.fn>;
    findActiveSubscriptionByUserId:   ReturnType<typeof vi.fn>;
    findPlanById:                     ReturnType<typeof vi.fn>;
    getProjectHistoricalAvgCostCents: ReturnType<typeof vi.fn>;
    getProjectRecentOutlierCount:     ReturnType<typeof vi.fn>;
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

// Every describe below drives BillingService.deductCreditsForAction /
// estimateAndCheckWallet, both of which read pricing via
// loadPricingConfigFromEnv() on every call — i.e. straight from process.env.
// Snapshot the pristine env once, before any beforeEach mutates it, and
// restore it after EVERY test (not just at the end of a describe). This is
// what makes it safe for one describe to pin BILLING_COST_CENTS_PER_CREDIT
// (or for Scenario 7 to freely rewrite BILLING_MARGIN_BPS) without that
// leaking into a sibling describe or a later test file in the same worker.
const ORIGINAL_PROCESS_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_PROCESS_ENV };
});

const SUB = {
  id: 'sub-1', user_id: 'user-1', plan_id: 'plan-pro',
  status: 'active', billing_mode: 'prepaid', provider: 'dodo',
  payg_enabled: false, payg_monthly_cap_cents: 0, cancel_at_period_end: false,
  current_period_start: new Date(), current_period_end: new Date(),
  created_at: new Date(), updated_at: new Date(),
};

const SUB_PAYG = { ...SUB, payg_enabled: true, payg_monthly_cap_cents: 10000 };

const PLAN = {
  id: 'plan-pro', code: 'pro', name: 'Pro',
  monthly_credits: 100, monthly_price_usd: 2500,
  annual_monthly_price_usd: 2000, topup_rate_tier: 'mid',
  payg_multiplier: 1.5, payg_dollar_rate_cents: 38,
  supports_mobile: true, supports_private_projects: true, supports_payg: true,
  max_domains: 3, max_team_members: 3,
  has_admin_panel: true, has_advanced_admin_panel: false,
  has_rbac: false, has_advanced_analytics: false,
  is_active: true, created_at: new Date(),
};

function wallet(monthly: number, topup = 0) {
  return {
    id: 'wallet-1', user_id: 'user-1',
    monthly_credits_remaining: monthly,
    topup_credits_remaining: topup,
    frozen: false, updated_at: new Date(),
  };
}

const SUCCESS_DEDUCTION = {
  success: true,
  credits_deducted: 0, // overridden per-call as needed
  billed_via: 'monthly' as const,
  monthly_used: 0, topup_used: 0, payg_used: 0,
  payg_multiplier: 1.0,
};

// ─── Scenario 1: estimate-vs-actual consistency ──────────────────────────────
//
// CRITICAL invariant: the credits a user is told they'll be charged in the
// pre-check MUST match the credits they're actually charged when the actual
// cost equals the estimate. If these formulas ever drift apart, users would
// be lied to about cost up-front. Test verifies they're identical.

describe('Scenario: estimate matches actual deduction for the same cost', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    // Pin the cost basis to the pre-recalibration value (10) so this
    // describe's expected credit counts (13, 26, 7, 100, ...) stay correct
    // and meaningful. This suite exercises the estimate/deduction WIRING —
    // whether the two paths agree — not the credit/cost calibration itself.
    // The calibration (what costCentsPerCredit SHOULD be) is pinned
    // separately in src/services/billing/utils/cost-pricing.util.test.ts.
    process.env.BILLING_COST_CENTS_PER_CREDIT = '10';
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB);
    getMockRepo().findPlanById.mockResolvedValue(PLAN);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(50));
    getMockWallet().deductCredits.mockResolvedValue({ ...SUCCESS_DEDUCTION, credits_deducted: 13 });
  });

  it('pre-check estimate equals actual deduction when historical cost is exactly realised', async () => {
    // Project has stable 100c history.
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 8,
    });

    const estimate = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-stable',
    });

    // Now Anton actually returns 100c — same as the estimate.
    await service.deductCreditsForAction('user-1', {
      action_type: 'full_web_app',
      project_id: 'proj-stable',
      cost_inputs: {
        main_gen_cost_cents: 100,
        summary_cost_cents: null,
        classifier_cost_cents: null,
      },
    });

    const deductCall = getMockWallet().deductCredits.mock.calls[0]![0];
    // The credit count fed to the wallet MUST equal what we estimated.
    expect(deductCall.baseCreditCost).toBe(estimate.estimated_credits);
    expect(estimate.estimated_credits).toBe(13); // 100c + 30c margin = 130c → 13
  });

  it('estimate and actual remain equal across all margin / cost combinations', async () => {
    // Sample a few representative cost points and verify both paths agree.
    const cases = [
      { mainCents: 50,   expectedCredits: 7 },   // 50 + 15 = 65 → 6.5 → 7
      { mainCents: 100,  expectedCredits: 13 },
      { mainCents: 200,  expectedCredits: 26 },
      { mainCents: 1000, expectedCredits: 100 }, // hits MAX_CREDITS cap
    ];

    for (const c of cases) {
      vi.clearAllMocks();
      // Re-construct service so the repo + wallet mocks have fresh result entries.
      service = new BillingService({} as any, fakeLogger);
      getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB);
      getMockRepo().findPlanById.mockResolvedValue(PLAN);
      getMockRepo().findWalletByUserId.mockResolvedValue(wallet(200));
      getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
        avgCostCents: c.mainCents,
        sampleSize: 10,
      });
      getMockRepo().getProjectRecentOutlierCount.mockResolvedValue(0);
      getMockWallet().deductCredits.mockResolvedValue(SUCCESS_DEDUCTION);

      const estimate = await service.estimateAndCheckWallet({
        userId: 'user-1',
        projectId: 'proj-x',
      });

      await service.deductCreditsForAction('user-1', {
        action_type: 'full_web_app',
        project_id: 'proj-x',
        cost_inputs: {
          main_gen_cost_cents: c.mainCents,
          summary_cost_cents: null,
          classifier_cost_cents: null,
        },
      });

      const deducted = getMockWallet().deductCredits.mock.calls[0]![0].baseCreditCost;
      expect(estimate.estimated_credits).toBe(c.expectedCredits);
      expect(deducted).toBe(c.expectedCredits);
    }
  });
});

// ─── Scenario 2: history builds up over time, source transitions ─────────────
//
// New users / new projects start in 100% classifier mode. After the first few
// generations, history accumulates and the source transitions to blended,
// then to pure historical. Saves the classifier API call entirely once the
// project is stable.

describe('Scenario: estimate source transitions as project history grows', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    // Pin the basis — see the comment in the first describe above. Keeps
    // the blended/historical expected credit counts (9, 11) correct.
    process.env.BILLING_COST_CENTS_PER_CREDIT = '10';
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(100));
    vi.mocked(classifyPromptCost).mockResolvedValue({
      estimatedCostCents: 50,
      classifierCostCents: 1,
      complexity: 'small',
      parseFailed: false,
    });
  });

  it('1st generation: zero history → 100% classifier', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: null,
      sampleSize: 0,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-new',
      prompt: 'build a todo app',
    });

    expect(result.estimate_source).toBe('classifier');
    expect(classifyPromptCost).toHaveBeenCalledOnce();
    expect(result.classifier_cost_cents).toBe(1);
  });

  it('2nd-5th generation: 50/50 blend of classifier + historical', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 80,  // historical avg from prior generations
      sampleSize: 3,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-young',
      prompt: 'add a feature',
    });

    expect(result.estimate_source).toBe('blended');
    expect(classifyPromptCost).toHaveBeenCalledOnce();
    // Blend: 0.5 × 50 + 0.5 × 80 = 65c
    // 65 + floor(65 × 0.3) = 65 + 19 = 84c, +1 classifier = 85c
    // 85 / 10 = 8.5 → ceil 9 credits
    expect(result.estimated_cost_cents).toBe(85);
    expect(result.estimated_credits).toBe(9);
  });

  it('6th+ generation: pure historical, classifier never called', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 80,
      sampleSize: 12,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-mature',
      prompt: 'add another feature',
    });

    expect(result.estimate_source).toBe('historical');
    expect(classifyPromptCost).not.toHaveBeenCalled();
    expect(result.classifier_cost_cents).toBe(0);
    // 80c + floor(80*0.3=24) margin = 104c → 11 credits
    expect(result.estimated_credits).toBe(11);
  });
});

// ─── Scenario 3: outlier flips an established project back to classifier ─────
//
// The project has been stable for 10+ generations, so it's been using pure
// historical. Then the user pivots to a much more complex stack — the next
// few generations cost 5x the average. The outlier-detection trigger flips
// the source back to classifier so the estimate re-anchors.

describe('Scenario: outlier in stable project forces re-classification', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    // Pin the basis — see the comment in the first describe above. Keeps
    // the re-anchored expected credit count (66) correct.
    process.env.BILLING_COST_CENTS_PER_CREDIT = '10';
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(200));
  });

  it('switches source from historical to classifier when 2+ outliers exist', async () => {
    // Stable history of 100c avg, 12 samples.
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 12,
    });

    // First check — no outliers → uses historical, doesn't call classifier.
    getMockRepo().getProjectRecentOutlierCount.mockResolvedValueOnce(0);
    const stable = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-pivoted',
      prompt: 'add a feature',
    });
    expect(stable.estimate_source).toBe('historical');
    expect(classifyPromptCost).not.toHaveBeenCalled();

    // Time passes, user pivots to complex work, recent generations spike.
    // Next check: 3 of last 5 are outliers → forces classifier.
    getMockRepo().getProjectRecentOutlierCount.mockResolvedValueOnce(3);
    vi.mocked(classifyPromptCost).mockResolvedValueOnce({
      estimatedCostCents: 500,  // classifier predicts much higher
      classifierCostCents: 1,
      complexity: 'large',
      parseFailed: false,
    });

    const reAnchored = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-pivoted',
      prompt: 'now add multi-tenant auth + db',
    });

    expect(reAnchored.estimate_source).toBe('classifier');
    expect(classifyPromptCost).toHaveBeenCalledOnce();
    // 500 + floor(500*0.3=150) margin + 1 classifier = 651c → 66 credits
    expect(reAnchored.estimated_cost_cents).toBe(651);
    expect(reAnchored.estimated_credits).toBe(66);
  });

  it('outlier check uses correct thresholds derived from historical avg', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 200,
      sampleSize: 10,
    });
    getMockRepo().getProjectRecentOutlierCount.mockResolvedValue(0);

    await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-x',
    });

    // Thresholds: floor(200 × 0.5) = 100 (low), ceil(200 × 2.0) = 400 (high)
    expect(getMockRepo().getProjectRecentOutlierCount).toHaveBeenCalledWith(
      'proj-x', 5, 100, 400,
    );
  });
});

// ─── Scenario 4: user runs out of credits, tops up, retries ──────────────────
//
// Common UX flow: user attempts a generation they can't afford → 402, tops
// up via subscription/topup → next check passes. Verifies the pre-check
// correctly reflects updated wallet state on subsequent calls.

describe('Scenario: user runs out, tops up, retries successfully', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    // Pin the basis — see the comment in the first describe above. Keeps
    // the expected estimate (13) correct.
    process.env.BILLING_COST_CENTS_PER_CREDIT = '10';
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB);
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 10,
    });
  });

  it('rejects when wallet is short, accepts after balance refills', async () => {
    // Step 1: wallet has only 5 credits, estimate is 13.
    getMockRepo().findWalletByUserId.mockResolvedValueOnce(wallet(5));
    const blocked = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
    });
    expect(blocked.has_enough_balance).toBe(false);
    expect(blocked.wallet_total_credits).toBe(5);
    expect(blocked.estimated_credits).toBe(13);

    // Step 2: user buys a 50-credit topup (mocked as wallet returning 55).
    getMockRepo().findWalletByUserId.mockResolvedValueOnce(wallet(5, 50));
    const allowed = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
    });
    expect(allowed.has_enough_balance).toBe(true);
    expect(allowed.wallet_total_credits).toBe(55);
  });

  it('PAYG users are never rejected even when wallet is empty', async () => {
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB_PAYG);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(0));

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
    });
    expect(result.has_enough_balance).toBe(true);
    expect(result.payg_enabled).toBe(true);
    expect(result.wallet_total_credits).toBe(0);
  });
});

// ─── Scenario 5: classifier failure degrades gracefully ──────────────────────
//
// Production reality: the OpenRouter API will sometimes time out, return
// 5xx, or rate-limit us. The pre-check must NEVER crash a user request
// because of classifier trouble. It should fall back to the next-best
// signal (historical if available, otherwise the constant fallback).

describe('Scenario: classifier API failure degrades to next-best estimate', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    // Pin the basis — see the comment in the first describe above. This
    // describe only asserts estimated_credits > 0 today, but pin anyway so
    // a future numeric assertion here doesn't silently inherit whatever the
    // env default happens to be.
    process.env.BILLING_COST_CENTS_PER_CREDIT = '10';
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(100));
  });

  it('classifier timeout + history present → uses historical, no crash', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100, sampleSize: 3,
    });
    vi.mocked(classifyPromptCost).mockRejectedValue(new Error('timeout'));

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-young',
      prompt: 'something',
    });

    expect(result.estimate_source).toBe('historical');
    expect(result.estimated_credits).toBeGreaterThan(0);
    expect(result.classifier_cost_cents).toBe(0); // classifier didn't successfully run
  });

  it('classifier timeout + zero history → uses constant fallback, no crash', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: null, sampleSize: 0,
    });
    vi.mocked(classifyPromptCost).mockRejectedValue(new Error('rate_limited'));

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-new',
      prompt: 'whatever',
    });

    expect(result.estimate_source).toBe('fallback');
    expect(result.classifier_cost_cents).toBe(0);
    expect(result.estimated_credits).toBeGreaterThan(0);
  });

  it('classifier with parse failure still returns a usable estimate (medium tier)', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: null, sampleSize: 0,
    });
    vi.mocked(classifyPromptCost).mockResolvedValue({
      estimatedCostCents: 100, // medium fallback when parse fails
      classifierCostCents: 1,
      complexity: 'medium',
      parseFailed: true,  // model returned garbage
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-new',
      prompt: 'something',
    });

    // Even with parse failure, we have a usable estimate.
    expect(result.estimate_source).toBe('classifier');
    expect(result.estimated_credits).toBeGreaterThan(0);
  });
});

// ─── Scenario 6: the cost flows correctly through deduction with all 3 paths ─

describe('Scenario: all three cost components reach the deduction', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    // Pin the basis — see the comment in the first describe above. Keeps
    // the expected credit counts (14, 1) correct.
    process.env.BILLING_COST_CENTS_PER_CREDIT = '10';
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB);
    getMockRepo().findPlanById.mockResolvedValue(PLAN);
    getMockWallet().deductCredits.mockResolvedValue(SUCCESS_DEDUCTION);
  });

  it('combines main + summary + classifier costs in the right way', async () => {
    await service.deductCreditsForAction('user-1', {
      action_type: 'full_web_app',
      project_id: 'proj-1',
      cost_inputs: {
        main_gen_cost_cents: 100,    // → +30c margin
        summary_cost_cents: 5,        // pass-through
        classifier_cost_cents: 2,     // pass-through
      },
    });

    const deductCall = getMockWallet().deductCredits.mock.calls[0]![0];
    // 100 + 30 margin + 5 summary + 2 classifier = 137c → 14 credits
    expect(deductCall.baseCreditCost).toBe(14);
    // All three cost values stored on the usage event for analytics.
    expect(deductCall.llmMainCostCents).toBe(100);
    expect(deductCall.llmSummaryCostCents).toBe(5);
    expect(deductCall.llmClassifierCostCents).toBe(2);
  });

  it('falls back to action-type table when cost_inputs absent', async () => {
    await service.deductCreditsForAction('user-1', {
      action_type: 'full_web_app',
      project_id: 'proj-1',
    });

    const deductCall = getMockWallet().deductCredits.mock.calls[0]![0];
    expect(deductCall.baseCreditCost).toBe(5); // full_web_app = 5 in fallback table
    expect(deductCall.llmMainCostCents).toBeUndefined();
  });

  it('handles all-null cost_inputs by using fallback constant', async () => {
    await service.deductCreditsForAction('user-1', {
      action_type: 'full_web_app',
      project_id: 'proj-1',
      cost_inputs: {
        main_gen_cost_cents: null,
        summary_cost_cents: null,
        classifier_cost_cents: null,
      },
    });

    const deductCall = getMockWallet().deductCredits.mock.calls[0]![0];
    // ANTON_FALLBACK_COST_CENTS=5 + floor(5*0.3=1) margin = 6c → ceil 1 credit (also hits MIN floor)
    expect(deductCall.baseCreditCost).toBe(1);
    // Caller passed nulls; we pass them through faithfully (don't synthesize).
    expect(deductCall.llmMainCostCents).toBeNull();
  });
});

// ─── Scenario 7: env-config changes are picked up per-request ────────────────
//
// Pricing config is read from process.env on every call (loadPricingConfigFromEnv).
// This means hot-reloading the env file in production picks up the change on
// the next deduction without a server restart. Verify this works.

describe('Scenario: pricing config changes are picked up between requests', () => {
  let service: BillingService;

  // EXCEPTION to the pin used by every describe above: this scenario's whole
  // point is proving that an env change is picked up on the very next
  // request, so it must NOT pin BILLING_COST_CENTS_PER_CREDIT — it has to
  // keep reading whatever loadPricingConfigFromEnv() actually resolves,
  // which is the current calibrated default (4 cents/credit, unset here).
  // The file-level afterEach (see ORIGINAL_PROCESS_ENV above) restores
  // process.env after every test, so this describe is free to mutate
  // BILLING_MARGIN_BPS without leaking into any other describe.
  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB);
    getMockRepo().findPlanById.mockResolvedValue(PLAN);
    getMockWallet().deductCredits.mockResolvedValue(SUCCESS_DEDUCTION);
  });

  it('different MARGIN_BPS env values produce different credit counts', async () => {
    // First request with default margin (3000 bps = 30%) and the default
    // (unpinned) cost basis — BILLING_COST_CENTS_PER_CREDIT is unset here,
    // so loadPricingConfigFromEnv() resolves it to 4 (see env.ts).
    delete process.env.BILLING_MARGIN_BPS;
    delete process.env.BILLING_COST_CENTS_PER_CREDIT;
    await service.deductCreditsForAction('user-1', {
      action_type: 'full_web_app',
      project_id: 'proj-1',
      cost_inputs: { main_gen_cost_cents: 100, summary_cost_cents: null, classifier_cost_cents: null },
    });
    const firstCall = getMockWallet().deductCredits.mock.calls[0]![0];
    // marginCents = floor(100 * 3000 / 10000) = 30; total = 130c;
    // rawCredits = 130 / 4 = 32.5 → ceil 33.
    expect(firstCall.baseCreditCost).toBe(33);

    // Operator hot-reloads env: margin bumped to 50%. Basis is still unset
    // (still resolves to the default of 4) — only the margin changed.
    process.env.BILLING_MARGIN_BPS = '5000';
    vi.clearAllMocks();
    // Re-construct service so the new repo/wallet mocks have fresh result entries.
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB);
    getMockRepo().findPlanById.mockResolvedValue(PLAN);
    getMockWallet().deductCredits.mockResolvedValue(SUCCESS_DEDUCTION);

    await service.deductCreditsForAction('user-1', {
      action_type: 'full_web_app',
      project_id: 'proj-1',
      cost_inputs: { main_gen_cost_cents: 100, summary_cost_cents: null, classifier_cost_cents: null },
    });
    const secondCall = getMockWallet().deductCredits.mock.calls[0]![0];
    // marginCents = floor(100 * 5000 / 10000) = 50; total = 150c;
    // rawCredits = 150 / 4 = 37.5 → ceil 38. Different margin → different
    // (and still different from the first call's) credit count — that's
    // the property this test exists to prove.
    expect(secondCall.baseCreditCost).toBe(38);
  });
});
