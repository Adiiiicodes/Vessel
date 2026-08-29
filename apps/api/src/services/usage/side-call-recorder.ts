// side-call-recorder.ts — the spend that happened outside the engine turn.
//
// THE GAP THIS CLOSES. `llm_call_events` was written from exactly one place: the
// Astra engine turn's own per-call ledger. But an engine turn is not the only
// thing a generation pays for. Before the engine runs at all we make several
// model calls — the ambiguity gate, the brief expander, the domain-research
// pass, the vision pre-pass on an attached image, the prompt classifier — and
// during the run we may buy fal.ai video clips and generated images. Every one
// of those emitted a structured LOG LINE (`openrouter_usage`,
// `generation_cost_total`) and was never written to the ledger.
//
// The dashboard was therefore not approximately right, it was systematically
// low, and nothing indicated by how much. "What did this generation cost?"
// returned the engine's spend and silently omitted everything spent before the
// engine started.
//
// CALL INDEX: NEGATIVE, DESCENDING. `llm_call_events` has a unique index on
// `(run_id, call_index)` and the engine owns 0..N. Side calls therefore
// need their own range or they would collide and be silently dropped by the
// ON CONFLICT DO NOTHING ingest — turning a reporting gap into a reporting gap
// that also looks like it was fixed. Negatives are used rather than a large
// positive offset because the ordering then reads correctly on its own: the
// gate ran before call 0, and `ORDER BY call_index` puts it there.

import type { CostSource, LlmCallRow } from './llm-usage.repository.js';

/**
 * Which part of the system made a call. Mirrors the `stage` column added in
 * migration 057 and the `caller` strings already passed to `chatCompletions`.
 */
export type SpendStage =
  | 'questions_gate'
  | 'brief_expander'
  | 'domain_research'
  | 'vision'
  | 'classifier'
  | 'image_choice'
  | 'post_gen_summary'
  | 'media_video'
  | 'media_image'
  // Below: added alongside the second wave of onUsage retrofits. Each names the
  // STAGE that made the call, not the caller string chatCompletions logs it
  // under, so a tag here can outlive a caller-label rename.
  /** conversion/spec-builder.ts — the web<->app conversion brief extraction call. */
  | 'conversion_brief'
  /** generation/partial/planner.ts — partial-gen interview question phrasing. */
  | 'partial_planner'
  /** images/image-plan.ts — deriving Unsplash search queries from the build prompt. */
  | 'image_plan'
  /** media/media-plan.ts — classifying scroll-video intent + shot brief from the build prompt. */
  | 'media_plan'
  /** project/utils/title-generator.util.ts — post-generation project title + summary. */
  | 'title_generation'
  /**
   * The vision critique in the post-build render gate
   * (sandbox/pipeline.service.ts runVisionCritique). Distinct from `vision`,
   * which is the image-to-app pre-pass that transcribes an ATTACHED design
   * before the build — this one judges what the finished page rendered. Sharing
   * one tag would make the breakdown unable to tell input from verification.
   */
  | 'visual_critique'
  // ── T075: the hub's assistant surface (/internal/assist/*) ────────────────
  //
  // Three tags, not one. "What is the assistant costing us" is never the
  // question anyone actually has — inline completion fires on keystrokes and
  // will dominate the row count while costing least per call, and rolling it up
  // with two deliberate, larger, rarer calls produces an average that describes
  // none of the three. Separating them is also the only way to answer whether
  // completion should be debounced harder, which is the first thing this data
  // will be asked.
  //
  // These rows carry `run_id = 'assist:<requestId>'` rather than a real
  // generation id: an assistant call belongs to a WORKSPACE and a user, not to
  // a build, and the prefix keeps it out of the engine's `(run_id,
  // call_index)` band where the ON CONFLICT DO NOTHING ingest would silently
  // drop it.
  /** assist/routes — inline completion at the caret. */
  | 'assist_complete'
  /** assist/routes — explain the selection (or the cursor window). */
  | 'assist_explain'
  /** assist/routes — the error detective: diagnose an error against the file. */
  | 'assist_diagnose'
  // ── T107: the thread turn's own image pre-pass ────────────────────────────
  /**
   * `run/thread-attachments.ts` — describing the image(s) a user attached to a
   * TURN, before the agent is prompted.
   *
   * A separate tag from `vision`, which is the generation pipeline's pre-pass on
   * the same kind of input. They are the same model doing the same job in two
   * lanes with different economics: `vision` fires once per generation, behind a
   * wizard, on a run that costs dollars; this one fires per MESSAGE in a chat
   * thread, where a user can attach a screenshot to every turn and the pre-pass
   * can plausibly outnumber the engine calls. Rolling them up would make "what
   * does attaching an image cost" unanswerable for either.
   */
  | 'vision_prepass';

