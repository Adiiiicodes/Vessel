// Image-asset orchestration (A5) — the single entrypoint the generation pipeline
// calls to turn a build prompt into a handful of real, ready-to-hotlink photos.
//
//   planImageQueries(prompt)  →  for each query: searchPhotos(query, 1)  →
//   de-dupe  →  triggerDownload(each used photo)  →  ImageAsset[]
//
// Web AND mobile both call this (no engine gate). DEGRADED-SAFE end to end:
// returns [] when the feature is disabled/unconfigured or on any failure — never
// throws, so a slow/broken Unsplash or classifier degrades to an images-free
// build instead of failing or stalling the generation.

import {
  searchPhotos,
  triggerDownload,
  type ImageLogger,
  type UnsplashOrientation,
  type UnsplashPhoto,
} from './unsplash.client.js';
import { planImageQueries } from './image-plan.js';
import type { RecordedUsage } from '../generation/openrouter.client.js';

/** A curated photo plus the layout slot it should fill in the generated UI. */
export interface ImageAsset extends UnsplashPhoto {
  slot: string;
}

export interface ResolveImageAssetsConfig {
  /** Master switch — false ⇒ returns [] immediately (config.unsplash.enabled). */
  enabled: boolean;
  /** UNSPLASH_ACCESS_KEY. */
  accessKey: string;
  /** Per-Unsplash-request timeout. */
  timeoutMs: number;
  /** Hard cap on total returned photos (bounds latency + spend). */
  maxImages: number;
  /** OPENROUTER_API_KEY — used by the query-planning classifier call. */
  openrouterApiKey: string;
  /** config.openrouter.classifierModel. */
  classifierModel: string;
  /** Timeout for the query-planning LLM call (config.openrouter.timeoutMs). */
  llmTimeoutMs: number;
  /** Sent as HTTP-Referer (OpenRouter) + UTM source (Unsplash attribution). */
  appUrl: string;
  /** UTM source label for attribution links; defaults to 'microdolphin'. */
  appName?: string | undefined;
  /** Target platform — lets mobile prefer portrait heroes. Defaults to web. */
  platform?: 'web' | 'mobile' | undefined;
  log?: ImageLogger | undefined;
  /**
   * Report the query-planning classifier call's tokens and cost to the
   * `llm_call_events` ledger (stage 'image_plan'). Absent ⇒ unreported, the
   * pre-existing behaviour. Only the classifier call is metered here — the
   * Unsplash search/download calls below are not LLM spend.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

/** Pick a sensible crop for a slot. Mobile heroes/backgrounds read better tall. */
function orientationForSlot(slot: string, platform: 'web' | 'mobile'): UnsplashOrientation {
  if (slot === 'avatar' || slot === 'portrait') return 'squarish';
  if ((slot === 'hero' || slot === 'background' || slot === 'banner') && platform === 'mobile') {
    return 'portrait';
  }
  return 'landscape';
}

/**
 * Resolve real images for a build prompt. Returns a flat, de-duplicated,
 * count-bounded ImageAsset[] (each tagged with its slot). Returns [] when
 * disabled/unconfigured, when the prompt needs no photography, or on any error.
 * Fires the Unsplash download trigger for every photo it returns (ToS), without
 * letting that block or fail the resolve.
 */
export async function resolveImageAssets(
  prompt: string,
  cfg: ResolveImageAssetsConfig,
): Promise<ImageAsset[]> {
  if (!cfg.enabled || !cfg.accessKey || !cfg.openrouterApiKey || cfg.maxImages <= 0) {
    return [];
  }
  const platform = cfg.platform ?? 'web';

  const queries = await planImageQueries(prompt, {
    apiKey: cfg.openrouterApiKey,
    model: cfg.classifierModel,
    timeoutMs: cfg.llmTimeoutMs,
    appUrl: cfg.appUrl,
    maxImages: cfg.maxImages,
    log: cfg.log,
    onUsage: cfg.onUsage,
  });
  if (queries.length === 0) return [];

  // One photo per query, all searches concurrent. allSettled so one slow/failed
  // query never rejects the batch or drops the others.
  const settled = await Promise.allSettled(
    queries.slice(0, cfg.maxImages).map(async (q) => {
      const photos = await searchPhotos(q.query, 1, {
        accessKey: cfg.accessKey,
        timeoutMs: cfg.timeoutMs,
        appName: cfg.appName,
        orientation: orientationForSlot(q.slot, platform),
        log: cfg.log,
      });
      const photo = photos[0];
      return photo ? ({ ...photo, slot: q.slot } satisfies ImageAsset) : null;
    }),
  );

  const seen = new Set<string>();
  const assets: ImageAsset[] = [];
  for (const r of settled) {
    if (r.status !== 'fulfilled' || r.value === null) continue;
    const asset = r.value;
    if (seen.has(asset.id)) continue; // two queries can surface the same photo
    seen.add(asset.id);
    assets.push(asset);
    if (assets.length >= cfg.maxImages) break;
  }

  // Unsplash ToS: trigger the download endpoint for every photo actually used.
  // Best-effort and bounded; failures are swallowed inside triggerDownload.
  await Promise.allSettled(
    assets.map((a) =>
      triggerDownload(a.downloadLocation, {
        accessKey: cfg.accessKey,
        timeoutMs: cfg.timeoutMs,
        log: cfg.log,
      }),
    ),
  );

  cfg.log?.info(
    { caller: 'image_assets', platform, queries: queries.length, photos: assets.length },
    'image_assets_resolved',
  );
  return assets;
}

/**
 * Render the prompt block injected into the build prompt (via buildAstraPrompt).
 * Returns '' for an empty list so callers can append unconditionally. Ownership
 * of the exact wording lives HERE (not in pipeline.service) so it is unit-tested
 * and evolves with the client. Web ⇒ plain <img>; mobile ⇒ RN <Image> with the
 * given dimensions (React Native won't render a bare <img> and needs explicit
 * width/height).
 *
 * ── WHY THIS BLOCK IS WRITTEN AS A REQUIREMENT ──────────────────────────────
 * Generation 2b6bc443 (a restaurant site) received all six of these URLs in its
 * build prompt — a plated dish, a dining room, a chef, a sommelier — and shipped
 * a page with ZERO image elements. In place of the photos it wrote a component
 * literally named `GalleryTeaserImage` that renders Tailwind gradient <div>s,
 * commented "suggests a plate" and "suggests candlelight on a table". The hero
 * was a `HeroBackdrop()` of blurred divs. The menu cards were a name and a price.
 *
 * The old wording — "use them wherever the design calls for imagery" — was the
 * only soft rule in a build prompt where every other visual directive carries an
 * explicit "a post-build gate scans for this and every hit costs a repair turn".
 * A model reading that prompt correctly infers which rules are checked. So this
 * block now states the requirement, names the failure mode in the terms the model
 * actually produced it in (CSS standing in for a photograph), and cites the gate
 * — which image-usage-gate.ts makes a true statement rather than a bluff.
 */
export function renderImageAssetsPrompt(
  assets: ImageAsset[],
  platform: 'web' | 'mobile',
): string {
  if (assets.length === 0) return '';
  const lines = assets.map(
    (a) =>
      `- [${a.slot}] ${a.url}  (${a.width}x${a.height})  alt: "${a.alt}"  — ${a.attribution}`,
  );
  const usage =
    platform === 'mobile'
      ? 'Render each one with React Native <Image source={{ uri }} style={{ width, height }} /> ' +
        '(explicit dimensions REQUIRED — a bare <img> or a missing size renders nothing).'
      : 'Render each one with a plain <img src="…" alt="…"> (or next/image with `unoptimized`).';
  return (
    '\n\n--- REAL IMAGES (REQUIRED — use these EXACT URLs) ---\n' +
    'These are real, licensed Unsplash photos already matched to this app. Every URL ' +
    'below MUST appear in the code you ship. This is a CHECKED requirement, not a ' +
    'suggestion: a post-build gate counts the image elements in the files you authored, ' +
    'and a build that renders none of these photos is sent back for a repair turn.\n' +
    '- The [hero] / [background] / [banner] photo belongs in the first thing the visitor ' +
    'sees — the hero or showcase section. That section must not be a bare gradient.\n' +
    '- The [gallery] / [product] / [card] / [feature] / [thumbnail] photos belong in the ' +
    'repeating content: menu items, product tiles, gallery grids, listing rows. One photo ' +
    'per card, reused in order when there are more cards than photos.\n' +
    '- NEVER SIMULATE A PHOTOGRAPH. A CSS gradient, a blurred or coloured <div>, an icon ' +
    'standing in for a picture, or an empty box where a photo belongs is the exact defect ' +
    'this list exists to prevent — including when it is dressed up with a name like ' +
    '`GalleryImage` or a comment describing the photo it is imitating. If a section reads ' +
    'like it wants a photograph, give it one of these instead.\n' +
    '- Do NOT invent image URLs and do NOT hotlink random sites, and do NOT ship gray ' +
    'placeholder boxes where a real photo belongs. These are the only remote images ' +
    'available to this build.\n' +
    `${usage} Keep the provided alt text. Attribution shown in the list is optional ` +
    'to surface in the UI but must not be removed from any credit you do show.\n' +
    lines.join('\n')
  );
}
