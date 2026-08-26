'use client';

import * as React from 'react';
import { Link, ViewTransitions } from 'next-view-transitions';

/**
 * Safety net, not a design decision: kill the view-transition animation outright
 * when the OS asks for reduced motion, so navigation is instant instead of
 * cross-fading. `!important` is intentional — it must beat any custom
 * `::view-transition-*` rule a page adds in `globals.css`.
 *
 * Browsers without the View Transitions API drop the rule at parse time.
 */
const REDUCED_MOTION_CSS = `
@media (prefers-reduced-motion: reduce) {
  ::view-transition-old(root),
  ::view-transition-new(root) { animation: none !important; }
}
`;

export interface PageTransitionProps {
  /** The app. Rendered inside the view-transition provider. */
  children?: React.ReactNode;
}

/**
 * Route transitions for the App Router, built on the browser's native View
 * Transitions API via `next-view-transitions`.
 *
 * ## Where it goes
 *
 * Mount it ONCE in `app/layout.tsx`, wrapping everything. It is a provider: the
 * transition state lives in context, so `TransitionLink` only works underneath
 * it. Pages then opt in per link — a plain `next/link` still navigates normally.
 *
 * ## Graceful degradation
 *
 * Every path is guarded by `'startViewTransition' in document`. In Firefox and
 * older Safari the provider renders as a pass-through and `TransitionLink`
 * behaves exactly like `next/link` — no animation, no crash, no fallback to
 * write. Under reduced motion the transition runs but with no animation, so it
 * completes on the next frame.
 *
 * ## Customising the animation (put this in `app/globals.css`)
 *
 * The default is the browser's 250ms cross-fade. Animate ONLY `opacity` and
 * `transform`; the reduced-motion guard above already overrides whatever you
 * write here.
 *
 * ```css
 * ::view-transition-old(root) { animation: 180ms cubic-bezier(0.4, 0, 1, 1) both vt-out; }
 * ::view-transition-new(root) { animation: 260ms cubic-bezier(0, 0, 0.2, 1) both vt-in; }
 * @keyframes vt-out { to { opacity: 0; transform: translateY(-8px); } }
 * @keyframes vt-in  { from { opacity: 0; transform: translateY(8px); } }
 * ```
 *
 * To carry one element across routes, give it a matching
 * `style={{ viewTransitionName: 'hero' }}` on both pages — the name must be
 * unique on each page or the transition is skipped.
 *
 * @example
 * // app/layout.tsx
 * import { PageTransition } from '@/components/motion/PageTransition';
 *
 * export default function RootLayout({ children }: { children: React.ReactNode }) {
 *   return (
 *     <html lang="en">
 *       <body className="min-h-screen antialiased">
 *         <PageTransition>{children}</PageTransition>
 *       </body>
 *     </html>
 *   );
 * }
 */
export function PageTransition({ children }: PageTransitionProps) {
  return (
    <ViewTransitions>
      <style dangerouslySetInnerHTML={{ __html: REDUCED_MOTION_CSS }} />
      {children}
    </ViewTransitions>
  );
}

/**
 * A drop-in `next/link` that animates the route change. Same props as
 * `next/link` — `href`, `prefetch`, `replace`, `scroll`, `className`, children.
 *
 * MUST be rendered inside `<PageTransition>`; it reads the transition context
 * and throws without it. If a page is not wrapped, use `next/link` instead.
 *
 * @example
 * import { TransitionLink } from '@/components/motion/PageTransition';
 *
 * <nav className="flex gap-6">
 *   <TransitionLink href="/" className="text-muted-foreground hover:text-foreground">
 *     Home
 *   </TransitionLink>
 *   <TransitionLink href="/work" className="text-muted-foreground hover:text-foreground">
 *     Work
 *   </TransitionLink>
 * </nav>
 */
export const TransitionLink = Link;
