'use client';

import * as React from 'react';
import { useScroll, useTransform, type MotionValue } from 'motion/react';
import * as m from 'motion/react-m';

import { MotionFeatures } from '@/components/motion/MotionProvider';
import { usePrefersReducedMotion } from '@/components/three/usePrefersReducedMotion';
import { cn } from '@/lib/utils';

import { ScrollVideoFrames } from './ScrollVideoFrames';

/** How much scroll the overlay takes to arrive once it starts, as a fraction of the track. */
const REVEAL_BAND = 0.12;

/**
 * A clamped, strictly increasing input range inside [0, 1].
 *
 * Motion hands these breakpoints to the Web Animations API as keyframe offsets, and an
 * offset outside [0, 1] — or one that does not increase — throws during hydration and takes
 * the whole React tree down with it. That failure is invisible to `tsc` and `next build`:
 * the server HTML is perfect and the page only goes blank after hydration.
 */
function revealRange(at: number): [number, number] {
  const start = Math.min(0.9, Math.max(0, Number.isFinite(at) ? at : 0));
  return [start, Math.min(1, start + REVEAL_BAND)];
}

interface OverlayCopyProps {
  eyebrow?: string;
  heading?: string;
  children?: React.ReactNode;
  /**
   * Applied to the INTERACTIVE block only, and only while revealing. See the note in
   * {@link RevealingOverlay} for why it is not applied to the whole overlay.
   */
  childrenVisibility?: MotionValue<'visible' | 'hidden'>;
}

/** The copy laid over (or, under reduced motion, beneath) the footage. */
function OverlayCopy({ eyebrow, heading, children, childrenVisibility }: OverlayCopyProps) {
  return (
    <div className="pointer-events-auto mx-auto w-full max-w-5xl px-6">
      {eyebrow ? (
        <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">
          {eyebrow}
        </p>
      ) : null}
      {heading ? (
        <h2 className="mt-4 max-w-2xl text-balance text-3xl font-semibold leading-tight tracking-tight text-foreground sm:text-5xl">
          {heading}
        </h2>
      ) : null}
      {!children ? null : childrenVisibility ? (
        <m.div style={{ visibility: childrenVisibility }} className="mt-6 max-w-2xl">
          {children}
        </m.div>
      ) : (
        <div className="mt-6 max-w-2xl">{children}</div>
      )}
    </div>
  );
}

interface RevealingOverlayProps {
  progress: MotionValue<number>;
  at: number;
  className?: string;
  eyebrow?: string;
  heading?: string;
  children?: React.ReactNode;
}

/**
 * The overlay when `revealAt` is set. Its own component because it calls `useTransform`:
 * doing that behind an `if` in the parent would change the parent's hook count.
 */
function RevealingOverlay({ progress, at, className, eyebrow, heading, children }: RevealingOverlayProps) {
  const [start, end] = revealRange(at);

  const opacity = useTransform(progress, [start, end], [0, 1], { clamp: true });
  const y = useTransform(progress, [start, end], [24, 0], { clamp: true });
  // `pointer-events-none` does NOT remove an element from the tab order, so a keyboard user
  // could otherwise focus a CTA inside a copy block that has not appeared yet — an axe
  // `aria-hidden-focus` failure. `visibility: hidden` does remove the subtree from it.
  //
  // It is scoped to the CHILDREN — the only part that can hold something focusable — and not to
  // the whole overlay, because `visibility: hidden` also drops the subtree from the accessibility
  // tree: applied to the wrapper it took the section's `<h2>` out of heading navigation entirely
  // until the reader happened to scroll past `revealAt`. The eyebrow and the heading are never
  // focusable, so they are hidden VISUALLY (opacity) and stay announced throughout.
  const visibility = useTransform(opacity, (value) => (value > 0 ? 'visible' : 'hidden'));

  return (
    <m.div style={{ opacity, y }} className={className}>
      <OverlayCopy eyebrow={eyebrow} heading={heading} childrenVisibility={visibility}>
        {children}
      </OverlayCopy>
    </m.div>
  );
}

export interface ScrollVideoSectionProps
  extends Omit<React.ComponentPropsWithoutRef<'section'>, 'children'> {
  /** Media directory under `public/`, e.g. `/media/hero`. No extension, no trailing slash. */
  src: string;
  /** Section heading, laid over the footage. */
  heading?: string;
  /** Small label above the heading. */
  eyebrow?: string;
  /** Copy, CTAs, stats — anything that belongs over the footage. */
  children?: React.ReactNode;
  /** Total scroll distance of the track. Longer = slower, more cinematic. Default `'300vh'`. */
  height?: string;
  /** Describe the footage for assistive tech, or omit to mark it decorative. */
  ariaLabel?: string;
  /**
   * Scroll progress (0..1) at which the overlay starts fading in. Omit — the default — and
   * the copy is simply present the whole way through, which is what a heading and a CTA want.
   */
  revealAt?: number;
  /** Override the poster path. Defaults to `${src}/poster.webp`. */
  posterSrc?: string;
  /** Skip the viewport gate and preload immediately. Use only for an above-the-fold hero. */
  eager?: boolean;
  /** Extra classes for the overlay wrapper — a different scrim, a different alignment. */
  overlayClassName?: string;
}

