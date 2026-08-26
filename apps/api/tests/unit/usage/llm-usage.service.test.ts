// LlmUsageService.persistFromEvent — maps event.llmUsage.calls → per-call rows,
// bulk-inserts idempotently, and is best-effort (never throws to the consumer).

import { describe, it, expect, vi } from 'vitest';
import { LlmUsageService } from '../../../src/services/usage/llm-usage.service.js';
import { LLM_CALL_COLUMN_COUNT } from '../../../src/services/usage/llm-usage.repository.js';

// Derived from the repository, not hand-copied: this was `const COLS = 19` with
// a "keep in sync" comment, and it silently went stale the moment the ledger
// gained its `stage` and `units` columns.
const COLS = LLM_CALL_COLUMN_COUNT;

function makePool() {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      return { rowCount: /INSERT INTO/.test(sql) ? params.length / COLS : 0, rows: [] };
    }),
  };
  return { pool, queries };
}

const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

function event(over: Record<string, unknown> = {}) {
  return {
    projectId: 'proj1',
    userId: 'user1',
    generationId: 'gen1',
    isRefinement: false,
    llmUsage: {
      numLlmCalls: 2,
      calls: [
        {
          agent: 'frontend-agent',
          provider: 'openrouter',
          model: 'anthropic/claude-sonnet-4.6',
          prompt_tokens: 1000,
          completion_tokens: 200,
          total_tokens: 1200,
          cost_usd: '0.0123',
          cached_input_tokens: 200,
          latency_ms: 1500,
          finish_reason: 'stop',
          is_fallback: false,
          ts: '2026-06-14T18:00:00Z',
        },
        {
          agent: 'planner-agent',
          provider: 'openrouter',
          model: 'deepseek/deepseek-v3',
          prompt_tokens: 500,
          completion_tokens: 100,
          total_tokens: 600,
          cost_usd: '0.0007',
          is_fallback: true,
        },
      ],
    },
    ...over,
  };
}

describe('LlmUsageService.persistFromEvent', () => {
  it('maps the per-call ledger to rows and bulk-inserts idempotently', async () => {
    const { pool, queries } = makePool();
    const svc = new LlmUsageService(pool as never, log as never);

    await svc.persistFromEvent(event() as never);

    expect(pool.query).toHaveBeenCalledTimes(1);
    const { sql, params } = queries[0];
    expect(sql).toMatch(/INSERT INTO llm_call_events/);
    expect(sql).toMatch(/ON CONFLICT \(generation_id, call_index\) DO NOTHING/);
    expect(params.length).toBe(2 * COLS);
    // Row 0: generation_id, project_id, user_id, is_refinement, call_index, agent, provider, model
    expect(params.slice(0, 8)).toEqual([
      'gen1',
      'proj1',
      'user1',
      false,
      0,
      'frontend-agent',
      'openrouter',
      'anthropic/claude-sonnet-4.6',
    ]);
    expect(params[14]).toBe('0.0123'); // cost_usd preserved as decimal string
    // Row 1: call_index = 1, is_fallback = true
    expect(params[COLS + 4]).toBe(1);
    expect(params[COLS + 17]).toBe(true);
  });

  it('no-ops when the event carries no llmUsage', async () => {
    const { pool } = makePool();
    const svc = new LlmUsageService(pool as never, log as never);
    await svc.persistFromEvent({
      projectId: 'p',
      userId: 'u',
      generationId: 'g',
      isRefinement: false,
    } as never);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('is best-effort — swallows DB errors', async () => {
    const pool = {
      query: vi.fn(async () => {
        throw new Error('db down');
      }),
    };
    const svc = new LlmUsageService(pool as never, log as never);
    await expect(svc.persistFromEvent(event() as never)).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalled();
  });
});
