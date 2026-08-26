'use client';

import * as React from 'react';
import * as m from 'motion/react-m';
import { useMotionValue, useSpring } from 'motion/react';
import { cn } from '@/lib/utils';
import { MotionFeatures } from '@/components/motion/MotionProvider';
import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';

/** Follow spring for the magnetic pull. Soft enough to feel physical, tight enough to keep up. */
const PULL_SPRING = { stiffness: 260, damping: 22, mass: 0.4 };

/** Base look: the primary CTA from the design tokens, with room to be overridden. */
const BASE_CLASSES =
  'relative inline-flex select-none items-center justify-center gap-2 whitespace-nowrap rounded-md ' +
  'bg-primary px-6 py-3 text-sm font-medium text-primary-foreground ring-offset-background ' +
  'transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 ' +
  'focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 ' +
  'motion-safe:transition-[background-color,transform] motion-safe:duration-200 motion-safe:active:scale-[0.97]';

/**
 * Live `(pointer: coarse)` state — true on touch screens, where a magnetic
 * hover effect has nothing to follow and must be switched off.
 *
 * SSR-safe: starts `false` so the server and first client render agree.
 */
function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = React.useState(false);

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const query = window.matchMedia('(pointer: coarse)');
    setCoarse(query.matches);

    const handleChange = (event: MediaQueryListEvent) => setCoarse(event.matches);

    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', handleChange);
      return () => query.removeEventListener('change', handleChange);
    }

    query.addListener(handleChange);
    return () => query.removeListener(handleChange);
  }, []);

  return coarse;
}

/** Keep a number inside a range. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Props for {@link MagneticButton}. Extends every native `<button>` attribute —
 * `onClick`, `type`, `disabled`, `aria-*` all work exactly as usual.
 */
export interface MagneticButtonProps extends React.ComponentPropsWithoutRef<'button'> {
  /** How strongly the label chases the cursor, 0-1. Default `0.3`. */
  strength?: number;
  /** Hard cap on the travel in pixels, so huge buttons stay tasteful. Default `28`. */
  maxOffset?: number;
}

/**
 * A real `<button>` whose label is magnetically attracted to the cursor while it
 * hovers, then springs back on leave. Transform-only, so it stays on the
 * compositor and never triggers layout.
 *
 * The effect turns itself off entirely for `prefers-reduced-motion`, for coarse
 * (touch) pointers and while `disabled` — in those cases you get a plain,
 * perfectly normal button with the same hover and focus styles.
 *
 * @example
 * // Hero CTA
 * <MagneticButton onClick={() => router.push('/contact')}>Start a project</MagneticButton>
 *
 * @example
 * // Stronger pull, outlined look, submitting a form
 * <MagneticButton
 *   type="submit"
 *   strength={0.5}
 *   className="border border-border bg-transparent text-foreground hover:bg-accent"
 * >
 *   Send enquiry
 * </MagneticButton>
 */
export function MagneticButton({
  children,
  strength = 0.3,
  maxOffset = 28,
  className,
  type = 'button',
  disabled = false,
  onPointerMove,
  onPointerLeave,
  onBlur,
  ...rest
}: MagneticButtonProps) {
  const reduced = usePrefersReducedMotion();
  const coarse = useCoarsePointer();
  const enabled = !reduced && !coarse && !disabled;

  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const springX = useSpring(x, PULL_SPRING);
  const springY = useSpring(y, PULL_SPRING);

  // If the effect switches off mid-life (touch, OS setting, disabled), snap home.
  React.useEffect(() => {
    if (enabled) return;
    x.set(0);
    y.set(0);
  }, [enabled, x, y]);

  const pull = clamp(strength, 0, 1);
  const limit = Math.max(0, maxOffset);

  const handlePointerMove: React.PointerEventHandler<HTMLButtonElement> = (event) => {
    onPointerMove?.(event);
    if (!enabled) return;

    const rect = event.currentTarget.getBoundingClientRect();
    const dx = event.clientX - (rect.left + rect.width / 2);
    const dy = event.clientY - (rect.top + rect.height / 2);

    x.set(clamp(dx * pull, -limit, limit));
    y.set(clamp(dy * pull, -limit, limit));
  };

  const handlePointerLeave: React.PointerEventHandler<HTMLButtonElement> = (event) => {
    onPointerLeave?.(event);
    x.set(0);
    y.set(0);
  };

  const handleBlur: React.FocusEventHandler<HTMLButtonElement> = (event) => {
    onBlur?.(event);
    x.set(0);
    y.set(0);
  };

  return (
    <MotionFeatures>
      <button
        type={type}
        disabled={disabled}
        className={cn(BASE_CLASSES, className)}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onBlur={handleBlur}
        {...rest}
      >
        <m.span
          className={cn('inline-flex items-center justify-center gap-2', enabled && 'will-change-transform')}
          style={{ x: springX, y: springY }}
        >
          {children}
        </m.span>
      </button>
    </MotionFeatures>
  );
}
