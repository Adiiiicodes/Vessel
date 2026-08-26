'use client';

// NOTE — this module must NEVER import `three` / `@react-three/*`. It is reachable from
// `app/page.tsx` through `<ScrollVideoSection>`, so anything pulled in here lands in the
// INITIAL page bundle. Frame scrubbing is a 2D canvas job; it needs no WebGL at all, and
// that is the whole point of the component (see the header of components/three/scene-progress.ts
// for the measured cost of getting this wrong: 141 kB -> 351 kB First Load).
import * as React from 'react';
import type { MotionValue } from 'motion/react';

import { usePrefersReducedMotion } from '@/components/three/usePrefersReducedMotion';
import { cn } from '@/lib/utils';

/**
 * `public/media/<slot>/manifest.json`, written by the pipeline beside the frames.
 *
 * `frameCount` is the only field that matters — everything else is advisory, because
 * the painter measures the decoded bitmaps itself rather than trusting the file.
 */
export interface ScrollVideoVariant {
  /** Directory holding this rung's frames, relative to the media root (e.g. `m`). */
  path: string;
  /** How many `frame-NNNN.<ext>` files sit in that directory. */
  frameCount: number;
  /** Frame width in px — the number the rung is CHOSEN by. */
  width: number;
}

export interface ScrollVideoManifest {
  /** How many `frame-NNNN.<ext>` files sit beside the manifest. */
  frameCount: number;
  /**
   * Frame width in pixels. Advisory: cover-fit measures the decoded bitmap itself, but this is
   * what sizes the decode budget and clamps the canvas backing store BEFORE any frame has landed.
   * Absent, both fall back to the first frame's `naturalWidth`.
   */
  width?: number;
  /** Frame height in pixels. Advisory — 16:9 is assumed when it is missing. */
  height?: number;
  /** Frame extension without the dot. Defaults to `webp`. */
  ext?: string;
  /**
   * A smaller copy of the SAME film, for devices that cannot use the full-size
   * frames. Optional and frequently absent — every manifest written before the
   * ladder existed omits it, and its absence simply means "one sequence".
   */
  mobile?: ScrollVideoVariant;
}

/**
 * Hard ceiling on the sequence length.
 *
 * The count on its own is meaningless — what costs memory is PIXELS: a decoded bitmap is
 * width × height × 4 bytes. 300 frames is the longest scrub the component will honour, and
 * {@link MAX_DECODED_PIXELS} is what actually bounds the resident bitmaps inside that.
 *
 * RAISED from 180 with the density work. The measured defect was a scrub that advanced one
 * frame every ~37 px of scroll — a visible step, which is what "it looks choppy, not like a
 * film" actually is. The pipeline now ships 240, and the ceiling has to sit above what the
 * pipeline ships or the manifest is silently truncated and the last fifth of the film never
 * plays. The ceiling is NOT the density mechanism though: {@link SUBFRAME_STEPS} is, and it
 * is what makes the step size perceptually continuous without buying more frames.
 */
const MAX_FRAMES = 300;

/**
 * Blend positions rendered BETWEEN two consecutive frames.
 *
 * The scrub used to `Math.round()` the frame position and throw the fraction away, so the
 * canvas could only ever show one of `frameCount` discrete images: at 120 frames over a
 * ~500vh page that is a new image every ~37 px, and the eye reads the steps.
 *
 * Keeping the fraction and cross-fading frame `i` into frame `i+1` multiplies the number of
 * distinct visual states by this factor for free — no extra bytes over the wire, no extra
 * memory. At 240 frames × 4 steps that is 960 states over the same scroll, ~4 px each, which
 * is past the point where a step is perceptible.
 *
 * WHY QUANTISE AT ALL rather than paint the exact fraction: `change` fires on every frame of
 * a scroll and each paint is now up to TWO cover-fitted `drawImage` calls at canvas
 * resolution. Quantising means an unchanged step still costs nothing, which is the property
 * that made the original single-frame scrub cheap. 4 is chosen because the improvement is
 * invisible past it and the cost is not.
 */
const SUBFRAME_STEPS = 4;

