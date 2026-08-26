import type { MetadataRoute } from 'next';
import { NAV } from '@/lib/nav';
import { SITE_URL } from './metadata';

// Serves /sitemap.xml. Static routes are derived from the SINGLE nav source
// (lib/nav.ts) so the sitemap can never drift from navigation — add a public
// route to NAV and it appears here automatically. Append any DB-driven routes
// inside the try/catch so a missing DB at build time degrades to the static list.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const staticRoutes: MetadataRoute.Sitemap = NAV.map((n) => ({
    url: `${SITE_URL}${n.href === '/' ? '' : n.href}`,
    lastModified: new Date(),
    changeFrequency: 'weekly',
    priority: n.href === '/' ? 1 : 0.7,
  }));

  let dynamicRoutes: MetadataRoute.Sitemap = [];
  try {
    // If this app has DB-driven public routes (e.g. /posts/[slug]), append them
    // here, each backed by REAL data — only emit a URL for a slug that resolves.
    dynamicRoutes = [];
  } catch {
    // DB/source unreachable at build time — ship the static routes only.
  }

  return [...staticRoutes, ...dynamicRoutes];
}
