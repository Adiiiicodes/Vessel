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

import { DM_Mono, DM_Sans, Syne } from 'next/font/google';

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

const syne = Syne({
  subsets: ['latin'],
  weight: ['400', '600', '700', '800'],
  variable: '--font-syne',
  display: 'swap',
});

const dmSans = DM_Sans({
  subsets: ['latin'],
  weight: ['300', '400', '500'],
  variable: '--font-dm-sans',
  display: 'swap',
});

const dmMono = DM_Mono({
  subsets: ['latin'],
  weight: ['300', '400', '500'],
  variable: '--font-dm-mono',
  display: 'swap',
});

import './globals.css';

// export const runtime = 'edge';

export const metadata: Metadata = {
  title: {
    default: SITE_NAME,
    template: `%s · ${SITE_NAME}`,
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
      className={`${syne.variable} ${dmSans.variable} ${dmMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <meta name="darkreader-lock" />
      </head>
      <body className="h-dvh text-pretty antialiased">
          <AuthProvider>
            <TooltipProvider>
              {children}
              <Toaster
                richColors
                className="whitespace-pre-line"
                pauseWhenPageIsHidden
                containerAriaLabel="Toast Notifications"
              />
            </TooltipProvider>
          </AuthProvider>
      </body>
    </html>
  );
}
