// LLM usage repository — per-call ledger persistence + dashboard reads.
// Uses pg Pool with parameterized queries. Inserts are idempotent on
// (generation_id, call_index) so replayed code.generated events never duplicate.

import type { Pool } from 'pg';

/** One per-call row as persisted (snake_case mirrors the DB + Anton ledger). */
export interface LlmCallRow {
  generation_id: string;
  project_id: string | null;
  user_id: string | null;
  is_refinement: boolean;
  call_index: number;
  agent: string | null;
  provider: string | null;
  model: string;
  input_tokens: number;
  cached_input_tokens: number;
  cache_creation_tokens: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_usd: string; // decimal string
  latency_ms: number | null;
  finish_reason: string | null;
  is_fallback: boolean;
  call_ts: string | null;
  /**
   * Which part of the system made this call (migration 057). Null for rows
   * written before the column existed, and for any writer that has not been
   * taught to tag itself — the breakdown reports those as untagged rather than
   * folding them into a named stage.
   */
  stage?: string | null | undefined;
  /** Quantity for non-token spend (clips, images). Null for LLM calls. */
  units?: number | null | undefined;
  /**
   * PROVIDER TRUTH (migration 059). Everything above is what we ASKED FOR;
   * these four are what the provider says it DID. The distinction is not
   * academic — `model` is stamped from config, which is how seven days of
   * Sonnet-billed plan turns were recorded as deepseek-v4-pro.
   *
   * All optional/nullable: engine rows genuinely cannot fill the first three in
   * (opencode's step-finish part carries no provider identity — see migration
   * 059's header), and NULL is the honest answer for an unknown.
   */
  /** OpenRouter's own id for the call (`gen-...`). Lookup key for reconciliation. */
  provider_gen_id?: string | null | undefined;
  /** The UPSTREAM that served it ('DeepSeek', 'StreamLake'). Not the gateway. */
  provider_name?: string | null | undefined;
  /** The model the RESPONSE says it used — may differ from `model` on a routed fallback. */
  served_model?: string | null | undefined;
  /** Where cost_usd came from. See {@link CostSource}. */
  cost_source?: CostSource | null | undefined;
}

/**
 * Provenance of a ledger row's `cost_usd`.
 *
 * `'provider'` is the provider's own billed figure (OpenRouter `usage.cost`,
 * requested via `usage: {include: true}`) and is authoritative. `'table'` is our
 * rate-table arithmetic — correct only insofar as the rate table and the model
 * attribution are correct, which is exactly the assumption that failed.
 * `'reconciled'` was filled in afterwards from `GET /api/v1/generation`.
 * `'unknown'` means the provider reported nothing and the row stores zero rather
 * than a guess.
 */
export type CostSource = 'provider' | 'table' | 'reconciled' | 'unknown';

export interface GenerationUsageSummary {
  generationId: string;
  projectId: string | null;
  userId: string | null;
  /** All calls in one generation share one is_refinement value — false when the generation has no rows. */
  isRefinement: boolean;
  numCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: string;
  firstCallAt: string | null;
  lastCallAt: string | null;
}

/**
 * Full per-generation aggregate (provider cost side only — see
 * {@link BilledCredits} in llm-usage.service.ts for the credits-charged side).
 * `hasData: false` means the generation has NO ledger rows at all — every
 * numeric field but `numCalls` is then a stand-in zero/null and MUST NOT be
 * rendered as "$0.00": that reads as "this cost nothing", which is a
 * different (and false) claim from "we recorded nothing for this".
 */
export interface GenerationTotals {
  generationId: string;
  projectId: string | null;
  hasData: boolean;
  /** null when hasData is false — we don't know, not "false". */
  isRefinement: boolean | null;
  numCalls: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Decimal string, SQL-summed (NUMERIC), never a JS float accumulation. Null iff !hasData. */
  costUsd: string | null;
  firstCallAt: string | null;
  lastCallAt: string | null;
}