/**
 * Total pixels the component eagerly `decode()`s across the whole sequence.
 *
 * The arithmetic, at 4 bytes per decoded pixel:
 *
 * - 150 MP is ~600 MB worst case — a ceiling, not a target.
 * - A typical hero (120 frames of 1280×720) is 120 × 921,600 = 110.6 MP ≈ 442 MB, so the whole
 *   sequence fits inside the budget and every frame is decoded up front, as before.
 * - A 1920×1080 sequence is 2.07 MP a frame, so the first 72 are decoded and the rest are not.
 *
 * Past the budget the frames are still LOADED — only the eager `decode()` is skipped. `drawImage`
 * then decodes on first paint, which costs a few milliseconds the first time the scrub reaches
 * that part of the sequence; in exchange the browser may evict those bitmaps under memory
 * pressure instead of being pinned by a `decode()` we asked for and never released.
 */
const MAX_DECODED_PIXELS = 150_000_000;

/** Assumed frame aspect when the manifest gives a width but no height. Every render is 16:9. */
const ASSUMED_FRAME_ASPECT = 9 / 16;
/** Assumed frame width when the manifest carries no dimensions at all. */
const ASSUMED_FRAME_WIDTH = 1280;

/** First retry gap; each subsequent one is multiplied by {@link POLL_BACKOFF}. */
const POLL_FIRST_DELAY_MS = 2_000;
/** Ceiling for the retry gap, so a long wait settles into a steady ~10s poll. */
const POLL_MAX_DELAY_MS = 10_000;
const POLL_BACKOFF = 1.75;
/** How long to keep asking for a manifest that has not arrived yet. */
const DEFAULT_POLL_WINDOW_MS = 120_000;

/** Frames decoded in parallel. Enough to fill the pipe, few enough not to stall the main thread. */
const DECODE_CONCURRENCY = 6;
/** Fraction of the sequence that must be decoded before the canvas replaces the poster. */
const READY_FRACTION = 0.1;
/**
 * Canvas backing-store cap. Beyond 2× the extra pixels are invisible and cost real memory — and
 * the sizing effect clamps it again to the frames' own width, since upscaling past the source
 * buys nothing but blur.
 */
const MAX_DEVICE_PIXEL_RATIO = 2;

/**
 * The last-resort backdrop: pure CSS, drawn from the theme tokens, no network at all.
 * It is what a visitor sees when neither the frames NOR the poster exist yet — which is
 * the normal state of a freshly generated page whose media is still rendering.
 */
const PLACEHOLDER_WASH =
  'radial-gradient(120% 90% at 15% 8%, hsl(var(--primary) / 0.22), transparent 60%),' +
  'radial-gradient(90% 80% at 85% 18%, hsl(var(--accent) / 0.45), transparent 62%),' +
  'radial-gradient(130% 100% at 50% 110%, hsl(var(--ring) / 0.28), transparent 60%)';

/** `'/media/hero/'` -> `'/media/hero'`, so `${base}/poster.webp` never doubles the slash. */
function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** `0` -> `'/media/hero/frame-0001.webp'`. Frame files are 1-based and zero-padded to 4. */
function frameUrl(base: string, index: number, extension: string): string {
  return `${base}/frame-${String(index + 1).padStart(4, '0')}.${extension}`;
}

/**
 * Parse whatever `manifest.json` actually contained.
 *
 * Returns `null` for anything unusable, which is the signal to stay in poster mode and
 * keep polling — a half-written manifest is exactly what a late-arriving media drop looks
 * like mid-copy, and treating it as fatal would strand the section on the placeholder.
 */
function normalizeManifest(value: unknown): ScrollVideoManifest | null {
  if (typeof value !== 'object' || value === null) return null;

  const record = value as Record<string, unknown>;
  const count = Number(record.frameCount);
  if (!Number.isFinite(count) || count < 1) return null;

  const rawExtension = typeof record.ext === 'string' ? record.ext.replace(/^\./, '').toLowerCase() : '';
  const width = Number(record.width);
  const height = Number(record.height);
  const mobile = normalizeVariant(record.mobile);

  return {
    frameCount: Math.min(MAX_FRAMES, Math.floor(count)),
    ext: /^[a-z0-9]{1,5}$/.test(rawExtension) ? rawExtension : 'webp',
    ...(Number.isFinite(width) && width > 0 ? { width: Math.round(width) } : {}),
    ...(Number.isFinite(height) && height > 0 ? { height: Math.round(height) } : {}),
    ...(mobile ? { mobile } : {}),
  };
}

/**
 * Validate one ladder rung, or return null.
 *
 * Every field is checked because a rung is a URL PREFIX: `path` is interpolated
 * straight into a frame request, so it is restricted to a plain single-segment
 * directory name — no slashes, no dots, nothing that could walk out of the media
 * directory. A rung that fails any check is dropped, which falls the component
 * back to the full-size frames rather than issuing requests that 404.
 */
