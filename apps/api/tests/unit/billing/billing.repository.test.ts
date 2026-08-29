// Unit tests for BillingRepository
// Focus: createSubscription column/placeholder alignment regression

import { describe, it, expect, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { BillingRepository, InsufficientCreditsError } from '../../../src/services/billing/billing.repository.js';

function makeDb(rows: Record<string, unknown>[] = []): Pool {
  return {
    query: vi.fn().mockResolvedValue({ rows }),
  } as unknown as Pool;
}

function makeClient(rowCount: number): PoolClient {
  return {
    query: vi.fn().mockResolvedValue({ rows: [], rowCount }),
    release: vi.fn(),
  } as unknown as PoolClient;
}

// Walk `sql` from `open` (must be a '(') and return the index of the matching ')'.
function matchParen(sql: string, open: number): number {
  let depth = 0;
  for (let i = open; i < sql.length; i++) {
    if (sql[i] === '(') depth++;
    else if (sql[i] === ')' && --depth === 0) return i;
  }
  throw new Error('unmatched paren');
}

// Parse "INSERT INTO <table> (cols) VALUES (placeholders)" and resolve each
// column to the param value its placeholder binds to. Returns a column→value map
// so tests can assert on column names instead of array indices. Function calls
// like NOW() inside VALUES are returned as their literal text.
function bindingsByColumn(sql: string, params: unknown[]): Record<string, unknown> {
  const insertIdx = sql.search(/INSERT INTO\s+\w+\s*\(/i);
  if (insertIdx < 0) throw new Error('no INSERT clause found in SQL');
  const colsOpen = sql.indexOf('(', insertIdx);
  const colsClose = matchParen(sql, colsOpen);

  const valuesRel = sql.slice(colsClose + 1).search(/\bVALUES\s*\(/i);
  if (valuesRel < 0) throw new Error('no VALUES clause found in SQL');
  const valuesOpen = sql.indexOf('(', colsClose + 1 + valuesRel);
  const valuesClose = matchParen(sql, valuesOpen);

  const columns = sql.slice(colsOpen + 1, colsClose).split(',').map((s) => s.trim());
  const placeholders = sql.slice(valuesOpen + 1, valuesClose).split(',').map((s) => s.trim());
  if (columns.length !== placeholders.length) {
    throw new Error(`column/placeholder count mismatch: ${columns.length} vs ${placeholders.length}`);
  }

  const out: Record<string, unknown> = {};
  for (let i = 0; i < columns.length; i++) {
    const ph = placeholders[i]!;
    const m = ph.match(/^\$(\d+)$/);
    out[columns[i]!] = m ? params[parseInt(m[1]!, 10) - 1] : ph;
  }
  return out;
}

describe('BillingRepository.createSubscription()', () => {
  it('binds each column to the correct param value', async () => {
    const db = makeDb([{ id: 'sub-1' }]);
    const repo = new BillingRepository(db);

    const periodStart = new Date('2024-01-01T00:00:00Z');
    const periodEnd = new Date('2024-02-01T00:00:00Z');

    await repo.createSubscription({
      userId: 'user-x',
      planId: 'plan-y',
      billingMode: 'prepaid',
      provider: 'dodo',
      periodStart,
      periodEnd,
      paygMonthlyCap: 5000,
      initialStatus: 'active',
    });

    const call = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    const bound = bindingsByColumn(call[0], call[1]);

    expect(bound['user_id']).toBe('user-x');
    expect(bound['plan_id']).toBe('plan-y');
    expect(bound['billing_mode']).toBe('prepaid');
    expect(bound['provider']).toBe('dodo');
    expect(bound['status']).toBe('active');
    expect(bound['current_period_start']).toBe(periodStart);
    expect(bound['current_period_end']).toBe(periodEnd);
    expect(bound['payg_enabled']).toBe(false);
    expect(bound['payg_monthly_cap_cents']).toBe(5000);
    expect(bound['created_at']).toBe('NOW()');
    expect(bound['updated_at']).toBe('NOW()');
    expect(typeof bound['id']).toBe('string');
  });

  it('sets payg_enabled true when billingMode is postpaid', async () => {
    const db = makeDb([{ id: 'sub-2' }]);
    const repo = new BillingRepository(db);

    await repo.createSubscription({
      userId: 'u',
      planId: 'p',
      billingMode: 'postpaid',
      provider: 'razorpay',
      periodStart: new Date(),
      periodEnd: new Date(),
      paygMonthlyCap: 10000,
    });

    const call = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    const bound = bindingsByColumn(call[0], call[1]);
    expect(bound['payg_enabled']).toBe(true);
  });

  it('defaults status to "pending" when initialStatus omitted', async () => {
    const db = makeDb([{ id: 'sub-3' }]);
    const repo = new BillingRepository(db);

    await repo.createSubscription({
      userId: 'u',
      planId: 'p',
      billingMode: 'prepaid',
      provider: 'dodo',
      periodStart: new Date(),
      periodEnd: new Date(),
      paygMonthlyCap: 0,
    });

    const call = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    const bound = bindingsByColumn(call[0], call[1]);
    expect(bound['status']).toBe('pending');
  });
});

describe('BillingRepository.deductMonthlyCredits()', () => {
  it('resolves when rowCount is 1', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(1);
    await expect(repo.deductMonthlyCredits('user-1', 10, client)).resolves.toBeUndefined();
  });

  it('throws InsufficientCreditsError when rowCount is 0', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(0);
    await expect(repo.deductMonthlyCredits('user-1', 10, client)).rejects.toBeInstanceOf(InsufficientCreditsError);
  });

  it('includes AND monthly_credits_remaining >= $1 in the query', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(1);
    await repo.deductMonthlyCredits('user-1', 5, client);
    const [sql] = (client.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/monthly_credits_remaining\s*>=\s*\$1/i);
  });
});