/** Project-wide aggregate across every generation's ledger rows. */
export interface ProjectTotals {
  projectId: string;
  hasData: boolean;
  numGenerations: number;
  numCalls: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: string | null;
}

/**
 * One row of a "where did the money go" breakdown, grouped either by `stage`
 * (which part of the system made the call — astra_build, brief_expander, ...;
 * 'untagged' for rows written before migration 057's `stage` column, or for
 * any row nobody has tagged) or by `model`.
 */
export interface UsageBreakdownRow {
  key: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: string;
}

/** Exact total of what the USER WAS CHARGED for a project (from usage_events). */
export interface CreditsChargedTotal {
  creditsCharged: number;
  numEvents: number;
}

/**
 * One usage_events row in a time window — a CANDIDATE for correlating to a
 * generation. usage_events carries no generation_id (see llm-usage.service.ts
 * for why), so this is deliberately not called a "match" here.
 */
export interface UsageEventCandidate {
  id: string;
  actionType: string;
  creditsCharged: number;
  billedVia: string;
  createdAt: string;
}

const COLS = [
  'generation_id',
  'project_id',
  'user_id',
  'is_refinement',
  'call_index',
  'agent',
  'provider',
  'model',
  'input_tokens',
  'cached_input_tokens',
  'cache_creation_tokens',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'cost_usd',
  'latency_ms',
  'finish_reason',
  'is_fallback',
  'call_ts',
  'stage',
  'units',
  'provider_gen_id',
  'provider_name',
  'served_model',
  'cost_source',
] as const;

/**
 * How many columns one ledger row binds.
 *
 * Exported because a test was asserting the INSERT's parameter count against a
 * hand-copied `const COLS = 19` with a "keep in sync" comment — which is a
 * promise, not a mechanism, and it duly broke the moment two columns were added.
 * Derived from the array so it cannot drift again.
 */
export const LLM_CALL_COLUMN_COUNT = COLS.length;

// Keep each INSERT well under Postgres' 65535-bound parameter limit.
const INSERT_CHUNK_ROWS = 400;

export class LlmUsageRepository {
  constructor(private readonly db: Pool) {}

  /** Idempotent bulk insert of per-call rows. Returns the number inserted. */
  async insertCallEvents(rows: LlmCallRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    let inserted = 0;
    for (let i = 0; i < rows.length; i += INSERT_CHUNK_ROWS) {
      const chunk = rows.slice(i, i + INSERT_CHUNK_ROWS);
      const values: unknown[] = [];
      const tuples = chunk.map((r, idx) => {
        const base = idx * COLS.length;
        values.push(
          r.generation_id,
          r.project_id,
          r.user_id,
          r.is_refinement,
          r.call_index,
          r.agent,
          r.provider,
          r.model,
          r.input_tokens,
          r.cached_input_tokens,
          r.cache_creation_tokens,
          r.prompt_tokens,
          r.completion_tokens,
          r.total_tokens,
          r.cost_usd,
          r.latency_ms,
          r.finish_reason,
          r.is_fallback,
          r.call_ts,
          r.stage ?? null,
          r.units ?? null,
          r.provider_gen_id ?? null,
          r.provider_name ?? null,
          r.served_model ?? null,
          r.cost_source ?? null,
        );
        const ph = COLS.map((_, c) => `$${base + c + 1}`).join(', ');
        return `(${ph})`;
      });
      const res = await this.db.query(
        `INSERT INTO llm_call_events (${COLS.join(', ')})
         VALUES ${tuples.join(', ')}
         ON CONFLICT (generation_id, call_index) DO NOTHING`,
        values,
      );
      inserted += res.rowCount ?? 0;
    }
    return inserted;
  }

