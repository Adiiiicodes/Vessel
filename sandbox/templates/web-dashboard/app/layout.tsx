import './globals.css';
import { metadata, JSON_LD } from './metadata';
import { MotionProvider } from '@/components/motion/MotionProvider';
import { SmoothScroll } from '@/components/motion/SmoothScroll';

// Site-level metadata (title template, Open Graph, Twitter, canonical, robots)
// lives in ./metadata — edit values there, not here. robots.ts / sitemap.ts /
// opengraph-image.tsx read from the same file.
export { metadata };

/**
 * Root layout. This stays a SERVER component — `MotionProvider` and `SmoothScroll`
 * are client components imported into it, which is correct and costs nothing:
 * `children` are still rendered on the server and passed straight through.
 *
 * Both providers are SINGLETONS. Mount them here, once, and never again inside a
 * page or a section:
 *
 * - `MotionProvider` loads motion's feature bundle and turns on `strict` mode.
 *   Every `<m.*>` element and every component in `components/motion/*` needs it
 *   above them in the tree. Strict mode is also why the whole library imports
 *   `import * as m from 'motion/react-m'` and never `motion` from 'motion/react'.
 * - `SmoothScroll` owns the single Lenis instance. Two instances fight over the
 *   window scroller and the page stutters. It renders no wrapper element and
 *   disables itself under `prefers-reduced-motion`.
 *
 * Optional additions — both are singletons too, and both belong here if used:
 * - `<PageTransition>` from '@/components/motion/PageTransition', wrapped OUTSIDE
 *   `<MotionProvider>`, for cross-route view transitions (then link with
 *   `TransitionLink` instead of `next/link`).
 * - `<CustomCursor />` from '@/components/motion/CustomCursor', rendered as a
 *   sibling of `{children}`. Usually the wrong call for a dashboard — an app people
 *   use every day should keep the system cursor.
 */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">
        <MotionProvider>
          <SmoothScroll>{children}</SmoothScroll>
        </MotionProvider>
        {JSON_LD ? (
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON_LD }} />
        ) : null}
      </body>
    </html>
  );
}
