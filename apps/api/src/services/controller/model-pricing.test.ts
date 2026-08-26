// Model pricing — the numbers that decide what a generation cost and when the
// spend cap kills it.
//
// Two failures motivate every assertion here:
//
//   1. TWO COPIES OF THE SAME FACTS. `spend-watchdog.ts` and
//      `opencode-config.ts` each hardcoded a price list, with a comment in one
//      claiming it was "kept in sync" with the other. On 2026-08-03 they
//      disagreed with each other AND with OpenRouter on deepseek-v4-flash.
//   2. AN UNVERIFIED CACHE DISCOUNT. Cache reads were priced at ~10% of input
//      on the assumption that DeepSeek's prompt-cache discount reaches us.
//      Generation d2c13c7d moved 2.7M cache-read tokens and the account moved
//      roughly 8x what the ledger recorded — the discount did not arrive.

import { describe, it, expect } from 'vitest';
import {
  RATES,
  PRICING_PER_MILLION,
  FAILCLOSED_RATE,
  priceTokens,
  rateFor,
} from './model-pricing.js';
import { RATES as watchdogRates, priceTokens as watchdogPriceTokens } from './spend-watchdog.js';
import { routeEngineModelRef, stripGatewayPrefix } from './llm-routing.js';

const PRO = 'openrouter/deepseek/deepseek-v4-pro';
const FLASH = 'openrouter/deepseek/deepseek-v4-flash';

/** Token counts from generation d2c13c7d-7841-4e12-8224-4cd2e35abf8a. */
const REAL_RUN = {
  input: 63698,
  output: 20847,
  reasoning: 0,
  cache: { read: 2712157, write: 172265 },
};

describe('one price list, not two', () => {
  it('the spend watchdog prices from this module, not its own copy', () => {
    expect(watchdogRates).toBe(RATES);
    expect(watchdogPriceTokens).toBe(priceTokens);
  });

  it('the container config table is DERIVED from the same rates', () => {
    // The drift that shipped: config said deepseek-v4-flash output was
    // $0.40/1M while the watchdog said $0.196/1M. Deriving makes that
    // impossible to express.
    for (const [ref, rate] of Object.entries(RATES)) {
      // Stripped with the SAME function the module uses, so this covers the
      // `deepinfra/` keys too rather than silently skipping them the way a
      // hardcoded /^openrouter\// would.
      const slug = stripGatewayPrefix(ref);
      expect(PRICING_PER_MILLION[slug]).toEqual({
        input: rate.input * 1e6,
        output: rate.output * 1e6,
        cache_read: rate.cacheRead * 1e6,
      });
    }
  });

  it('keys the per-million table by the bare slug the harness config uses', () => {
    expect(Object.keys(PRICING_PER_MILLION)).toContain('deepseek/deepseek-v4-pro');
    expect(Object.keys(PRICING_PER_MILLION)).not.toContain(PRO);
  });
});

describe('rates match what OpenRouter publishes', () => {
  // Copied from GET https://openrouter.ai/api/v1/models on 2026-08-03. If these
  // fail, OpenRouter changed its prices and the table needs refreshing — that
  // is the point.
  it('deepseek-v4-pro input and output are the published per-token rates', () => {
    expect(RATES[PRO]!.input).toBe(0.000000435);
    expect(RATES[PRO]!.output).toBe(0.00000087);
  });

  it('deepseek-v4-flash matches the published rates, which BOTH old tables missed', () => {
    // Old watchdog: 0.000000098 / 0.000000196. Old config: 0.1 / 0.4 per 1M.
    expect(RATES[FLASH]!.input).toBe(0.00000014);
    expect(RATES[FLASH]!.output).toBe(0.00000028);
  });
});

describe('cache tokens are priced fail-closed', () => {
  it('cache reads are NOT discounted while the discount is unverified', () => {
    // The published rate is $0.003625/1M — 120x cheaper than input. Pricing at
    // it would have reported this run at $0.056 against ~$2 of real spend.
    expect(RATES[PRO]!.cacheRead).toBe(RATES[PRO]!.input);
  });

  it('cache writes price at the input rate when the provider publishes no rate', () => {
    // "Not published" is not the same claim as "free".
    expect(RATES[PRO]!.cacheWrite).toBe(RATES[PRO]!.input);
  });

  it('a published cache-write premium is respected where one exists', () => {
    expect(RATES['openrouter/anthropic/claude-sonnet-4']!.cacheWrite).toBe(0.00000375);
  });

  it('an unknown model still fails closed to the expensive default', () => {
    const { rate, known } = rateFor('openrouter/some/model-we-never-priced');
    expect(known).toBe(false);
    expect(rate).toBe(FAILCLOSED_RATE);
  });

  it('a known model reports itself as known', () => {
    expect(rateFor(PRO).known).toBe(true);
  });
});