  /**
   * Full per-call ledger for one generation, in call order. Scoped to ``userId``
   * (multi-tenant safety) when provided — a user only sees their own usage.
   */
  async getCallsByGeneration(
    generationId: string,
    userId?: string | null,
  ): Promise<LlmCallRow[]> {
    const params: unknown[] = [generationId];
    let scope = '';
    if (userId) {
      params.push(userId);
      scope = ` AND user_id = $${params.length}`;
    }
    const res = await this.db.query(
      `SELECT generation_id, project_id, user_id, is_refinement, call_index,
              agent, stage, provider, model, input_tokens, cached_input_tokens,
              cache_creation_tokens, prompt_tokens, completion_tokens, total_tokens,
              cost_usd::text AS cost_usd, latency_ms, finish_reason, is_fallback, call_ts,
              -- Provider truth (migration 059). Selected explicitly rather than
              -- left out: "which upstream served this and what did it charge"
              -- is the question the ledger exists to answer, and a column the
              -- dashboard cannot see is a column nobody checks.
              provider_gen_id, provider_name, served_model, cost_source
         FROM llm_call_events
        WHERE generation_id = $1${scope}
        ORDER BY call_index ASC`,
      params,
    );
    return res.rows as LlmCallRow[];
  }

  // ─── Provider-cost reconciliation (migration 059) ───────────────────────────

  /**
   * Rows of one generation that CAN be reconciled and have not been: they carry
   * a provider-side id, and their `cost_usd` is still our own arithmetic (or
   * nothing at all) rather than the provider's billed figure.
   *
   * `cost_source = 'provider'` rows are excluded because the provider already
   * told us at call time — re-asking would spend a request to learn what we
   * recorded. `'reconciled'` rows are excluded because it has already happened.
   */
  async getRowsPendingCostReconciliation(
    generationId: string,
    limit = 200,
  ): Promise<Array<{ callIndex: number; providerGenId: string }>> {
    const res = await this.db.query<{ call_index: number; provider_gen_id: string }>(
      `SELECT call_index, provider_gen_id
         FROM llm_call_events
        WHERE generation_id = $1
          AND provider_gen_id IS NOT NULL
          AND (cost_source IS NULL OR cost_source NOT IN ('provider', 'reconciled'))
        ORDER BY call_index ASC
        LIMIT $2`,
      [generationId, limit],
    );
    return res.rows.map((r) => ({ callIndex: r.call_index, providerGenId: r.provider_gen_id }));
  }

  /**
   * Write a reconciled cost onto one row and mark where it came from.
   *
   * Scoped by `(generation_id, call_index)` — the ledger's unique key — so this
   * can never touch a row belonging to another generation. `cost_usd` is passed
   * as a DECIMAL STRING for the same reason the inserts do: `pg` sends JS
   * numbers through a float path and these values live in the sixth decimal.
   */
  async updateReconciledCost(
    generationId: string,
    callIndex: number,
    costUsd: string,
  ): Promise<number> {
    const params: unknown[] = [generationId, callIndex, costUsd];
    const res = await this.db.query(
      `UPDATE llm_call_events
          SET cost_usd = $3::numeric, cost_source = 'reconciled'
        WHERE generation_id = $1 AND call_index = $2`,
      params,
    );
    return res.rowCount ?? 0;
  }

