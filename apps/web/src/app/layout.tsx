/**
 * The root layout: fonts, metadata, icons, and the two providers every page
 * needs.
 *
 * THE TITLE IS THE PRODUCT'S NAME AND NOTHING ELSE. `title.default` is what a
 * browser tab and a shared link show for the landing page, and `title.template`
 * appends it to every other page's own title. The previous value was a whole
 * tagline, so every tab in the application ended with a sentence rather than a
 * name. `.agent/logs.md` under T093 has the string it was.
 */

import type { Metadata, Viewport } from 'next';

import { Bricolage_Grotesque, Hanken_Grotesk, Spline_Sans_Mono } from 'next/font/google';

import { BRAND_COLORS } from '@/lib/brand';
import {
  BASE_CLIENT_URL,
  NAME,
  PORTFOLIO_URL,
  SITE_DESCRIPTION,
  SITE_NAME,
} from '@/lib/constants';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AuthProvider } from '@/contexts/AuthContext';
import { MotionProvider } from '@/components/motion-provider';

/**
 * THREE FACES, ONE JOB EACH.
 *
 *   display  Bricolage Grotesque, loaded with its width axis so headlines can
 *            be set narrow and heavy (the `.display` class in `globals.css`).
 *   sans     Hanken Grotesk: every label, paragraph and control.
 *   mono     Spline Sans Mono: code, paths and figures. Monaco and xterm read
 *            the same variable (`lib/code-font.ts`), so the editor, the
 *            terminal and the chrome around them are set in one face.
 *
 * All three are variable fonts, so no weight list: the file carries the range.
 *
 * THE MONO WAS CHOSEN BY MEASUREMENT. An editor and a terminal lay text out on
 * a grid, so the face has to give every glyph the same advance at every size,
 * including under Linux font hinting, where a browser rounds each glyph's
 * width to a whole pixel. Google Sans Code was tried first and does not: at
 * 14px its glyphs came out 8, 9 and 10 pixels wide in the same line, and
 * Monaco stopped treating it as monospace. Spline Sans Mono holds one width
 * per size in regular and bold, from 11px to 16px.
 */
const display = Bricolage_Grotesque({
  subsets: ['latin'],
  axes: ['opsz', 'wdth'],
  variable: '--font-display',
  display: 'swap',
});

const sans = Hanken_Grotesk({
  subsets: ['latin'],
  variable: '--font-sans',
  display: 'swap',
});

const mono = Spline_Sans_Mono({
  subsets: ['latin'],
  variable: '--font-mono',
  display: 'swap',
});

import './globals.css';

// export const runtime = 'edge';

export const metadata: Metadata = {
  title: {
    default: SITE_NAME,
    template: `%s | ${SITE_NAME}`,
  },
  description: SITE_DESCRIPTION,
  applicationName: SITE_NAME,
  referrer: 'origin-when-cross-origin',
  keywords:
    'vessel, web IDE, online IDE, cloud development environment, coding agent, ' +
    'AI pair programming, browser IDE, monaco editor, collaborative editor, ' +
    'shared terminal, live preview, dev containers, workspace, team development',
  creator: NAME,
  publisher: NAME,
  authors: {
    name: NAME,
    url: PORTFOLIO_URL,
  },
  metadataBase: new URL(BASE_CLIENT_URL),
  formatDetection: {
    telephone: false,
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
  },
  /**
   * NO `icons` KEY. `src/app/{icon.svg, favicon.ico, apple-icon.png}` are Next's
   * file convention and it emits the <link> tags for them itself; a metadata
   * `icons` block would OVERRIDE the convention rather than add to it, so the
   * two spellings would be one more pair of things that must agree. All three
   * files carry the Vessel mark, from the same geometry.
   */
  manifest: '/manifest.webmanifest',
  openGraph: {
    type: 'website',
    siteName: SITE_NAME,
    title: SITE_NAME,
    description: SITE_DESCRIPTION,
    locale: 'en_US',
    url: BASE_CLIENT_URL,
    images: [{ url: '/images/vessel-wordmark.svg', alt: SITE_NAME }],
  },
  twitter: {
    card: 'summary',
    title: SITE_NAME,
    description: SITE_DESCRIPTION,
  },
  
  alternates: {
    canonical: BASE_CLIENT_URL,
  },
};

export const viewport: Viewport = {
  // A literal, and it has to be: the browser paints its chrome with this before
  // any stylesheet has loaded, so there is no `var(--vessel-bg)` to resolve yet.
  // `lib/brand.ts` is where the palette's literal values live and why.
  themeColor: BRAND_COLORS.background,
  width: 'device-width',
  initialScale: 1,
  userScalable: false,
  maximumScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${display.variable} ${sans.variable} ${mono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <meta name="darkreader-lock" />
      </head>
      <body className="h-dvh text-pretty antialiased">
        <MotionProvider>
          <AuthProvider>
            <TooltipProvider>
              {children}
              <Toaster
                className="whitespace-pre-line"
                pauseWhenPageIsHidden
                containerAriaLabel="Toast Notifications"
              />
            </TooltipProvider>
          </AuthProvider>
        </MotionProvider>
      </body>
    </html>
  );
}