describe('what the real generation should have cost', () => {
  const priced = priceTokens(REAL_RUN, RATES[PRO]!);

  it('prices the observed run far above the $0.239 the ledger recorded', () => {
    // Old table: input 0.000000435, output 0.00000087, cacheRead 0.0000000435,
    // cacheWrite 0.000000435 ⇒ $0.238758, which is what production stored.
    expect(priced).toBeGreaterThan(1.0);
    expect(priced).toBeLessThan(1.5);
  });

  it('is the honest arithmetic: every prompt token at the input rate', () => {
    const allPromptTokens = REAL_RUN.input + REAL_RUN.cache.read + REAL_RUN.cache.write;
    expect(priced).toBeCloseTo(
      allPromptTokens * RATES[PRO]!.input + REAL_RUN.output * RATES[PRO]!.output,
      9,
    );
  });

  it('bills reasoning tokens as output', () => {
    const withReasoning = priceTokens({ ...REAL_RUN, reasoning: 1000 }, RATES[PRO]!);
    expect(withReasoning - priced).toBeCloseTo(1000 * RATES[PRO]!.output, 12);
  });

  it('prices nothing as nothing', () => {
    expect(
      priceTokens({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, RATES[PRO]!),
    ).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// DEEPINFRA ROUTE
//
// On this route `usage.estimated_cost` is the bill for every side call, so the
// table has exactly ONE consumer that matters: the spend watchdog, which meters
// the in-container engine off opencode `step-finish` token counts and has no
// response to read. A wrongly-KEYED model there is worse than an unpriced one —
// unpriced fails closed and says so, wrongly-keyed silently prices DeepInfra
// traffic at OpenRouter's rates. That was the Sonnet blindness, and it stayed
// invisible for a week.
// ─────────────────────────────────────────────────────────────────────────────

const DI_PRO = 'deepinfra/deepseek-ai/DeepSeek-V4-Pro';
const DI_FLASH = 'deepinfra/deepseek-ai/DeepSeek-V4-Flash';

describe('DeepInfra rates', () => {
  it('prices the routed refs that routeEngineModelRef actually produces', () => {
    // The watchdog looks up whatever `session.ts` hands it. If these keys do not
    // match `routeEngineModelRef`'s output exactly, every DeepInfra run meters
    // fail-closed at 10x and the cap fires in the first minute.
    expect(routeEngineModelRef('openrouter/deepseek/deepseek-v4-pro', { DEEPINFRA_ENABLED: 'true' })).toBe(DI_PRO);
    expect(routeEngineModelRef('openrouter/deepseek/deepseek-v4-flash', { DEEPINFRA_ENABLED: 'true' })).toBe(DI_FLASH);
    expect(rateFor(DI_PRO).known).toBe(true);
    expect(rateFor(DI_FLASH).known).toBe(true);
  });

  it('is measurably MORE expensive on input than OpenRouter, which is the point of measuring it', () => {
    // DeepInfra V4-Pro input is ~3x OpenRouter's. Carrying the OpenRouter number
    // over would under-report every run by that factor.
    expect(rateFor(DI_PRO).rate.input).toBeCloseTo(0.000001305, 12);
    expect(rateFor(DI_PRO).rate.input).toBeGreaterThan(rateFor(PRO).rate.input * 2.5);
    expect(rateFor(DI_PRO).rate.output).toBeCloseTo(0.0000026, 12);
  });

  it('honours the cache-read discount HERE, unlike the OpenRouter entries', () => {
    // Not an inconsistency — the same rule (price what we can defend paying)
    // against two different measurements. OpenRouter's published discount did
    // not arrive because the gateway re-hosted us; DeepInfra is the upstream and
    // a repeated probe came back 4.3x cheaper with cached_tokens > 0.
    expect(rateFor(DI_PRO).rate.cacheRead).toBeCloseTo(0.0000001, 12);
    expect(rateFor(DI_PRO).rate.cacheRead).toBeLessThan(rateFor(DI_PRO).rate.input);
    // And the OpenRouter side must NOT have been "fixed" to match.
    expect(rateFor(PRO).rate.cacheRead).toBe(rateFor(PRO).rate.input);
  });

  it('would kill every generation if cache reads were priced at input here', () => {
    // The concrete reason the verified flag is set: a normal cache-heavy build.
    const capUsd = 2.5;
    const withDiscount = priceTokens(REAL_RUN, rateFor(DI_PRO).rate);
    const failClosed = priceTokens(REAL_RUN, {
      ...rateFor(DI_PRO).rate,
      cacheRead: rateFor(DI_PRO).rate.input,
    });
    expect(withDiscount).toBeLessThan(capUsd);
    expect(failClosed).toBeGreaterThan(capUsd);
  });

  it('exports the per-1M keys the container config writes, gateway prefix stripped', () => {
    expect(PRICING_PER_MILLION['deepseek-ai/DeepSeek-V4-Pro']).toBeDefined();
    expect(PRICING_PER_MILLION['deepseek-ai/DeepSeek-V4-Pro']!.input).toBeCloseTo(1.305, 3);
    // The OpenRouter keys are untouched.
    expect(PRICING_PER_MILLION['deepseek/deepseek-v4-pro']).toBeDefined();
  });

  it('leaves an unmapped model failing closed rather than inventing a rate', () => {
    expect(rateFor('deepinfra/openai/gpt-4o').known).toBe(false);
    expect(rateFor('deepinfra/openai/gpt-4o').rate).toBe(FAILCLOSED_RATE);
  });
});
