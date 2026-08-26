import { ImageResponse } from 'next/og';
import { SITE_NAME } from './metadata';

// Generates the default OG/social image for '/' via next/og. next/og ships its
// own bundled font (read from disk), so this builds with NO network — safe in the
// no-egress sandbox. Keep the rendered text ASCII/Latin: non-Latin glyphs or
// emoji make next/og try to fetch a matching font at build time, which fails
// offline. Next auto-wires og:image / twitter:image from this file — do NOT also
// set openGraph.images for '/', or it duplicates the generated one. Add a
// per-route opengraph-image.tsx inside a dynamic folder for content-specific art.
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = SITE_NAME;

export default function Image() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 72,
          fontWeight: 700,
          color: '#0a0a0a',
          background: '#ffffff',
        }}
      >
        {SITE_NAME}
      </div>
    ),
    size,
  );
}