/**
 * **The scroll-scrubbed video section** — the Apple product-page move: a tall track, a pinned
 * full-viewport stage, and footage that advances and rewinds with the scroll wheel instead of
 * playing on its own clock.
 *
 * The footage is a folder of stills, not a video file: `public/media/<slot>/` holds
 * `manifest.json`, `poster.webp` and `frame-0001.webp …`. Scrubbing a real `<video>` by
 * assigning `currentTime` seeks a compressed stream and stutters on every keyframe boundary;
 * painting pre-decoded frames onto a canvas does not.
 *
 * ## Composing it
 *
 * Point it at the media directory and write the copy. That is the whole API — the frame
 * loading, the poster fallback, the canvas sizing and the reduced-motion path are handled.
 *
 * ```tsx
 * <ScrollVideoSection
 *   src="/media/hero"
 *   eyebrow="The process"
 *   heading="Machined from a single billet"
 *   ariaLabel="A five-axis mill cutting an aluminium case"
 * >
 *   <p className="text-lg text-muted-foreground">
 *     Nine hours on the mill, then hand-finished.
 *   </p>
 *   <a href="#start" className={cn(buttonVariants({ size: 'lg' }), 'mt-6')}>See the range</a>
 * </ScrollVideoSection>
 * ```
 *
 * ## Guarantees
 *
 * - **The media may not exist yet.** It is generated asynchronously, so the section is built
 *   to render correctly before, during and after the frames land: poster first, gradient if
 *   even that is missing, and a seamless upgrade to scrubbing when the manifest appears —
 *   no reload, no layout shift. A page that ships ahead of its footage still looks finished.
 * - Nothing is fetched until the section is within a viewport of being seen.
 * - Scroll progress is a `MotionValue`, so scrubbing never re-renders React.
 * - `prefers-reduced-motion` drops the pinning entirely and lays the poster and the copy out
 *   in normal flow — the content is all still there, none of it moves.
 * - The stage is `aria-hidden` unless you pass `ariaLabel`.
 * - With `revealAt`, the heading is announced from the start — only the interactive block is held
 *   out of the tab order until it appears, so heading navigation never has a hole in it.
 *
 * > Requirement: no ancestor may set `overflow: hidden` / `overflow: clip`, or CSS sticky
 * > silently stops working and the stage scrolls away instead of pinning.
 *
 * @example
 * // A longer, slower scrub whose copy arrives a third of the way in.
 * <ScrollVideoSection src="/media/factory" height="500vh" revealAt={0.3} heading="Every weld, by hand" />
 *
 * @example
 * // Above the fold: skip the viewport gate so the frames are ready on first paint.
 * <ScrollVideoSection src="/media/hero" eager heading="Built to be taken apart" />
 */
export function ScrollVideoSection({
  src,
  heading,
  eyebrow,
  children,
  height = '300vh',
  ariaLabel,
  revealAt,
  posterSrc,
  eager = false,
  className,
  overlayClassName,
  style,
  ...props
}: ScrollVideoSectionProps) {
  // Attached to the <section> in BOTH branches below, so `useScroll` always has a real
  // target to measure — an unattached target silently reports a progress that never moves.
  const trackRef = React.useRef<HTMLElement>(null);
  const reduced = usePrefersReducedMotion();

  const { scrollYProgress } = useScroll({
    target: trackRef,
    offset: ['start start', 'end end'],
  });

  const hasOverlay = Boolean(eyebrow || heading || children);
  const posterProps = posterSrc ? { posterSrc } : {};
  const labelProps = ariaLabel ? { ariaLabel } : {};

  const copy = (
    <OverlayCopy eyebrow={eyebrow} heading={heading}>
      {children}
    </OverlayCopy>
  );

  if (reduced) {
    // No pinning, no scrub, no track height: the poster above the copy, in normal flow.
    return (
      <section ref={trackRef} className={cn('relative', className)} style={style} {...props}>
        <div className="relative h-[70vh] min-h-[420px] w-full overflow-hidden">
          <ScrollVideoFrames src={src} progress={null} {...labelProps} {...posterProps} />
        </div>
        {hasOverlay ? <div className="py-16 sm:py-20">{copy}</div> : null}
      </section>
    );
  }

  // The scrim keeps the copy legible over footage we cannot see in advance.
  const overlayClasses = cn(
    'pointer-events-none absolute inset-0 z-10 flex flex-col justify-end pb-16 sm:pb-24',
    'bg-gradient-to-t from-background/90 via-background/35 to-transparent',
    overlayClassName,
  );

  return (
    <MotionFeatures>
      <section
        ref={trackRef}
        className={cn('relative', className)}
        style={{ height, ...style }}
        {...props}
      >
        <div className="sticky top-0 h-screen w-full overflow-hidden">
          <ScrollVideoFrames
            src={src}
            progress={scrollYProgress}
            eager={eager}
            className="absolute inset-0"
            {...labelProps}
            {...posterProps}
          />
          {hasOverlay ? (
            revealAt === undefined ? (
              <div className={overlayClasses}>{copy}</div>
            ) : (
              <RevealingOverlay
                progress={scrollYProgress}
                at={revealAt}
                className={overlayClasses}
                eyebrow={eyebrow}
                heading={heading}
              >
                {children}
              </RevealingOverlay>
            )
          ) : null}
        </div>
      </section>
    </MotionFeatures>
  );
}

export default ScrollVideoSection;
