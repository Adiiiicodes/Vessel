// USER-EDITABLE CONTENT — every visible string and image URL of this site.
//
// Copy does NOT live in JSX. It lives in `content/site.json`, and the owner of
// this app edits it in a hosted admin panel that writes to the app's OWN database
// (schema `md_admin`, which the platform creates alongside the app). This module
// is the read side of that contract:
//
//   baked defaults (content/site.json)  ──►  overridden by the LIVE published doc
//
// Rules that make it safe (identical to the lib/db rules — see AGENTS.md):
//   • the database is touched at REQUEST time only, never at import time;
//   • every failure degrades to the baked JSON, so `npm run build` works with no
//     DATABASE_URL and a preview whose database is asleep still renders real copy;
//   • any page that calls this MUST keep `export const dynamic = 'force-dynamic'`,
//     otherwise Next prerenders it once at build time and published edits never
//     show up.
//
// `app/page.tsx` is the worked example — copy its shape for every new page.

import { neon } from '@neondatabase/serverless';
import { cache } from 'react';

import siteJson from '@/content/site.json';

/** Field types the admin panel can render. Anything else renders read-only. */
export type ContentFieldType = 'text' | 'textarea' | 'richtext' | 'image';

export interface ContentField {
  key: string;
  type: ContentFieldType | string;
  label: string;
  help?: string;
  maxLength?: number;
  value: string;
}

export interface ContentSection {
  id: string;
  label: string;
  help?: string;
  fields: ContentField[];
}

export interface ContentPage {
  /** The app route this page maps to, e.g. '/' or '/about'. */
  route: string;
  label: string;
  sections: ContentSection[];
}

export interface SiteContentFile {
  content_version: number;
  pages: ContentPage[];
}

/**
 * A field address: `` `${route}::${sectionId}::${fieldKey}` ``. The platform
 * flattens `content/site.json` into a map keyed exactly like this, so the string
 * form must match on both sides — build one with `fieldPath()`, never by hand.
 */
export type FieldPath = string;

export interface ContentDoc {
  content_version: number;
  values: Record<FieldPath, string>;
}

export const SITE_CONTENT = siteJson as SiteContentFile;

export function fieldPath(route: string, sectionId: string, fieldKey: string): FieldPath {
  return `${route}::${sectionId}::${fieldKey}`;
}

/** The defaults shipped in `content/site.json`, flattened. */
export function bakedContent(): ContentDoc {
  const values: Record<FieldPath, string> = {};
  for (const page of SITE_CONTENT.pages) {
    for (const section of page.sections) {
      for (const field of section.fields) {
        values[fieldPath(page.route, section.id, field.key)] = field.value ?? '';
      }
    }
  }
  return { content_version: SITE_CONTENT.content_version ?? 1, values };
}

interface LiveDocRow {
  doc: unknown;
}

/**
 * SERVER LOG ONLY — never surfaced to a visitor. The fallback to baked content is
 * correct per the contract above and must never become a user-visible error, but
 * before this it was also completely SILENT: "no admin schema yet" (normal, an
 * app that never got an admin panel), "nobody has published yet" (normal), and
 * "the database is unreachable / the DSN is wrong / a query error" (the exact
 * failure mode behind a publish that never reaches the live site) all rendered
 * identically with zero trace. Logging the reason turns "why didn't my publish
 * show up" from a guess into a `console.error` grep.
 */
function logContentFallback(
  reason: 'no_database_url' | 'no_live_doc' | 'query_failed',
  detail?: unknown,
): void {
  if (reason === 'query_failed') {
    console.error('[content] serving baked content — live query failed', detail);
  } else {
    console.log(`[content] serving baked content — ${reason}`);
  }
}

/**
 * The published doc, or null when there is none (or the database is unreachable,
 * or the admin schema does not exist yet — all of which are normal, and all
 * degrade to the baked copy). Every non-live outcome is logged server-side only —
 * see logContentFallback.
 */
async function loadLiveDoc(): Promise<ContentDoc | null> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    logContentFallback('no_database_url');
    return null;
  }
  try {
    const sql = neon(url);
    const rows = (await sql`
      SELECT v.doc AS doc
        FROM md_admin.content_state s
        JOIN md_admin.content_versions v ON v.version = s.live_version
       WHERE s.id = 1
       LIMIT 1
    `) as unknown as LiveDocRow[];
    const doc = rows[0]?.doc;
    if (!doc || typeof doc !== 'object') {
      logContentFallback('no_live_doc');
      return null;
    }
    const raw = (doc as { values?: unknown }).values;
    if (!raw || typeof raw !== 'object') {
      logContentFallback('no_live_doc');
      return null;
    }
    const values: Record<FieldPath, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string') values[key] = value;
    }
    return { content_version: 1, values };
  } catch (err) {
    // No admin schema, no network, sleeping branch, wrong DSN, a permission
    // error — ALL of these used to be indistinguishable from "nothing published
    // yet". Never surfaced to the UI (that contract stands), but now visible in
    // the server log.
    logContentFallback('query_failed', err);
    return null;
  }
}

/**
 * The content this request should render: baked defaults with the published
 * values layered on top. Memoized per request with React `cache`, so a page that
 * asks several times still makes one query.
 */
export const getContent = cache(async (): Promise<ContentDoc> => {
  const baked = bakedContent();
  const live = await loadLiveDoc();
  if (!live) return baked;
  // Baked first so a field the app gained AFTER the last publish still renders.
  return { content_version: baked.content_version, values: { ...baked.values, ...live.values } };
});

/** Reads one field of one page. Missing fields return '' rather than throwing. */
export type PageContent = (sectionId: string, fieldKey: string) => string;

/**
 * The reader for one page's copy. Call it once at the top of a page and use the
 * returned function everywhere a string appears:
 *
 * ```tsx
 * export const dynamic = 'force-dynamic';
 * export default async function Home() {
 *   const t = await getPageContent('/');
 *   return <h1>{t('hero', 'title')}</h1>;
 * }
 * ```
 */
export async function getPageContent(route: string): Promise<PageContent> {
  const doc = await getContent();
  return (sectionId: string, fieldKey: string): string =>
    doc.values[fieldPath(route, sectionId, fieldKey)] ?? '';
}
