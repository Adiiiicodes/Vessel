// Spend that happened outside the engine turn.
//
// The bug being fixed is a reporting one, so the tests are mostly about not
// re-introducing it in a subtler form: call indices that collide with the
// engine's (and are therefore silently dropped by the idempotent ingest), and
// money handled as a float.

import { describe, it, expect } from 'vitest';
import { SideCallRecorder, SIDE_CALL_INDEX_BASE } from './side-call-recorder.js';

const ctx = {
  generationId: 'gen-1',
  projectId: 'proj-1',
  userId: 'user-1',
  isRefinement: false,
};

const usage = {
  model: 'google/gemini-2.5-flash',
  tokensIn: 1200,
  tokensOut: 300,
  costUsd: 0.000123,
  latencyMs: 450,
  finishReason: 'stop',
};

describe('SideCallRecorder', () => {
  it('uses negative call indices so it cannot collide with the engine ledger', () => {
    // llm_call_events has a UNIQUE index on (generation_id, call_index) and the
    // engine owns 0..N. A colliding index is dropped by ON CONFLICT DO NOTHING,
    // which would turn a reporting gap into one that also looks fixed.
    const r = new SideCallRecorder(ctx);
    r.record('questions_gate', usage);
    r.record('brief_expander', usage);
    r.record('domain_research', usage);
    const idx = r.drain().map((x) => x.call_index);
    expect(idx).toEqual([-1, -2, -3]);
    expect(idx.every((i) => i < 0)).toBe(true);
  });

  // ── Two recorders, one generation ─────────────────────────────────────────
  //
  // THE BUG. One generation gets TWO recorders: the pipeline's (vision pre-pass,
  // image/media planners, post-gen summary) and the end-of-stream one that logs
  // the project TITLE call. Both started at -1. The second one's rows therefore
  // hit the (generation_id, call_index) unique index and were dropped by ON
  // CONFLICT DO NOTHING — silently, because a dropped row is not an error.
  //
  // Verified in production: for generations d2c13c7d and 5dfc2d2f the title
  // call's `openrouter_usage` log line exists and the ledger row does not, with
  // `image_plan` sitting on -1 in both.

  it('the post-stream band cannot collide with the pipeline band', () => {
    const pipeline = new SideCallRecorder(ctx);
    for (let i = 0; i < 500; i += 1) pipeline.record('image_plan', usage);

    const postStream = new SideCallRecorder({
      ...ctx,
      startIndex: SIDE_CALL_INDEX_BASE.postStream,
    });
    postStream.record('title_generation', usage);

    const pipelineIdx = new Set(pipeline.drain().map((x) => x.call_index));
    const postIdx = postStream.drain().map((x) => x.call_index);

    expect(postIdx).toEqual([SIDE_CALL_INDEX_BASE.postStream]);
    for (const i of postIdx) expect(pipelineIdx.has(i)).toBe(false);
  });

  it('THE REGRESSION: the title row no longer lands on the pipeline first index', () => {
    const postStream = new SideCallRecorder({
      ...ctx,
      startIndex: SIDE_CALL_INDEX_BASE.postStream,
    });
    postStream.record('title_generation', usage);
    expect(postStream.drain()[0]!.call_index).not.toBe(SIDE_CALL_INDEX_BASE.pipeline);
  });

  it('defaults to the pipeline band, so existing callers are unchanged', () => {
    const r = new SideCallRecorder(ctx);
    r.record('vision', usage);
    expect(r.drain()[0]!.call_index).toBe(SIDE_CALL_INDEX_BASE.pipeline);
  });

  it('keeps indices unique across LLM and media rows', () => {
    const r = new SideCallRecorder(ctx);
    r.record('questions_gate', usage);
    r.recordMedia({ stage: 'media_video', units: 2, costUsd: 0.5, model: 'fal/video' });
    r.record('vision', usage);
    const idx = r.drain().map((x) => x.call_index);
    expect(new Set(idx).size).toBe(idx.length);
  });

  it('writes cost as a fixed 6-decimal string, not a float', () => {
    // The column is NUMERIC(14,6) and these calls routinely cost far less than a
    // cent, so the sixth decimal is exactly where the precision that matters is.
    const r = new SideCallRecorder(ctx);
    r.record('questions_gate', usage);
    expect(r.drain()[0]?.cost_usd).toBe('0.000123');
  });

  it('records a call with unknown cost as zero rather than dropping it', () => {
    // A call that happened is a call that happened. Dropping it would understate
    // the call COUNT as well as the cost, which is the failure being fixed.
    const r = new SideCallRecorder(ctx);
    r.record('classifier', { ...usage, costUsd: null });
    const [row] = r.drain();
    expect(row?.cost_usd).toBe('0.000000');
    expect(row?.total_tokens).toBe(1500);
  });

  it('tags the stage COLUMN, not just the agent column', () => {
    // Writing the stage into `agent` alone leaves llm_call_events.stage NULL,
    // so every by-stage breakdown reads 100% untagged and migration 057 buys
    // nothing. `agent` keeps its historical meaning: which system made the call.
    const r = new SideCallRecorder(ctx);
    r.record('domain_research', usage);
    const [row] = r.drain();
    expect(row?.stage).toBe('domain_research');
    expect(row?.agent).toBe('core-services');
  });

  it('carries units on media rows and leaves them null on LLM calls', () => {
    const r = new SideCallRecorder(ctx);
    r.record('vision', usage);
    r.recordMedia({ stage: 'media_video', units: 4, costUsd: 1, model: 'fal/video' });
    const [llm, media] = r.drain();
    expect(llm?.units).toBeNull();
    expect(media?.units).toBe(4);
    expect(media?.stage).toBe('media_video');
  });

  it('coerces missing token counts to zero without producing NaN', () => {
    const r = new SideCallRecorder(ctx);
    r.record('vision', { ...usage, tokensIn: null, tokensOut: null });
    const [row] = r.drain();
    expect(row?.input_tokens).toBe(0);
    expect(row?.total_tokens).toBe(0);
    expect(Number.isNaN(row?.total_tokens)).toBe(false);
  });

  it('ignores media rows with no units', () => {
    // A generation that bought no clips must not get a zero-unit row that makes
    // the breakdown claim a media stage ran.
    const r = new SideCallRecorder(ctx);
    r.recordMedia({ stage: 'media_video', units: 0, costUsd: 0, model: 'fal/video' });
    expect(r.drain()).toEqual([]);
  });

  it('records media as zero-token spend with the fal provider', () => {
    const r = new SideCallRecorder(ctx);
    r.recordMedia({ stage: 'media_image', units: 3, costUsd: 0.06, model: 'fal/image' });
    const [row] = r.drain();
    expect(row).toMatchObject({
      provider: 'fal',
      stage: 'media_image',
      total_tokens: 0,
      cost_usd: '0.060000',
    });
  });

  it('carries the generation context onto every row', () => {
    const r = new SideCallRecorder({ ...ctx, isRefinement: true });
    r.record('questions_gate', usage);
    expect(r.drain()[0]).toMatchObject({
      generation_id: 'gen-1',
      project_id: 'proj-1',
      user_id: 'user-1',
      is_refinement: true,
    });
  });

  it('drains once — a second flush must not double-count', () => {
    const r = new SideCallRecorder(ctx);
    r.record('questions_gate', usage);
    expect(r.drain()).toHaveLength(1);
    expect(r.drain()).toHaveLength(0);
  });

  it('never throws on hostile input', () => {
    // Reporting must never be able to fail a generation the user already has.
    const r = new SideCallRecorder(ctx);
    expect(() =>
      r.record('vision', {
        model: 'x',
        tokensIn: Number.NaN,
        tokensOut: -5,
        costUsd: Number.POSITIVE_INFINITY,
      }),
    ).not.toThrow();
    const [row] = r.drain();
    expect(row?.input_tokens).toBe(0);
    expect(row?.completion_tokens).toBe(0);
    expect(row?.cost_usd).toBe('0.000000');
  });
});