/** What one non-engine model call actually used. */
export interface SideCallUsage {
  model: string;
  /** Prompt tokens. Null when the provider did not report them. */
  tokensIn: number | null;
  /** Completion tokens. Null when the provider did not report them. */
  tokensOut: number | null;
  /**
   * USD as reported by the provider, not re-derived from a rate table.
   *
   * These calls request OpenRouter's usage accounting, so `usage.cost` is the
   * authoritative number for them — unlike the engine path, which meters tokens
   * itself because opencode's cost field is disabled there. Null when absent;
   * recorded as 0 rather than guessed, so an unpriced call shows as a call with
   * unknown cost instead of quietly inflating or deflating the total.
   */
  costUsd: number | null;
  latencyMs?: number | null;
  finishReason?: string | null;
  /**
   * PROVIDER TRUTH (migration 059). Optional so a caller that constructs a
   * SideCallUsage by hand (tests, non-OpenRouter spend) stays valid; every real
   * OpenRouter call fills them in from the response — see `RecordedUsage` in
   * generation/openrouter.client.ts.
   */
  providerGenId?: string | null | undefined;
  providerName?: string | null | undefined;
  servedModel?: string | null | undefined;
  /**
   * The GATEWAY the call actually went out through.
   *
   * Optional, defaulting to 'openrouter', for the same reason the three fields
   * above are optional — but the DEFAULT is exactly what was wrong before: this
   * used to be a hardcoded `provider: 'openrouter'` in `record()`, so with
   * DEEPINFRA_ENABLED=true every side call still recorded OpenRouter. Run
   * 2d464e3b's image_plan / brief_expander / title_generation / post_gen_summary
   * rows all say 'openrouter' while `side_call_base_url=deepinfra` was the live
   * route. The real OpenRouter client now reports it (RecordedUsage.provider).
   */
  provider?: 'openrouter' | 'deepinfra' | undefined;
  /**
   * Provenance of `costUsd`. Defaults from the value itself: a number means the
   * provider told us (these calls request `usage: {include: true}`), null means
   * nobody did. Stated explicitly rather than inferred at read time so a future
   * caller that DOES derive a cost from a rate table cannot silently inherit the
   * 'provider' label.
   */
  costSource?: CostSource | undefined;
}

/** Non-token spend: a clip, an image. */
export interface MediaSpend {
  stage: 'media_video' | 'media_image';
  /** How many were bought. */
  units: number;
  /** Total USD for those units. */
  costUsd: number;
  /** What produced them, for the by-model breakdown (e.g. a fal.ai model slug). */
  model: string;
}

/**
 * Where a recorder's descending call-index band STARTS.
 *
 * The ledger is uniquely indexed on `(run_id, call_index)` and the insert
 * is `ON CONFLICT DO NOTHING`, so two recorders that both start at -1 do not
 * error — the second one's rows are SILENTLY DISCARDED. That happened: the
 * pipeline's recorder wrote `image_plan` at -1, and the end-of-stream recorder
 * that logs the post-generation TITLE call started at -1 too, so every title
 * call ever made was dropped on the floor. Verified in production for both
 * generations examined on 2026-08-02 — the `openrouter_usage` log line for the
 * title call exists, the ledger row does not.
 *
 * Each independent recorder therefore gets its own band.
 */
export const SIDE_CALL_INDEX_BASE = {
  /**
   * Calls made INSIDE the pipeline while the generation runs (the vision
   * pre-pass, the media/image planners, the post-gen summary). -1 descending.
   */
  pipeline: -1,
  /**
   * Calls made AFTER the stream ends (the project title + summary). Far enough
   * below the pipeline band that no realistic number of pipeline side calls can
   * reach it.
   */
  postStream: -1_000_000,
} as const;

export interface SideCallRecorderContext {
  generationId: string;
  projectId: string | null;
  userId: string | null;
  isRefinement: boolean;
  /**
   * First call index this recorder hands out, descending. Defaults to the
   * pipeline band. See {@link SIDE_CALL_INDEX_BASE} for why this is not always
   * -1 — two recorders sharing a band lose rows without any error.
   */
  startIndex?: number;
}

