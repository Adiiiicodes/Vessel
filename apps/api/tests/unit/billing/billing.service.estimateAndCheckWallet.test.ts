// Unit tests for BillingService.estimateAndCheckWallet — the pre-generation
// balance check. Verifies all four code paths:
//   - history present:   uses project's avg cost
//   - history absent:    falls back to ANTON_FALLBACK_COST_CENTS
//   - PAYG enabled:      bypasses balance shortfall (overflow allowed)
//   - no subscription:   payg disabled, balance still computed

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('../../../src/services/billing/billing.repository.js', () => ({
  BillingRepository: vi.fn().mockImplementation(() => ({
    findWalletByUserId:                vi.fn(),
    findActiveSubscriptionByUserId:    vi.fn(),
    getProjectHistoricalAvgCostCents:  vi.fn(),
    getProjectRecentOutlierCount:      vi.fn().mockResolvedValue(0),
  })),
}));

vi.mock('../../../src/services/billing/wallet.service.js', () => ({
  WalletService: vi.fn().mockImplementation(() => ({})),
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

import { classifyPromptCost } from '../../../src/services/billing/utils/prompt-classifier.util.js';

import { BillingService } from '../../../src/services/billing/billing.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';

function getMockRepo() {
  const Mock = vi.mocked(BillingRepository);
  return Mock.mock.results[Mock.mock.results.length - 1]!.value as {
    findWalletByUserId:               ReturnType<typeof vi.fn>;
    findActiveSubscriptionByUserId:   ReturnType<typeof vi.fn>;
    getProjectHistoricalAvgCostCents: ReturnType<typeof vi.fn>;
    getProjectRecentOutlierCount:     ReturnType<typeof vi.fn>;
  };
}

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const SUB_NO_PAYG = {
  id: 'sub-1', user_id: 'user-1', plan_id: 'plan-pro-id',
  status: 'active', billing_mode: 'prepaid', provider: 'dodo',
  payg_enabled: false, payg_monthly_cap_cents: 0,
  cancel_at_period_end: false,
  current_period_start: new Date(), current_period_end: new Date(),
  created_at: new Date(), updated_at: new Date(),
};

const SUB_WITH_PAYG = { ...SUB_NO_PAYG, payg_enabled: true, payg_monthly_cap_cents: 5000 };

function wallet(monthly: number, topup = 0) {
  return {
    id: 'wallet-1',
    user_id: 'user-1',
    monthly_credits_remaining: monthly,
    topup_credits_remaining: topup,
    frozen: false,
    updated_at: new Date(),
  };
}

// Every describe in this file drives estimateAndCheckWallet, which reads
// pricing via loadPricingConfigFromEnv() on every call. ALL of the expected
// credit counts below (13, 1, 14, 20, 53, ...) were authored against the
// pre-recalibration cost basis (10 cents/credit) — this suite exercises the
// estimate-pipeline WIRING (history/classifier/outlier/PAYG plumbing), not
// the credit/cost calibration itself, so pin the basis explicitly here
// rather than let it silently track whatever env.ts's default happens to be
// this week. The calibration (what costCentsPerCredit SHOULD be) is pinned
// separately in src/services/billing/utils/cost-pricing.util.test.ts.
// Restoring after every test (not just at file end) stops the pin from
// leaking into another test file that shares this worker.
const ORIGINAL_PROCESS_ENV = { ...process.env };

beforeEach(() => {
  process.env.BILLING_COST_CENTS_PER_CREDIT = '10';
});

afterEach(() => {
  process.env = { ...ORIGINAL_PROCESS_ENV };
});

describe('BillingService.estimateAndCheckWallet — historical estimate', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB_NO_PAYG);
  });

  it('uses project history when avg cost is available', async () => {
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(50));
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,    // $1.00 historical avg
      sampleSize: 7,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
    });

    // 100c + floor(100*0.3 = 30) margin = 130c → 13 credits
    expect(result.estimated_credits).toBe(13);
    expect(result.estimated_cost_cents).toBe(130);
    expect(result.estimate_source).toBe('historical');
    expect(result.sample_size).toBe(7);
    expect(result.has_enough_balance).toBe(true);
    expect(result.wallet_total_credits).toBe(50);
  });

  it('rejects when wallet is below historical estimate and no PAYG', async () => {
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(5));
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 5,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
    });

    expect(result.estimated_credits).toBe(13);
    expect(result.has_enough_balance).toBe(false);
    expect(result.payg_enabled).toBe(false);
  });

  it('counts both monthly and topup credits toward the wallet total', async () => {
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(7, 10));
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 3,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
    });

    expect(result.wallet_total_credits).toBe(17);
    expect(result.has_enough_balance).toBe(true);
  });
});

