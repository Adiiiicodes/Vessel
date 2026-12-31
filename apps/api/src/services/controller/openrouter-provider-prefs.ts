// OpenRouter provider-preferences — ONE definition, used by both callers.
//
// OpenRouter is free to serve a slug like `deepseek/deepseek-v4-pro` from
// whichever upstream it likes, and those upstreams differ by up to 27× in price
// and in whether they honour prompt caching at all. Our spend numbers come from
// a LOCAL price table (controller/model-pricing.ts), so an upstream swap is
// invisible to the meter and shows up only as an unexplained credit-balance
// delta. Pinning the routing is what makes the local price table a true
// statement.
//
// Two consumers, deliberately different defaults:
//   • buildOpencodeConfig (controller/opencode-config.ts) — the in-container
//     engine. Pins EVERY registered model, because every one of them is priced
//     in the local table.
//   • the host-side side-call client (generation/openrouter.client.ts) — the
//     questions gate, brief expander, domain research, summariser, titles.
//     Pins DeepSeek models ONLY. Other side-call models (Gemini) have never
//     been priced or probed, and adding an unmeasured pin to them would be
//     exactly the change that caused this bug in the first place.
//
// See the block comment in opencode-config.ts for the 2026-08-03 measurements
// behind the DeepSeek order below.

/**
 * Secondary upstream for `deepseek/*`, verified serving on 2026-08-03.
 *
 * `order` entries are tried IN SEQUENCE and `allow_fallbacks:false` only forbids
 * going BEYOND the list, so this list self-heals: StreamLake serves while the
 * first-party DeepSeek provider is excluded at account level, and first-party
 * silently takes the traffic back the moment that exclusion is lifted — no code
 * change, no redeploy.
 */
export const DEEPSEEK_PROVIDER_ORDER = ['deepseek', 'streamlake'] as const;

/**
 * Per-model overrides of DEEPSEEK_PROVIDER_ORDER, keyed by the model segment.
 *
 * v4-pro: neither deepseek nor streamlake listed it on 2026-12-31, so the pin
 * 404'd every turn. Re-pinned to the two cheapest live hosts (SiliconFlow
 * $0.90/$1.70 per 1M, DeepInfra fp8 $1.30/$2.60). The `/fp8` variant tags keep
 * DeepInfra's `priority` tier ($1.95/$3.90) out. model-pricing.ts prices v4-pro
 * at the DEARER of the two, so the meter never under-counts.
 */
export const DEEPSEEK_MODEL_PROVIDER_ORDER: Record<string, readonly string[]> = {
  'deepseek-v4-pro': ['siliconflow/fp8', 'deepinfra/fp8'],
};

/** True for slugs served by the DeepSeek vendor (`deepseek/deepseek-v4-pro`). */
export function isDeepseekModel(modelSlug: string): boolean {
  return vendorOf(modelSlug) === 'deepseek';
}

/** The vendor segment of an OpenRouter slug, with any `openrouter/` prefix stripped. */
export function vendorOf(modelSlug: string): string {
  const withoutProvider = modelSlug.startsWith('openrouter/')
    ? modelSlug.slice('openrouter/'.length)
    : modelSlug;
  return withoutProvider.split('/')[0] ?? '';
}

/**
 * Provider preferences for a model registered in the engine config.
 *
 * DeepSeek gets the hard pin (`allow_fallbacks:false`) — see the warning in
 * opencode-config.ts about the accepted availability trade-off. Everything else
 * keeps the generic first-party-vendor preference with fallbacks ON, which is
 * what it has always had.
 */
export function openrouterProviderPrefs(modelSlug: string): Record<string, unknown> {
  const vendor = vendorOf(modelSlug);
  if (!vendor) return { allow_fallbacks: true };
  if (vendor === 'deepseek') {
    const model = modelSlug.split('/').pop() ?? '';
    const order = DEEPSEEK_MODEL_PROVIDER_ORDER[model] ?? DEEPSEEK_PROVIDER_ORDER;
    return { order: [...order], allow_fallbacks: false };
  }
  return { order: [vendor], allow_fallbacks: true };
}

/**
 * Provider preferences to attach to a HOST-SIDE side call, or undefined to send
 * the request exactly as it was sent before.
 *
 * Side calls were routed with no preferences at all, so every one of them was
 * eligible for the same expensive re-hosts the engine traffic was landing on.
 * They are small individually and constant across every generation, which is
 * the worst shape for a cold prefix cache. Pinned for DeepSeek only.
 */
export function sideCallProviderPrefs(
  modelSlug: string,
): Record<string, unknown> | undefined {
  return isDeepseekModel(modelSlug) ? openrouterProviderPrefs(modelSlug) : undefined;
}
