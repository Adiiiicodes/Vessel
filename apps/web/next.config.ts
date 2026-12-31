/**
 * Next.js configuration for the Vessel web IDE.
 * Features:
 * - Package optimization
 * - Image domains
 */

import path from 'path';
import type { NextConfig } from 'next';

// Dev origins (e.g. ngrok subdomains) come from the environment instead of
// being hard-coded. Set NEXT_DEV_ORIGIN in .env.local during dev:
//   NEXT_DEV_ORIGIN=abcd-1234.ngrok-free.app
// Multiple origins can be comma-separated.
const devOrigins = (process.env.NEXT_DEV_ORIGIN || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean)
  .flatMap((host) => [host, `http://${host}`, `https://${host}`]);

const nextConfig: NextConfig = {
  // No floating dev badge or issue counter over the workbench: it sits on top of
  // the status bar, and errors still reach the console and the overlay on throw.
  devIndicators: false,
  allowedDevOrigins: devOrigins,
  // The pnpm workspace root, two levels up from apps/web. Next traces files for
  // the standalone output from here; pointing it at apps/ would miss the
  // hoisted `node_modules/.pnpm` store that every dependency symlinks into.
  outputFileTracingRoot: path.join(__dirname, '../../'),
  // Normally `.next` inside this directory. The dev container overrides it
  // (NEXT_DIST_DIR=../../.next-web, set in infra/compose/docker-compose.yml) so
  // that its Turbopack cache lands outside the directory compose bind-mounts
  // from the host — a volume mounted at apps/web/.next makes Docker create that
  // path on the host as root, and the host's own build then cannot write to it.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  poweredByHeader: false,
  typedRoutes: true,
  // `experimental.typedEnv` is off: it types `process.env` from the .env files
  // present at build time, and apps/web ships none (see .env.example), so every
  // NEXT_PUBLIC_* read would be typed against an empty set.
  experimental: {
    optimizePackageImports: [
      '@mdxeditor/editor',
      '@monaco-editor/react',
      'monaco-editor',
    ],
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'avatars.githubusercontent.com',
        port: '',
        pathname: '/**',
      },
    ],
  },
};

export default nextConfig;
