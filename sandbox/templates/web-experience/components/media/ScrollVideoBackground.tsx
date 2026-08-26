'use client';

// NOTE — like ScrollVideoFrames, this module must NEVER import `three` /
// `@react-three/*`. It wraps the WHOLE page, so anything pulled in here lands in
// the INITIAL bundle of every route that uses it. A full-page film background is
// a 2D canvas job; it needs no WebGL at all.
import * as React from 'react';
import { useScroll } from 'motion/react';

import { cn } from '@/lib/utils';

import { ScrollVideoFrames } from './ScrollVideoFrames';
import { BackdropSubstrateProvider, type BackdropSubstrate } from './substrate-context';

/**
 * Announced to everything inside the content layer. A `<Scene3DBackdrop>` nested
 * here reads it and drops its own poster and scrim, so the rendered scene
 * composites OVER the film instead of hiding it. Frozen module constant rather
 * than an inline object literal: a new identity on every render would re-render
 * every consumer on every scroll-driven parent update.
 */
const FILM_SUBSTRATE: BackdropSubstrate = Object.freeze({ kind: 'film' });

/** How hard the scrim works to keep copy legible over footage nobody has seen. */
export type ScrollVideoOverlayStrength = 'none' | 'soft' | 'strong';

/**
 * Scrim presets — a vertical gradient that is densest at the top and bottom of
 * the viewport, where headers, headings and CTAs actually sit, and thinnest
 * through the middle, where the picture should breathe.
 *
 * Both ends pull toward the THEME BACKGROUND token rather than to black, so one
 * preset darkens a dark theme and lightens a light one. That is what keeps
 * `text-foreground` readable in either, over footage whose exposure is unknown
 * at build time.
 */
const OVERLAY_CLASS: Record<ScrollVideoOverlayStrength, string | null> = {
  none: null,
  soft: 'bg-gradient-to-b from-background/70 via-background/20 to-background/70',
  strong: 'bg-gradient-to-b from-background/95 via-background/60 to-background/95',
};

export interface ScrollVideoBackgroundProps {
  /** Media directory under `public/`, e.g. `/media/hero`. No extension, no trailing slash. */
  src: string;
  /** THE WHOLE PAGE. Every section renders inside this, unchanged. */
  children?: React.ReactNode;
  /** Scrim density between the film and the content. Default `'soft'`. */
  overlay?: ScrollVideoOverlayStrength;
  /** Describe the footage for assistive tech, or omit to mark it decorative. */
  ariaLabel?: string;
  /** Override the poster path. Defaults to `${src}/poster.webp`. */
  posterSrc?: string;
  /** Extra classes on the outer wrapper. **Never** `overflow-*` — see the warning below. */
  className?: string;
  /** Extra classes on the content layer, e.g. a page-wide `min-h-screen`. */
  contentClassName?: string;
}

