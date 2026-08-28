/**
 * The web app manifest, as a Next metadata route rather than a static file.
 *
 * It is TypeScript so the name, the description and the theme colour come from
 * `lib/constants.ts` — the same two strings the `<title>`, the Open Graph tags
 * and the About dialog read. A rebrand that has to be applied in two places is a
 * rebrand that will be half-applied.
 */

import type { MetadataRoute } from 'next';

import { BRAND_COLORS } from '@/lib/brand';
import { SITE_DESCRIPTION, SITE_NAME } from '@/lib/constants';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: SITE_NAME,
    short_name: SITE_NAME,
    description: SITE_DESCRIPTION,
    start_url: '/dashboard',
    display: 'standalone',
    // Literals by necessity: a manifest is read by the operating system before
    // any stylesheet exists, so there is no `var()` to resolve. `lib/brand.ts`
    // is the one module allowed to hold the palette's raw values.
    background_color: BRAND_COLORS.background,
    theme_color: BRAND_COLORS.accent,
    icons: [
      {
        src: '/icon.svg',
        type: 'image/svg+xml',
        sizes: 'any',
        purpose: 'any',
      },
      {
        src: '/favicon-32.png',
        type: 'image/png',
        sizes: '32x32',
      },
    ],
  };
}
