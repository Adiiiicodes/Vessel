// LlmUsageService — the credits-charged correlation added for cost/token
// reporting (matchNearestUsageEvent + its two orchestration wrappers). Uses a
// mocked pg Pool, no database required.
//
// persistFromEvent is covered separately in
// tests/unit/usage/llm-usage.service.test.ts — not duplicated here.

import { describe, it, expect, vi } from 'vitest';
import { LlmUsageService, matchNearestUsageEvent } from './llm-usage.service.js';
import type { UsageEventCandidate } from './llm-usage.repository.js';

const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

function candidate(
  over: Partial<UsageEventCandidate> & { id: string },
): UsageEventCandidate {
  return {
    actionType: 'full_web_app',
    creditsCharged: 0,
    billedVia: 'monthly',
    createdAt: '2026-01-01T00:00:00Z',
    ...over,
  };
}

describe('matchNearestUsageEvent (pure)', () => {
  it('returns unmatched when there are no candidates', () => {
    const result = matchNearestUsageEvent([], false, '2026-01-01T00:00:00Z');
    expect(result).toEqual({
      matched: false,
      ambiguous: false,
      creditsCharged: null,
      billedVia: null,
      actionType: null,
      usageEventId: null,
      source: null,
    });
  });

  it('filters by refinement-ness — a refinement generation only matches action_type=revision', () => {
    const candidates = [
      candidate({ id: 'a', actionType: 'full_web_app', creditsCharged: 40 }),
      candidate({ id: 'b', actionType: 'revision', creditsCharged: 10 }),
    ];
    const result = matchNearestUsageEvent(candidates, true, '2026-01-01T00:00:00Z');
    expect(result.matched).toBe(true);
    expect(result.usageEventId).toBe('b');
    expect(result.creditsCharged).toBe(10);
    expect(result.ambiguous).toBe(false);
  });

  it('picks the candidate nearest the target time and flags ambiguity when >1 candidate survives the filter', () => {
    const candidates = [
      candidate({ id: 'far', createdAt: '2026-01-01T01:00:00Z', creditsCharged: 1 }),
      candidate({ id: 'near', createdAt: '2026-01-01T00:00:30Z', creditsCharged: 2 }),
    ];
    const result = matchNearestUsageEvent(candidates, false, '2026-01-01T00:00:00Z');
    expect(result.usageEventId).toBe('near');
    expect(result.ambiguous).toBe(true);
  });

  it('is unambiguous when exactly one candidate survives the refinement filter', () => {
    const candidates = [candidate({ id: 'only', creditsCharged: 5 })];
    const result = matchNearestUsageEvent(candidates, false, '2026-01-01T00:00:00Z');
    expect(result).toMatchObject({
      matched: true,
      ambiguous: false,
      usageEventId: 'only',
      creditsCharged: 5,
    });
  });
});