describe('BillingRepository.deductTopupCredits()', () => {
  it('resolves when rowCount is 1', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(1);
    await expect(repo.deductTopupCredits('user-1', 10, client)).resolves.toBeUndefined();
  });

  it('throws InsufficientCreditsError when rowCount is 0', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(0);
    await expect(repo.deductTopupCredits('user-1', 10, client)).rejects.toBeInstanceOf(InsufficientCreditsError);
  });

  it('includes AND topup_credits_remaining >= $1 in the query', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(1);
    await repo.deductTopupCredits('user-1', 5, client);
    const [sql] = (client.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/topup_credits_remaining\s*>=\s*\$1/i);
  });
});

describe('BillingRepository.updateTopupStatus()', () => {
  it('returns true when a row is updated', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(1);
    const result = await repo.updateTopupStatus('topup-1', 'paid', undefined, client);
    expect(result).toBe(true);
  });

  it('returns false when no row is updated (already at target status)', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(0);
    const result = await repo.updateTopupStatus('topup-1', 'paid', undefined, client);
    expect(result).toBe(false);
  });

  it('includes AND status <> $1 in the query', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(1);
    await repo.updateTopupStatus('topup-1', 'paid', undefined, client);
    const [sql] = (client.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/AND\s+status\s*<>\s*\$1/i);
  });

  it('uses provided client instead of pool', async () => {
    const db = makeDb();
    const repo = new BillingRepository(db);
    const client = makeClient(1);
    await repo.updateTopupStatus('topup-1', 'paid', undefined, client);
    expect(client.query).toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('BillingRepository.findLedgerByUserId()', () => {
  it('returns total from the window function, not the page size', async () => {
    // Page has 2 rows but the window function reports 47 total across all pages
    const rows = [
      { id: 'tx-1', user_id: 'user-1', total_count: '47' },
      { id: 'tx-2', user_id: 'user-1', total_count: '47' },
    ];
    const db = makeDb(rows);
    const repo = new BillingRepository(db);

    const result = await repo.findLedgerByUserId('user-1', 2, 40);

    expect(result.total).toBe(47);
    expect(result.records).toHaveLength(2);
  });

  it('returns total 0 when there are no matching records', async () => {
    const db = makeDb([]);
    const repo = new BillingRepository(db);

    const result = await repo.findLedgerByUserId('user-1', 50, 0);

    expect(result.total).toBe(0);
    expect(result.records).toHaveLength(0);
  });

  it('includes COUNT(*) OVER () in the SQL', async () => {
    const db = makeDb([]);
    const repo = new BillingRepository(db);

    await repo.findLedgerByUserId('user-1', 50, 0);

    const [sql] = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/COUNT\(\*\)\s+OVER\s*\(\)/i);
  });
});

describe('BillingRepository.insertUsageEvent()', () => {
  it('writes the LLM cost / token / estimate columns when provided', async () => {
    const db = makeDb([{ id: 'evt-1' }]);
    const repo = new BillingRepository(db);

    await repo.insertUsageEvent({
      userId: 'user-1',
      appId: 'app-1',
      projectId: 'proj-1',
      actionType: 'full_web_app',
      revisionNumber: null,
      baseCredits: 5,
      paygMultiplier: 1.0,
      creditsCharged: 5,
      billedVia: 'monthly',
      llmMainCostCents: 87,
      llmSummaryCostCents: 1,
      llmClassifierCostCents: 0,
      tokensIn: 1200,
      tokensOut: 8400,
      estimateCents: 90,
      estimateSource: 'historical',
    });

    const call = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    const bound = bindingsByColumn(call[0], call[1]);

    expect(bound['llm_main_cost_cents']).toBe(87);
    expect(bound['llm_summary_cost_cents']).toBe(1);
    expect(bound['llm_classifier_cost_cents']).toBe(0);
    expect(bound['tokens_in']).toBe(1200);
    expect(bound['tokens_out']).toBe(8400);
    expect(bound['estimate_cents']).toBe(90);
    expect(bound['estimate_source']).toBe('historical');
  });

  it('defaults all new cost / token / estimate columns to null when omitted', async () => {
    const db = makeDb([{ id: 'evt-2' }]);
    const repo = new BillingRepository(db);

    await repo.insertUsageEvent({
      userId: 'user-1',
      appId: null,
      projectId: null,
      actionType: 'small_edit',
      revisionNumber: null,
      baseCredits: 1,
      paygMultiplier: 1.0,
      creditsCharged: 1,
      billedVia: 'monthly',
    });

    const call = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    const bound = bindingsByColumn(call[0], call[1]);

    expect(bound['llm_main_cost_cents']).toBeNull();
    expect(bound['llm_summary_cost_cents']).toBeNull();
    expect(bound['llm_classifier_cost_cents']).toBeNull();
    expect(bound['tokens_in']).toBeNull();
    expect(bound['tokens_out']).toBeNull();
    expect(bound['estimate_cents']).toBeNull();
    expect(bound['estimate_source']).toBeNull();
  });

  it('still writes the existing columns correctly', async () => {
    const db = makeDb([{ id: 'evt-3' }]);
    const repo = new BillingRepository(db);

    await repo.insertUsageEvent({
      userId: 'user-99',
      appId: 'app-99',
      projectId: 'proj-99',
      actionType: 'revision',
      revisionNumber: 2,
      baseCredits: 3,
      paygMultiplier: 1.5,
      creditsCharged: 5,
      billedVia: 'payg',
    });

    const call = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    const bound = bindingsByColumn(call[0], call[1]);

    expect(bound['user_id']).toBe('user-99');
    expect(bound['app_id']).toBe('app-99');
    expect(bound['workspace_id']).toBe('proj-99');
    expect(bound['action_type']).toBe('revision');
    expect(bound['revision_number']).toBe(2);
    expect(bound['base_credits']).toBe(3);
    expect(bound['payg_multiplier_applied']).toBe(1.5);
    expect(bound['credits_charged']).toBe(5);
    expect(bound['billed_via']).toBe('payg');
  });
});

describe('BillingRepository.getProjectHistoricalAvgCostCents()', () => {
  it('returns avg + sample size as integers when DB has rows', async () => {
    const db = makeDb([{ avg_cost_cents: '127', sample_size: '12' }]);
    const repo = new BillingRepository(db);

    const result = await repo.getProjectHistoricalAvgCostCents('proj-1', 20);

    expect(result.avgCostCents).toBe(127);
    expect(result.sampleSize).toBe(12);

    const [sql, params] = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/AVG\(llm_main_cost_cents\)/);
    expect(sql).toMatch(/COUNT\(\*\)/);
    expect(sql).toMatch(/llm_main_cost_cents IS NOT NULL/);
    expect(sql).toMatch(/ORDER BY created_at DESC/);
    expect(params).toEqual(['proj-1', 20]);
  });

  it('returns null avg + zero sample when DB returns no rows for project', async () => {
    const db = makeDb([{ avg_cost_cents: null, sample_size: '0' }]);
    const repo = new BillingRepository(db);

    const result = await repo.getProjectHistoricalAvgCostCents('proj-empty');

    expect(result.avgCostCents).toBeNull();
    expect(result.sampleSize).toBe(0);
  });

  it('uses default limit of 20 when not provided', async () => {
    const db = makeDb([{ avg_cost_cents: '50', sample_size: '5' }]);
    const repo = new BillingRepository(db);

    await repo.getProjectHistoricalAvgCostCents('proj-1');

    const [, params] = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(params[1]).toBe(20);
  });

  it('honors custom limit parameter', async () => {
    const db = makeDb([{ avg_cost_cents: '50', sample_size: '3' }]);
    const repo = new BillingRepository(db);

    await repo.getProjectHistoricalAvgCostCents('proj-1', 5);

    const [, params] = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(params[1]).toBe(5);
  });
});

describe('BillingRepository.getProjectRecentOutlierCount()', () => {
  it('returns the parsed outlier count and binds params correctly', async () => {
    const db = makeDb([{ outlier_count: '3' }]);
    const repo = new BillingRepository(db);

    const count = await repo.getProjectRecentOutlierCount('proj-1', 5, 50, 200);

    expect(count).toBe(3);

    const [sql, params] = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/COUNT\(\*\)/);
    expect(sql).toMatch(/llm_main_cost_cents IS NOT NULL/);
    expect(sql).toMatch(/ORDER BY created_at DESC/);
    expect(params).toEqual(['proj-1', 5, 200, 50]);
    //                                  ^^   ^^^
    //                                  high  low
  });

  it('returns 0 when DB returns no row', async () => {
    const db = makeDb([]);
    const repo = new BillingRepository(db);

    const count = await repo.getProjectRecentOutlierCount('proj-empty', 5, 0, 1000);

    expect(count).toBe(0);
  });

  it('returns 0 when outlier_count is null', async () => {
    const db = makeDb([{ outlier_count: null }]);
    const repo = new BillingRepository(db);

    const count = await repo.getProjectRecentOutlierCount('proj-1', 5, 50, 200);

    expect(count).toBe(0);
  });
});
