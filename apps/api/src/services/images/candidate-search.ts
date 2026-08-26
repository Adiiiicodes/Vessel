// Image CANDIDATE search — the "pick one of these four photos" path used by the
// image→video scroll hero, as opposed to image-asset.service.ts's "here are the
// photos the model should embed" path.
//
// WHY THIS IS A SEPARATE MODULE FROM image-asset.service.ts:
//   • that module resolves ONE photo per layout slot and every photo it returns
//     IS used, so it fires the Unsplash download trigger for all of them;
//   • here N photos are only CANDIDATES — exactly one is ever used. Triggering
//     the download endpoint for all four would over-report usage to Unsplash
//     (the guidelines say to trigger "when a photo is downloaded/used"), so the
//     trigger deliberately does NOT happen during search. The pipeline calls
//     triggerChosenDownload() once, after the user has picked.
//
// DEGRADED-SAFE, like every other module in this folder: returns [] on a missing
// key, an empty query, a non-positive count, or ANY failure — it never throws.
// Zero/one candidate simply means no picker is worth showing (askImageChoice
// returns null for <2), and the caller proceeds without a chosen image.

import {
  searchPhotos,
  triggerDownload,
  type ImageLogger,
  type UnsplashOrientation,
  type UnsplashPhoto,
} from './unsplash.client.js';

/** How many candidates a picker shows when the caller doesn't say. */
export const DEFAULT_CANDIDATE_COUNT = 4;

/**
 * Hard ceiling on a single candidate search. The question UI is a small grid and
 * QuestionOption sets are capped at 4 by CONTRACT.md anyway — this only bounds
 * a caller passing something absurd, it is not the product limit.
 */
export const MAX_CANDIDATE_COUNT = 10;

/**
 * The logger is caller-supplied, so it is treated as hostile: a logger that
 * throws must not turn a good result list into [] (the catch below would
 * swallow it) or make this module throw out of its own error handler.
 */
function safeLog(
  log: ImageLogger | undefined,
  level: 'info' | 'warn',
  obj: Record<string, unknown>,
  msg: string,
): void {
  try {
    log?.[level](obj, msg);
  } catch {
    /* best-effort */
  }
}

export interface CandidateSearchConfig {
  /** UNSPLASH_ACCESS_KEY. Empty ⇒ feature disabled ⇒ returns []. */
  accessKey: string;
  /** Per-request timeout, forwarded to searchPhotos. */
  timeoutMs: number;
  /** UTM source label for attribution links; defaults to 'microdolphin'. */
  appName?: string | undefined;
  /** Crop preference; defaults to landscape (video heroes are wide). */
  orientation?: UnsplashOrientation | undefined;
  log?: ImageLogger | undefined;
}

/**
 * Search Unsplash for up to `count` DISTINCT candidate photos for `query`.
 *
 * Thin orchestration over searchPhotos: one request, landscape by default,
 * de-duplicated by photo id, bounded by MAX_CANDIDATE_COUNT. Pass `undefined`
 * for `count` to get DEFAULT_CANDIDATE_COUNT.
 *
 * Does NOT trigger the Unsplash download endpoint — see the module header; call
 * triggerChosenDownload() for the single photo that ends up being used.
 *
 * Never throws: any failure (no key, empty query, network, timeout, non-2xx,
 * malformed body) resolves to [].
 */
export async function searchImageCandidates(
  query: string,
  count: number = DEFAULT_CANDIDATE_COUNT,
  cfg: CandidateSearchConfig,
): Promise<UnsplashPhoto[]> {
  try {
    const q = typeof query === 'string' ? query.trim() : '';
    if (!cfg?.accessKey || q.length === 0) return [];

    // A non-finite count (NaN/Infinity from an arithmetic caller) falls back to
    // the default; a non-positive one means "none" and short-circuits.
    const requested = Number.isFinite(count) ? Math.trunc(count) : DEFAULT_CANDIDATE_COUNT;
    if (requested <= 0) return [];
    const wanted = Math.min(requested, MAX_CANDIDATE_COUNT);

    const photos = await searchPhotos(q, wanted, {
      accessKey: cfg.accessKey,
      timeoutMs: cfg.timeoutMs,
      appName: cfg.appName,
      orientation: cfg.orientation ?? 'landscape',
      log: cfg.log,
    });

    // Unsplash can surface the same photo twice across pages/collections; two
    // identical tiles in a 4-up picker looks broken and makes the answer
    // ambiguous, so collapse by id.
    const seen = new Set<string>();
    const unique: UnsplashPhoto[] = [];
    for (const photo of photos) {
      if (!photo || seen.has(photo.id)) continue;
      seen.add(photo.id);
      unique.push(photo);
      if (unique.length >= wanted) break;
    }

    safeLog(
      cfg.log,
      'info',
      { caller: 'image_candidates', query: q, requested: wanted, candidates: unique.length },
      'image_candidates_searched',
    );
    return unique;
  } catch (err) {
    safeLog(
      cfg?.log,
      'warn',
      { provider: 'unsplash', caller: 'image_candidates', err: (err as Error)?.message },
      'image_candidates_failed',
    );
    return [];
  }
}

/**
 * Fire the Unsplash download trigger for the ONE candidate that was actually
 * chosen (ToS: trigger on use — skipping it risks API-key suspension, doing it
 * for the rejected candidates over-reports usage).
 *
 * Best-effort and fire-and-forget: resolves void for a missing photo, a photo
 * with no download_location, a missing key, or any network failure. Never throws
 * and must never gate the generation.
 */
export async function triggerChosenDownload(
  photo: UnsplashPhoto | null | undefined,
  cfg: CandidateSearchConfig,
): Promise<void> {
  try {
    if (!photo?.downloadLocation || !cfg?.accessKey) return;
    await triggerDownload(photo.downloadLocation, {
      accessKey: cfg.accessKey,
      timeoutMs: cfg.timeoutMs,
      log: cfg.log,
    });
  } catch (err) {
    safeLog(
      cfg?.log,
      'warn',
      { provider: 'unsplash', caller: 'image_candidates', err: (err as Error)?.message },
      'image_candidate_download_trigger_failed',
    );
  }
}