function normalizeVariant(value: unknown): ScrollVideoVariant | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;

  const path = typeof record.path === 'string' ? record.path.trim() : '';
  if (!/^[a-z0-9_-]{1,16}$/i.test(path)) return null;

  const count = Number(record.frameCount);
  if (!Number.isFinite(count) || count < 1) return null;

  const width = Number(record.width);
  if (!Number.isFinite(width) || width < 1) return null;

  return {
    path,
    frameCount: Math.min(MAX_FRAMES, Math.floor(count)),
    width: Math.round(width),
  };
}

/**
 * Pixels in one frame of the SELECTED rung. Never returns 0, so it is always safe to divide
 * {@link MAX_DECODED_PIXELS} by it.
 *
 * Takes the resolved width rather than reading `manifest.width`: on the mobile rung the frames
 * are a quarter of the manifest's headline size, and budgeting against the full-size number
 * would skip the eager decode on frames that comfortably fit — the stutter this budget exists
 * to prevent, bought for nothing.
 */
function estimateFramePixels(frameWidth: number, manifest: ScrollVideoManifest): number {
  const width = frameWidth > 0 ? frameWidth : ASSUMED_FRAME_WIDTH;
  // The manifest's `height` (when it carries one) describes the FULL-SIZE frames, so it is
  // scaled by the rung's own width rather than used directly. Both rungs come from the same
  // clip through the same `-2` height filter, so the aspect is identical.
  const aspect =
    manifest.height !== undefined &&
    manifest.height > 0 &&
    manifest.width !== undefined &&
    manifest.width > 0
      ? manifest.height / manifest.width
      : ASSUMED_FRAME_ASPECT;
  return Math.max(1, width * Math.round(width * aspect));
}

/**
 * Drop every decoded bitmap. ~120 full-resolution frames is hundreds of megabytes, so the source
 * is removed rather than left for the collector to notice eventually.
 *
 * ORDER MATTERS, and only in one direction: removing `src` aborts an in-flight request, which
 * fires `error` — and that event is what SETTLES the promise `loadFrame` is awaiting, after which
 * `loadFrame` unhooks its own handlers. Nulling `onload`/`onerror` here first (as this used to)
 * swallowed that event and left up to `DECODE_CONCURRENCY` promises — and the closures they
 * retain, images included — pending forever on every unmount.
 */
/**
 * Which rung of the ladder this device should download, decided ONCE.
 *
 * The rule is "how many pixels wide is the thing I am painting into" — not a
 * user-agent sniff and not a breakpoint. `stageWidth` is the element's own CSS
 * width and the ratio is clamped exactly the way the canvas backing store
 * clamps it ({@link MAX_DEVICE_PIXEL_RATIO}), so the comparison is against the
 * real number of pixels that will ever be drawn. A 390px phone at dpr 3 paints
 * 780 of them; the 960px rung covers that completely and costs about a quarter
 * of the bytes of the 1920px one, every byte of which would have been decoded
 * and then thrown away by the cover-fit.
 *
 * The 1.15 slack is for the in-between devices (a 1024px tablet at dpr 1): the
 * small rung is a hair short there, and a hair of softness on a background film
 * is a far better trade than four times the bytes.
 *
 * DECIDED ONCE, never re-evaluated: rotating a phone or dragging a window
 * across displays must not restart a multi-megabyte download mid-scroll.
 */
function chooseVariant(
  manifest: ScrollVideoManifest,
  stageWidth: number,
): ScrollVideoVariant | null {
  const mobile = manifest.mobile;
  if (!mobile) return null;
  // No usable measurement (SSR, a stage not laid out yet) — take the safe rung.
  // Being handed the small frames on a desktop is a soft-looking hero; being
  // handed 25 MB on a phone is a page that never plays at all.
  if (!Number.isFinite(stageWidth) || stageWidth <= 0) return mobile;

  const ratio = Math.min(
    MAX_DEVICE_PIXEL_RATIO,
    typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1,
  );
  return stageWidth * ratio <= mobile.width * 1.15 ? mobile : null;
}

/** A frame that `drawImage` can actually paint. Anything else is still in flight, or 404'd. */
function isPaintable(image: HTMLImageElement | undefined): image is HTMLImageElement {
  return image !== undefined && image.complete && image.naturalWidth > 0;
}

/**
 * Cover-fit one frame into the backing store: scale by the LARGER ratio and centre the
 * overflow, so the stage is always filled and the frame is never letterboxed or distorted.
 *
 * Extracted from `paint` when the blend landed — both the base frame and the one being faded
 * over it must be fitted identically, or the cross-fade would show the subject sliding.
 */
