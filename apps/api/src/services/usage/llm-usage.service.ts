// LLM usage service — persists the per-call ledger from code.generated events and
// serves the dashboard reads. Persistence is BEST-EFFORT: a failure here must never
// affect generation finalization or billing.
//
// Two kinds of "cost" live here and must never be presented as the same number:
//   - PROVIDER COST (`llm_call_events.cost_usd`) — what we paid OpenRouter/fal.ai.
//     Exact, SQL-summed, NUMERIC(14,6).
//   - CREDITS CHARGED (`usage_events.credits_charged`) — what the user was billed.
//     usage_events carries NO generation_id (it bills per action, not per ledger
//     row — see migrations 002/012), so there is no exact join from one
//     generation to one usage_events row. The per-generation figure below is
//     therefore a best-effort CORRELATION by project + call-time window +
//     refinement-type, not a foreign-key lookup, and every response says so.
//     The project-level total needs no such guesswork — it's an exact SUM.

import type { FastifyBaseLogger } from 'fastify';
import type { Pool } from 'pg';
import type { CodeGeneratedEvent, LlmCall } from '@vessel/shared';
import {
  LlmUsageRepository,
  type LlmCallRow,
  type GenerationUsageSummary,
  type GenerationTotals,
  type ProjectTotals,
  type UsageBreakdownRow,
  type CreditsChargedTotal,
  type UsageEventCandidate,
} from './llm-usage.repository.js';

function normalizeCost(raw: string | number | undefined | null): string {
  if (raw === undefined || raw === null) return '0';
  const n = Number(raw);
  return Number.isFinite(n) ? String(raw) : '0';
}

/** Named breakdown row for the API — `key` from the repository becomes `model`/`stage`. */
export interface NamedBreakdownRow {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: string;
}
export interface ModelBreakdownRow extends NamedBreakdownRow {
  model: string;
}
export interface StageBreakdownRow extends NamedBreakdownRow {
  stage: string;
}

/**
 * Result of correlating a generation to the usage_events row(s) that billed it.
 * `matched: false` means no usage_events row fell inside the correlation
 * window — this happens for generations that failed before billing, or ones
 * outside the window tolerance. `ambiguous: true` means more than one
 * candidate fell in the window (multiple actions on the same project close in
 * time); the nearest-in-time one is still returned as the best guess, but
 * callers should surface the ambiguity rather than presenting it as certain.
 */
export interface BilledCredits {
  matched: boolean;
  ambiguous: boolean;
  creditsCharged: number | null;
  billedVia: string | null;
  actionType: string | null;
  usageEventId: string | null;
  /**
   * How this figure was arrived at. `generation_id` is an exact join on
   * `usage_events.generation_id` (migration 058) and is never a guess;
   * `correlation` is the project + call-time-window fallback used for rows
   * billed before that column existed. Callers that must not present an
   * estimate as a fact can gate on this rather than on `matched` alone.
   */
  source: 'generation_id' | 'correlation' | null;
}

const UNMATCHED_CREDITS: BilledCredits = {
  matched: false,
  ambiguous: false,
  creditsCharged: null,
  billedVia: null,
  actionType: null,
  usageEventId: null,
  source: null,
};

/** Wrap the exact `usage_events.generation_id` hit as a BilledCredits. */
function exactMatch(row: UsageEventCandidate): BilledCredits {
  return {
    matched: true,
    // An exact join returns one row by construction — nothing to be unsure of.
    ambiguous: false,
    creditsCharged: row.creditsCharged,
    billedVia: row.billedVia,
    actionType: row.actionType,
    usageEventId: row.id,
    source: 'generation_id',
  };
}

/** Correlation window tolerance — see the module doc-comment above. */
const WINDOW_BEFORE_MS = 2 * 60 * 1000; // usage_events.created_at should never precede the first call
const WINDOW_AFTER_MS = 20 * 60 * 1000; // deduction happens seconds after the last call; generous margin

/**
 * Pick the usage_events candidate that best correlates to one generation:
 * same refinement-ness (action_type 'revision' iff isRefinement) and nearest
 * in time to the generation's last call. Pure function — no I/O — so it's
 * unit-testable without a database.
 */
export function matchNearestUsageEvent(
  candidates: readonly UsageEventCandidate[],
  isRefinement: boolean,
  targetTs: string,
): BilledCredits {
  const filtered = candidates.filter((c) =>
    isRefinement ? c.actionType === 'revision' : c.actionType !== 'revision',
  );
  if (filtered.length === 0) return { ...UNMATCHED_CREDITS };

  const target = new Date(targetTs).getTime();
  let best = filtered[0]!;
  let bestDist = Math.abs(new Date(best.createdAt).getTime() - target);
  for (const c of filtered.slice(1)) {
    const dist = Math.abs(new Date(c.createdAt).getTime() - target);
    if (dist < bestDist) {
      best = c;
      bestDist = dist;
    }
  }
  return {
    matched: true,
    ambiguous: filtered.length > 1,
    creditsCharged: best.creditsCharged,
    billedVia: best.billedVia,
    actionType: best.actionType,
    usageEventId: best.id,
    source: 'correlation',
  };
}

