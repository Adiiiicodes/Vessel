'use client';

import * as React from 'react';
import { useScroll, useSpring } from 'motion/react';
import * as m from 'motion/react-m';

import { MotionFeatures } from '@/components/motion/MotionProvider';
import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';
import { cn } from '@/lib/utils';

export interface ScrollProgressProps {
  /** Extra classes for the bar. Override the colour here with `bg-*` if you like. */
  className?: string;
  /** Bar thickness in pixels. Default `2`. */
  height?: number;
  /** Explicit CSS colour. Omit it to use the theme's `bg-primary`. */
  color?: string;
  /** Smooth the bar with a spring so it glides instead of tracking every pixel. Default `true`. */
  smooth?: boolean;
}

/**
 * A reading-progress bar pinned to the top of the page: scale-X driven straight off
 * scroll position, so it is a single compositor transform and costs nothing on the
 * main thread.
 *
 * Decorative and `aria-hidden` — a screen reader announces nothing, which is correct
 * for a progress ornament. Renders nothing at all under `prefers-reduced-motion`.
 *
 * Mount it once, high in the tree — a layout or the top of a page.
 *
 * @example
 * // Zero config.
 * <ScrollProgress />
 *
 * @example
 * // Thicker, brand-coloured, tracking the scroll exactly.
 * <ScrollProgress height={4} color="#ff5a1f" smooth={false} />
 *
 * @example
 * // In a layout, above the page content.
 * export default function Layout({ children }: { children: React.ReactNode }) {
 *   return (
 *     <>
 *       <ScrollProgress className="bg-foreground" />
 *       {children}
 *     </>
 *   );
 * }
 */
export function ScrollProgress({ className, height = 2, color, smooth = true }: ScrollProgressProps) {
  const reduced = usePrefersReducedMotion();
  const { scrollYProgress } = useScroll();
  const smoothed = useSpring(scrollYProgress, { stiffness: 180, damping: 30, restDelta: 0.001 });
  const scaleX = smooth ? smoothed : scrollYProgress;

  if (reduced) {
    return null;
  }

  return (
    <MotionFeatures>
      <m.div
        aria-hidden="true"
        role="presentation"
        className={cn('pointer-events-none fixed inset-x-0 top-0 z-50 bg-primary', className)}
        style={{ height, scaleX, originX: 0, backgroundColor: color }}
      />
    </MotionFeatures>
  );
}