function drawCover(
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
  width: number,
  height: number,
): void {
  const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
  const drawWidth = image.naturalWidth * scale;
  const drawHeight = image.naturalHeight * scale;
  context.drawImage(image, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight);
}

function releaseFrames(images: HTMLImageElement[]): void {
  for (const image of images) {
    if (!image) continue;
    image.removeAttribute('src');
  }
  images.length = 0;
}

export interface ScrollVideoFramesProps {
  /** Media directory, e.g. `/media/hero`. Must contain `manifest.json`, `poster.webp` and the frames. */
  src: string;
  /**
   * 0..1 scrub position. A `MotionValue`, NEVER React state: a scroll-linked value changes
   * on every frame of a scroll, and as state it would re-render the tree ~60x/s. Omit it
   * (or pass `null`) for a still: the component then renders the poster and fetches nothing else.
   */
  progress?: MotionValue<number> | null;
  /** Describe the footage for assistive tech, or omit to mark the stage decorative. */
  ariaLabel?: string;
  /** Override the poster path. Defaults to `${src}/poster.webp`. */
  posterSrc?: string;
  /** Skip the viewport gate and start preloading immediately. Use only above the fold. */
  eager?: boolean;
  /** How early preloading starts. Default `'100%'` — one viewport of runway. */
  rootMargin?: string;
  /** How long to keep polling for a manifest that has not been written yet. Default 120000. */
  pollForMs?: number;
  /** Sizing/positioning. The component fills its parent, so give the parent a height. */
  className?: string;
}

/**
 * The frame painter behind {@link ScrollVideoSection} — an Apple-style scroll scrub, driven
 * by a `MotionValue` and drawn onto a plain 2D canvas.
 *
 * You normally render `<ScrollVideoSection>` instead; reach for this directly only when you
 * already own the scroll track and just want the picture.
 *
 * ## What it does, in the order it does it
 *
 * 1. **Nothing**, until an `IntersectionObserver` says the stage is within `rootMargin` of
 *    the viewport. A below-the-fold scroll video costs zero bytes upfront.
 * 2. Fetches `${src}/manifest.json`. **A missing manifest is normal, not an error** — the
 *    media pipeline renders the frames asynchronously and the page can build, deploy and be
 *    viewed before they land. So it re-polls with backoff (2s, growing to a steady 10s) for
 *    up to `pollForMs`, and upgrades to scrub mode the moment the file appears.
 * 3. Preloads every frame through a small worker pool, in order, so the opening frames are ready
 *    first, and `decode()`s them up front until the pixel budget is spent (see
 *    {@link MAX_DECODED_PIXELS} — the rest still paint, the browser just decodes them lazily).
 *    Frames that 404 — a partial drop — are re-requested on the same backoff as the manifest.
 * 4. Swaps the poster for the canvas once ~10% of the sequence is decoded, then paints
 *    `frame[round(progress × (N-1))]` from inside the `MotionValue` change callback —
 *    no rAF loop, no per-frame React render, and no repaint when the index has not moved.
 *
 * ## What it shows when things are missing
 *
 * Three layers, always stacked, degrading downwards with no code path that renders blank:
 * canvas (frames) -> poster (`${src}/poster.webp`) -> a code-drawn gradient. A 404 on the
 * poster fades it out and reveals the gradient; a later poll re-tries it, because the poster
 * usually arrives in the same drop as the frames.
 *
 * `prefers-reduced-motion` pins it to the poster and skips the manifest, the preload and the
 * canvas entirely — scrubbing is the motion the user asked not to see.
 *
 * @example
 * // Inside your own scroll track
 * const trackRef = React.useRef<HTMLElement>(null);
 * const { scrollYProgress } = useScroll({ target: trackRef, offset: ['start start', 'end end'] });
 *
 * <section ref={trackRef} style={{ height: '300vh' }} className="relative">
 *   <div className="sticky top-0 h-screen overflow-hidden">
 *     <ScrollVideoFrames src="/media/hero" progress={scrollYProgress} className="absolute inset-0" />
 *   </div>
 * </section>
 *
 * @example
 * // As a still — no progress, so no manifest fetch and no frames: the poster and nothing else.
 * <div className="relative h-[60vh]">
 *   <ScrollVideoFrames src="/media/hero" ariaLabel="The lathe cutting a bearing race" />
 * </div>
 */