describe('BillingService.estimateAndCheckWallet — fallback when no history', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB_NO_PAYG);
  });

  it('uses fallback when projectId is provided but project has zero history', async () => {
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(50));
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: null,
      sampleSize: 0,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-new',
    });

    // ANTON_FALLBACK_COST_CENTS = 5; 5 + floor(5*0.3=1) = 6c → 0.6 → ceil 1
    expect(result.estimated_credits).toBe(1);
    expect(result.estimate_source).toBe('fallback');
    expect(result.sample_size).toBe(0);
    expect(result.has_enough_balance).toBe(true);
  });

  it('uses fallback (and skips the history query) when projectId is null', async () => {
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(50));

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: null,
    });

    expect(result.estimate_source).toBe('fallback');
    expect(result.sample_size).toBe(0);
    expect(getMockRepo().getProjectHistoricalAvgCostCents).not.toHaveBeenCalled();
  });
});

describe('BillingService.estimateAndCheckWallet — PAYG bypass', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
  });

  it('returns has_enough_balance=true even when wallet is empty if PAYG is enabled', async () => {
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB_WITH_PAYG);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(0));
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 1000, // $10 — would raw-compute to 130, hits MAX_CREDITS cap
      sampleSize: 10,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
    });

    // Raw: 1000 + 300 margin = 1300c → 130 credits, but MAX_CREDITS = 100.
    expect(result.estimated_credits).toBe(100);
    expect(result.wallet_total_credits).toBe(0);
    expect(result.payg_enabled).toBe(true);
    expect(result.has_enough_balance).toBe(true);
  });

  it('returns has_enough_balance=false when wallet is short and PAYG is disabled', async () => {
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB_NO_PAYG);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(0));
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 1000,
      sampleSize: 10,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
    });

    expect(result.has_enough_balance).toBe(false);
    expect(result.payg_enabled).toBe(false);
  });
});

describe('BillingService.estimateAndCheckWallet — edge cases', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
  });

  it('handles missing wallet (brand new user) gracefully', async () => {
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB_NO_PAYG);
    getMockRepo().findWalletByUserId.mockResolvedValue(null);

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: null,
    });

    expect(result.wallet_total_credits).toBe(0);
    expect(result.has_enough_balance).toBe(false);
  });

  it('refuses a drained wallet with no subscription — the 402 guard stands', async () => {
    // The pre-generation gate is what stops a user with no credits BEFORE any
    // model call is paid for. Letting a subscription-less wallet be DEBITED
    // must not make a subscription-less wallet spendable past empty.
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(null);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(0, 0));

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: null,
    });

    expect(result.wallet_total_credits).toBe(0);
    expect(result.payg_enabled).toBe(false);
    expect(result.has_enough_balance).toBe(false);
  });

  it('handles missing subscription — payg defaults to false', async () => {
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(null);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(100));

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: null,
    });

    expect(result.payg_enabled).toBe(false);
    expect(result.wallet_total_credits).toBe(100);
    expect(result.has_enough_balance).toBe(true);
  });
});

describe('BillingService.estimateAndCheckWallet — classifier path', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB_NO_PAYG);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(100));
  });

  it('uses 100% classifier when project has zero history and prompt is provided', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: null,
      sampleSize: 0,
    });
    vi.mocked(classifyPromptCost).mockResolvedValue({
      estimatedCostCents: 100, // medium tier
      classifierCostCents: 1,
      complexity: 'medium',
      parseFailed: false,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-new',
      prompt: 'build me a todo app',
    });

    expect(classifyPromptCost).toHaveBeenCalledWith('build me a todo app');
    expect(result.estimate_source).toBe('classifier');
    // 100c main + 30c margin + 1c classifier = 131c → 14 credits
    expect(result.estimated_credits).toBe(14);
    expect(result.estimated_cost_cents).toBe(131);
    expect(result.classifier_cost_cents).toBe(1);
  });

  it('blends classifier + historical 50/50 when sample size is 1-4', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 200,   // historical $2.00
      sampleSize: 3,
    });
    vi.mocked(classifyPromptCost).mockResolvedValue({
      estimatedCostCents: 100, // classifier says $1.00 (medium)
      classifierCostCents: 1,
      complexity: 'medium',
      parseFailed: false,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-young',
      prompt: 'add a feature',
    });

    expect(classifyPromptCost).toHaveBeenCalled();
    expect(result.estimate_source).toBe('blended');
    // Blend: 0.5*100 + 0.5*200 = 150c main, +45 margin (floor of 150*0.3) +1 classifier = 196c
    // 196 / 10 = 19.6 → ceil 20
    expect(result.estimated_cost_cents).toBe(196);
    expect(result.estimated_credits).toBe(20);
    expect(result.classifier_cost_cents).toBe(1);
  });

  it('skips classifier entirely when sample size >= 5 (pure historical)', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 7,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-veteran',
      prompt: 'add a feature',
    });

    expect(classifyPromptCost).not.toHaveBeenCalled();
    expect(result.estimate_source).toBe('historical');
    expect(result.classifier_cost_cents).toBe(0);
  });

  it('skips classifier when no prompt is provided, even with zero history', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: null,
      sampleSize: 0,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-new',
    });

    expect(classifyPromptCost).not.toHaveBeenCalled();
    expect(result.estimate_source).toBe('fallback');
    expect(result.classifier_cost_cents).toBe(0);
  });

  it('falls back gracefully when classifier throws', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: null,
      sampleSize: 0,
    });
    vi.mocked(classifyPromptCost).mockRejectedValue(new Error('upstream 500'));

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-new',
      prompt: 'build something',
    });

    // No history + classifier failed → constant fallback
    expect(result.estimate_source).toBe('fallback');
    expect(result.classifier_cost_cents).toBe(0);
    expect(result.estimated_credits).toBeGreaterThan(0); // formula's ANTON_FALLBACK kicks in
  });

  it('falls back to historical-only when classifier throws but history exists', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 3,
    });
    vi.mocked(classifyPromptCost).mockRejectedValue(new Error('timeout'));

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-young',
      prompt: 'something',
    });

    expect(result.estimate_source).toBe('historical');
    expect(result.classifier_cost_cents).toBe(0);
  });
});

