// Unsplash search/curation client (A5 — real images for generated apps).
//
// HOST-SIDE PRE-FETCH: core-services runs on the host with unrestricted egress,
// so this reaches api.unsplash.com directly (no Squid allowlist needed for the
// primary path). The model then writes plain <img src="https://images.unsplash.com/...">
// — no in-container tool round-trips during codegen.
//
// Contract mirrors attachment.service.describeForGeneration / openrouter.client:
// TIMEOUT-BOUNDED and DEGRADED-SAFE — every function returns [] / resolves void
// on a missing key, network error, timeout, or bad payload. It NEVER throws, so
// a slow or down Unsplash degrades to a placeholder-free build instead of
// failing or stalling the generation.
//
// Unsplash API compliance (https://help.unsplash.com/en/articles/2511245):
//   • hotlink the returned urls.regular (never proxy/re-host the bytes),
//   • trigger the photo's download_location endpoint when a photo is USED
//     (triggerDownload below) — skipping this risks API-key suspension,
//   • attribute the photographer (attribution string + photographerUrl, both
//     carrying the required UTM params).

const UNSPLASH_SEARCH_URL = 'https://api.unsplash.com/search/photos';

/** Default per-photo orientation for search — heroes read best as landscape. */
export type UnsplashOrientation = 'landscape' | 'portrait' | 'squarish';

/**
 * Minimal structured-logger shape satisfied by both a pino `logger` and a
 * request-scoped `fastify.log`. Kept local (not imported) so this module never
 * pulls in the env-validated app config and stays unit-testable without a full
 * environment (same rationale as openrouter.client's UsageLogger).
 */
export interface ImageLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** A curated, ready-to-hotlink photo. `slot` is attached later by the orchestrator. */
export interface UnsplashPhoto {
  /** Unsplash photo id — used for de-duplication across queries. */
  id: string;
  /** urls.regular — the URL to hotlink in generated markup. */
  url: string;
  /**
   * urls.small (→ urls.thumb → url) — a lighter variant for thumbnails/avatars
   * and for the image-choice picker grid (QuestionOption.thumbUrl). Always a
   * usable URL: it degrades to `url` rather than ever being empty.
   */
  thumbUrl: string;
  /**
   * The HIGHEST-resolution variant worth fetching — urls.full (→ urls.raw →
   * `url`), with the imgix `w` parameter pinned to at most
   * {@link MAX_FULL_WIDTH}.
   *
   * NOT for markup: generated pages still hotlink `url` (urls.regular, 1080px),
   * which is what the Unsplash guidelines expect and what a browser should be
   * asked to download. This exists for the SERVER-SIDE consumers that feed the
   * photo into another model — today the image→video scroll hero, where fal's
   * output can only be as sharp as its input and a 1080px still is visibly soft
   * once it is scrubbed across a full-page background.
   *
   * Always a usable URL: it degrades to `url` rather than ever being empty.
   */
  fullUrl: string;
  /** Human alt text (alt_description → description → the search query). */
  alt: string;
  /** Native pixel dimensions — React Native <Image> needs explicit width/height. */
  width: number;
  height: number;
  /** Photographer display name (for attribution). */
  photographer: string;
  /** Photographer profile URL, with the required UTM params appended. */
  photographerUrl: string;
  /** links.download_location — GET this via triggerDownload() when the photo is used. */
  downloadLocation: string;
  /** Ready-made credit line, e.g. "Photo by Jane Doe on Unsplash". */
  attribution: string;
}

export interface SearchPhotosConfig {
  /** UNSPLASH_ACCESS_KEY. Empty ⇒ feature disabled ⇒ returns []. */
  accessKey: string;
  /** Abort the request after this many ms. */
  timeoutMs: number;
  /** Sent as the UTM source in attribution links (per Unsplash guidelines). */
  appName?: string | undefined;
  /** Preferred crop; defaults to landscape. */
  orientation?: UnsplashOrientation | undefined;
  /** Optional request-scoped logger. */
  log?: ImageLogger | undefined;
}

