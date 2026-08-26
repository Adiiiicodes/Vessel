'use client';

import * as React from 'react';
import { ReactLenis } from 'lenis/react';

/**
 * The stylesheet Lenis needs, inlined so nothing is fetched and nothing has to
 * be added to `globals.css`. These are the library's own rules: let the document
 * grow, contain overscroll on opted-out subtrees, and stop iframes swallowing
 * wheel events mid-scroll. Harmless when Lenis is off — every selector is gated
 * on the `.lenis` class that only a live Lenis instance puts on `<html>`.
 */
const LENIS_CSS = `
html.lenis,
html.lenis body { height: auto; }
.lenis:not(.lenis-autoToggle).lenis-stopped { overflow: clip; }
.lenis [data-lenis-prevent],
.lenis [data-lenis-prevent-wheel],
.lenis [data-lenis-prevent-touch],
.lenis [data-lenis-prevent-vertical],
.lenis [data-lenis-prevent-horizontal] { overscroll-behavior: contain; }
.lenis.lenis-smooth iframe { pointer-events: none; }
`;

/** Read the OS preference synchronously. Returns `false` on the server. */
function prefersReducedMotionNow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export interface SmoothScrollProps {
  /** The whole app. Rendered untouched when smooth scrolling is off. */
  children?: React.ReactNode;
  /** Set `false` to opt a build out entirely. Defaults to `true`. */
  enabled?: boolean;
}

/**
 * Lenis smooth scrolling for the whole document.
 *
 * ## Use it AT MOST ONCE, near the root
 *
 * Lenis takes over the window scroller. Two instances fight each other for the
 * same scroll position and the page stutters or locks up. Mount exactly one, in
 * `app/layout.tsx`, wrapping everything — never per page and never per section.
 *
 * ## Behaviour
 *
 * - **Reduced motion turns it off.** Smooth scrolling hijacks the scroll wheel,
 *   which is precisely what motion-sensitive users are asking not to happen, so
 *   `children` render completely unwrapped and the browser's native scroll is
 *   left alone. Same for `enabled={false}`.
 * - The preference is read once, during the first render, and then held for the
 *   session. Re-deciding later would swap the element tree above `children` and
 *   remount the entire app, so the trade-off is deliberate: a mid-session OS
 *   change applies on the next page load.
 * - `ReactLenis root` renders NO wrapper element, so the server and client
 *   markup are identical whichever branch is taken — there is no hydration
 *   mismatch and no layout shift.
 * - **rAF is driven once.** Lenis's built-in `autoRaf` runs the loop; do not
 *   also pump it from a `gsap.ticker` callback or every scroll step is applied
 *   twice and the easing goes wrong.
 * - GSAP ScrollTrigger and motion's `useScroll` both keep working, because Lenis
 *   still moves the real document scroll position rather than transforming a
 *   fake container.
 * - Requires a plain document scroller: no `height: 100%` + `overflow: auto` on
 *   `html`/`body`, and no `scroll-behavior: smooth`.
 *
 * @example
 * // app/layout.tsx — the one and only place this belongs
 * import { SmoothScroll } from '@/components/motion/SmoothScroll';
 *
 * export default function RootLayout({ children }: { children: React.ReactNode }) {
 *   return (
 *     <html lang="en">
 *       <body className="min-h-screen antialiased">
 *         <SmoothScroll>{children}</SmoothScroll>
 *       </body>
 *     </html>
 *   );
 * }
 *
 * @example
 * // Scroll to an element from anywhere below it
 * 'use client';
 * import { useLenis } from 'lenis/react';
 *
 * export function ToTop() {
 *   const lenis = useLenis();
 *   return <button onClick={() => lenis?.scrollTo(0)}>Back to top</button>;
 * }
 */
export function SmoothScroll({ children, enabled = true }: SmoothScrollProps) {
  const [reduced] = React.useState(prefersReducedMotionNow);

  if (!enabled) {
    return <>{children}</>;
  }

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: LENIS_CSS }} />
      {reduced ? (
        children
      ) : (
        <ReactLenis root options={{ lerp: 0.1, smoothWheel: true }}>
          {children}
        </ReactLenis>
      )}
    </>
  );
}