export function ScrollVideoFrames({
  src,
  progress = null,
  ariaLabel,
  posterSrc,
  eager = false,
  rootMargin = '100%',
  pollForMs = DEFAULT_POLL_WINDOW_MS,
  className,
}: ScrollVideoFramesProps) {
  const base = trimTrailingSlash(src);
  const poster = posterSrc ?? `${base}/poster.webp`;

  const stageRef = React.useRef<HTMLDivElement | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  /** The decoded sequence. A ref, not state: it is read by the paint path, never rendered. */
  const framesRef = React.useRef<HTMLImageElement[]>([]);
  /**
   * Last painted position, in FRACTIONAL frames (2.75 = frame 2, 75% faded into frame 3), so an
   * unchanged scroll step costs nothing. `-1` = never painted.
   */
  const positionRef = React.useRef(-1);
  /** Mirrors `posterFailed` for the poll loop, which cannot see the state closure. */
  const posterFailedRef = React.useRef(false);

  const reduced = usePrefersReducedMotion();
  const [near, setNear] = React.useState(false);
  const [manifest, setManifest] = React.useState<ScrollVideoManifest | null>(null);
  /**
   * The chosen ladder rung, and whether the choice has been MADE. Two pieces of
   * state because `null` is a legitimate answer ("the full-size frames"), so it
   * cannot double as "not decided yet" — and the preload must not start before
   * the decision or a phone downloads the big sequence and then the small one.
   */
  const [variant, setVariant] = React.useState<ScrollVideoVariant | null>(null);
  const [variantChosen, setVariantChosen] = React.useState(false);
  const [decodedEnough, setDecodedEnough] = React.useState(false);
  const [posterFailed, setPosterFailed] = React.useState(false);
  const [posterAttempt, setPosterAttempt] = React.useState(0);
  /**
   * Native width of the source frames, once known (`0` = not yet). State rather than a ref
   * because the canvas-sizing effect has to re-run and re-clamp the moment it lands.
   */
  const [sourceWidth, setSourceWidth] = React.useState(0);

  // No scrub position, or the user asked for less movement: this is a still. Everything
  // below short-circuits on it, so poster mode never issues a single extra request.
  const canScrub = !reduced && progress != null;
  const scrubbing = canScrub && manifest !== null && variantChosen;
  const painting = scrubbing && decodedEnough;

  /**
   * The sequence actually being downloaded: URL prefix, frame count and frame width,
   * from whichever rung was chosen. `null` until the manifest lands AND the rung is
   * picked, which is precisely the condition every consumer below has to wait for.
   *
   * The rung's OWN `frameCount` is authoritative, not the manifest's headline one: the
   * two sequences come from separate ffmpeg passes and routinely differ by ±1-2 frames,
   * so trusting the headline count would ask for a frame that is not in that directory.
   */
  const sequence = React.useMemo(() => {
    if (manifest === null || !variantChosen) return null;
    return variant === null
      ? { base, frameCount: manifest.frameCount, width: manifest.width ?? 0 }
      : {
          base: `${base}/${variant.path}`,
          frameCount: variant.frameCount,
          width: variant.width,
        };
  }, [base, manifest, variant, variantChosen]);

  const handlePosterError = React.useCallback(() => {
    posterFailedRef.current = true;
    setPosterFailed(true);
  }, []);

  /**
   * Draw the FRACTIONAL position `position` — frame `floor(position)`, with frame `+1`
   * cross-faded over it by the remainder. Reads nothing from React, so it is safe to call at
   * scroll frequency.
   *
   * The blend is a plain source-over draw at `globalAlpha = remainder` on top of a fully
   * opaque base frame, which composites to exactly `base × (1 − r) + next × r`. That is what
   * turns `frameCount` discrete images into `frameCount × SUBFRAME_STEPS` visual states, and
   * it is the difference between a scrub that steps and one that reads as film.
   *
   * DEGRADES, never blanks. The next frame is skipped when it has not loaded yet — frames past
   * the decode budget arrive late, and a partial media drop is the NORMAL shape of a page whose
   * media is still being written. The result is the old single-frame behaviour for that step,
   * not an empty canvas.
   */
  const paint = React.useCallback((position: number): void => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const frames = framesRef.current;
    const baseIndex = Math.floor(position);
    const image = frames[baseIndex];
    if (!isPaintable(image)) return;

    const context = canvas.getContext('2d');
    const width = canvas.width;
    const height = canvas.height;
    if (!context || width === 0 || height === 0) return;

    context.globalAlpha = 1;
    context.clearRect(0, 0, width, height);
    drawCover(context, image, width, height);

    const blend = position - baseIndex;
    if (blend <= 0) return;
    const next = frames[baseIndex + 1];
    if (!isPaintable(next)) return;

    context.globalAlpha = blend;
    drawCover(context, next, width, height);
    // Restored immediately: the context is shared with the next paint, and a leaked alpha
    // would fade the following BASE frame — i.e. the whole hero would wash out mid-scroll.
    context.globalAlpha = 1;
  }, []);

  // ── 0. Pick the ladder rung, once, the moment the manifest lands ────────────
  // Between the manifest and the first frame request, and nowhere else: the stage
  // is laid out by now (so `clientWidth` is real), and nothing has been fetched
  // yet (so the choice costs nothing). It is never revisited — see chooseVariant.
  React.useEffect(() => {
    if (manifest === null || variantChosen) return;
    setVariant(chooseVariant(manifest, stageRef.current?.clientWidth ?? 0));
    setVariantChosen(true);
  }, [manifest, variantChosen]);

  // ── 1. Viewport gate ────────────────────────────────────────────────────────
  React.useEffect(() => {
    if (near) return;
    if (eager || typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }

    const element = stageRef.current;
    if (!element) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin },
    );
    observer.observe(element);

    return () => observer.disconnect();
  }, [eager, near, rootMargin]);

  // ── 2. Manifest, with the late-arrival poll ─────────────────────────────────
  React.useEffect(() => {
    if (!near || !canScrub || manifest) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = POLL_FIRST_DELAY_MS;
    const deadline = Date.now() + Math.max(0, pollForMs);
    // Unmounting mid-poll must not leave a request in flight parsing a body nobody reads.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;

    const attempt = async (): Promise<void> => {
      let found: ScrollVideoManifest | null = null;
      try {
        // `no-store`: the whole point is to see a file that did not exist a moment ago,
        // and a cached 404 would make the section permanently poster-only.
        const response = await fetch(`${base}/manifest.json`, {
          cache: 'no-store',
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (response.ok) found = normalizeManifest(await response.json());
      } catch {
        found = null; // not written yet (or aborted) — the expected case, not a failure
      }
      if (cancelled) return;

      if (found) {
        setManifest(found);
        return;
      }
      if (Date.now() >= deadline) return;

      // The poster ships in the same drop as the frames, so a poster that 404'd earlier is
      // worth one more request each round. Only remount the <img> when it actually failed.
      if (posterFailedRef.current) {
        posterFailedRef.current = false;
        setPosterFailed(false);
        setPosterAttempt((attemptCount) => attemptCount + 1);
      }

      timer = setTimeout(() => {
        void attempt();
      }, delay);
      delay = Math.min(POLL_MAX_DELAY_MS, Math.round(delay * POLL_BACKOFF));
    };

    void attempt();

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      controller?.abort();
    };
  }, [base, canScrub, manifest, near, pollForMs]);

  // ── 3. Preload + decode the sequence ────────────────────────────────────────
  React.useEffect(() => {
    if (!scrubbing || !manifest || !sequence) return;

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    /** Settles the retry wait early on unmount, so its closure is never stranded. */
    let endRetryWait: (() => void) | undefined;
    // Everything here addresses the CHOSEN RUNG, never the manifest headline: its own
    // count, its own URL prefix, its own frame width.
    const total = sequence.frameCount;
    const frameBase = sequence.base;
    const extension = manifest.ext ?? 'webp';
    const images: HTMLImageElement[] = new Array<HTMLImageElement>(total);
    framesRef.current = images;

    // How many frames fit in the decode budget. Everything past it is loaded but not decoded up
    // front — see MAX_DECODED_PIXELS for the arithmetic and the tradeoff.
    const decodeLimit = Math.max(
      1,
      Math.floor(MAX_DECODED_PIXELS / estimateFramePixels(sequence.width, manifest)),
    );
    if (sequence.width > 0) setSourceWidth(sequence.width);

    const readyAt = Math.max(1, Math.ceil(total * READY_FRACTION));
    /** Indices whose request failed — a partial media drop, retried on the schedule below. */
    const failed = new Set<number>();
    let decoded = 0;

    const loadFrame = async (index: number): Promise<void> => {
      if (cancelled) return;
      const image = new Image();
      image.decoding = 'async';
      images[index] = image;

      const settled = new Promise<boolean>((resolve) => {
        image.onload = () => resolve(true);
        image.onerror = () => resolve(false);
      });
      image.src = frameUrl(frameBase, index, extension);

      const loaded = await settled;
      image.onload = null;
      image.onerror = null;
      if (cancelled) return;
      if (!loaded) {
        failed.add(index);
        return;
      }
      failed.delete(index);

      // The manifest is advisory; the bitmap is the truth. First frame home wins.
      if (image.naturalWidth > 0) {
        setSourceWidth((current) => (current > 0 ? current : image.naturalWidth));
      }

      if (index < decodeLimit && typeof image.decode === 'function') {
        try {
          // Decoding up front is what keeps the first scrub from stuttering. It is an
          // optimisation though — a browser that rejects it still paints fine.
          await image.decode();
        } catch {
          /* already decoded, or unsupported */
        }
      }
      if (cancelled) return;

      decoded += 1;
      // Exactly once: `decoded` only ever increments, so the equality fires on the frame that
      // crosses the threshold and never again. Re-running setState at scroll frequency would
      // hand React a render per frame for no change at all.
      if (decoded === readyAt) setDecodedEnough(true);
    };

    /** Loads `indices` in order, `DECODE_CONCURRENCY` at a time, off one shared cursor. */
    const runPool = async (indices: readonly number[]): Promise<void> => {
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (!cancelled) {
          const index = indices[cursor];
          cursor += 1;
          if (index === undefined) return;
          await loadFrame(index);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(DECODE_CONCURRENCY, indices.length) }, () => worker()),
      );
    };

    /**
     * Re-request the frames that 404'd, on the same backoff cadence and for the same duration as
     * the manifest poll (the window opens when the first pass drains, not at mount). A partial
     * drop is the normal shape of media that is still being written, and without this the scrub
     * freezes across the gap for the life of the page.
     */
    const retryFailed = async (): Promise<void> => {
      let delay = POLL_FIRST_DELAY_MS;
      const deadline = Date.now() + Math.max(0, pollForMs);

      while (!cancelled && failed.size > 0 && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          endRetryWait = resolve;
          retryTimer = setTimeout(resolve, delay);
        });
        if (cancelled) return;
        delay = Math.min(POLL_MAX_DELAY_MS, Math.round(delay * POLL_BACKOFF));
        // Snapshot and clear: `loadFrame` re-adds anything that fails again, so the set only
        // ever holds what is still missing and the loop terminates as soon as it empties.
        const pending = Array.from(failed).sort((a, b) => a - b);
        failed.clear();
        await runPool(pending);
      }
    };

    void (async () => {
      await runPool(Array.from({ length: total }, (_, index) => index));
      // A partial drop still beats the poster: show whatever decoded, then chase the rest.
      if (!cancelled && decoded > 0 && decoded < readyAt) setDecodedEnough(true);
      await retryFailed();
    })();

    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      endRetryWait?.();
      releaseFrames(images);
      framesRef.current = [];
      positionRef.current = -1;
      setDecodedEnough(false);
      setSourceWidth(0);
    };
  }, [manifest, pollForMs, scrubbing, sequence]);

  // ── 4. Canvas sizing, in device pixels ──────────────────────────────────────
  React.useEffect(() => {
    const stage = stageRef.current;
    if (!scrubbing || !stage) return;

    const resize = (): void => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const rect = stage.getBoundingClientRect();
      const ratio = Math.min(MAX_DEVICE_PIXEL_RATIO, window.devicePixelRatio || 1);
      let width = Math.max(1, Math.round(rect.width * ratio));
      let height = Math.max(1, Math.round(rect.height * ratio));

      // Never allocate a backing store WIDER than the frames themselves. On a 2× display a
      // full-bleed stage asks for ~3000 device pixels from a 1280px source: the extra 2.4× is
      // pure upscale — permanently soft, and paid for in fill rate and memory on every paint.
      // Both axes are scaled together so the canvas keeps the stage's aspect and the cover-fit
      // maths in `paint` is untouched; CSS still stretches it to the full stage.
      if (sourceWidth > 0 && width > sourceWidth) {
        const shrink = sourceWidth / width;
        width = sourceWidth;
        height = Math.max(1, Math.round(height * shrink));
      }

      // Assigning width/height CLEARS the canvas, so only touch them on a real change —
      // and repaint the current frame afterwards, or a resize blanks the stage.
      if (canvas.width === width && canvas.height === height) return;
      canvas.width = width;
      canvas.height = height;
      if (positionRef.current >= 0) paint(positionRef.current);
    };

    // `devicePixelRatio` changes with no resize event of its own when the window is dragged to a
    // display with a different scale factor, or the OS zoom changes. A `(resolution: Ndppx)` query
    // is pinned to the ratio it was built with, so each change has to re-arm the NEXT one.
    let ratioQuery: MediaQueryList | null = null;

    const unwatchRatio = (): void => {
      if (!ratioQuery) return;
      if (typeof ratioQuery.removeEventListener === 'function') {
        ratioQuery.removeEventListener('change', handleRatioChange);
      } else {
        ratioQuery.removeListener(handleRatioChange);
      }
      ratioQuery = null;
    };

    function handleRatioChange(): void {
      watchRatio();
      resize();
    }

    function watchRatio(): void {
      if (typeof window.matchMedia !== 'function') return;
      unwatchRatio();
      ratioQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      if (typeof ratioQuery.addEventListener === 'function') {
        ratioQuery.addEventListener('change', handleRatioChange);
      } else {
        ratioQuery.addListener(handleRatioChange);
      }
    }

    resize();
    watchRatio();

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', resize);
      return () => {
        window.removeEventListener('resize', resize);
        unwatchRatio();
      };
    }

    const observer = new ResizeObserver(resize);
    observer.observe(stage);
    return () => {
      observer.disconnect();
      unwatchRatio();
    };
  }, [paint, scrubbing, sourceWidth]);

  // ── 5. Scrub ────────────────────────────────────────────────────────────────
  React.useEffect(() => {
    if (!painting || !sequence || !progress) return;

    // The CHOSEN RUNG's count. The two sequences are separate ffmpeg passes and differ by
    // ±1-2 frames, so scrubbing the mobile rung against the manifest headline would spend
    // the last part of the scroll asking for frames that directory does not have.
    const last = sequence.frameCount - 1;

    const render = (value: number): void => {
      const clamped = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
      // The FRACTION is the point. `Math.round` here was the choppiness: it collapsed the
      // scroll position onto one of `frameCount` images and discarded everything between,
      // so the canvas could only step. Quantising to SUBFRAME_STEPS keeps the sub-frame
      // detail while preserving the "an unchanged step costs nothing" guard below.
      const exact = clamped * last;
      const position =
        Math.min(last, Math.max(0, Math.round(exact * SUBFRAME_STEPS) / SUBFRAME_STEPS));
      if (position === positionRef.current) return;
      positionRef.current = position;
      paint(position);
    };

    // The page can load already scrolled into the section (a restored position, a hash
    // link), and `change` only fires on movement — so paint where we already are first.
    render(progress.get());
    return progress.on('change', render);
  }, [paint, painting, progress, sequence]);

  const a11y: React.AriaAttributes & { role?: React.AriaRole } = ariaLabel
    ? { role: 'img', 'aria-label': ariaLabel }
    : { 'aria-hidden': true };

  return (
    <div
      ref={stageRef}
      className={cn('relative isolate h-full w-full overflow-hidden bg-background', className)}
      {...a11y}
    >
      {/* Layer 0 — always painted, never fetched. The floor everything else falls back to. */}
      <div className="absolute inset-0" style={{ backgroundImage: PLACEHOLDER_WASH }} />

      {/* Layer 1 — the poster. Faded out rather than unmounted on error, so a broken-image
          glyph can never appear over the gradient; `posterAttempt` remounts it for a retry.
          `loading="lazy"` is what keeps the component's "nothing is fetched until the section
          is within a viewport" promise true: this <img> renders on the FIRST render, before the
          IntersectionObserver has said anything, so without it the poster is fetched eagerly on
          every below-the-fold section on the page. `eager` opts the above-the-fold hero out. */}
      <img
        key={posterAttempt}
        src={poster}
        alt=""
        aria-hidden="true"
        draggable={false}
        loading={eager ? 'eager' : 'lazy'}
        decoding="async"
        onError={handlePosterError}
        className={cn(
          'absolute inset-0 h-full w-full object-cover transition-opacity duration-500',
          posterFailed ? 'opacity-0' : 'opacity-100',
        )}
      />

      {/* Layer 2 — the frames. Mounted only once there is a sequence to paint, and revealed
          only once enough of it is decoded, so the swap is never a flash of empty canvas. */}
      {scrubbing ? (
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          className={cn(
            'absolute inset-0 h-full w-full transition-opacity duration-500',
            painting ? 'opacity-100' : 'opacity-0',
          )}
        />
      ) : null}
    </div>
  );
}

export default ScrollVideoFrames;