function toModelRow(r: UsageBreakdownRow): ModelBreakdownRow {
  return {
    model: r.key,
    calls: r.calls,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    totalTokens: r.totalTokens,
    costUsd: r.costUsd,
  };
}

function toStageRow(r: UsageBreakdownRow): StageBreakdownRow {
  return {
    stage: r.key,
    calls: r.calls,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    totalTokens: r.totalTokens,
    costUsd: r.costUsd,
  };
}

export class LlmUsageService {
  private readonly repo: LlmUsageRepository;

  constructor(
    db: Pool,
    private readonly log: FastifyBaseLogger,
  ) {
    this.repo = new LlmUsageRepository(db);
  }

  /**
   * Persist the per-call LLM ledger carried on a code.generated event. Idempotent
   * (replays are dropped on the (generation_id, call_index) unique index) and
   * best-effort (never throws to the caller).
   */
  async persistFromEvent(event: CodeGeneratedEvent): Promise<void> {
    const usage = event.llmUsage;
    const calls = usage?.calls;
    if (!usage || !calls || calls.length === 0) return;

    const rows: LlmCallRow[] = calls.map((c: LlmCall, i: number) => ({
      generation_id: String(event.generationId),
      project_id: c.project_id ?? (event.projectId ? String(event.projectId) : null),
      user_id: event.userId ? String(event.userId) : null,
      is_refinement: Boolean(event.isRefinement),
      call_index: i,
      agent: c.agent ?? null,
      provider: c.provider ?? null,
      model: c.model ?? 'unknown',
      input_tokens: c.input_tokens ?? 0,
      cached_input_tokens: c.cached_input_tokens ?? 0,
      cache_creation_tokens: c.cache_creation_tokens ?? 0,
      prompt_tokens: c.prompt_tokens ?? 0,
      completion_tokens: c.completion_tokens ?? 0,
      total_tokens: c.total_tokens ?? 0,
      cost_usd: normalizeCost(c.cost_usd),
      latency_ms: c.latency_ms ?? null,
      finish_reason: c.finish_reason ?? null,
      is_fallback: Boolean(c.is_fallback),
      call_ts: c.ts ?? null,
    }));

    try {
      const inserted = await this.repo.insertCallEvents(rows);
      this.log.info(
        {
          generationId: event.generationId,
          projectId: event.projectId,
          received: rows.length,
          inserted,
          truncated: Boolean(usage.callsTruncated),
          ledgerKey: usage.ledgerKey ?? null,
        },
        'llm_usage_persisted',
      );
    } catch (err) {
      // Swallow — usage analytics must never break the generation/billing path.
      this.log.error(
        { err, generationId: event.generationId },
        'llm_usage_persist_failed',
      );
    }
  }

  getGenerationLedger(
    generationId: string,
    userId?: string | null,
  ): Promise<LlmCallRow[]> {
    return this.repo.getCallsByGeneration(generationId, userId);
  }

  /** Full per-generation totals (provider cost side). See {@link GenerationTotals}. */
  getGenerationTotals(
    generationId: string,
    userId?: string | null,
  ): Promise<GenerationTotals> {
    return this.repo.getGenerationTotals(generationId, userId);
  }

  async getModelBreakdown(
    generationId: string,
    userId?: string | null,
  ): Promise<ModelBreakdownRow[]> {
    const rows = await this.repo.getModelBreakdownByGeneration(generationId, userId);
    return rows.map(toModelRow);
  }

  async getStageBreakdown(
    generationId: string,
    userId?: string | null,
  ): Promise<StageBreakdownRow[]> {
    const rows = await this.repo.getStageBreakdownByGeneration(generationId, userId);
    return rows.map(toStageRow);
  }

  getProjectGenerations(
    projectId: string,
    userId?: string | null,
    limit?: number,
  ): Promise<GenerationUsageSummary[]> {
    return this.repo.getGenerationSummariesByProject(projectId, userId, limit);
  }

  /** Project-wide totals (provider cost side) across every generation. */
  getProjectTotals(projectId: string, userId?: string | null): Promise<ProjectTotals> {
    return this.repo.getProjectTotals(projectId, userId);
  }

  async getProjectModelBreakdown(
    projectId: string,
    userId?: string | null,
  ): Promise<ModelBreakdownRow[]> {
    const rows = await this.repo.getModelBreakdownByProject(projectId, userId);
    return rows.map(toModelRow);
  }

  async getProjectStageBreakdown(
    projectId: string,
    userId?: string | null,
  ): Promise<StageBreakdownRow[]> {
    const rows = await this.repo.getStageBreakdownByProject(projectId, userId);
    return rows.map(toStageRow);
  }

