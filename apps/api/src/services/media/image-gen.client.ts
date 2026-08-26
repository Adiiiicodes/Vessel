// fal.ai TEXT→IMAGE client — the generated hero keyframe.
//
// WHY THIS EXISTS (the competitive finding, A1): the scroll-video hero used to
// start life as an Unsplash keyword search. A brief asking for "Mercedes S-Class
// interior at dusk, ambient lighting" returned a daylight A-Class, and no amount
// of prompt engineering downstream fixes a wrong photograph. The film can only
// ever be as art-directed as the still it animates, so the still is now AUTHORED
// to a photographic brief (media-plan.ts's `imagePrompt`) rather than searched.
//
// HOST-SIDE ONLY, same posture as fal.client.ts: the sandbox has zero egress, so
// the image is produced here and staged as local bytes.
//
// It is deliberately a THIN caller of `runFalQueueJob` in fal.client.ts rather
// than a second copy of the queue walk. The deadline handling, the
// consecutive-poll-failure tolerance and the poll-sleep floor are properties of
// fal's protocol, not of video, and two hand-maintained copies would drift the
// moment one of them was tuned.
//
// DEGRADED-SAFE and NEVER THROWS: every failure mode (missing key, disabled
// model slug, HTTP error, queue failure, timeout, unparseable body, a result
// payload with no recognisable image URL, a malformed argument from a
// non-TypeScript caller) resolves to `null`. The caller's contract is that null
// means "fall back to the Unsplash + image-choice path", never "fail the build".

import { runFalQueueJob, type FalQueueConfig } from './fal.client.js';

/** The photographic brief for the hero still. */
export interface GenerateHeroImageInput {
  /**
   * The BRIEF, not a search query: subject + lens/framing + lighting + time of
   * day + mood + palette + the clear-centre composition rule. Built by the
   * classifier in media-plan.ts.
   */
  prompt: string;
  /**
   * Optional `aspect_ratio` passthrough for models that take one (Flux Ultra,
   * Seedream, Imagen) instead of the `image_size` enum. Sent verbatim when set,
   * omitted entirely when not, so neither family is broken by the other's field.
   */
  aspectRatio?: string | undefined;
}

export interface GenerateHeroImageConfig extends FalQueueConfig {
  /**
   * Requested output size, sent verbatim as `image_size` when non-empty
   * (Flux-family enum, e.g. 'landscape_16_9'). Empty ⇒ the model's own default.
   */
  imageSize?: string | undefined;
}

export interface HeroImageResult {
  /** Remote URL of the generated still — download it host-side, never ship it. */
  imageUrl: string;
}

/**
 * Ceiling on how long the hero image may take, regardless of FAL_TIMEOUT_MS.
 *
 * This call is on the SYNCHRONOUS pre-build path (the poster has to exist before
 * the model is prompted), whereas FAL_TIMEOUT_MS is sized for a 4-minute VIDEO
 * render that runs in the background. Inheriting that budget would let a stuck
 * image job stall the whole generation for four minutes for an asset Unsplash
 * could have supplied instantly. Text-to-image on fal is single-digit seconds
 * warm, so 90s is already generous; anything slower is degraded and the fallback
 * is the better product.
 */
export const HERO_IMAGE_TIMEOUT_CAP_MS = 90_000;

/**
 * Wall-clock budget for pulling the finished still off fal's CDN.
 *
 * Its own constant rather than a reuse of `config.unsplash.timeoutMs` (6s):
 * that knob sizes an Unsplash API call, and borrowing it to bound a multi-MB
 * download from a different provider is the kind of silent coupling that breaks
 * the day someone tightens it. A generated 16:9 still is 1-4 MB.
 */
export const HERO_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;

/** Trim anything, tolerating a non-string (never throws). */
function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

// ── Raw fal.ai text-to-image result subsets (only the fields we read) ─────────
// There is no shared fal schema across image models: flux returns
// `{ images: [{ url }] }`, some wrappers return `{ image: { url } }`, a few
// return a bare string in `images[0]`, and a couple nest under `output`.
interface FalImageResultResponse {
  images?: Array<{ url?: string } | string>;
  image?: { url?: string };
  output?: { url?: string; images?: Array<{ url?: string } | string> };
}

