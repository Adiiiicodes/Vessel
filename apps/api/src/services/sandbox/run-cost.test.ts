/**
 * What a generation cost — the one number a user checks to decide whether this
 * product is affordable, so the failures here are all "the product lied".
 *
 * The bug this module was written for: the chat bubble's "N tokens · $X" came
 * from the last `cost_update` frame, which carries ONE opencode step. Both
 * halves were wrong in opposite directions — the dollars were a fraction of the
 * run, and the tokens beside them folded cache reads in at full weight.
 */
import { describe, it, expect } from 'vitest';

import {
  COST_UPDATE_EVENT,
  EMPTY_RUN_TOKENS,
  buildRunCost,
  mediaSpendUsd,
  renderCostUpdate,
  parseCostUpdateFrame,
  isCostUpdateEvent,
  sumTokens,
  NO_MEDIA_SPEND,
} from './run-cost.js';

const PRICES = { videoUsdPerClip: 0.25, imageUsdPerImage: 0.06 };

function call(
  input: number,
  output: number,
  cacheRead = 0,
  costUsd = 0,
): { tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }; costUsd: number } {
  return {
    tokens: { input, output, reasoning: 0, cache: { read: cacheRead, write: 0 } },
    costUsd,
  };
}

describe('sumTokens', () => {
  it('sums every call, not just the last one', () => {
    // THE original defect: one step was being read as the whole run.
    const t = sumTokens([call(100, 10), call(200, 20), call(300, 30)]);
    expect(t.input).toBe(600);
    expect(t.output).toBe(60);
    expect(t.billable).toBe(660);
  });

  it('keeps cache reads OUT of the billable headline but reports them', () => {
    // Cache reads are the bulk of a multi-turn build and bill at ~10% of input.
    // Folding them into one "tokens" number (what the frontend did by summing
    // every numeric leaf) produces a figure too big to be the billable input
    // and too small to be the context processed — meaningless either way.
    const t = sumTokens([call(100, 10, 50_000)]);
    expect(t.billable).toBe(110);
    expect(t.cache.read).toBe(50_000);
    expect(t.total).toBe(50_110);
  });

  it('is zero for no calls', () => {
    expect(sumTokens([])).toEqual(EMPTY_RUN_TOKENS);
  });

  it('survives malformed rows rather than producing NaN', () => {
    // A NaN reaches the user as "NaN tokens" — worse than a slightly low count.
    const t = sumTokens([
      {},
      { tokens: undefined },
      { tokens: { input: Number.NaN, output: 5 } },
      { tokens: { input: -10, output: 5 } },
      call(100, 10),
    ] as never);
    expect(Number.isFinite(t.billable)).toBe(true);
    expect(t.billable).toBe(120);
  });
});

describe('mediaSpendUsd', () => {
  it('prices clips and generated images', () => {
    expect(mediaSpendUsd({ videoClips: 1, generatedImages: 1 }, PRICES)).toBeCloseTo(0.31, 6);
    expect(mediaSpendUsd({ videoClips: 2, generatedImages: 0 }, PRICES)).toBeCloseTo(0.5, 6);
  });

  it('is zero when nothing was bought', () => {
    expect(mediaSpendUsd(NO_MEDIA_SPEND, PRICES)).toBe(0);
  });

  it('never invents a charge from a malformed price or count', () => {
    expect(mediaSpendUsd({ videoClips: 1, generatedImages: 0 }, { videoUsdPerClip: Number.NaN, imageUsdPerImage: 0 })).toBe(0);
    expect(mediaSpendUsd({ videoClips: Number.NaN, generatedImages: 0 } as never, PRICES)).toBe(0);
  });
});

describe('buildRunCost', () => {
  it('combines the OpenRouter spend and the fal spend', () => {
    // The user asked for the COMBINED figure. Reporting only the LLM half made
    // a run with a film read as far cheaper than it was.
    const c = buildRunCost({
      calls: [call(1000, 100, 0, 0.05)],
      spentUsd: 0.05,
      media: { videoClips: 1, generatedImages: 1 },
      prices: PRICES,
    });
    expect(c.llmUsd).toBeCloseTo(0.05, 6);
    expect(c.mediaUsd).toBeCloseTo(0.31, 6);
    expect(c.cost).toBeCloseTo(0.36, 6);
  });

  it('prefers the metered spend over re-summing the per-call costs', () => {
    // spentUsd is what the spend cap enforced against. If the two disagree, the
    // number that could have aborted the run is the real one.
    const c = buildRunCost({
      calls: [call(1, 1, 0, 0.01), call(1, 1, 0, 0.01)],
      spentUsd: 0.07,
      prices: PRICES,
    });
    expect(c.llmUsd).toBeCloseTo(0.07, 6);
  });

  it('falls back to the per-call sum when the metered figure is missing', () => {
    const c = buildRunCost({
      calls: [call(1, 1, 0, 0.02), call(1, 1, 0, 0.03)],
      prices: PRICES,
    });
    expect(c.llmUsd).toBeCloseTo(0.05, 6);
  });

  it('reports zero rather than NaN for an empty run', () => {
    const c = buildRunCost({ calls: [], prices: PRICES });
    expect(c.cost).toBe(0);
    expect(c.llmUsd).toBe(0);
    expect(c.mediaUsd).toBe(0);
    expect(c.calls).toBe(0);
  });

  it('keeps sub-cent LLM costs instead of rounding them away', () => {
    // A classifier call costs well under a cent; integer-cent storage rounds it
    // to nothing, which is how "free" generations used to appear.
    const c = buildRunCost({ calls: [], spentUsd: 0.000_842, prices: PRICES });
    expect(c.cost).toBeCloseTo(0.000842, 6);
  });
});

