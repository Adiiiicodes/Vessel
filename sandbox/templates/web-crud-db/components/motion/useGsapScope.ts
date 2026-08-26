'use client';

import * as React from 'react';
import { useGSAP } from '@gsap/react';
import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';

/**
 * Plugin registration happens ONCE, here at module scope, on the client only.
 *
 * Module bodies run a single time per bundle, so ScrollTrigger can never be
 * registered twice no matter how many components call `useGsapScope`. The
 * `typeof window` guard keeps it out of the server render, and the try/catch
 * means a missing or broken GSAP build degrades to "animations don't run"
 * instead of "the page crashes".
 */
if (typeof window !== 'undefined') {
  try {
    if (gsap && typeof gsap.registerPlugin === 'function') {
      gsap.registerPlugin(useGSAP, ScrollTrigger);
    }
  } catch {
    // GSAP unavailable — every hook below becomes a no-op rather than throwing.
  }
}

/** The GSAP context created for a scope. Derived from the installed `@gsap/react` types. */
export type GsapContext = ReturnType<typeof useGSAP>['context'];

/**
 * Wraps a function so anything it creates is owned by the scope's context and
 * reverted on unmount. Use it for EVERY handler you create after the initial run.
 */
export type GsapContextSafe = ReturnType<typeof useGSAP>['contextSafe'];

/**
 * The body of a GSAP scope. Everything created here is tracked and auto-reverted.
 * Return an optional cleanup function for anything GSAP does not own (a manual
 * `addEventListener`, a `ResizeObserver`, a timer).
 */
export type GsapScopeCallback = (
  context: GsapContext,
  contextSafe?: GsapContextSafe,
) => void | (() => void);

export interface GsapScopeApi<T extends HTMLElement = HTMLDivElement> {
  /** Attach to the element that wraps the animated subtree: `<div ref={scope}>`. */
  scope: React.RefObject<T>;
  /** Wrap handlers created AFTER the initial run so they stay inside the scope. */
  contextSafe: GsapContextSafe;
  /** The underlying `gsap.Context` — `context.revert()`, `context.add(...)`, etc. */
  context: GsapContext;
}

/**
 * The SAFE GSAP escape hatch. Reach for it only when a scene genuinely needs
 * GSAP (ScrollTrigger pinning, timeline sequencing, SVG morphing). Everything
 * scroll-driven that CSS sticky + `useScroll` can express — including
 * `StickyScrollSection` — deliberately avoids GSAP so the library keeps working
 * even if GSAP is dropped.
 *
 * ## Why this exists — read this before writing GSAP in React
 *
 * **Every tween, timeline and ScrollTrigger created inside the callback is
 * AUTO-REVERTED when the component unmounts or `deps` change.** That single
 * guarantee is what prevents the classic duplicate-ScrollTrigger leak: without
 * it, React StrictMode (which mounts, unmounts and remounts every component in
 * development) and hot module reloading each leave a live ScrollTrigger behind,
 * so pins fire twice, scrub values fight each other, and scroll positions jump.
 * `useGSAP` runs your callback inside a `gsap.context()` and calls
 * `context.revert()` on cleanup, which kills the orphans.
 *
 * **Anything created LATER — inside an event handler, a `setTimeout`, a promise
 * — is NOT captured automatically. Wrap it in `contextSafe()`,** otherwise it
 * escapes the context and leaks exactly the way this hook exists to prevent.
 *
 * Other guarantees:
 * - SSR-safe: `useGSAP` falls back to `useEffect` when `window` is undefined, so
 *   the callback simply never runs on the server;
 * - selector strings inside the callback are scoped to `scope` — `'.card'` only
 *   ever matches inside your subtree, never someone else's;
 * - a callback that throws is contained, so one broken scene cannot blank the page;
 * - ScrollTrigger is already registered by importing this module.
 *
 * @example
 * // Basic: a scrubbed ScrollTrigger that cleans itself up
 * 'use client';
 * import gsap from 'gsap';
 * import { useGsapScope } from '@/components/motion/useGsapScope';
 *
 * export function PinnedPanel() {
 *   const { scope } = useGsapScope(() => {
 *     gsap.to('.panel', {
 *       xPercent: -100,
 *       ease: 'none',
 *       scrollTrigger: { trigger: '.stage', start: 'top top', end: '+=200%', pin: true, scrub: true },
 *     });
 *   });
 *
 *   return (
 *     <div ref={scope}>
 *       <div className="stage h-screen overflow-hidden">
 *         <div className="panel h-full w-[200%] bg-card" />
 *       </div>
 *     </div>
 *   );
 * }
 *
 * @example
 * // Handlers created later MUST go through contextSafe()
 * const { scope, contextSafe } = useGsapScope((_context, contextSafe) => {
 *   gsap.from('.item', { opacity: 0, y: 20, stagger: 0.06 });
 *   const onEnter = contextSafe?.(() => gsap.to('.item', { scale: 1.02 }));
 *   onEnter?.();
 * });
 *
 * const onClick = contextSafe(() => {
 *   gsap.to('.item', { rotate: '+=90' }); // tracked, reverted on unmount
 * });
 *
 * @example
 * // Re-run when data changes; the previous run is reverted first
 * const { scope } = useGsapScope(() => {
 *   gsap.from('.row', { opacity: 0, y: 12, stagger: 0.05 });
 * }, [rows.length]);
 */
export function useGsapScope<T extends HTMLElement = HTMLDivElement>(
  callback: GsapScopeCallback,
  deps: unknown[] = [],
): GsapScopeApi<T> {
  const scope = React.useRef<T>(null);

  // Always call the freshest callback without making its identity a re-run
  // trigger — only `deps` decides when the scope re-runs. `useInsertionEffect`
  // lands before the layout effect `useGSAP` uses, so the first run already
  // sees the current callback.
  const callbackRef = React.useRef<GsapScopeCallback>(callback);
  React.useInsertionEffect(() => {
    callbackRef.current = callback;
  }, [callback]);

  const run = React.useCallback<GsapScopeCallback>((context, contextSafe) => {
    try {
      return callbackRef.current(context, contextSafe);
    } catch {
      // A broken scene must not take the page down with it.
      return undefined;
    }
  }, []);

  const { context, contextSafe } = useGSAP(run, { scope, dependencies: deps });

  return React.useMemo(
    () => ({ scope, contextSafe, context }),
    [scope, contextSafe, context],
  );
}
