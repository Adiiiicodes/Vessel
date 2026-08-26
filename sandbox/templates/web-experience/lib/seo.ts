import type { Metadata } from 'next';

// The brand and the origin come from app/metadata.ts — the single source of truth.
// Declaring them again here is how og:site_name ends up saying 'App' on a site
// branded something else. (app/metadata.ts is pure data, so importing it is safe.)
import { SITE_NAME as BRAND, SITE_URL } from '@/app/metadata';

// Per-page SEO helpers. Every page (other than the root layout, whose metadata
// lives in app/metadata.ts) should export `metadata` (static) or
// `generateMetadata` (async) built from `buildMeta(...)` — never hand-roll
// <title>/<meta> tags in JSX. Rebrand by editing SITE_NAME in app/metadata.ts.

export function buildMeta(opts: {
  title?: string;
  description?: string;
  path?: string; // e.g. '/about' — resolved against metadataBase
  keywords?: string[];
  image?: string; // optional override; Next auto-wires opengraph-image otherwise
  noindex?: boolean;
}): Metadata {
  const { title, description, path = '/', keywords, image, noindex } = opts;
  return {
    // Omit the key entirely when no title is given — Next's metadata merge
    // treats an explicitly-present `title: undefined` as an OVERRIDE of the
    // parent layout's `title.default`, not "no opinion". A page that calls
    // `buildMeta({ description, path })` with no title (the home page, usually)
    // must NOT pass the key at all, or it ships an empty <title>; omitting it
    // lets the layout's `title.default` (the site name) fill it in.
    ...(title ? { title } : {}),
    description,
    keywords,
    alternates: { canonical: path },
    robots: noindex ? { index: false, follow: false } : { index: true, follow: true },
    openGraph: {
      type: 'website',
      url: path,
      title: title ?? BRAND,
      description,
      siteName: BRAND,
      ...(image ? { images: [{ url: image, width: 1200, height: 630 }] } : {}),
    },
    twitter: {
      card: 'summary_large_image',
      title: title ?? BRAND,
      description,
      ...(image ? { images: [image] } : {}),
    },
  };
}

// Apply to legal/utility pages (privacy, terms, login, search, thank-you, ...).
export const META_NOINDEX: Metadata = {
  robots: { index: false, follow: false },
};

// ── Typed JSON-LD builders — render via <JsonLd> on the relevant pages only.
// Inject Organization on home/contact, BreadcrumbList where a trail exists; do
// NOT duplicate the same entity across many pages.
export function organizationJsonLd(opts?: {
  name?: string;
  url?: string;
  logo?: string;
}): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: opts?.name ?? BRAND,
    url: opts?.url ?? SITE_URL,
    ...(opts?.logo ? { logo: opts.logo } : {}),
  };
}

export function breadcrumbJsonLd(
  items: Array<{ name: string; path: string }>,
): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: it.name,
      item: `${SITE_URL}${it.path}`,
    })),
  };
}
