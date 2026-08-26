'use client';

import * as React from 'react';
import * as m from 'motion/react-m';
import { useMotionValue, useSpring } from 'motion/react';
import { cn } from '@/lib/utils';
import { transitions } from '@/lib/motion/theme';
import { MotionFeatures } from '@/components/motion/MotionProvider';
import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';

/** What counts as "interactive" and makes the cursor react. */
const INTERACTIVE_SELECTOR =
  'a, button, [role="button"], input, select, textarea, label, summary, [data-cursor="interactive"]';

/** The dot tracks almost exactly; the ring lags behind for the trailing feel. */
const DOT_SPRING = { stiffness: 900, damping: 45, mass: 0.25 };
const RING_SPRING = { stiffness: 170, damping: 20, mass: 0.6 };

/**
 * Hides the native cursor only while the custom one is mounted, and never on a
 * coarse pointer — the media query is a hard floor under the JS.
 */
const CURSOR_CSS = `
html[data-astra-cursor='on'],
html[data-astra-cursor='on'] * { cursor: none !important; }
@media (pointer: coarse) {
  html[data-astra-cursor='on'],
  html[data-astra-cursor='on'] * { cursor: auto !important; }
}
`;

/**
 * Live `(pointer: coarse)` state — true on touch screens, where a custom cursor
 * has nothing to follow and must never render.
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

/** Props for {@link CustomCursor}. All optional — drop it in and it works. */
export interface CustomCursorProps {
  /**
   * CSS colour for the dot and ring. Defaults to the theme foreground token,
   * which stays correct in both light and dark.
   */
  color?: string;
  /** Diameter of the dot in pixels. The ring is derived from it. Default `16`. */
  size?: number;
  /** Hide the OS cursor while this one is active. Default `true`. */
  hideNativeCursor?: boolean;
  /** Extra classes for the dot, e.g. a different colour. */
  className?: string;
}

/**
 * A bespoke cursor: a tight dot with a soft trailing ring that swells over
 * links, buttons and anything with `[role="button"]` or `data-cursor="interactive"`.
 * Mount it ONCE, in the root layout, and every page gets it.
 *
 * It renders absolutely nothing — and leaves the native cursor alone — on touch
 * or coarse-pointer devices and under `prefers-reduced-motion`. It is fixed,
 * `pointer-events: none`, above everything, and removes every listener on unmount.
 *
 * @example
 * // Root layout, alongside the page content
 * <CustomCursor />
 *
 * @example
 * // Bigger, branded, native cursor left visible
 * <CustomCursor size={22} color="hsl(var(--primary))" hideNativeCursor={false} />
 *
 * @example
 * // Opt any element into the hover swell
 * <div data-cursor="interactive">Drag me</div>
 */
export function CustomCursor({ color, size = 16, hideNativeCursor = true, className }: CustomCursorProps) {
  const reduced = usePrefersReducedMotion();
  const coarse = useCoarsePointer();
  const [mounted, setMounted] = React.useState(false);
  const [visible, setVisible] = React.useState(false);
  const [hovering, setHovering] = React.useState(false);

  const pointerX = useMotionValue(-100);
  const pointerY = useMotionValue(-100);
  const dotX = useSpring(pointerX, DOT_SPRING);
  const dotY = useSpring(pointerY, DOT_SPRING);
  const ringX = useSpring(pointerX, RING_SPRING);
  const ringY = useSpring(pointerY, RING_SPRING);

  const enabled = mounted && !reduced && !coarse;

  React.useEffect(() => {
    setMounted(true);
  }, []);

  React.useEffect(() => {
    if (!enabled) return;

    const handleMove = (event: PointerEvent) => {
      pointerX.set(event.clientX);
      pointerY.set(event.clientY);
      setVisible((previous) => (previous ? previous : true));

      const target = event.target;
      const interactive = target instanceof Element && target.closest(INTERACTIVE_SELECTOR) !== null;
      setHovering((previous) => (previous === interactive ? previous : interactive));
    };

    const handleHide = () => setVisible(false);

    const root = document.documentElement;
    window.addEventListener('pointermove', handleMove, { passive: true });
    window.addEventListener('blur', handleHide);
    root.addEventListener('pointerleave', handleHide);

    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('blur', handleHide);
      root.removeEventListener('pointerleave', handleHide);
    };
  }, [enabled, pointerX, pointerY]);

  React.useEffect(() => {
    if (!enabled || !hideNativeCursor) return;

    const root = document.documentElement;
    root.setAttribute('data-astra-cursor', 'on');

    return () => root.removeAttribute('data-astra-cursor');
  }, [enabled, hideNativeCursor]);

  if (!enabled) return null;

  const dotSize = Math.max(4, size);
  const ringSize = Math.round(dotSize * 2.25);

  return (
    <MotionFeatures>
      <style dangerouslySetInnerHTML={{ __html: CURSOR_CSS }} />
      <m.div
        aria-hidden="true"
        className={cn(
          'pointer-events-none fixed left-0 top-0 z-[9998] rounded-full border border-foreground',
          'transition-opacity duration-300 will-change-transform',
          visible ? 'opacity-40' : 'opacity-0',
        )}
        style={{
          x: ringX,
          y: ringY,
          width: ringSize,
          height: ringSize,
          marginLeft: -ringSize / 2,
          marginTop: -ringSize / 2,
          borderColor: color,
        }}
        animate={{ scale: hovering ? 1.6 : 1 }}
        transition={transitions.ui}
      />
      <m.div
        aria-hidden="true"
        className={cn(
          'pointer-events-none fixed left-0 top-0 z-[9999] rounded-full bg-foreground',
          'transition-opacity duration-300 will-change-transform',
          visible ? 'opacity-100' : 'opacity-0',
          className,
        )}
        style={{
          x: dotX,
          y: dotY,
          width: dotSize,
          height: dotSize,
          marginLeft: -dotSize / 2,
          marginTop: -dotSize / 2,
          backgroundColor: color,
        }}
        animate={{ scale: hovering ? 0.35 : 1 }}
        transition={transitions.snap}
      />
    </MotionFeatures>
  );
}
