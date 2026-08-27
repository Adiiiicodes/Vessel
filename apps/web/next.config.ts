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
  allowedDevOrigins: devOrigins,
  // The pnpm workspace root, two levels up from apps/web. Next traces files for
  // the standalone output from here; pointing it at apps/ would miss the
  // hoisted `node_modules/.pnpm` store that every dependency symlinks into.
  outputFileTracingRoot: path.join(__dirname, '../../'),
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