describe('BillingService.estimateAndCheckWallet — outlier detection', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService({} as any, fakeLogger);
    getMockRepo().findActiveSubscriptionByUserId.mockResolvedValue(SUB_NO_PAYG);
    getMockRepo().findWalletByUserId.mockResolvedValue(wallet(100));
    // Default to no outliers — individual tests override.
    getMockRepo().getProjectRecentOutlierCount.mockResolvedValue(0);
  });

  it('queries outlier count with thresholds derived from historical avg', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 7,
    });

    await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
    });

    expect(getMockRepo().getProjectRecentOutlierCount).toHaveBeenCalledWith(
      'proj-1',
      5,    // recent window
      50,   // floor(100 * 0.5)
      200,  // ceil(100 * 2.0)
    );
  });

  it('forces classifier path when 2+ outliers exist in last 5 (overrides 5+ history)', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 12, // would normally use 100% historical
    });
    getMockRepo().getProjectRecentOutlierCount.mockResolvedValue(2);
    vi.mocked(classifyPromptCost).mockResolvedValue({
      estimatedCostCents: 400, // classifier says 'large'
      classifierCostCents: 1,
      complexity: 'large',
      parseFailed: false,
    });

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-drift',
      prompt: 'completely different request',
    });

    expect(classifyPromptCost).toHaveBeenCalled();
    expect(result.estimate_source).toBe('classifier');
    expect(result.classifier_cost_cents).toBe(1);
    // 400 main + floor(400*0.3=120) margin + 1 classifier = 521c → ceil(52.1) = 53
    expect(result.estimated_cost_cents).toBe(521);
    expect(result.estimated_credits).toBe(53);
  });

  it('does not force classifier when outlier count is below threshold (1 < 2)', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 12,
    });
    getMockRepo().getProjectRecentOutlierCount.mockResolvedValue(1);

    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-1',
      prompt: 'something',
    });

    expect(classifyPromptCost).not.toHaveBeenCalled();
    expect(result.estimate_source).toBe('historical');
  });

  it('skips outlier check entirely when no historical avg exists', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: null,
      sampleSize: 0,
    });

    await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-new',
    });

    expect(getMockRepo().getProjectRecentOutlierCount).not.toHaveBeenCalled();
  });

  it('skips outlier check when historical avg is 0 (avoid divide-by-zero math)', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 0,
      sampleSize: 5,
    });

    await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-zero-cost',
    });

    expect(getMockRepo().getProjectRecentOutlierCount).not.toHaveBeenCalled();
  });

  it('outlier override still respects "no prompt" — classifier weight high but classifier not invoked', async () => {
    getMockRepo().getProjectHistoricalAvgCostCents.mockResolvedValue({
      avgCostCents: 100,
      sampleSize: 12,
    });
    getMockRepo().getProjectRecentOutlierCount.mockResolvedValue(3);

    // No prompt provided. Outlier-triggered override sets weights.classifier=1
    // but the classifier-call guard in the service requires both weights AND
    // a prompt — without a prompt, no classifier runs. We fall through to
    // historical-only because that's the only signal we have.
    const result = await service.estimateAndCheckWallet({
      userId: 'user-1',
      projectId: 'proj-drift',
    });

    expect(classifyPromptCost).not.toHaveBeenCalled();
    expect(result.estimate_source).toBe('historical');
    expect(result.classifier_cost_cents).toBe(0);
  });
});
