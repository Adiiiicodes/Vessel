import './globals.css';
// TYPOGRAPHY. Loaded from the `geist` PACKAGE, never `next/font/google`.
//
// The sandbox has no network, and `next/font/google` fetches at BUILD time — it
// would hang forever with no error, exactly like drei's `<Environment preset>`.
// That is why this template shipped with no fonts at all for its whole life, and
// why every generated site fell back to the OS default sans stack and looked
// unstyled no matter how good the rest of the design was.
//
// `geist` ships its .woff2 files inside the npm package, so `next/font` resolves
// them from node_modules with zero network. Swap the family here if a brief
// needs a different voice — but keep it a LOCAL package, never a Google import.
import { GeistSans } from 'geist/font/sans';
import { GeistMono } from 'geist/font/mono';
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
 *   sibling of `{children}`, for a bespoke cursor on fine-pointer devices.
 */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // The font classes publish `--font-geist-sans` / `--font-geist-mono`, which
    // tailwind.config.ts maps onto `font-sans` / `font-mono` — so every existing
    // utility class picks the real typeface up with no markup changes anywhere.
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body className="min-h-screen font-sans antialiased">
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