describe('renderCostUpdate', () => {
  it('emits the {engine, data} envelope existing consumers already parse', () => {
    const cost = buildRunCost({
      calls: [call(1000, 100, 50_000, 0.05)],
      spentUsd: 0.05,
      media: { videoClips: 1, generatedImages: 0 },
      prices: PRICES,
    });
    const parsed = JSON.parse(renderCostUpdate('anton', cost)) as {
      engine: string;
      data: Record<string, unknown>;
    };

    expect(parsed.engine).toBe('anton');
    expect(parsed.data.cost).toBeCloseTo(0.3, 6);
    // The split stays visible, so a reader never has to guess whether `cost`
    // includes media.
    expect(parsed.data.llmUsd).toBeCloseTo(0.05, 6);
    expect(parsed.data.mediaUsd).toBeCloseTo(0.25, 6);
    // Marks this as the run total rather than one step.
    expect(parsed.data.final).toBe(true);
  });

  it('names the event the mapper already uses', () => {
    expect(COST_UPDATE_EVENT).toBe('cost_update');
  });

  // The client otherwise has to infer generation-vs-refinement from TURN ORDER
  // ("the second card must be a refinement"), which is wrong for a resumed
  // first generation and was wrong in the other direction for the run that
  // prompted this. Stating it removes the guess.
  it('states whether the run was a refinement when the caller knows', () => {
    const cost = buildRunCost({ calls: [], spentUsd: 0.01, prices: PRICES });
    const refine = JSON.parse(renderCostUpdate('anton', cost, true)) as {
      data: { isRefinement?: boolean };
    };
    const fresh = JSON.parse(renderCostUpdate('anton', cost, false)) as {
      data: { isRefinement?: boolean };
    };

    expect(refine.data.isRefinement).toBe(true);
    expect(fresh.data.isRefinement).toBe(false);
  });

  it('omits the key entirely when the caller does not know, so the payload is unchanged', () => {
    const cost = buildRunCost({ calls: [], spentUsd: 0.01, prices: PRICES });
    const parsed = JSON.parse(renderCostUpdate('anton', cost)) as {
      data: Record<string, unknown>;
    };
    expect('isRefinement' in parsed.data).toBe(false);
  });
});

// ── Reading the frame back ──────────────────────────────────────────────────
//
// THE BUG. Three independent readers of `cost_update` and none of them matched
// what is emitted. `generation.routes.ts`'s cost-buffer listener wanted event
// `cost.update` with a top-level `costUsd`; both copies of `mapToStreamEvents`
// wanted `costUsd` at the top level or one nesting down. What is emitted is
// `cost_update` carrying `{engine, data:{tokens, cost, ...}}` — the key is
// `cost`, and it is always nested. So `costBuffer.mainCents` was 0 for every
// generation ever run (hence a fallback-constant charge and a `fallback_used`
// flag on all of them), and no cost_update ever reached stream_events.

describe('parseCostUpdateFrame', () => {
  it('reads the run-total frame renderCostUpdate actually emits', () => {
    const frame = parseCostUpdateFrame(
      renderCostUpdate('anton', {
        tokens: {
          input: 10, output: 5, reasoning: 1,
          cache: { read: 900, write: 0 }, billable: 16, total: 916,
        },
        llmUsd: 0.25, mediaUsd: 0, cost: 0.25, calls: 3,
      }),
    );
    expect(frame?.costUsd).toBe(0.25);
    expect(frame?.billableTokens).toBe(16);
    expect(frame?.final).toBe(true);
  });

  it('reads the per-step frame from controller/event-map.ts', () => {
    // `{engine, data:{tokens, cost}}` — no `billable`, no `final`.
    const frame = parseCostUpdateFrame(
      JSON.stringify({
        engine: 'astra',
        data: {
          tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 4000, write: 0 } },
          cost: 0.0079,
        },
      }),
    );
    expect(frame?.costUsd).toBe(0.0079);
    // input+output+reasoning — cache reads stay OUT of the billable figure.
    expect(frame?.billableTokens).toBe(125);
    expect(frame?.final).toBe(false);
  });

  it('still reads the legacy Anton spelling', () => {
    expect(parseCostUpdateFrame(JSON.stringify({ costUsd: 0.5 }))?.costUsd).toBe(0.5);
    expect(parseCostUpdateFrame(JSON.stringify({ data: { costUsd: 0.5 } }))?.costUsd).toBe(0.5);
  });

  it('returns null rather than throwing on anything unparseable', () => {
    expect(parseCostUpdateFrame('')).toBeNull();
    expect(parseCostUpdateFrame('not json')).toBeNull();
    expect(parseCostUpdateFrame('null')).toBeNull();
    expect(parseCostUpdateFrame('[]')).toBeNull();
    // Shaped like a frame but carrying nothing usable.
    expect(parseCostUpdateFrame(JSON.stringify({ engine: 'astra', data: {} }))).toBeNull();
  });

  it('accepts both event names', () => {
    expect(isCostUpdateEvent('cost_update')).toBe(true);
    expect(isCostUpdateEvent('cost.update')).toBe(true);
    expect(isCostUpdateEvent('agent_progress')).toBe(false);
    expect(isCostUpdateEvent(null)).toBe(false);
  });
});