/**
 * **The full-page scroll-scrubbed film** — the default treatment for a build that
 * has footage. The clip is not a section on the page; it is the page's
 * BACKGROUND. It sits pinned behind everything, and scrolling the document from
 * the very top to the very bottom scrubs it from the first frame to the last
 * while the content travels over it.
 *
 * That is the difference from {@link ScrollVideoSection}, which owns a tall track
 * of its own and pins the footage only while that one section is on screen. Use
 * the Section for a mid-page moment; use THIS when the film is the site.
 *
 * ## Composing it
 *
 * Wrap the page body — everything, in order, exactly as it would be without the
 * film. Nothing inside needs to know it is there.
 *
 * ```tsx
 * // app/page.tsx
 * import { ScrollVideoBackground } from '@/components/media';
 *
 * export default function Page() {
 *   return (
 *     <ScrollVideoBackground src="/media/hero" ariaLabel="A five-axis mill cutting a case">
 *       <section className="flex min-h-screen flex-col justify-end pb-24">…hero copy…</section>
 *       <section className="bg-background py-24">…features, on a solid panel…</section>
 *       <section className="min-h-screen">…a transparent beat: the film shows through…</section>
 *       <footer className="bg-background py-16">…</footer>
 *     </ScrollVideoBackground>
 *   );
 * }
 * ```
 *
 * ## THE DESIGN CONTRACT — alternate REVEAL and READING sections
 *
 * The film is behind the whole page, so **each section decides for itself
 * whether it shows the film or hides it**, purely through its own background:
 *
 * Each section chooses only HOW MUCH the film shows, never WHETHER:
 *
 * | Section background | What the visitor sees | Use it for |
 * | --- | --- | --- |
 * | none / transparent | the film, full strength | the hero, chapter breaks, a single big statement, a stat line |
 * | `bg-background/40 backdrop-blur-sm` | a light veil, film still clear | short paragraphs, a quote, a small list |
 * | `bg-background/65 backdrop-blur-md` | softened, film still visible | long copy, a table, a spec list — the densest thing on the page |
 * | `bg-background/80 backdrop-blur-md` | dense, film still faintly there | the footer only |
 *
 * > [!warning] Never put an OPAQUE background on a section.
 * > No `bg-background`, no `bg-black`, no solid colour, no opaque gradient. The film is this
 * > page's background from the first pixel to the last, and a section that blocks it is the
 * > worst thing you can do here. A build that alternated solid slabs with transparent ones
 * > read as black panels with a video occasionally showing up — the film had fallen out of
 * > its own page.
 *
 * If copy is hard to read, raise `overlay`, or put the panel on the INNER block (a card)
 * rather than the whole section — never by making a section opaque. A narrow centred column
 * (`max-w-2xl`) keeps most of the frame open while still giving type a home. Keep transparent
 * sections tall (`min-h-screen`) — that is the scroll distance the film gets to move through.
 *
 * ## Guarantees
 *
 * - **The media may not exist yet.** It is generated asynchronously, so the page
 *   is built to render correctly before, during and after the frames land:
 *   poster first, a code-drawn gradient if even that is missing, and a seamless
 *   upgrade to scrubbing when the manifest appears — no reload, no layout shift.
 *   Never wrap this in an existence check or a placeholder of your own.
 * - Scroll progress is the WHOLE DOCUMENT's, delivered as a `MotionValue`, so
 *   scrubbing never re-renders React and it works under the Lenis smooth
 *   scrolling `SmoothScroll` installs (Lenis moves the real document scroll).
 * - `prefers-reduced-motion` pins the layer to the poster: a still photographic
 *   backdrop, no scrubbing, all the content untouched.
 * - The film layer is `aria-hidden` unless you pass `ariaLabel`, and is never
 *   focusable or clickable — pointer events pass through to the content.
 *
 * ## Putting 3D over the film
 *
 * A `<Scene3DBackdrop>` may be nested DIRECTLY INSIDE this one, and it is the
 * strongest composition either component can make: the film is the
 * ENVIRONMENT — a real place, filmed, under a real camera — and the scene is
 * geometry travelling through it.
 *
 * ```tsx
 * <ScrollVideoBackground src="/media/hero" ariaLabel="A coastal road at dusk">
 *   <Scene3DBackdrop scene="LuxuryPrism" params={{ look: 'cinematic' }}>
 *     …the whole page…
 *   </Scene3DBackdrop>
 * </ScrollVideoBackground>
 * ```
 *
 * Nothing extra to pass: this component announces itself and the scene layer
 * drops its own poster and scrim so it composites over the footage instead of
 * hiding it. Keep the scene sparse — a scene that fills the frame hides the film
 * that was paid for.
 *
 * > [!warning] Use it AT MOST ONCE PER PAGE, and do NOT also render a
 * > `<ScrollVideoSection>` pointed at the same `src`. Each FILM painter preloads
 * > the entire frame sequence — two of them means two copies of ~450 MB of
 * > decoded bitmaps and twice the requests, for one picture. (A nested
 * > `<Scene3DBackdrop>` is not a second film painter; see above.)
 *
 * > [!warning] Do not put `overflow-hidden` / `overflow-clip` on the wrapper or
 * > on any section inside it: it breaks CSS sticky for every section below, and
 * > `contain` / `transform` / `filter` on an ancestor would break the fixed
 * > layer itself (the film would scroll away instead of staying put).
 *
 * @example
 * // Heavier scrim, because the copy is dense and the footage is bright.
 * <ScrollVideoBackground src="/media/hero" overlay="strong">{sections}</ScrollVideoBackground>
 *
 * @example
 * // No scrim at all — the sections bring their own panels and the art must stay pure.
 * <ScrollVideoBackground src="/media/hero" overlay="none">{sections}</ScrollVideoBackground>
 */
export function ScrollVideoBackground({
  src,
  children,
  overlay = 'soft',
  ariaLabel,
  posterSrc,
  className,
  contentClassName,
}: ScrollVideoBackgroundProps) {
  // No `target`: this is the WHOLE DOCUMENT's scroll progress, 0 at the very top
  // of the page and 1 when the last pixel is on screen. There is no ref to
  // attach and nothing to measure, which is also why the film cannot desync from
  // the page the way a per-section track can. Lenis drives the real window
  // scroll rather than transforming a fake container, so this keeps tracking
  // under `SmoothScroll` exactly as `ScrollProgress` does.
  const { scrollYProgress } = useScroll();

  const posterProps = posterSrc ? { posterSrc } : {};
  const labelProps = ariaLabel ? { ariaLabel } : {};
  const scrim = OVERLAY_CLASS[overlay] ?? null;

  return (
    // `relative isolate` and NOT `overflow-*`/`transform`: isolation makes the
    // two z-indices below answerable only to each other (a sticky nav inside the
    // content can never fall behind the film), while a transform or a `contain`
    // here would retarget the fixed layer's containing block and the "film" would
    // simply scroll away with the page.
    <div className={cn('relative isolate', className)}>
      {/* Layer 0 — the film. Fixed to the viewport, so it stays put for the whole
          document while the frames advance with the scroll. `eager` because a
          full-page background is above the fold by definition: there is no
          viewport gate worth waiting for, the first frame IS the first paint. */}
      {/* No `aria-hidden` here: the painter already decides its own role from
          `ariaLabel`, and hiding its ancestor would silence the label it sets. */}
      <div className="pointer-events-none fixed inset-0 z-0">
        <ScrollVideoFrames
          src={src}
          progress={scrollYProgress}
          eager
          className="h-full w-full"
          {...labelProps}
          {...posterProps}
        />
        {/* The scrim, inside the fixed layer, so it never scrolls off the film. */}
        {scrim ? <div className={cn('pointer-events-none absolute inset-0', scrim)} /> : null}
      </div>

      {/* Layer 1 — the page. Untouched: every section keeps its own background,
          and that is what decides whether the film shows through it.

          The substrate announcement wraps the CONTENT, not the whole component:
          the only thing that needs to know a film is behind it is something
          rendered on top of one. */}
      <BackdropSubstrateProvider value={FILM_SUBSTRATE}>
        <div className={cn('relative z-10', contentClassName)}>{children}</div>
      </BackdropSubstrateProvider>
    </div>
  );
}

export default ScrollVideoBackground;
