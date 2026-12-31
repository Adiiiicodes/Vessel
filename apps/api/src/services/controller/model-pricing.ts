// model-pricing.ts — ONE price list, for everything that prices a token.
//
// WHY THIS FILE EXISTS. There were two hardcoded price tables:
//
//   * `spend-watchdog.ts` RATES — per-token USD. This is the one that MATTERS:
//     it produces `llm_call_events.cost_usd`, `AstraRunResult.spentUsd`, the
//     chat's cost line, the usage panel, and the number the spend cap kills a
//     run on.
//   * `opencode-config.ts` MODEL_PRICING — USD per 1M. Feeds the container's
//     own `cost` field.
//
// Two hand-maintained copies of the same facts drifted, exactly as you would
// expect. On 2026-08-03 they disagreed with each other AND with OpenRouter:
//
//   deepseek-v4-flash output  watchdog $0.196/1M · config $0.40/1M · real $0.28/1M
//   deepseek-v4-flash input   watchdog $0.098/1M · config $0.10/1M · real $0.14/1M
//
// Neither copy was right, and nothing could have told you. So the rates live
// here once, and both consumers derive from them.
//
// ─── THE CACHE-READ PROBLEM (read this before "fixing" the rates down) ───────
//
// Generation d2c13c7d (2026-08-02) moved 2,712,157 cache-READ tokens against
// 63,698 fresh input tokens. Priced three ways:
//
//   our ledger said                                        $0.239
//   OpenRouter's PUBLISHED cache-read rate ($0.003625/1M)  $0.056
//   every cache token billed as fresh input                $1.300
//
// The OpenRouter account moved ~$2.02 across a window containing that
// generation and some other traffic. Only the third number is the right order
// of magnitude. The published discount demonstrably did NOT reach us.
//
// That is a predicted failure, not a surprise. `opencode-config.ts` pins
// provider routing with `order: [vendor]` but keeps `allow_fallbacks: true`, and
// its own comment says an upstream swap "is completely invisible to us and shows
// up only as a credit-balance delta that the meter can't explain". A third-party
// re-host of a DeepSeek model frequently does not implement the vendor's prompt
// caching at all — the tokens are still cache reads to opencode, and fresh input
// to whoever actually served them.
//
// So `cacheRead` here is NOT the published discount. It is what we can defend
// paying, which is the input rate, unless a model carries an explicitly
// VERIFIED discount (`cacheReadVerified`). That is the same fail-closed rule the
// watchdog already applies to unknown models, applied to a discount we cannot
// observe. Erring low on a spend cap is the one direction with no ceiling.
//
// When per-call provider reconciliation exists (record OpenRouter's generation
// id per call, read /api/v1/generation, compare), set `cacheReadVerified` from
// measurement and delete this paragraph.

import { stripGatewayPrefix } from './llm-routing.js';

/** USD per token, per token class. */
export interface RateTable {
  /** USD per input (prompt) token. */
  input: number;
  /** USD per output (completion) token — reasoning is billed as output. */
  output: number;
  /** USD per cached-read token. */
  cacheRead: number;
  /** USD per cache-write token. */
  cacheWrite: number;
}

/** What OpenRouter publishes for a model, plus what we have actually verified. */
interface PublishedPricing {
  /** USD per input token, as published by OpenRouter. */
  input: number;
  /** USD per output token, as published by OpenRouter. */
  output: number;
  /**
   * OpenRouter's published cache-read rate, USD per token.
   *
   * Recorded for reference and for the drift check — NOT used to price unless
   * `cacheReadVerified` is true. See the header.
   */
  publishedCacheRead: number;
  /**
   * Has the published cache-read discount been VERIFIED to reach our account
   * for this model (per-call provider reconciliation, not inference)?
   *
   * false ⇒ cache reads price at the input rate. Nothing is currently verified;
   * see the header for the measurement that says the discount is not arriving.
   */
  cacheReadVerified: boolean;
  /**
   * OpenRouter's published cache-WRITE rate, USD per token, or null when the
   * model has no separate cache-write line (DeepSeek does not charge for cache
   * writes; Anthropic does, at a premium over input).
   *
   * null ⇒ priced at the input rate, for the same fail-closed reason as reads:
   * "not published" is not the same claim as "free", and a cache write is at
   * minimum a full pass over those tokens.
   */
  publishedCacheWrite: number | null;
}

/**
 * OpenRouter's published per-token prices, fetched from
 * `GET https://openrouter.ai/api/v1/models` on 2026-08-03. Keys are opencode
 * model refs (`openrouter/<vendor>/<model>`).
 *
 * To refresh: re-fetch that endpoint and copy `pricing.prompt`,
 * `pricing.completion`, `pricing.input_cache_read`, `pricing.input_cache_write`
 * verbatim. They are already per-token, so no conversion is involved — the
 * conversions are what went wrong last time.
 */
