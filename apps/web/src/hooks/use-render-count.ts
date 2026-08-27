/**
 * A render counter, for proving a claim about re-renders in a real browser.
 *
 * The claim this exists to check is that streaming terminal output does not
 * re-render the editor. A component test can assert that with a spy; a running
 * page cannot, so each instrumented panel bumps a counter on `window` and a
 * Playwright script reads it before and after driving 200 frames through the
 * store.
 *
 *     window.__vesselRenderCounts  // { 'editor-panel': 1, 'terminal-panel': 47 }
 *
 * The counter is bumped in an EFFECT, not during render. React counts a
 * StrictMode double-render as one commit, so an effect counts commits — which
 * is what "re-rendered" means to anyone reading the number — and writing to
 * `window` during render would be a side effect in the render phase besides.
 *
 * DEVELOPMENT ONLY: in a production build `IS_DEV_ENV` is false, nothing is
 * attached to `window`, and the hook is still CALLED unconditionally, because a
 * hook behind an `if` is a hooks-order violation the moment the condition
 * changes.
 */

'use client';

import { useEffect, useRef } from 'react';

import { IS_DEV_ENV } from '@/lib/constants';

type RenderCounts = Record<string, number>;

declare global {
  interface Window {
    __vesselRenderCounts?: RenderCounts;
  }
}

/** Bumps `window.__vesselRenderCounts[label]` once per commit. */
export function useRenderCount(label: string): void {
  const count = useRef(0);

  useEffect(() => {
    if (!IS_DEV_ENV || typeof window === 'undefined') return;
    count.current += 1;
    const counts = (window.__vesselRenderCounts ??= {});
    counts[label] = count.current;
  });
}