// ── Raw Unsplash API response subset (only the fields we map) ────────────────
interface UnsplashApiPhoto {
  id?: string;
  alt_description?: string | null;
  description?: string | null;
  width?: number;
  height?: number;
  urls?: { raw?: string; full?: string; regular?: string; small?: string; thumb?: string };
  links?: { html?: string; download?: string; download_location?: string };
  user?: { name?: string; username?: string; links?: { html?: string } };
}
interface UnsplashSearchResponse {
  results?: UnsplashApiPhoto[];
  total?: number;
}

/**
 * Log without letting a caller-supplied logger break the call. The success-path
 * log below sits INSIDE the same try that degrades to [], so a logger that
 * throws would otherwise discard a perfectly good result set — and a logger that
 * throws from inside the catch would escape a function documented to never
 * throw. Behaviour is unchanged for any normal (pino/fastify) logger.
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

/** Append the Unsplash-required UTM params to an attribution link. */
function withUtm(url: string, appName: string): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}utm_source=${encodeURIComponent(appName)}&utm_medium=referral`;
}

/**
 * Ceiling for {@link UnsplashPhoto.fullUrl}, in pixels.
 *
 * `urls.raw` is the ORIGINAL upload — routinely 6000px and tens of megabytes —
 * and `urls.full` is the same image at q=85 with no width cap. Neither is worth
 * downloading: 1920 is already ~1.5x the widest frame the scroll-video pipeline
 * renders (config.media.frameWidth), so anything above it is thrown away by the
 * first `scale=` filter while costing real transfer time on the fal call.
 */
export const MAX_FULL_WIDTH = 1920;

/**
 * The highest-resolution variant worth fetching, with the imgix `w` parameter
 * clamped to {@link MAX_FULL_WIDTH}.
 *
 * Unsplash serves every `urls.*` value through imgix, so the width is just a
 * query parameter: `urls.raw` carries none (original size), `urls.full` carries
 * none either (original size, q=85), and `urls.regular` is pinned at `w=1080`.
 * Preferring `full`/`raw` is therefore where the resolution comes from, and the
 * `w` we set is purely a CEILING on it — this only ever narrows, so a payload
 * that carries nothing but `regular` degrades to that same 1080px URL rather
 * than asking imgix to upscale it.
 *
 * Defensive: a value that will not parse as a URL (a test double, a relative
 * path, a future API change) is returned untouched rather than throwing — this
 * module's contract is that nothing in it ever throws.
 */
function toFullUrl(urls: UnsplashApiPhoto['urls'], fallback: string): string {
  const base = urls?.full ?? urls?.raw ?? fallback;
  if (typeof base !== 'string' || base.length === 0) return fallback;
  try {
    const parsed = new URL(base);
    const declared = Number(parsed.searchParams.get('w'));
    // Only ever narrows: an explicit width below the cap is left as the source
    // intended it, and anything absent/garbage/oversized becomes the cap.
    const width =
      Number.isFinite(declared) && declared > 0 ? Math.min(declared, MAX_FULL_WIDTH) : MAX_FULL_WIDTH;
    parsed.searchParams.set('w', String(width));
    return parsed.toString();
  } catch {
    return base;
  }
}

/** Map one raw API photo → UnsplashPhoto, or null when required fields are absent. */
function toPhoto(p: UnsplashApiPhoto, fallbackAlt: string, appName: string): UnsplashPhoto | null {
  const url = p.urls?.regular;
  const downloadLocation = p.links?.download_location;
  // A photo with no hotlink URL or no download_location is unusable / non-compliant.
  if (!url || !downloadLocation) return null;

  const name = p.user?.name?.trim() || 'Unsplash';
  const profile = p.user?.links?.html ?? 'https://unsplash.com';
  const alt = (p.alt_description || p.description || fallbackAlt).trim();

  return {
    id: p.id ?? url,
    url,
    // small is the picker-friendly size; thumb is the last resort before the
    // full regular URL (a payload can carry one without the other).
    thumbUrl: p.urls?.small ?? p.urls?.thumb ?? url,
    // The other end of the same ladder: the sharpest variant, capped. Never for
    // markup — see the field docs on UnsplashPhoto.
    fullUrl: toFullUrl(p.urls, url),
    alt: alt.length > 0 ? alt : fallbackAlt,
    width: typeof p.width === 'number' && Number.isFinite(p.width) ? p.width : 0,
    height: typeof p.height === 'number' && Number.isFinite(p.height) ? p.height : 0,
    photographer: name,
    photographerUrl: withUtm(profile, appName),
    downloadLocation,
    attribution: `Photo by ${name} on Unsplash`,
  };
}

/**
 * Search Unsplash for up to `count` high-quality photos matching `query`.
 * Returns [] on a missing key, an empty query, count <= 0, or ANY failure
 * (network, timeout, non-2xx, malformed body) — never throws.
 */
export async function searchPhotos(
  query: string,
  count: number,
  cfg: SearchPhotosConfig,
): Promise<UnsplashPhoto[]> {
  const q = query.trim();
  if (!cfg.accessKey || q.length === 0 || count <= 0) return [];

  const appName = cfg.appName ?? 'microdolphin';
  const params = new URLSearchParams({
    query: q,
    per_page: String(Math.min(count, 30)),
    content_filter: 'high',
    orientation: cfg.orientation ?? 'landscape',
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fetch(`${UNSPLASH_SEARCH_URL}?${params.toString()}`, {
      method: 'GET',
      headers: {
        Authorization: `Client-ID ${cfg.accessKey}`,
        'Accept-Version': 'v1',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      safeLog(
        cfg.log,
        'warn',
        { provider: 'unsplash', query: q, status: response.status },
        'unsplash_search_non_ok',
      );
      return [];
    }

    const body = (await response.json()) as UnsplashSearchResponse;
    const raw = Array.isArray(body.results) ? body.results : [];
    const photos = raw
      .map((p) => toPhoto(p, q, appName))
      .filter((p): p is UnsplashPhoto => p !== null)
      .slice(0, count);

    safeLog(
      cfg.log,
      'info',
      {
        provider: 'unsplash',
        caller: 'image_search',
        query: q,
        results: photos.length,
        latency_ms: Date.now() - startedAt,
      },
      'unsplash_search',
    );
    return photos;
  } catch (err) {
    // AbortError (timeout) and any network/parse failure both degrade to [].
    safeLog(
      cfg.log,
      'warn',
      { provider: 'unsplash', query: q, err: (err as Error).message },
      'unsplash_search_failed',
    );
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export interface TriggerDownloadConfig {
  accessKey: string;
  /** Abort the request after this many ms (short — this is fire-and-forget). */
  timeoutMs?: number | undefined;
  log?: ImageLogger | undefined;
}

/**
 * Trigger Unsplash's download endpoint for a photo that is actually being used.
 * REQUIRED by the Unsplash API Guidelines whenever a photo is downloaded/embedded
 * ("trigger a download"). Best-effort and fire-and-forget: resolves void on any
 * outcome, never throws. Skipping this risks API-key suspension, so callers
 * should invoke it for every photo they inject — but must not let it block or
 * fail the build.
 */
export async function triggerDownload(
  downloadLocation: string,
  cfg: TriggerDownloadConfig,
): Promise<void> {
  if (!cfg.accessKey || !downloadLocation) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 4000);
  try {
    await fetch(downloadLocation, {
      method: 'GET',
      headers: {
        Authorization: `Client-ID ${cfg.accessKey}`,
        'Accept-Version': 'v1',
      },
      signal: controller.signal,
    });
  } catch (err) {
    safeLog(
      cfg.log,
      'warn',
      { provider: 'unsplash', err: (err as Error).message },
      'unsplash_download_trigger_failed',
    );
  } finally {
    clearTimeout(timer);
  }
}
