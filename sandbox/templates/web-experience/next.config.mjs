/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Verification builds (`npm run build:verify`) set NEXT_DIST_DIR so they write to
  // .next-verify/ instead of .next/. Without this, a build run while the preview's
  // `next dev` is live swaps the chunk graph underneath it and every route 500s.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  // The preview runs behind the core-services preview proxy; allow all hosts in dev.
  eslint: { ignoreDuringBuilds: true },
  typescript: { ignoreBuildErrors: false },
  experimental: {
    // Next 14 only loads `instrumentation.ts` when this flag is on. That file
    // routes global fetch through the sandbox egress proxy so the admin content
    // read layer (lib/content.ts -> Neon) can reach the database — without it
    // every live-doc query times out and the site silently serves baked copy.
    instrumentationHook: true,
  },
  // REAL PHOTOS. Images are sourced host-side (Unsplash) and their URLs are
  // injected into the build prompt as REQUIRED assets, so a generated page
  // hotlinks them directly. Without this allow-list `next/image` throws at
  // runtime — "hostname images.unsplash.com is not configured under images" —
  // and the page it is on 500s. A plain <img> never needed the entry; this makes
  // the more idiomatic next/image spelling work too, so a build cannot break
  // itself by reaching for the component the framework recommends.
  // See src/services/images/ for where the URLs come from.
  images: {
    remotePatterns: [{ protocol: 'https', hostname: 'images.unsplash.com' }],
  },
};

export default nextConfig;