  /** Exact total credits charged for a project — no correlation needed (see module doc). */
  getProjectCreditsCharged(
    projectId: string,
    userId?: string | null,
  ): Promise<CreditsChargedTotal> {
    return this.repo.getCreditsChargedTotalForProject(projectId, userId);
  }

  /**
   * Best-effort credits-charged correlation for ONE generation. Returns
   * {@link UNMATCHED_CREDITS} when the generation has no ledger window to
   * correlate against (no project, or no calls).
   */
  async getBilledCreditsForGeneration(params: {
    generationId?: string | null;
    projectId: string | null;
    userId: string | null;
    isRefinement: boolean;
    firstCallAt: string | null;
    lastCallAt: string | null;
  }): Promise<BilledCredits> {
    const { generationId, projectId, userId, isRefinement, firstCallAt, lastCallAt } = params;

    // EXACT FIRST. Anything billed since migration 058 carries the generation
    // id, so there is nothing to correlate — and nothing for a mislabelled
    // refinement flag to break, which is how this reported "not matched" for a
    // generation whose charge row was sitting two minutes away.
    if (generationId) {
      const exact = await this.repo
        .getUsageEventByGeneration(generationId, userId)
        .catch((err: unknown) => {
          this.log.warn({ err, generationId }, 'usage_event_exact_lookup_failed');
          return null;
        });
      if (exact) return exactMatch(exact);
    }

    if (!projectId || !firstCallAt || !lastCallAt) return { ...UNMATCHED_CREDITS };

    const fromTs = new Date(new Date(firstCallAt).getTime() - WINDOW_BEFORE_MS).toISOString();
    const toTs = new Date(new Date(lastCallAt).getTime() + WINDOW_AFTER_MS).toISOString();
    const candidates = await this.repo.getUsageEventCandidates(projectId, userId, fromTs, toTs);
    return matchNearestUsageEvent(candidates, isRefinement, lastCallAt);
  }

  /**
   * Batched version of {@link getBilledCreditsForGeneration} for a project
   * roll-up: fetches usage_events for the union of every generation's window
   * in ONE query, then matches each generation against its own (tighter)
   * sub-window in memory — avoids N+1 queries for an N-generation project.
   */
  async getBilledCreditsForGenerations(
    projectId: string,
    userId: string | null,
    generations: ReadonlyArray<
      Pick<GenerationUsageSummary, 'generationId' | 'isRefinement' | 'firstCallAt' | 'lastCallAt'>
    >,
  ): Promise<Map<string, BilledCredits>> {
    const result = new Map<string, BilledCredits>();

    // EXACT FIRST, in one query — see getBilledCreditsForGeneration. Whatever it
    // answers needs no window and no correlation at all.
    const exact = await this.repo
      .getUsageEventsByGenerations(
        generations.map((g) => g.generationId),
        userId,
      )
      .catch((err: unknown) => {
        this.log.warn({ err, projectId }, 'usage_event_exact_lookup_batch_failed');
        return new Map<string, UsageEventCandidate>();
      });
    for (const [generationId, row] of exact) result.set(generationId, exactMatch(row));

    const withWindow = generations.filter(
      (g) => !result.has(g.generationId) && g.firstCallAt && g.lastCallAt,
    );
    if (withWindow.length === 0) {
      // Answer for EVERY generation asked about, rather than returning a sparse
      // map the caller has to know to default. "No billing row" is a result.
      for (const g of generations) {
        if (!result.has(g.generationId)) result.set(g.generationId, { ...UNMATCHED_CREDITS });
      }
      return result;
    }

    const earliestFrom = Math.min(
      ...withWindow.map((g) => new Date(g.firstCallAt!).getTime() - WINDOW_BEFORE_MS),
    );
    const latestTo = Math.max(
      ...withWindow.map((g) => new Date(g.lastCallAt!).getTime() + WINDOW_AFTER_MS),
    );
    const candidates = await this.repo.getUsageEventCandidates(
      projectId,
      userId,
      new Date(earliestFrom).toISOString(),
      new Date(latestTo).toISOString(),
    );

    for (const g of generations) {
      // Already answered exactly above — never overwrite a fact with a guess.
      if (result.has(g.generationId)) continue;
      if (!g.firstCallAt || !g.lastCallAt) {
        result.set(g.generationId, { ...UNMATCHED_CREDITS });
        continue;
      }
      const from = new Date(g.firstCallAt).getTime() - WINDOW_BEFORE_MS;
      const to = new Date(g.lastCallAt).getTime() + WINDOW_AFTER_MS;
      const inWindow = candidates.filter((c) => {
        const t = new Date(c.createdAt).getTime();
        return t >= from && t <= to;
      });
      result.set(g.generationId, matchNearestUsageEvent(inWindow, g.isRefinement, g.lastCallAt));
    }
    return result;
  }
}
