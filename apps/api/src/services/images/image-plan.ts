// Image-query planning (A5, G7) — turn a free-text build prompt into a small set
// of concrete Unsplash search queries.
//
// The naive prompt string ("build me a pizza restaurant site") is a poor image
// search query. A cheap/fast classifier LLM (config.openrouter.classifierModel)
// turns it into specific, photographable nouns ("margherita pizza", "cozy
// trattoria interior") each tagged with a layout SLOT (hero/gallery/product/…),
// or returns NO queries for a purely functional app (dashboard/tool/admin) that
// needs no photography.
//
// DEGRADED-SAFE: returns [] on a missing key, empty prompt, LLM failure, or an
// unparseable response — never throws. Same best-effort contract as the vision
// pre-pass (describeForGeneration): a hiccup degrades to an images-free build.

import { chatCompletions, type RecordedUsage } from '../generation/openrouter.client.js';
import type { ImageLogger } from './unsplash.client.js';

/** A concrete image search query with the layout slot it is intended to fill. */
export interface ImageQuery {
  /** Specific, photographable search terms, e.g. "margherita pizza". */
  query: string;
  /** Layout slot label — hero | gallery | product | avatar | background | ... */
  slot: string;
}

export interface PlanImageQueriesConfig {
  /** OPENROUTER_API_KEY. Empty ⇒ returns [] (no LLM call). */
  apiKey: string;
  /** Cheap/fast model — config.openrouter.classifierModel. */
  model: string;
  timeoutMs: number;
  /** Sent as HTTP-Referer on the OpenRouter call. */
  appUrl: string;
  /** Hard cap on returned queries (bounds latency + Unsplash spend). */
  maxImages: number;
  log?: ImageLogger | undefined;
  /**
   * Report this call's tokens and cost to the `llm_call_events` ledger. Absent
   * ⇒ unreported, the pre-existing behaviour, under which this call's spend was
   * invisible to every per-generation cost the product displayed.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

/** Slots we recognise; anything else is normalised to "gallery". */
const KNOWN_SLOTS = new Set([
  'hero',
  'gallery',
  'product',
  'avatar',
  'background',
  'banner',
  'card',
  'thumbnail',
  'feature',
  'portrait',
]);

const SYSTEM_PROMPT =
  'You pick real-photo search queries for a web/mobile app that is about to be ' +
  'built, so it can embed RELEVANT stock photography instead of gray ' +
  'placeholders. Given the build request, output STRICT JSON only (no prose, no ' +
  'markdown fences): {"queries":[{"query":"...","slot":"..."}]}. Each `query` is ' +
  '2-4 concrete, photographable words (specific nouns/places/food/products, e.g. ' +
  '"margherita pizza", "san francisco skyline", "ceramic coffee mug") — NOT the ' +
  'app name and NOT abstract concepts. Each `slot` is one of: hero, gallery, ' +
  'product, avatar, background, banner, card, feature, portrait. Return AT MOST ' +
  'the number of queries the app truly needs. If the app is purely functional ' +
  '(dashboard, admin, calculator, dev tool, spreadsheet) and needs no ' +
  'photography, return {"queries":[]}.';

/** Strip ```json fences / surrounding prose and extract the first JSON object. */
function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return candidate;
  return candidate.slice(start, end + 1);
}

/** Parse + validate the model output into a bounded, de-duplicated ImageQuery[]. */
export function parseImageQueries(text: string, maxImages: number): ImageQuery[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(text));
  } catch {
    return [];
  }
  const rawList = (parsed as { queries?: unknown })?.queries;
  if (!Array.isArray(rawList)) return [];

  const seen = new Set<string>();
  const out: ImageQuery[] = [];
  for (const entry of rawList) {
    if (out.length >= maxImages) break;
    const query = typeof (entry as ImageQuery)?.query === 'string' ? (entry as ImageQuery).query.trim() : '';
    if (query.length === 0) continue;
    const key = query.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const rawSlot =
      typeof (entry as ImageQuery)?.slot === 'string' ? (entry as ImageQuery).slot.trim().toLowerCase() : '';
    const slot = KNOWN_SLOTS.has(rawSlot) ? rawSlot : 'gallery';
    out.push({ query, slot });
  }
  return out;
}

/**
 * Derive up to `maxImages` concrete Unsplash queries from a build prompt.
 * Best-effort — returns [] on a missing key, empty prompt, or any LLM/parse
 * failure. Never throws.
 */
export async function planImageQueries(
  prompt: string,
  cfg: PlanImageQueriesConfig,
): Promise<ImageQuery[]> {
  if (!cfg.apiKey || prompt.trim().length === 0 || cfg.maxImages <= 0) return [];
  try {
    const result = await chatCompletions({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: `Build request:\n${prompt.trim()}`,
      apiKey: cfg.apiKey,
      model: cfg.model,
      maxTokens: 300,
      temperature: 0.2,
      timeoutMs: cfg.timeoutMs,
      appUrl: cfg.appUrl,
      caller: 'image_plan',
      log: cfg.log,
      onUsage: cfg.onUsage,
    });
    const queries = parseImageQueries(result.text, cfg.maxImages);
    cfg.log?.info(
      { caller: 'image_plan', queries: queries.length, cost_usd: result.costUsd ?? 0 },
      'image_plan',
    );
    return queries;
  } catch (err) {
    cfg.log?.warn({ err: (err as Error).message }, 'image_plan_failed');
    return [];
  }
}