/**
 * Pull the output image URL out of a fal result payload, tolerating the known
 * shapes. Returns null when none matches — callers should log the raw shape so
 * a new model's schema is one grep away.
 */
export function extractImageUrl(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const r = body as FalImageResultResponse;
  const first = Array.isArray(r.images) ? r.images[0] : undefined;
  const nestedFirst = Array.isArray(r.output?.images) ? r.output?.images[0] : undefined;
  const candidates: unknown[] = [
    typeof first === 'string' ? first : first?.url,
    r.image?.url,
    r.output?.url,
    typeof nestedFirst === 'string' ? nestedFirst : nestedFirst?.url,
  ];
  for (const candidate of candidates) {
    const value = trimmedString(candidate);
    if (value.length > 0) return value;
  }
  return null;
}

/**
 * Generate ONE hero keyframe from a photographic brief via fal.ai's queue API.
 *
 * The request body is built GENERICALLY for text-to-image models
 * (`{ prompt, num_images: 1 }` plus whichever sizing field is configured), so
 * swapping FAL_IMAGE_MODEL does not require a code change — fal's schemas are
 * permissive, so a model that does not know `image_size`/`aspect_ratio` ignores
 * it.
 *
 * Exactly ONE image is requested: this is a paid call on the synchronous build
 * path, and the resolution order (hero-image-source.ts) deliberately does NOT
 * offer generated candidates to choose between, so a second image would be spend
 * with nowhere to go.
 *
 * Returns null on ANY failure. Never throws.
 */
export async function generateHeroImage(
  input: GenerateHeroImageInput,
  cfg: GenerateHeroImageConfig,
): Promise<HeroImageResult | null> {
  // Defensive argument handling, mirroring generateVideoFromImage: every read of
  // `input`/`cfg` is typeof-guarded so a malformed call degrades to null instead
  // of throwing past the caller.
  if (typeof cfg !== 'object' || cfg === null) return null;
  if (typeof input !== 'object' || input === null) return null;
  const prompt = trimmedString(input.prompt);
  if (prompt.length === 0) return null;

  const imageSize = trimmedString(cfg.imageSize);
  const aspectRatio = trimmedString(input.aspectRatio);

  const job = await runFalQueueJob(
    {
      prompt,
      num_images: 1,
      ...(imageSize ? { image_size: imageSize } : {}),
      ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    },
    {
      ...cfg,
      // The synchronous-path ceiling — see HERO_IMAGE_TIMEOUT_CAP_MS. A garbage
      // (NaN / non-positive) configured timeout falls back to the cap rather
      // than producing a NaN deadline, which would make every budget check
      // false and abandon the run on the first poll.
      timeoutMs:
        typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0
          ? Math.min(cfg.timeoutMs, HERO_IMAGE_TIMEOUT_CAP_MS)
          : HERO_IMAGE_TIMEOUT_CAP_MS,
    },
  );
  if (!job) return null;

  const imageUrl = extractImageUrl(job.result);
  if (imageUrl === null) {
    // A new/changed model schema lands here. Dump the raw shape so the fix is a
    // one-line addition to extractImageUrl rather than a debugging session.
    cfg.log?.debug?.({ provider: 'fal', model: job.model, raw: job.result }, 'fal_image_result_shape');
    cfg.log?.warn(
      {
        provider: 'fal',
        model: job.model,
        keys: typeof job.result === 'object' && job.result !== null ? Object.keys(job.result) : [],
      },
      'fal_result_no_image_url',
    );
    return null;
  }

  cfg.log?.info(
    {
      provider: 'fal',
      // Distinct from the clip's `caller: 'scroll_video'` so the SECOND paid fal
      // call per generation is greppable on its own — one hero image, one clip.
      caller: 'hero_image',
      model: job.model,
      latency_ms: job.latencyMs,
    },
    'fal_hero_image_generated',
  );
  return { imageUrl };
}