// ── Provider truth (migration 059) ──────────────────────────────────────────
//
// Everything else on a ledger row is what we ASKED FOR. These four are what the
// provider says it DID — the distinction that let a week of Sonnet-billed plan
// turns sit in the ledger labelled deepseek-v4-pro, and that made an 8x
// ledger/invoice gap unattributable.
//
// Shapes verified against a live OpenRouter response on 2026-08-03:
//   id       'gen-1785719169-ZDRYQ2zvyT59PM335yCf'
//   provider 'StreamLake'
//   model    'deepseek/deepseek-v4-flash'
//   usage    { ..., cost: 0.000001302 }

describe('SideCallRecorder — provider truth', () => {
  it('records the provider generation id, upstream and served model', () => {
    const r = new SideCallRecorder(ctx);
    r.record('questions_gate', {
      ...usage,
      model: 'deepseek/deepseek-v4-flash',
      providerGenId: 'gen-1785719169-ZDRYQ2zvyT59PM335yCf',
      providerName: 'StreamLake',
      servedModel: 'deepseek/deepseek-v4-flash',
      costSource: 'provider',
    });
    expect(r.drain()[0]).toMatchObject({
      provider_gen_id: 'gen-1785719169-ZDRYQ2zvyT59PM335yCf',
      provider_name: 'StreamLake',
      served_model: 'deepseek/deepseek-v4-flash',
      cost_source: 'provider',
    });
  });

  it('keeps the gateway and the serving upstream as separate facts', () => {
    // `provider` is the GATEWAY we called; `provider_name` is who answered.
    // Collapsing them is precisely what made the invoice gap unattributable.
    const r = new SideCallRecorder(ctx);
    r.record('vision', { ...usage, providerName: 'StreamLake' });
    const [row] = r.drain();
    expect(row?.provider).toBe('openrouter');
    expect(row?.provider_name).toBe('StreamLake');
  });

  it('a cost the provider did not report is labelled unknown, not provider', () => {
    // The row still stores 0.000000 — but 'unknown' says that zero is an
    // absence of data, not a measurement of nothing.
    const r = new SideCallRecorder(ctx);
    r.record('classifier', { ...usage, costUsd: null });
    const [row] = r.drain();
    expect(row?.cost_usd).toBe('0.000000');
    expect(row?.cost_source).toBe('unknown');
  });

  it('defaults cost_source from the value when the caller does not state it', () => {
    const r = new SideCallRecorder(ctx);
    r.record('title_generation', usage);
    expect(r.drain()[0]?.cost_source).toBe('provider');
  });

  it('media spend is table-priced and says so', () => {
    // fal never reports a per-job price back; the number comes from our config.
    const r = new SideCallRecorder(ctx);
    r.recordMedia({ stage: 'media_video', units: 1, costUsd: 0.06, model: 'fal/video' });
    expect(r.drain()[0]).toMatchObject({
      provider: 'fal',
      provider_name: 'fal',
      served_model: 'fal/video',
      cost_source: 'table',
      provider_gen_id: null,
    });
  });
});