  /** Per-generation roll-up for a project (most recent first), scoped to userId. */
  async getGenerationSummariesByProject(
    projectId: string,
    userId?: string | null,
    limit = 50,
  ): Promise<GenerationUsageSummary[]> {
    const params: unknown[] = [projectId];
    let scope = '';
    if (userId) {
      params.push(userId);
      scope = ` AND user_id = $${params.length}`;
    }
    params.push(limit);
    const res = await this.db.query<{
      generation_id: string;
      project_id: string | null;
      user_id: string | null;
      is_refinement: boolean;
      num_calls: number;
      prompt_tokens: string | null;
      completion_tokens: string | null;
      total_tokens: string | null;
      cost_usd: string | null;
      first_call_at: string | null;
      last_call_at: string | null;
    }>(
      `SELECT generation_id,
              MAX(project_id)               AS project_id,
              MAX(user_id)                  AS user_id,
              -- First ENGINE turn, not bool_or — see getGenerationTotals.
              COALESCE(
                (ARRAY_AGG(is_refinement ORDER BY (call_index < 0), call_index))[1],
                false
              ) AS is_refinement,
              COUNT(*)::int                 AS num_calls,
              SUM(prompt_tokens)::bigint    AS prompt_tokens,
              SUM(completion_tokens)::bigint AS completion_tokens,
              SUM(total_tokens)::bigint     AS total_tokens,
              SUM(cost_usd)::text           AS cost_usd,
              MIN(created_at)               AS first_call_at,
              MAX(created_at)               AS last_call_at
         FROM llm_call_events
        WHERE project_id = $1${scope}
        GROUP BY generation_id
        ORDER BY MAX(created_at) DESC
        LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((r) => ({
      generationId: r.generation_id,
      projectId: r.project_id,
      userId: r.user_id,
      isRefinement: r.is_refinement,
      numCalls: Number(r.num_calls),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      totalTokens: Number(r.total_tokens),
      costUsd: r.cost_usd ?? '0',
      firstCallAt: r.first_call_at,
      lastCallAt: r.last_call_at,
    }));
  }

  /**
   * Full per-generation totals — SQL-summed (never JS-float-accumulated), so
   * `costUsd` is exact regardless of row count. `hasData: false` when the
   * generation has no ledger rows at all (COUNT(*) still returns one row of
   * NULLs/zero from a GROUP-BY-less aggregate on an empty set — that's the
   * signal, not an absent row).
   */
  async getGenerationTotals(
    generationId: string,
    userId?: string | null,
  ): Promise<GenerationTotals> {
    const params: unknown[] = [generationId];
    let scope = '';
    if (userId) {
      params.push(userId);
      scope = ` AND user_id = $${params.length}`;
    }
    const res = await this.db.query<{
      project_id: string | null;
      num_calls: number;
      is_refinement: boolean;
      input_tokens: string | null;
      cached_input_tokens: string | null;
      cache_creation_tokens: string | null;
      prompt_tokens: string | null;
      completion_tokens: string | null;
      total_tokens: string | null;
      cost_usd: string | null;
      first_call_at: string | null;
      last_call_at: string | null;
    }>(
      `SELECT MAX(project_id)                          AS project_id,
              COUNT(*)::int                             AS num_calls,
              -- THE FIRST ENGINE TURN WINS, not bool_or.
              --
              -- Refinement-ness belongs to the generation, but there is no
              -- generations table to read it from, so it is reconstructed from
              -- the rows. bool_or let ONE disagreeing row decide, and
              -- disagreeing rows happened in BOTH directions:
              --
              --   d2c13c7d (fresh)  35 rows false, 3 astra_repair rows true —
              --                     those repairs re-derived refinement-ness
              --                     from the session the build turn had just
              --                     persisted. bool_or said true, so generation
              --                     1 was badged REFINEMENT and, because the
              --                     credits correlation then filters
              --                     usage_events for action_type revision, its
              --                     billing row read as "not matched".
              --   5dfc2d2f (refine) 10 engine rows true, 1 image_plan row false
              --                     — the refine path's side calls were left at
              --                     the default.
              --
              -- Engine rows (call_index >= 0) are the reliable ones: the tag is
              -- stated by the caller and latched for the whole generation. The
              -- (call_index < 0) sort key puts them first, since false sorts
              -- before true, so the build turn at index 0 answers. A generation
              -- with nothing but side calls falls through to its earliest side
              -- call rather than to a default.
              COALESCE(
                (ARRAY_AGG(is_refinement ORDER BY (call_index < 0), call_index))[1],
                false
              ) AS is_refinement,
              COALESCE(SUM(input_tokens), 0)::bigint    AS input_tokens,
              COALESCE(SUM(cached_input_tokens), 0)::bigint AS cached_input_tokens,
              COALESCE(SUM(cache_creation_tokens), 0)::bigint AS cache_creation_tokens,
              COALESCE(SUM(prompt_tokens), 0)::bigint   AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
              COALESCE(SUM(total_tokens), 0)::bigint    AS total_tokens,
              SUM(cost_usd)::text                       AS cost_usd,
              MIN(COALESCE(call_ts, created_at))        AS first_call_at,
              MAX(COALESCE(call_ts, created_at))        AS last_call_at
         FROM llm_call_events
        WHERE generation_id = $1${scope}`,
      params,
    );
    const r = res.rows[0]!;
    const hasData = r.num_calls > 0;
    return {
      generationId,
      projectId: r.project_id,
      hasData,
      isRefinement: hasData ? r.is_refinement : null,
      numCalls: r.num_calls,
      inputTokens: Number(r.input_tokens ?? 0),
      cachedInputTokens: Number(r.cached_input_tokens ?? 0),
      cacheCreationTokens: Number(r.cache_creation_tokens ?? 0),
      promptTokens: Number(r.prompt_tokens ?? 0),
      completionTokens: Number(r.completion_tokens ?? 0),
      totalTokens: Number(r.total_tokens ?? 0),
      costUsd: hasData ? (r.cost_usd ?? '0') : null,
      firstCallAt: r.first_call_at,
      lastCallAt: r.last_call_at,
    };
  }

  /**
   * Project-wide totals across every generation's ledger rows — the same
   * SQL-summed precision guarantee as {@link getGenerationTotals}.
   */
  async getProjectTotals(projectId: string, userId?: string | null): Promise<ProjectTotals> {
    const params: unknown[] = [projectId];
    let scope = '';
    if (userId) {
      params.push(userId);
      scope = ` AND user_id = $${params.length}`;
    }
    const res = await this.db.query<{
      num_generations: number;
      num_calls: number;
      input_tokens: string | null;
      cached_input_tokens: string | null;
      cache_creation_tokens: string | null;
      prompt_tokens: string | null;
      completion_tokens: string | null;
      total_tokens: string | null;
      cost_usd: string | null;
    }>(
      `SELECT COUNT(DISTINCT generation_id)::int        AS num_generations,
              COUNT(*)::int                              AS num_calls,
              COALESCE(SUM(input_tokens), 0)::bigint     AS input_tokens,
              COALESCE(SUM(cached_input_tokens), 0)::bigint AS cached_input_tokens,
              COALESCE(SUM(cache_creation_tokens), 0)::bigint AS cache_creation_tokens,
              COALESCE(SUM(prompt_tokens), 0)::bigint    AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
              COALESCE(SUM(total_tokens), 0)::bigint     AS total_tokens,
              SUM(cost_usd)::text                        AS cost_usd
         FROM llm_call_events
        WHERE project_id = $1${scope}`,
      params,
    );
    const r = res.rows[0]!;
    const hasData = r.num_calls > 0;
    return {
      projectId,
      hasData,
      numGenerations: r.num_generations,
      numCalls: r.num_calls,
      inputTokens: Number(r.input_tokens ?? 0),
      cachedInputTokens: Number(r.cached_input_tokens ?? 0),
      cacheCreationTokens: Number(r.cache_creation_tokens ?? 0),
      promptTokens: Number(r.prompt_tokens ?? 0),
      completionTokens: Number(r.completion_tokens ?? 0),
      totalTokens: Number(r.total_tokens ?? 0),
      costUsd: hasData ? (r.cost_usd ?? '0') : null,
    };
  }

  /** Per-model totals for a generation (dashboard breakdown), scoped to userId. */
  async getModelBreakdownByGeneration(
    generationId: string,
    userId?: string | null,
  ): Promise<UsageBreakdownRow[]> {
    return this.breakdownBy('model', 'generation_id', generationId, userId);
  }

  /**
   * Per-stage totals for a generation — which part of the system spent the
   * money (astra_build, brief_expander, media_video, ...). Rows written before
   * migration 057 (or never tagged) group under 'untagged' rather than being
   * silently dropped — the `stage` column is nullable by design (see that
   * migration's comment), so NULL is a real, expected value here, not a bug.
   */
  async getStageBreakdownByGeneration(
    generationId: string,
    userId?: string | null,
  ): Promise<UsageBreakdownRow[]> {
    return this.breakdownBy('stage', 'generation_id', generationId, userId);
  }

  /** Per-model totals across every generation in a project. */
  async getModelBreakdownByProject(
    projectId: string,
    userId?: string | null,
  ): Promise<UsageBreakdownRow[]> {
    return this.breakdownBy('model', 'project_id', projectId, userId);
  }

  /** Per-stage totals across every generation in a project. */
  async getStageBreakdownByProject(
    projectId: string,
    userId?: string | null,
  ): Promise<UsageBreakdownRow[]> {
    return this.breakdownBy('stage', 'project_id', projectId, userId);
  }

  /** Shared GROUP BY implementation for the model/stage breakdowns above. */
  private async breakdownBy(
    column: 'model' | 'stage',
    scopeColumn: 'generation_id' | 'project_id',
    scopeValue: string,
    userId?: string | null,
  ): Promise<UsageBreakdownRow[]> {
    const params: unknown[] = [scopeValue];
    let scope = '';
    if (userId) {
      params.push(userId);
      scope = ` AND user_id = $${params.length}`;
    }
    // 'stage' is nullable (untagged rows); 'model' is NOT NULL at the schema
    // level, but COALESCE is harmless either way and keeps this one code path.
    const groupExpr = `COALESCE(${column}, 'untagged')`;
    const res = await this.db.query<{
      key: string;
      calls: number;
      prompt_tokens: string | null;
      completion_tokens: string | null;
      total_tokens: string | null;
      cost_usd: string | null;
    }>(
      `SELECT ${groupExpr}                      AS key,
              COUNT(*)::int                      AS calls,
              COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
              COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
              SUM(cost_usd)::text                AS cost_usd
         FROM llm_call_events
        WHERE ${scopeColumn} = $1${scope}
        GROUP BY ${groupExpr}
        ORDER BY SUM(cost_usd) DESC NULLS LAST`,
      params,
    );
    return res.rows.map((r) => ({
      key: r.key,
      calls: Number(r.calls),
      promptTokens: Number(r.prompt_tokens ?? 0),
      completionTokens: Number(r.completion_tokens ?? 0),
      totalTokens: Number(r.total_tokens ?? 0),
      costUsd: r.cost_usd ?? '0',
    }));
  }

  // ─── Credits charged (usage_events — what the user was BILLED) ──────────────
  //
  // Since migration 058, usage_events carries `generation_id` and a generation's
  // billing row is an EXACT lookup (`getUsageEventByGeneration` below).
  //
  // Rows written before 058 have it NULL, so the old best-effort correlation —
  // project + call-time window + refinement-type, in llm-usage.service.ts —
  // stays as the fallback for them, still labelled `matched`/`ambiguous` so a
  // guess is never presented as a fact. It is not deleted: without it every
  // historical generation's credits figure would go from approximate to absent.
  //
  // The PROJECT-level total needs no lookup at all: it is an exact SUM of every
  // usage_events row for the project, independent of any specific generation.

  /**
   * The usage_events row a generation was billed by — the EXACT join, available
   * for anything charged after migration 058. Null when there is none, which
   * means either a pre-058 row (fall back to the correlation) or a generation
   * that was genuinely never billed.
   */
  async getUsageEventByGeneration(
    generationId: string,
    userId?: string | null,
  ): Promise<UsageEventCandidate | null> {
    const params: unknown[] = [generationId];
    let scope = '';
    if (userId) {
      params.push(userId);
      scope = ` AND user_id = $${params.length}`;
    }
    const res = await this.db.query<{
      id: string;
      action_type: string;
      credits_charged: number;
      billed_via: string;
      created_at: string;
    }>(
      `SELECT id, action_type, credits_charged, billed_via, created_at
         FROM usage_events
        WHERE generation_id = $1${scope}
        ORDER BY created_at ASC
        LIMIT 1`,
      params,
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      actionType: r.action_type,
      creditsCharged: Number(r.credits_charged),
      billedVia: r.billed_via,
      createdAt: r.created_at,
    };
  }

  /** Exact total credits charged for a project — no correlation needed. */
  async getCreditsChargedTotalForProject(
    projectId: string,
    userId?: string | null,
  ): Promise<CreditsChargedTotal> {
    const params: unknown[] = [projectId];
    let scope = '';
    if (userId) {
      params.push(userId);
      scope = ` AND user_id = $${params.length}`;
    }
    const res = await this.db.query<{ credits_charged: string; num_events: number }>(
      `SELECT COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
              COUNT(*)::int                              AS num_events
         FROM usage_events
        WHERE project_id = $1${scope}`,
      params,
    );
    const r = res.rows[0]!;
    return { creditsCharged: Number(r.credits_charged), numEvents: r.num_events };
  }

  /**
   * Batched {@link getUsageEventByGeneration} for a project roll-up: one query
   * for every generation on the page rather than N. Generations with no exact
   * row are simply absent from the map and fall back to the correlation.
   */
  async getUsageEventsByGenerations(
    generationIds: readonly string[],
    userId?: string | null,
  ): Promise<Map<string, UsageEventCandidate>> {
    const out = new Map<string, UsageEventCandidate>();
    if (generationIds.length === 0) return out;
    const params: unknown[] = [generationIds];
    let scope = '';
    if (userId) {
      params.push(userId);
      scope = ` AND user_id = $${params.length}`;
    }
    const res = await this.db.query<{
      generation_id: string;
      id: string;
      action_type: string;
      credits_charged: number;
      billed_via: string;
      created_at: string;
    }>(
      `SELECT generation_id, id, action_type, credits_charged, billed_via, created_at
         FROM usage_events
        WHERE generation_id = ANY($1::uuid[])${scope}
        ORDER BY created_at ASC`,
      params,
    );
    for (const r of res.rows) {
      // ORDER BY created_at ASC + first-write-wins ⇒ the EARLIEST row for a
      // generation is the one kept, matching the single-row lookup's LIMIT 1.
      if (out.has(r.generation_id)) continue;
      out.set(r.generation_id, {
        id: r.id,
        actionType: r.action_type,
        creditsCharged: Number(r.credits_charged),
        billedVia: r.billed_via,
        createdAt: r.created_at,
      });
    }
    return out;
  }

  /**
   * usage_events rows for a project within a time window — candidates for the
   * best-effort per-generation credits correlation in llm-usage.service.ts.
   * Deliberately returns raw candidates rather than picking one: matching is a
   * business-logic decision (nearest call-time + refinement-type match), not a
   * SQL one.
   */
  async getUsageEventCandidates(
    projectId: string,
    userId: string | null,
    fromTs: string,
    toTs: string,
  ): Promise<UsageEventCandidate[]> {
    const params: unknown[] = [projectId, fromTs, toTs];
    let scope = '';
    if (userId) {
      params.push(userId);
      scope = ` AND user_id = $${params.length}`;
    }
    const res = await this.db.query<{
      id: string;
      action_type: string;
      credits_charged: number;
      billed_via: string;
      created_at: string;
    }>(
      `SELECT id, action_type, credits_charged, billed_via, created_at
         FROM usage_events
        WHERE project_id = $1
          AND created_at >= $2::timestamptz
          AND created_at <= $3::timestamptz${scope}
        ORDER BY created_at ASC`,
      params,
    );
    return res.rows.map((r) => ({
      id: r.id,
      actionType: r.action_type,
      creditsCharged: Number(r.credits_charged),
      billedVia: r.billed_via,
      createdAt: r.created_at,
    }));
  }
}
