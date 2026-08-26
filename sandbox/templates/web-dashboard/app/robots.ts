import type { MetadataRoute } from 'next';
import { SITE_URL } from './metadata';

// Serves /robots.txt. Disallow /api/ (and add any private/utility prefixes);
// never disallow '/' on a public site. If this app is private (e.g. an internal
// dashboard), set `allow: ''` + `disallow: '/'` instead.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/', disallow: '/api/' },
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
