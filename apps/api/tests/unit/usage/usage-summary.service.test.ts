// The usage summary (T110) — two numbers, side by side, never merged.
//
// The thing these tests defend is not arithmetic, it is a distinction: provider
// cost (dollars we paid) and credits charged (what the user was billed) are
// different units from different tables, and a row with a zero on one side is
// the interesting case, not a missing row.

import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

import {
  UsageSummaryService,
  parseUsagePeriod,
} from '../../../src/services/usage/usage-summary.service.js';

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const RUN_OK = '11111111-1111-4111-8111-111111111111';
const RUN_CANCELLED = '22222222-2222-4222-8222-222222222222';
const WS = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';

interface Fixture {
  costByRun?: unknown[];
  creditsByRun?: unknown[];
  costByWorkspace?: unknown[];
  creditsByWorkspace?: unknown[];
  costByDay?: unknown[];
  creditsByDay?: unknown[];
}

/**
 * Route each of the six queries by what it selects. Brittle on purpose: if the
 * grouping key of a query changes, the fixture stops matching and the test
 * fails loudly rather than quietly summing the wrong column.
 */
function makeDb(f: Fixture): { db: Pool; sqls: string[] } {
  const sqls: string[] = [];
  const query = vi.fn(async (sql: string) => {
    sqls.push(sql);
    const isCost = sql.includes('llm_call_events');
    const isDay = sql.includes("date_trunc('day'");
    if (isCost) {
      if (isDay) return { rows: f.costByDay ?? [], rowCount: 0 };
      if (sql.includes('e.run_id AS key')) return { rows: f.costByRun ?? [], rowCount: 0 };
      return { rows: f.costByWorkspace ?? [], rowCount: 0 };
    }
    if (isDay) return { rows: f.creditsByDay ?? [], rowCount: 0 };
    if (sql.includes('LEFT JOIN runs r')) return { rows: f.creditsByWorkspace ?? [], rowCount: 0 };
    return { rows: f.creditsByRun ?? [], rowCount: 0 };
  });
  return { db: { query } as unknown as Pool, sqls };
}

describe('parseUsagePeriod', () => {
  it('maps the names and the shorthands', () => {
    expect(parseUsagePeriod('day')).toBe('day');
    expect(parseUsagePeriod('24h')).toBe('day');
    expect(parseUsagePeriod('week')).toBe('week');
    expect(parseUsagePeriod('7d')).toBe('week');
    expect(parseUsagePeriod('quarter')).toBe('quarter');
    expect(parseUsagePeriod('all')).toBe('all');
    expect(parseUsagePeriod('month')).toBe('month');
  });

  it('defaults rather than throwing, because a querystring is not a contract', () => {
    expect(parseUsagePeriod(undefined)).toBe('month');
    expect(parseUsagePeriod('fortnight')).toBe('month');
  });
});