/**
 * Accumulates a generation's non-engine spend, then hands it over as ledger rows.
 *
 * Accumulate-then-flush rather than write-per-call: these calls happen on the
 * request hot path before a generation exists in some flows, and a per-call
 * INSERT would put a database round-trip in front of the user for a row nobody
 * reads until afterwards.
 */
export class SideCallRecorder {
  private readonly rows: LlmCallRow[] = [];
  private nextIndex: number;

  constructor(private readonly ctx: SideCallRecorderContext) {
    this.nextIndex = ctx.startIndex ?? SIDE_CALL_INDEX_BASE.pipeline;
  }

  /** Record one model call. Never throws — reporting must not break a build. */
  record(stage: SpendStage, usage: SideCallUsage): void {
    try {
      const tokensIn = num(usage.tokensIn);
      const tokensOut = num(usage.tokensOut);
      this.rows.push({
        run_id: this.ctx.generationId,
        workspace_id: this.ctx.projectId,
        user_id: this.ctx.userId,
        is_refinement: this.ctx.isRefinement,
        call_index: this.nextIndex--,
        // `agent` keeps its historical meaning (which system produced the call)
        // and `stage` carries the fine-grained tag. Writing the stage into
        // `agent` alone — as this did at first — leaves the new stage column
        // NULL, so every breakdown reads 100% untagged and the whole point of
        // migration 057 is lost.
        agent: 'core-services',
        stage,
        units: null,
        // The gateway that actually served the call. Was a hardcoded
        // 'openrouter' here, which made this column unable to answer the one
        // question it exists for the moment a second gateway shipped.
        provider: usage.provider ?? 'openrouter',
        model: usage.model,
        input_tokens: tokensIn,
        // These calls are single-shot with no prompt caching, so there is
        // nothing cached to report. Zero here is a measurement, not a default.
        cached_input_tokens: 0,
        cache_creation_tokens: 0,
        prompt_tokens: tokensIn,
        completion_tokens: tokensOut,
        total_tokens: tokensIn + tokensOut,
        cost_usd: usdString(usage.costUsd),
        latency_ms: usage.latencyMs ?? null,
        finish_reason: usage.finishReason ?? null,
        is_fallback: false,
        call_ts: null,
        // PROVIDER TRUTH. `provider` above is the GATEWAY ('openrouter');
        // `provider_name` is the upstream that actually served the call. Two
        // different facts — see migration 059.
        provider_gen_id: usage.providerGenId ?? null,
        provider_name: usage.providerName ?? null,
        served_model: usage.servedModel ?? null,
        cost_source: usage.costSource ?? (usage.costUsd === null ? 'unknown' : 'provider'),
      });
    } catch {
      /* a reporting row is never worth failing a generation over */
    }
  }

  /** Record non-token spend (clips, images). Never throws. */
  recordMedia(spend: MediaSpend): void {
    if (spend.units <= 0) return;
    try {
      this.rows.push({
        run_id: this.ctx.generationId,
        workspace_id: this.ctx.projectId,
        user_id: this.ctx.userId,
        is_refinement: this.ctx.isRefinement,
        call_index: this.nextIndex--,
        agent: 'media',
        stage: spend.stage,
        units: spend.units,
        provider: 'fal',
        model: spend.model,
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_tokens: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cost_usd: usdString(spend.costUsd),
        latency_ms: null,
        finish_reason: null,
        is_fallback: false,
        call_ts: null,
        // Media spend is priced from OUR config (MEDIA_VIDEO_USD_PER_CLIP et
        // al), never reported back by fal per job — so it is table math, and
        // saying so is what stops it being mistaken for a provider figure.
        provider_gen_id: null,
        provider_name: 'fal',
        served_model: spend.model,
        cost_source: 'table',
      });
    } catch {
      /* as above */
    }
  }

  /** The accumulated rows. Empty when nothing was recorded. */
  drain(): LlmCallRow[] {
    return this.rows.splice(0, this.rows.length);
  }

  get count(): number {
    return this.rows.length;
  }
}

function num(v: number | null | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
}

/**
 * Format USD for a `NUMERIC(14,6)` column.
 *
 * Written as a decimal STRING rather than passed as a JS number: `pg` sends
 * numbers through a float path, and these values are routinely below a cent, so
 * the sixth decimal place is exactly where the precision that matters lives.
 * Six places, matching the column.
 */
function usdString(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return '0.000000';
  return v.toFixed(6);
}
