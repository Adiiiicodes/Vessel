// LlmUsageRepository — DB-backed tests against a real Postgres, covering the
// SQL-aggregated totals/breakdowns (money precision) and the usage_events
// credits-charged reads added for cost/token reporting.
//
// Skipped when no TEST_DATABASE_URL/DATABASE_URL is configured (see
// ../../test-helpers/db.ts). llm_call_events and usage_events have no FK back
// to the projects-domain tables cleanup() truncates, so this file empties them
// itself before delegating to the shared helper.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { LlmUsageRepository, type LlmCallRow } from './llm-usage.repository.js';
import {
  createTestDbPool,
  createTestUser,
  cleanup,
  TEST_DB_URL,
} from '../../test-helpers/db.js';

async function createProject(pool: Pool, userId: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO projects (user_id, title, status) VALUES ($1, 'usage test', 'ready') RETURNING id`,
    [userId],
  );
  return rows[0]!.id;
}

function callRow(
  over: Partial<LlmCallRow> & { generation_id: string; call_index: number },
): LlmCallRow {
  return {
    project_id: null,
    user_id: null,
    is_refinement: false,
    agent: null,
    provider: 'openrouter',
    model: 'test-model',
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_tokens: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    cost_usd: '0',
    latency_ms: null,
    finish_reason: null,
    is_fallback: false,
    call_ts: null,
    ...over,
  };
}

describe.skipIf(!TEST_DB_URL)('LlmUsageRepository', () => {
  let pool: Pool;
  let userId: string;
  let projectId: string;
  let repo: LlmUsageRepository;

  beforeEach(async () => {
    pool = await createTestDbPool();
    userId = await createTestUser(pool);
    projectId = await createProject(pool, userId);
    repo = new LlmUsageRepository(pool);
  });

  afterEach(async () => {
    // Neither table has an FK into the projects-domain tables cleanup()
    // truncates, so empty them first (cleanup() also ends the pool).
    await pool.query('TRUNCATE TABLE llm_call_events, usage_events RESTART IDENTITY CASCADE');
    await cleanup(pool);
  });

  describe('getGenerationTotals', () => {
    it('reports hasData: false and a null costUsd for a generation with no ledger rows', async () => {
      const totals = await repo.getGenerationTotals('nonexistent-gen');
      expect(totals.hasData).toBe(false);
      expect(totals.numCalls).toBe(0);
      expect(totals.costUsd).toBeNull();
      expect(totals.isRefinement).toBeNull();
    });

    it('sums cost_usd in SQL without float precision loss across many sub-cent rows', async () => {
      const genId = randomUUID();
      // 37 rows of 0.000003 each — the kind of accumulation that reliably
      // reveals drift if summed as JS floats instead of Postgres NUMERIC.
      const rows: LlmCallRow[] = Array.from({ length: 37 }, (_, i) =>
        callRow({
          generation_id: genId,
          call_index: i,
          project_id: projectId,
          user_id: userId,
          cost_usd: '0.000003',
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        }),
      );
      await repo.insertCallEvents(rows);

      const totals = await repo.getGenerationTotals(genId, userId);
      expect(totals.hasData).toBe(true);
      expect(totals.numCalls).toBe(37);
      // 37 * 0.000003 = 0.000111 exactly.
      expect(totals.costUsd).toBe('0.000111');
      expect(totals.promptTokens).toBe(370);
      expect(totals.totalTokens).toBe(555);
    });

    it('scopes to userId and reports isRefinement from the ledger', async () => {
      const genId = randomUUID();
      const otherUserId = await createTestUser(pool);
      await repo.insertCallEvents([
        callRow({
          generation_id: genId,
          call_index: 0,
          project_id: projectId,
          user_id: userId,
          is_refinement: true,
          cost_usd: '0.05',
        }),
      ]);

      const scoped = await repo.getGenerationTotals(genId, userId);
      expect(scoped.hasData).toBe(true);
      expect(scoped.isRefinement).toBe(true);

      const wrongUser = await repo.getGenerationTotals(genId, otherUserId);
      expect(wrongUser.hasData).toBe(false);
    });

    it('THE REGRESSION: a fresh generation with a stray true row is not a refinement', async () => {
      // Production, generation d2c13c7d: 35 rows false (astra_plan/astra_build)
      // and 3 rows true (astra_repair, which had re-derived refinement-ness from
      // the session the BUILD turn had just persisted). `bool_or` let those 3
      // decide, so a first-ever generation was badged REFINEMENT — and the
      // credits correlation, which filters usage_events on action_type
      // 'revision', then reported "not matched" for a charge that existed.
      //
      // The rule is now "the earliest call by call_index wins": a pre-engine
      // side call, else the first engine turn. Both are tagged before the
      // generation can have written a session id of its own.
      const genId = randomUUID();
      await repo.insertCallEvents([
        callRow({
          generation_id: genId,
          call_index: -1,
          project_id: projectId,
          user_id: userId,
          is_refinement: false,
        }),
        callRow({
          generation_id: genId,
          call_index: 0,
          project_id: projectId,
          user_id: userId,
          is_refinement: false,
        }),
        callRow({
          generation_id: genId,
          call_index: 25,
          project_id: projectId,
          user_id: userId,
          is_refinement: true,
        }),
      ]);

      const totals = await repo.getGenerationTotals(genId, userId);
      expect(totals.isRefinement).toBe(false);

      const summaries = await repo.getGenerationSummariesByProject(projectId, userId);
      expect(summaries.find((s) => s.generationId === genId)?.isRefinement).toBe(false);
    });

    it('a real refinement stays one when only a SIDE call disagrees', async () => {
      // The mirror case, and the reason the rule keys off engine rows rather
      // than simply the lowest call_index. Production 5dfc2d2f: image_plan at
      // -1 was left at the default false while all ten engine rows recorded
      // true. Taking the earliest row of any kind would call this a fresh
      // generation — the same class of error in the opposite direction.
      const genId = randomUUID();
      await repo.insertCallEvents([
        callRow({
          generation_id: genId,
          call_index: -1,
          project_id: projectId,
          user_id: userId,
          is_refinement: false,
        }),
        callRow({
          generation_id: genId,
          call_index: 0,
          project_id: projectId,
          user_id: userId,
          is_refinement: true,
        }),
        callRow({
          generation_id: genId,
          call_index: 6,
          project_id: projectId,
          user_id: userId,
          is_refinement: true,
        }),
      ]);

      const totals = await repo.getGenerationTotals(genId, userId);
      expect(totals.isRefinement).toBe(true);

      const summaries = await repo.getGenerationSummariesByProject(projectId, userId);
      expect(summaries.find((s) => s.generationId === genId)?.isRefinement).toBe(true);
    });

    it('falls back to the earliest side call when a generation has no engine rows', async () => {
      const genId = randomUUID();
      await repo.insertCallEvents([
        callRow({
          generation_id: genId,
          call_index: -2,
          project_id: projectId,
          user_id: userId,
          is_refinement: true,
        }),
        callRow({
          generation_id: genId,
          call_index: -1,
          project_id: projectId,
          user_id: userId,
          is_refinement: true,
        }),
      ]);

      const totals = await repo.getGenerationTotals(genId, userId);
      expect(totals.isRefinement).toBe(true);
    });
  });

  describe('getStageBreakdownByGeneration', () => {
    it('groups untagged (NULL stage) rows together', async () => {
      const genId = randomUUID();
      await repo.insertCallEvents([
        callRow({ generation_id: genId, call_index: 0, project_id: projectId, cost_usd: '0.01' }),
        callRow({ generation_id: genId, call_index: 1, project_id: projectId, cost_usd: '0.02' }),
      ]);
      const byStage = await repo.getStageBreakdownByGeneration(genId);
      expect(byStage).toHaveLength(1);
      expect(byStage[0]!.key).toBe('untagged');
      expect(byStage[0]!.calls).toBe(2);
      expect(byStage[0]!.costUsd).toBe('0.03');
    });
  });

  describe('getModelBreakdownByGeneration', () => {
    it('groups by model, sums cost/tokens per model, and orders by cost DESC', async () => {
      const genId = randomUUID();
      await repo.insertCallEvents([
        callRow({
          generation_id: genId,
          call_index: 0,
          model: 'model-a',
          cost_usd: '0.10',
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
        }),
        callRow({
          generation_id: genId,
          call_index: 1,
          model: 'model-a',
          cost_usd: '0.05',
          prompt_tokens: 50,
          completion_tokens: 10,
          total_tokens: 60,
        }),
        callRow({
          generation_id: genId,
          call_index: 2,
          model: 'model-b',
          cost_usd: '0.20',
          prompt_tokens: 200,
          completion_tokens: 40,
          total_tokens: 240,
        }),
      ]);
      const byModel = await repo.getModelBreakdownByGeneration(genId);
      expect(byModel).toHaveLength(2);
      expect(byModel[0]).toMatchObject({ key: 'model-b', calls: 1, costUsd: '0.20' });
      expect(byModel[1]).toMatchObject({
        key: 'model-a',
        calls: 2,
        costUsd: '0.15',
        promptTokens: 150,
        totalTokens: 180,
      });
    });
  });

  describe('getProjectTotals / getGenerationSummariesByProject', () => {
    it('rolls up multiple generations and tags each with isRefinement', async () => {
      const gen1 = randomUUID();
      const gen2 = randomUUID();
      await repo.insertCallEvents([
        callRow({
          generation_id: gen1,
          call_index: 0,
          project_id: projectId,
          user_id: userId,
          is_refinement: false,
          cost_usd: '1.000000',
        }),
        callRow({
          generation_id: gen2,
          call_index: 0,
          project_id: projectId,
          user_id: userId,
          is_refinement: true,
          cost_usd: '0.250000',
        }),
      ]);

      const totals = await repo.getProjectTotals(projectId, userId);
      expect(totals.hasData).toBe(true);
      expect(totals.numGenerations).toBe(2);
      expect(totals.costUsd).toBe('1.250000');

      const summaries = await repo.getGenerationSummariesByProject(projectId, userId);
      const byId = new Map(summaries.map((s) => [s.generationId, s]));
      expect(byId.get(gen1)?.isRefinement).toBe(false);
      expect(byId.get(gen2)?.isRefinement).toBe(true);
    });

    it('reports hasData: false for a project with no ledger rows', async () => {
      const totals = await repo.getProjectTotals(projectId, userId);
      expect(totals.hasData).toBe(false);
      expect(totals.costUsd).toBeNull();
    });
  });

  describe('credits charged (usage_events)', () => {
    async function insertUsageEvent(over: {
      actionType: string;
      creditsCharged: number;
      createdAt: string;
    }): Promise<string> {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO usage_events
           (id, user_id, project_id, action_type, base_credits, credits_charged, billed_via, created_at)
         VALUES (uuid_generate_v4(), $1, $2, $3, $4, $4, 'monthly', $5)
         RETURNING id`,
        [userId, projectId, over.actionType, over.creditsCharged, over.createdAt],
      );
      return rows[0]!.id;
    }

    it('sums the exact project-wide credits charged, independent of any generation window', async () => {
      await insertUsageEvent({
        actionType: 'full_web_app',
        creditsCharged: 40,
        createdAt: '2026-01-01T00:00:00Z',
      });
      await insertUsageEvent({
        actionType: 'revision',
        creditsCharged: 10,
        createdAt: '2026-01-02T00:00:00Z',
      });

      const total = await repo.getCreditsChargedTotalForProject(projectId, userId);
      expect(total.creditsCharged).toBe(50);
      expect(total.numEvents).toBe(2);
    });

    it('returns usage_events candidates only inside the requested time window', async () => {
      await insertUsageEvent({
        actionType: 'full_web_app',
        creditsCharged: 40,
        createdAt: '2026-01-01T00:05:00Z',
      });
      await insertUsageEvent({
        actionType: 'full_web_app',
        creditsCharged: 99,
        createdAt: '2026-01-05T00:00:00Z',
      });

      const candidates = await repo.getUsageEventCandidates(
        projectId,
        userId,
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:10:00Z',
      );
      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.creditsCharged).toBe(40);
    });
  });
});