describe('UsageSummaryService.getSummary', () => {
  it('reports provider cost and credits charged as SEPARATE fields per run', async () => {
    const { db } = makeDb({
      costByRun: [
        { key: RUN_OK, workspace_id: WS, provider_cost_usd: '0.066405', llm_calls: 9 },
        { key: RUN_CANCELLED, workspace_id: WS, provider_cost_usd: '0.049000', llm_calls: 4 },
      ],
      creditsByRun: [{ key: RUN_OK, credits_charged: 3, charge_events: 1 }],
    });
    const svc = new UsageSummaryService(db, fakeLogger);

    const out = await svc.getSummary(USER, 'month', new Date('2026-08-29T12:00:00.000Z'));

    const ok = out.byRun.find((r) => r.key === RUN_OK)!;
    expect(ok.providerCostUsd).toBe('0.066405');
    expect(ok.creditsCharged).toBe(3);
    expect(ok.llmCalls).toBe(9);
    expect(ok.workspaceId).toBe(WS);

    // THE CANCELLED RUN. Real provider cost, no credits — the platform's loss,
    // stated rather than hidden in either direction.
    const cancelled = out.byRun.find((r) => r.key === RUN_CANCELLED)!;
    expect(cancelled.providerCostUsd).toBe('0.049000');
    expect(cancelled.creditsCharged).toBe(0);
    expect(cancelled.chargeEvents).toBe(0);
  });

  it('keeps a compute charge — credits with no provider cost — as its own row', async () => {
    const { db } = makeDb({
      creditsByWorkspace: [{ key: WS, credits_charged: 4, charge_events: 4 }],
    });
    const svc = new UsageSummaryService(db, fakeLogger);

    const out = await svc.getSummary(USER, 'week');

    expect(out.byWorkspace).toHaveLength(1);
    expect(out.byWorkspace[0]).toMatchObject({
      key: WS,
      providerCostUsd: '0.000000',
      llmCalls: 0,
      creditsCharged: 4,
      chargeEvents: 4,
    });
  });

  it('totals both columns off the DAY grouping, because every charge has a day', async () => {
    const { db } = makeDb({
      costByDay: [
        { key: '2026-08-29', workspace_id: null, provider_cost_usd: '0.066405', llm_calls: 9 },
        { key: '2026-08-28', workspace_id: null, provider_cost_usd: '0.031557', llm_calls: 5 },
      ],
      creditsByDay: [
        { key: '2026-08-29', credits_charged: 3, charge_events: 1 },
        { key: '2026-08-28', credits_charged: 2, charge_events: 2 },
      ],
    });
    const svc = new UsageSummaryService(db, fakeLogger);

    const out = await svc.getSummary(USER, 'month');

    // Summed as fixed-point, not as floats: 0.066405 + 0.031557 = 0.097962.
    expect(out.totals.providerCostUsd).toBe('0.097962');
    expect(out.totals.creditsCharged).toBe(5);
    expect(out.totals.llmCalls).toBe(14);
    expect(out.totals.chargeEvents).toBe(3);
    // Days read newest first.
    expect(out.byDay.map((d) => d.key)).toEqual(['2026-08-29', '2026-08-28']);
  });

  it('counts only CHARGE debits, never a reset discard or a rollover carry', async () => {
    const { db, sqls } = makeDb({});
    await new UsageSummaryService(db, fakeLogger).getSummary(USER, 'month');
    const creditQueries = sqls.filter((s) => s.includes('ledger_transactions'));
    expect(creditQueries).toHaveLength(3);
    for (const sql of creditQueries) {
      expect(sql).toContain("lt.direction = 'debit'");
      expect(sql).toContain('lt.transaction_type = ANY($3::text[])');
    }
    const types = vi.mocked(db.query).mock.calls.find(
      (c) => typeof c[0] === 'string' && (c[0] as string).includes('ledger_transactions'),
    )![1] as unknown[];
    expect(types[2]).toContain('compute_charge');
    expect(types[2]).toContain('generation_charge');
    expect(types[2]).not.toContain('monthly_credit_reset_discard');
    expect(types[2]).not.toContain('monthly_credit_rollover');
  });

  it('scopes every query to the calling user', async () => {
    const { db, sqls } = makeDb({});
    await new UsageSummaryService(db, fakeLogger).getSummary(USER, 'month');
    expect(sqls).toHaveLength(6);
    for (const sql of sqls) expect(sql).toMatch(/user_id = \$1/);
    for (const call of vi.mocked(db.query).mock.calls) {
      expect((call[1] as unknown[])[0]).toBe(USER);
    }
  });

  it('opens the window for the period, and leaves it open for `all`', async () => {
    const now = new Date('2026-08-29T12:00:00.000Z');
    const week = makeDb({});
    const out = await new UsageSummaryService(week.db, fakeLogger).getSummary(USER, 'week', now);
    expect(out.since).toBe('2026-08-22T12:00:00.000Z');
    expect(out.until).toBe(now.toISOString());

    const all = makeDb({});
    const outAll = await new UsageSummaryService(all.db, fakeLogger).getSummary(USER, 'all', now);
    expect(outAll.since).toBeNull();
    // The window is one nullable parameter, not a second copy of each query.
    for (const call of vi.mocked(all.db.query).mock.calls) {
      expect((call[1] as unknown[])[1]).toBeNull();
    }
  });

  it('files an unattributable charge rather than dropping it', async () => {
    const { db } = makeDb({
      creditsByWorkspace: [{ key: null, credits_charged: 7, charge_events: 1 }],
    });
    const out = await new UsageSummaryService(db, fakeLogger).getSummary(USER, 'month');
    expect(out.byWorkspace[0]!.key).toBe('(unattributed)');
    expect(out.byWorkspace[0]!.creditsCharged).toBe(7);
  });
});
