'use client';

import * as React from 'react';
import * as m from 'motion/react-m';
import { useScroll, useTransform, type HTMLMotionProps } from 'motion/react';
import { cn } from '@/lib/utils';
import { MotionFeatures } from '@/components/motion/MotionProvider';
import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';

/**
 * Props for {@link ParallaxLayer}. Accepts the normal `<div>` attributes
 * (`className`, `id`, `onClick`, `aria-*`, `style`…) plus `speed`.
 */
export type ParallaxLayerProps = HTMLMotionProps<'div'> & {
  /**
   * Depth, as a fraction of the layer's own height, clamped to -1..1.
   * Positive drifts against the scroll (reads as "further away"), negative
   * drifts with it (reads as "closer"), `0` is static. Default `0.2`.
   */
  speed?: number;
};

/**
 * Scroll-linked depth. The layer drifts vertically as it crosses the viewport,
 * driven by its OWN scroll progress — so several layers with different `speed`
 * values stack into real parallax without fighting each other.
 *
 * Transform only, and completely static under `prefers-reduced-motion`.
 * Keep the numbers small: 0.1-0.3 reads as expensive, 0.8 reads as broken.
 *
 * @example
 * // Two-layer hero: the backdrop drifts, the headline barely moves
 * <section className="relative isolate overflow-hidden py-40">
 *   <ParallaxLayer speed={0.35} className="absolute inset-0 -z-10 bg-muted" />
 *   <ParallaxLayer speed={0.1} className="mx-auto max-w-3xl px-6">
 *     <h1 className="text-6xl font-semibold tracking-tight">Depth, on scroll</h1>
 *   </ParallaxLayer>
 * </section>
 *
 * @example
 * // A card that gently leads the scroll instead of trailing it
 * <ParallaxLayer speed={-0.15}>
 *   <article className="rounded-lg border border-border bg-card p-8">Featured work</article>
 * </ParallaxLayer>
 */
export function ParallaxLayer({ children, speed = 0.2, className, style, ...rest }: ParallaxLayerProps) {
  const reduced = usePrefersReducedMotion();
  const ref = React.useRef<HTMLDivElement>(null);

  // The layer's own progress through the viewport: 0 as it enters, 1 as it exits.
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'end start'] });

  const shift = Math.round(Math.max(-1, Math.min(1, speed)) * 100);
  const y = useTransform(scrollYProgress, [0, 1], [`${shift}%`, `${-shift}%`]);

  const animated = !reduced && shift !== 0;

  return (
    <MotionFeatures>
      <m.div
        {...rest}
        ref={ref}
        className={cn(animated && 'will-change-transform', className)}
        style={animated ? { ...style, y } : style}
      >
        {children}
      </m.div>
    </MotionFeatures>
  );
}
