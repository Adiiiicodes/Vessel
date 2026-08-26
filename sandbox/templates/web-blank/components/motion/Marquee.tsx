'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';
import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';

/**
 * Scoped stylesheet for the marquee. Kept as one static string with a namespaced
 * animation name so it can be rendered by every instance without colliding with
 * anything else on the page. No dependency, no globals.css edit, no JS ticker —
 * the browser compositor owns the whole loop.
 */
const MARQUEE_CSS = `
@keyframes astra-marquee-scroll {
  from { transform: translate3d(0, 0, 0); }
  to { transform: translate3d(-50%, 0, 0); }
}
.astra-marquee-track {
  animation-name: astra-marquee-scroll;
  animation-timing-function: linear;
  animation-iteration-count: infinite;
  animation-fill-mode: none;
  will-change: transform;
}
.astra-marquee-pause:hover .astra-marquee-track,
.astra-marquee-pause:focus-within .astra-marquee-track {
  animation-play-state: paused;
}
@media (prefers-reduced-motion: reduce) {
  .astra-marquee-track {
    animation: none !important;
    transform: none !important;
  }
}
`;

/** Travel direction of the marquee. */
export type MarqueeDirection = 'left' | 'right';

/**
 * Props for {@link Marquee}. Every value has a sensible default, so
 * `<Marquee>…</Marquee>` on its own already works.
 */
export interface MarqueeProps extends React.ComponentPropsWithoutRef<'div'> {
  /** Seconds for one full loop. Bigger = slower. Default `30`. */
  speed?: number;
  /** Direction of travel. Default `left`. */
  direction?: MarqueeDirection;
  /** Freeze while hovered or focused inside. Default `true`. */
  pauseOnHover?: boolean;
  /** CSS length used between items and between the two copies. Default `2rem`. */
  gap?: string;
}

/**
 * An infinite horizontal ticker for logos, marquee type or feature words.
 *
 * The track holds two identical copies of the children and slides exactly one
 * copy width, so the loop is seamless with no measuring and no JS on the frame
 * loop. The second copy is `aria-hidden`, so the content is announced once.
 *
 * Under `prefers-reduced-motion` it stops completely and renders a single,
 * wrapped, fully readable row.
 *
 * @example
 * // Word marquee — the classic band across a hero
 * <Marquee speed={24} className="border-y border-border py-6">
 *   {['DESIGN', 'MOTION', 'CODE', 'CRAFT'].map((word) => (
 *     <span key={word} className="text-4xl font-semibold uppercase tracking-tight">{word}</span>
 *   ))}
 * </Marquee>
 *
 * @example
 * // Slower logo strip running the other way, never pausing
 * <Marquee speed={45} direction="right" pauseOnHover={false} gap="4rem">
 *   {clients.map((client) => (
 *     <span key={client} className="text-sm text-muted-foreground">{client}</span>
 *   ))}
 * </Marquee>
 */
export function Marquee({
  children,
  speed = 30,
  direction = 'left',
  pauseOnHover = true,
  gap = '2rem',
  className,
  ...rest
}: MarqueeProps) {
  const reduced = usePrefersReducedMotion();

  // A copy carries its own trailing gap, so copy width === loop distance.
  const copyStyle: React.CSSProperties = { columnGap: gap, paddingRight: gap };

  if (reduced) {
    return (
      <div className={cn('w-full', className)} {...rest}>
        <div className="flex flex-wrap items-center" style={{ columnGap: gap, rowGap: gap }}>
          {children}
        </div>
      </div>
    );
  }

  const duration = Number.isFinite(speed) && speed > 0 ? speed : 30;
  const trackStyle: React.CSSProperties = {
    animationDuration: `${duration}s`,
    animationDirection: direction === 'right' ? 'reverse' : 'normal',
  };

  return (
    <div
      className={cn('relative w-full overflow-hidden', pauseOnHover && 'astra-marquee-pause', className)}
      {...rest}
    >
      <style dangerouslySetInnerHTML={{ __html: MARQUEE_CSS }} />
      <div className="astra-marquee-track flex w-max flex-nowrap items-center" style={trackStyle}>
        <div className="flex shrink-0 flex-nowrap items-center" style={copyStyle}>
          {children}
        </div>
        <div className="flex shrink-0 flex-nowrap items-center" style={copyStyle} aria-hidden="true">
          {children}
        </div>
      </div>
    </div>
  );
}
