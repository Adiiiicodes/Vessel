// Asking the provider what it actually charged.
//
// The tests are mostly about POSTURE rather than arithmetic: this runs after a
// generation the user already has, so every failure mode has to degrade to "the
// row keeps the cost it already had". A reconciliation sweep that can throw, or
// that can burst requests onto the key serving live traffic, is worse than not
// having one.

import { describe, it, expect, vi } from 'vitest';
import {
  reconcileProviderCosts,
  reconcileProviderCostsInBackground,
  type ReconcileRepo,
} from './cost-reconciliation.js';

const log = { info: vi.fn(), warn: vi.fn() };

function makeRepo(
  pending: Array<{ callIndex: number; providerGenId: string }>,
): ReconcileRepo & { updates: Array<[string, number, string]> } {
  const updates: Array<[string, number, string]> = [];
  return {
    updates,
    getRowsPendingCostReconciliation: async (_gen: string, limit = 200) =>
      pending.slice(0, limit),
    updateReconciledCost: async (gen: string, idx: number, cost: string) => {
      updates.push([gen, idx, cost]);
      return 1;
    },
  };
}

/** A `fetch` returning OpenRouter's generation-detail shape. */
function okFetch(totalCostById: Record<string, number>): typeof fetch {
  return (async (url: string | URL) => {
    const id = new URL(String(url)).searchParams.get('id') ?? '';
    return {
      ok: true,
      json: async () => ({ data: { id, total_cost: totalCostById[id] } }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

const base = {
  generationId: 'gen-uuid-1',
  apiKey: 'sk-test',
  log,
  minIntervalMs: 0,
};

describe('reconcileProviderCosts', () => {
  it('replaces a table-derived cost with the provider billed figure', async () => {
    const repo = makeRepo([{ callIndex: -1, providerGenId: 'gen-abc' }]);
    const out = await reconcileProviderCosts({
      ...base,
      repo,
      fetchImpl: okFetch({ 'gen-abc': 0.000123456 }),
    });

    expect(out).toEqual({ candidates: 1, updated: 1, failed: 0 });
    // Six decimals as a STRING — the column is NUMERIC(14,6) and `pg` sends JS
    // numbers through a float path.
    expect(repo.updates).toEqual([['gen-uuid-1', -1, '0.000123']]);
  });

  it('looks up by the provider id, not by our own call index', async () => {
    const repo = makeRepo([{ callIndex: -7, providerGenId: 'gen-xyz' }]);
    const seen: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      seen.push(String(url));
      return { ok: true, json: async () => ({ data: { total_cost: 1 } }) } as unknown as Response;
    }) as unknown as typeof fetch;

    await reconcileProviderCosts({ ...base, repo, fetchImpl });
    expect(seen[0]).toContain('/generation?id=gen-xyz');
  });

  it('does nothing at all when the generation has no candidates', async () => {
    const repo = makeRepo([]);
    const fetchImpl = vi.fn();
    const out = await reconcileProviderCosts({
      ...base,
      repo,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out.candidates).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a non-200 leaves the row alone and is counted, not thrown', async () => {
    const repo = makeRepo([{ callIndex: -1, providerGenId: 'gen-abc' }]);
    const fetchImpl = (async () =>
      ({ ok: false, status: 404, json: async () => ({}) }) as unknown as Response) as unknown as typeof fetch;

    const out = await reconcileProviderCosts({ ...base, repo, fetchImpl });
    expect(out).toEqual({ candidates: 1, updated: 0, failed: 1 });
    expect(repo.updates).toHaveLength(0);
  });

  it('a network error leaves the row alone and is counted, not thrown', async () => {
    const repo = makeRepo([{ callIndex: -1, providerGenId: 'gen-abc' }]);
    const fetchImpl = (async () => {
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;

    const out = await reconcileProviderCosts({ ...base, repo, fetchImpl });
    expect(out).toEqual({ candidates: 1, updated: 0, failed: 1 });
  });

  it('a response with no cost field is a failure, never a zero write', async () => {
    // Writing 0 here would turn "we could not check" into "this call was free",
    // which is a different and false claim.
    const repo = makeRepo([{ callIndex: -1, providerGenId: 'gen-abc' }]);
    const fetchImpl = (async () =>
      ({ ok: true, json: async () => ({ data: { id: 'gen-abc' } }) }) as unknown as Response) as unknown as typeof fetch;

    const out = await reconcileProviderCosts({ ...base, repo, fetchImpl });
    expect(out.updated).toBe(0);
    expect(out.failed).toBe(1);
    expect(repo.updates).toHaveLength(0);
  });

  it('a repository failure degrades to a no-op summary', async () => {
    const repo: ReconcileRepo = {
      getRowsPendingCostReconciliation: async () => {
        throw new Error('db down');
      },
      updateReconciledCost: async () => 1,
    };
    const out = await reconcileProviderCosts({
      ...base,
      repo,
      fetchImpl: okFetch({}),
    });
    expect(out).toEqual({ candidates: 0, updated: 0, failed: 0 });
  });

  it('makes no request without an API key', async () => {
    const repo = makeRepo([{ callIndex: -1, providerGenId: 'gen-abc' }]);
    const fetchImpl = vi.fn();
    const out = await reconcileProviderCosts({
      ...base,
      apiKey: '',
      repo,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out.candidates).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('caps the number of lookups per generation', async () => {
    // A run with hundreds of side calls is not worth hundreds of best-effort
    // lookups. The cap is applied in SQL, so it takes a deterministic prefix.
    const pending = Array.from({ length: 40 }, (_, i) => ({
      callIndex: -(i + 1),
      providerGenId: `gen-${i}`,
    }));
    const repo = makeRepo(pending);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return { ok: true, json: async () => ({ data: { total_cost: 0.01 } }) } as unknown as Response;
    }) as unknown as typeof fetch;

    const out = await reconcileProviderCosts({ ...base, repo, fetchImpl, maxRows: 5 });
    expect(out.candidates).toBe(5);
    expect(calls).toBe(5);
  });

  it('rate-limits between requests so a sweep cannot 429 the live key', async () => {
    const repo = makeRepo([
      { callIndex: -1, providerGenId: 'a' },
      { callIndex: -2, providerGenId: 'b' },
      { callIndex: -3, providerGenId: 'c' },
    ]);
    const at: number[] = [];
    const fetchImpl = (async () => {
      at.push(Date.now());
      return { ok: true, json: async () => ({ data: { total_cost: 0.01 } }) } as unknown as Response;
    }) as unknown as typeof fetch;

    await reconcileProviderCosts({ ...base, repo, fetchImpl, minIntervalMs: 20 });
    expect(at).toHaveLength(3);
    // The FIRST request pays no delay — a single-row generation should not wait
    // for a burst that never happens.
    expect(at[2]! - at[0]!).toBeGreaterThanOrEqual(30);
  });

  it('the background wrapper never rejects', async () => {
    const repo: ReconcileRepo = {
      getRowsPendingCostReconciliation: async () => {
        throw new Error('db down');
      },
      updateReconciledCost: async () => 1,
    };
    expect(() =>
      reconcileProviderCostsInBackground({ ...base, repo, fetchImpl: okFetch({}) }),
    ).not.toThrow();
    // Let the microtask queue drain; an unhandled rejection would fail the run.
    await new Promise((r) => setTimeout(r, 10));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// DEEPINFRA ROUTE — there is nothing to reconcile, and asking is worse than
// useless.
//
// DeepInfra returns `usage.estimated_cost` on every response, so its rows are
// already written with cost_source='provider' — the exact number this sweep goes
// out to fetch. And `GET /generation?id=` is an OPENROUTER endpoint: with the
// route flipped, this loop would fire up to 50 requests per generation at a base
// URL that does not implement that path, using a DeepInfra key. Every one 404s,
// every one increments `failed`, and the summary line then reports a systemic
// failure when the truth is the work was already done.
// ─────────────────────────────────────────────────────────────────────────────
describe('DeepInfra route', () => {
  it('makes NO provider requests at all', async () => {
    const fetchImpl = vi.fn();
    const repo = makeRepo([{ callIndex: 0, providerGenId: 'chatcmpl-di-1' }]);
    const summary = await reconcileProviderCosts({
      generationId: 'g1',
      apiKey: 'di-key',
      repo,
      log,
      route: 'deepinfra',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    // Not even the candidate query runs — nothing about the answer could change.
    expect(summary).toEqual({ candidates: 0, updated: 0, failed: 0 });
    expect(repo.updates).toHaveLength(0);
  });

  it('does not report a failure for work that was never needed', async () => {
    log.info.mockClear();
    await reconcileProviderCosts({
      generationId: 'g1',
      apiKey: 'di-key',
      repo: makeRepo([{ callIndex: 0, providerGenId: 'chatcmpl-di-1' }]),
      log,
      route: 'deepinfra',
    });
    const events = log.info.mock.calls.map((c) => String((c as unknown[])[1]));
    expect(events).toContain('cost_reconcile_skipped_provider_authoritative');
    expect(events).not.toContain('cost_reconcile_complete');
  });

  it('still reconciles normally on the openrouter route', async () => {
    const repo = makeRepo([{ callIndex: 0, providerGenId: 'gen-1' }]);
    const summary = await reconcileProviderCosts({
      generationId: 'g1',
      apiKey: 'sk-or',
      repo,
      log,
      route: 'openrouter',
      fetchImpl: okFetch({ 'gen-1': 0.0042 }),
      minIntervalMs: 0,
    });
    expect(summary.updated).toBe(1);
    expect(repo.updates[0]![2]).toBe('0.004200');
  });
});