describe('LlmUsageService.getBilledCreditsForGeneration', () => {
  it('returns unmatched WITHOUT querying the DB when there is no project/window', async () => {
    const pool = { query: vi.fn() };
    const svc = new LlmUsageService(pool as never, log as never);

    const result = await svc.getBilledCreditsForGeneration({
      projectId: null,
      userId: 'u1',
      isRefinement: false,
      firstCallAt: null,
      lastCallAt: null,
    });

    expect(result.matched).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('queries usage_events padded around the call window and matches', async () => {
    const rows = [
      {
        id: 'ue1',
        action_type: 'full_web_app',
        credits_charged: 40,
        billed_via: 'monthly',
        created_at: '2026-01-01T00:05:00Z',
      },
    ];
    const pool = {
      query: vi.fn(async (_sql: string, _params: unknown[]) => ({ rows, rowCount: rows.length })),
    };
    const svc = new LlmUsageService(pool as never, log as never);

    const result = await svc.getBilledCreditsForGeneration({
      projectId: 'p1',
      userId: 'u1',
      isRefinement: false,
      firstCallAt: '2026-01-01T00:00:00Z',
      lastCallAt: '2026-01-01T00:04:00Z',
    });

    expect(result).toMatchObject({ matched: true, creditsCharged: 40, usageEventId: 'ue1' });
    expect(pool.query).toHaveBeenCalledTimes(1);
    const [sql, params] = pool.query.mock.calls[0]!;
    expect(sql).toMatch(/FROM usage_events/);
    expect(params[0]).toBe('p1');
  });
});

describe('LlmUsageService.getBilledCreditsForGenerations (batch)', () => {
  it('does not cross-match a candidate to a generation whose window it falls outside', async () => {
    // Two generations far apart in time; ONE usage_events row sits near gen1
    // only. The batch query fetches everything in the union window, but each
    // generation must only match candidates inside its OWN sub-window.
    const rows = [
      {
        id: 'ue-gen1',
        action_type: 'full_web_app',
        credits_charged: 40,
        billed_via: 'monthly',
        created_at: '2026-01-01T00:05:00Z',
      },
    ];
    const pool = { query: vi.fn(async () => ({ rows, rowCount: rows.length })) };
    const svc = new LlmUsageService(pool as never, log as never);

    const result = await svc.getBilledCreditsForGenerations('p1', 'u1', [
      {
        generationId: 'gen1',
        isRefinement: false,
        firstCallAt: '2026-01-01T00:00:00Z',
        lastCallAt: '2026-01-01T00:04:00Z',
      },
      {
        generationId: 'gen2',
        isRefinement: false,
        firstCallAt: '2026-02-01T00:00:00Z',
        lastCallAt: '2026-02-01T00:04:00Z',
      },
    ]);

    expect(result.get('gen1')).toMatchObject({
      matched: true,
      usageEventId: 'ue-gen1',
      source: 'correlation',
    });
    expect(result.get('gen2')).toMatchObject({ matched: false });
    // A FIXED number of queries for the whole page — the exact generation_id
    // lookup plus the correlation fallback — never one per generation. Two
    // generations here; the count must not scale with that.
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  it('takes the exact generation_id row and never falls back to correlating it', async () => {
    // The exact lookup answers for gen1, so the correlation must not be asked
    // about it — this is the whole point of migration 058. gen2 has no exact
    // row and no window, so it stays unmatched.
    const pool = {
      query: vi.fn(async (sql: string) =>
        /generation_id = ANY/.test(sql)
          ? {
              rows: [
                {
                  generation_id: 'gen1',
                  id: 'ue-exact',
                  action_type: 'full_web_app',
                  credits_charged: 2,
                  billed_via: 'monthly',
                  created_at: '2026-01-01T00:20:00Z',
                },
              ],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 },
      ),
    };
    const svc = new LlmUsageService(pool as never, log as never);

    const result = await svc.getBilledCreditsForGenerations('p1', 'u1', [
      {
        generationId: 'gen1',
        // DELIBERATELY WRONG. This generation was billed `full_web_app`, and the
        // correlation filters on refinement-ness, so a `true` here used to make
        // it report "not matched" (the observed bug). An exact join has no such
        // failure mode, and this asserts the flag can no longer influence it.
        isRefinement: true,
        firstCallAt: '2026-01-01T00:00:00Z',
        lastCallAt: '2026-01-01T00:04:00Z',
      },
      { generationId: 'gen2', isRefinement: false, firstCallAt: null, lastCallAt: null },
    ]);

    expect(result.get('gen1')).toEqual({
      matched: true,
      ambiguous: false,
      creditsCharged: 2,
      billedVia: 'monthly',
      actionType: 'full_web_app',
      usageEventId: 'ue-exact',
      source: 'generation_id',
    });
    expect(result.get('gen2')).toMatchObject({ matched: false });
  });

  it('still looks for exact rows when no generation has a call window', async () => {
    // A generation with no ledger window used to be unanswerable. Its billing
    // row is now findable by generation_id alone.
    const pool = {
      query: vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [], rowCount: 0 })),
    };
    const svc = new LlmUsageService(pool as never, log as never);
    const result = await svc.getBilledCreditsForGenerations('p1', 'u1', [
      { generationId: 'gen1', isRefinement: false, firstCallAt: null, lastCallAt: null },
    ]);
    expect(result.get('gen1')).toMatchObject({ matched: false });
    // The exact lookup, and ONLY the exact lookup — there is no window to
    // correlate against, so the second query must not be issued.
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0]![0]).toMatch(/generation_id = ANY/);
  });
});

describe('LlmUsageService.getBilledCreditsForGeneration (exact)', () => {
  it('returns the generation_id row without running the correlation query', async () => {
    const pool = {
      query: vi.fn(async (_sql: string, _params?: unknown[]) => ({
        rows: [
          {
            id: 'ue-exact',
            action_type: 'full_web_app',
            credits_charged: 2,
            billed_via: 'monthly',
            created_at: '2026-01-01T00:20:00Z',
          },
        ],
        rowCount: 1,
      })),
    };
    const svc = new LlmUsageService(pool as never, log as never);

    const result = await svc.getBilledCreditsForGeneration({
      generationId: 'gen1',
      projectId: 'p1',
      userId: 'u1',
      // Wrong on purpose — see the batch test above.
      isRefinement: true,
      firstCallAt: '2026-01-01T00:00:00Z',
      lastCallAt: '2026-01-01T00:04:00Z',
    });

    expect(result).toMatchObject({
      matched: true,
      ambiguous: false,
      creditsCharged: 2,
      usageEventId: 'ue-exact',
      source: 'generation_id',
    });
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0]![0]).toMatch(/WHERE generation_id = \$1/);
  });

  it('falls back to the time-window correlation for a pre-058 row', async () => {
    // No generation_id on the row (billed before the column existed) ⇒ the
    // exact lookup finds nothing and the old heuristic still answers.
    const pool = {
      query: vi.fn(async (sql: string) =>
        /WHERE generation_id = \$1/.test(sql)
          ? { rows: [], rowCount: 0 }
          : {
              rows: [
                {
                  id: 'ue-legacy',
                  action_type: 'full_web_app',
                  credits_charged: 40,
                  billed_via: 'monthly',
                  created_at: '2026-01-01T00:05:00Z',
                },
              ],
              rowCount: 1,
            },
      ),
    };
    const svc = new LlmUsageService(pool as never, log as never);

    const result = await svc.getBilledCreditsForGeneration({
      generationId: 'gen-old',
      projectId: 'p1',
      userId: 'u1',
      isRefinement: false,
      firstCallAt: '2026-01-01T00:00:00Z',
      lastCallAt: '2026-01-01T00:04:00Z',
    });

    expect(result).toMatchObject({
      matched: true,
      usageEventId: 'ue-legacy',
      source: 'correlation',
    });
    expect(pool.query).toHaveBeenCalledTimes(2);
  });
});
