'use client';

import { useEffect, useState } from 'react';

/**
 * Live `prefers-reduced-motion: reduce` state.
 *
 * SSR-safe: it starts `false` (so the server and the first client render match)
 * and resolves on mount, then stays subscribed to OS-level changes.
 *
 * Contract for every animated component: when this is `true`, render the FINAL
 * visible state (opacity 1, no transform offset) and skip the animation. Never
 * hide content behind a motion gate.
 *
 * @example
 * 'use client';
 * import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';
 *
 * export function Spinner() {
 *   const reduced = usePrefersReducedMotion();
 *   return <div className={reduced ? 'opacity-100' : 'animate-spin'} />;
 * }
 */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(query.matches);

    const handleChange = (event: MediaQueryListEvent) => setReduced(event.matches);

    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', handleChange);
      return () => query.removeEventListener('change', handleChange);
    }

    // Safari < 14 and friends.
    query.addListener(handleChange);
    return () => query.removeListener(handleChange);
  }, []);

  return reduced;
}