const PUBLISHED: Record<string, PublishedPricing> = {
  // Re-priced 2026-12-31 to the dearer of its two pinned hosts (DeepInfra fp8;
  // SiliconFlow is $0.90/$1.70) — see DEEPSEEK_MODEL_PROVIDER_ORDER.
  'openrouter/deepseek/deepseek-v4-pro': {
    input: 0.0000013,
    output: 0.0000026,
    publishedCacheRead: 0.0000001,
    cacheReadVerified: false,
    publishedCacheWrite: null,
  },
  'openrouter/deepseek/deepseek-v4-flash': {
    input: 0.00000014,
    output: 0.00000028,
    publishedCacheRead: 0.000000028,
    cacheReadVerified: false,
    publishedCacheWrite: null,
  },
  // Documented D9 fallback / hybrid planner model.
  'openrouter/anthropic/claude-sonnet-4': {
    input: 0.000003,
    output: 0.000015,
    publishedCacheRead: 0.0000003,
    cacheReadVerified: false,
    publishedCacheWrite: 0.00000375,
  },

  // ── DeepInfra route (DEEPINFRA_ENABLED=true) ──────────────────────────────
  //
  // THIS TABLE IS A FALLBACK ON THIS ROUTE, NOT THE BILL. Every DeepInfra
  // chat-completions response carries `usage.estimated_cost`, which the side-call
  // client records verbatim as `cost_source='provider'`. These numbers exist for
  // the ONE consumer that has no response to read: the spend watchdog, which
  // meters the in-container engine off opencode `step-finish` token counts. Get
  // them wrong and the cap is wrong — which is the whole reason a wrongly-keyed
  // model is worse than an unpriced one (an unpriced model at least fails closed).
  //
  // Keyed by the ROUTED opencode ref (`deepinfra/<deepinfra-model-id>`), which is
  // exactly what `routeEngineModelRef` produces and what session.ts prices with.
  //
  // Derived from live probes on 2026-08-03 against this account, not from a
  // published rate card: DeepInfra returns `estimated_cost` per call, so the
  // rates below are that figure divided back out by the reported token counts.
  //
  // > [!important] `cacheReadVerified: true` here, and false for every OpenRouter
  // > entry. That is not an inconsistency — it is the same rule (price what we
  // > can DEFEND paying) applied to two different measurements. On OpenRouter the
  // > published cache discount demonstrably did NOT arrive: a 2.7M-cache-read
  // > generation reconciled against roughly the full input rate, because the
  // > gateway had silently re-hosted the model somewhere that does not implement
  // > the vendor's caching. On DeepInfra there is no gateway to re-host us: a
  // > repeated identical probe came back with `cached_tokens: 768` and an
  // > `estimated_cost` 4.3x lower than the cold call. The discount is observed,
  // > on this route, on this account.
  // >
  // > Pricing cache reads at the input rate anyway would not be "conservative"
  // > here, it would be broken: DeepSeek-V4-Pro input is 13x its cache-read rate
  // > on DeepInfra, so a normal cache-heavy build (~92% cache reads) would meter
  // > past VESSEL_AGENT_MAX_SPEND_USD within the first turns and the watchdog would kill
  // > every generation. A cap that always fires is not a safety property.
  'deepinfra/deepseek-ai/DeepSeek-V4-Pro': {
    input: 0.000001305,
    output: 0.0000026,
    publishedCacheRead: 0.0000001,
    cacheReadVerified: true,
    publishedCacheWrite: null,
  },
  'deepinfra/deepseek-ai/DeepSeek-V4-Flash': {
    input: 0.00000009,
    // APPROXIMATE. The probes that pinned Flash's input and cache-read rates did
    // not move enough completion tokens to divide out a trustworthy output rate,
    // and DeepInfra's /models metadata did not carry one. 2x input is the
    // conservative stand-in (it is the ratio DeepSeek publishes, and the ratio
    // V4-Pro measures at). Flash is the `small_model` — summarisation and title
    // work — so it is never the dominant line on a generation, and
    // `estimated_cost` is authoritative for every side call regardless. Replace
    // with a measured figure when one exists.
    output: 0.00000018,
    publishedCacheRead: 0.000000018,
    cacheReadVerified: true,
    publishedCacheWrite: null,
  },
};

/**
 * Fail-closed default: deliberately expensive, so an unpriced model trips the
 * spend cap EARLY rather than billing unbounded (D9).
 */
export const FAILCLOSED_RATE: RateTable = {
  input: 0.00001,
  output: 0.00003,
  cacheRead: 0.00001,
  cacheWrite: 0.00001,
};

/** Turn a published price line into the rate table we actually bill with. */
function toRateTable(p: PublishedPricing): RateTable {
  return {
    input: p.input,
    output: p.output,
    // The discount applies only where it has been verified to arrive. See header.
    cacheRead: p.cacheReadVerified ? p.publishedCacheRead : p.input,
    cacheWrite: p.publishedCacheWrite ?? p.input,
  };
}

/** Effective per-token rates, keyed by opencode model ref. */
export const RATES: Record<string, RateTable> = Object.fromEntries(
  Object.entries(PUBLISHED).map(([ref, p]) => [ref, toRateTable(p)]),
);

/** Resolve a rate table for a model, failing closed to an expensive default. */
export function rateFor(model: string): { rate: RateTable; known: boolean } {
  const rate = RATES[model];
  return rate ? { rate, known: true } : { rate: FAILCLOSED_RATE, known: false };
}

/** Price one step's token counts with a rate table. */
export function priceTokens(
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  },
  rate: RateTable,
): number {
  return (
    tokens.input * rate.input +
    tokens.output * rate.output +
    // Reasoning tokens are billed as output by every provider we route to.
    tokens.reasoning * rate.output +
    tokens.cache.read * rate.cacheRead +
    tokens.cache.write * rate.cacheWrite
  );
}

/** USD per 1,000,000 tokens — the unit opencode's own config expects. */
export interface PerMillionPricing {
  input: number;
  output: number;
  cache_read: number;
}

/**
 * The same rates, per 1M, keyed WITHOUT the gateway prefix (`openrouter/` or
 * `deepinfra/`) — the shape `opencode-config.ts` writes into the container
 * config, where the provider block already names the gateway. Derived, never
 * hand-copied: that copy is what drifted.
 */
export const PRICING_PER_MILLION: Record<string, PerMillionPricing> = Object.fromEntries(
  Object.entries(RATES).map(([ref, r]) => [
    stripGatewayPrefix(ref),
    { input: r.input * 1e6, output: r.output * 1e6, cache_read: r.cacheRead * 1e6 },
  ]),
);
