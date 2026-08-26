// The content contract, tested from both ends:
//   1. the pure derivation (validate → flatten → derive → reconcile), and
//   2. the REAL `web-crud-db` template files on disk, because the whole feature
//      rests on the template being an exemplary consumer of its own contract
//      (plan R1: the engine imitates the template far more reliably than it obeys
//      prose). A template whose site.json stopped validating, or whose checked-in
//      app.manifest.json drifted from it, would ship a broken panel.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DEFAULT_CAPABILITIES,
  MANIFEST_VERSION,
  MAX_VALUE_LENGTH,
  deriveManifest,
  fieldPath,
  flattenSiteContent,
  isAppManifest,
  isContentDoc,
  manifestFieldIndex,
  manifestFieldPaths,
  parseFieldPath,
  parseSiteContent,
  reconcileDoc,
  validateSiteContent,
  type SiteContentFile,
} from './site-content.js';
import { templateDir } from '../../../test-helpers/paths.js';

const TEMPLATE_DIR = templateDir('web-crud-db');

function readTemplateJson(relative: string): unknown {
  return JSON.parse(readFileSync(join(TEMPLATE_DIR, relative), 'utf8'));
}

function minimalFile(): unknown {
  return {
    content_version: 1,
    pages: [
      {
        route: '/',
        label: 'Home',
        sections: [
          {
            id: 'hero',
            label: 'Hero',
            fields: [
              { key: 'title', type: 'text', label: 'Headline', value: 'Hello' },
              { key: 'body', type: 'textarea', label: 'Body', value: 'World' },
            ],
          },
        ],
      },
    ],
  };
}

describe('validateSiteContent', () => {
  it('accepts a minimal well-formed file and normalises it', () => {
    const result = validateSiteContent(minimalFile());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.content_version).toBe(1);
    expect(result.value.pages).toHaveLength(1);
    expect(result.value.pages[0]?.sections[0]?.fields).toHaveLength(2);
  });

  it('falls back to sensible defaults instead of rejecting cosmetic gaps', () => {
    const result = validateSiteContent({
      pages: [
        {
          route: '/about',
          sections: [{ id: 'story', fields: [{ key: 'title', type: 'text' }] }],
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // content_version defaults to 1; labels default to the machine name; a missing
    // value is an empty string, not a failure.
    expect(result.value.content_version).toBe(1);
    expect(result.value.pages[0]?.label).toBe('/about');
    expect(result.value.pages[0]?.sections[0]?.label).toBe('story');
    expect(result.value.pages[0]?.sections[0]?.fields[0]?.label).toBe('title');
    expect(result.value.pages[0]?.sections[0]?.fields[0]?.value).toBe('');
  });

  it('keeps an unknown field type verbatim (the runtime renders it read-only)', () => {
    const result = validateSiteContent({
      pages: [
        { route: '/', sections: [{ id: 'hero', fields: [{ key: 'x', type: 'colour', value: '#fff' }] }] },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.pages[0]?.sections[0]?.fields[0]?.type).toBe('colour');
  });

  it('ignores unknown object keys rather than rejecting them (R7)', () => {
    const result = validateSiteContent({
      content_version: 1,
      future_top_level: { anything: true },
      pages: [
        {
          route: '/',
          future_page_key: 1,
          sections: [
            {
              id: 'hero',
              future_section_key: 'x',
              fields: [{ key: 'title', type: 'text', value: 'Hi', future_field_key: [] }],
            },
          ],
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.pages[0]?.sections[0]?.fields[0]).toEqual({
      key: 'title',
      type: 'text',
      label: 'title',
      value: 'Hi',
    });
  });

  it('rejects a non-object, an empty pages array and a route without a slash', () => {
    expect(validateSiteContent('nope').ok).toBe(false);
    expect(validateSiteContent({ pages: [] }).ok).toBe(false);
    const bad = validateSiteContent({
      pages: [{ route: 'about', sections: [{ id: 'a', fields: [{ key: 'b', type: 'text' }] }] }],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.join(' ')).toMatch(/route must be a route starting with/);
  });

  it('rejects a duplicate field path, a non-string value and an oversized value', () => {
    const dup = validateSiteContent({
      pages: [
        {
          route: '/',
          sections: [
            {
              id: 'hero',
              fields: [
                { key: 'title', type: 'text', value: 'a' },
                { key: 'title', type: 'text', value: 'b' },
              ],
            },
          ],
        },
      ],
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errors.join(' ')).toMatch(/duplicate field "\/::hero::title"/);

    const nonString = validateSiteContent({
      pages: [{ route: '/', sections: [{ id: 'hero', fields: [{ key: 'n', type: 'text', value: 7 }] }] }],
    });
    expect(nonString.ok).toBe(false);

    const huge = validateSiteContent({
      pages: [
        {
          route: '/',
          sections: [{ id: 'hero', fields: [{ key: 'n', type: 'text', value: 'x'.repeat(MAX_VALUE_LENGTH + 1) }] }],
        },
      ],
    });
    expect(huge.ok).toBe(false);
  });

  it('rejects a section or field id that is not a machine name', () => {
    const bad = validateSiteContent({
      pages: [{ route: '/', sections: [{ id: 'my section', fields: [{ key: 'a', type: 'text' }] }] }],
    });
    expect(bad.ok).toBe(false);
  });

  it('parseSiteContent reports malformed JSON as an ordinary failure', () => {
    const result = parseSiteContent('{ not json');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toMatch(/not valid JSON/);
  });
});

describe('flatten / derive', () => {
  const file = (validateSiteContent(minimalFile()) as { ok: true; value: SiteContentFile }).value;

  it('flattens to `route::section::key` — the wire shape the runtime expects', () => {
    const doc = flattenSiteContent(file);
    expect(doc).toEqual({
      content_version: 1,
      values: { '/::hero::title': 'Hello', '/::hero::body': 'World' },
    });
    expect(fieldPath('/', 'hero', 'title')).toBe('/::hero::title');
    expect(parseFieldPath('/::hero::title')).toEqual({
      route: '/',
      sectionId: 'hero',
      fieldKey: 'title',
    });
    expect(parseFieldPath('nonsense')).toBeNull();
    expect(isContentDoc(doc)).toBe(true);
  });

  it('derives the manifest as the same tree with every value stripped', () => {
    const manifest = deriveManifest(file, 'project-1');
    expect(manifest.manifest_version).toBe(MANIFEST_VERSION);
    expect(manifest.project_id).toBe('project-1');
    expect(manifest.output_type).toBe('web-db');
    expect(manifest.capabilities).toEqual(DEFAULT_CAPABILITIES);
    expect(isAppManifest(manifest)).toBe(true);
    const field = manifest.pages[0]?.sections[0]?.fields[0];
    expect(field).toEqual({ key: 'title', type: 'text', label: 'Headline' });
    expect(field && 'value' in field).toBe(false);
    expect(manifestFieldPaths(manifest)).toEqual(['/::hero::title', '/::hero::body']);
    expect(manifestFieldIndex(manifest).get('/::hero::body')?.type).toBe('textarea');
  });

  it('isAppManifest rejects a manifest with no pages', () => {
    expect(isAppManifest({ manifest_version: 1, pages: [] })).toBe(false);
    expect(isAppManifest(null)).toBe(false);
  });
});

describe('reconcileDoc — never clobber published copy', () => {
  it('keeps every existing value, adds new paths, retains orphans', () => {
    const existing = {
      content_version: 1,
      values: { '/::hero::title': 'Edited by the owner', '/::gone::text': 'Old section' },
    };
    const incoming = {
      content_version: 2,
      values: { '/::hero::title': 'Regenerated headline', '/::hero::sub': 'Brand new' },
    };
    const result = reconcileDoc(existing, incoming);
    expect(result.doc.values['/::hero::title']).toBe('Edited by the owner');
    expect(result.doc.values['/::hero::sub']).toBe('Brand new');
    expect(result.doc.values['/::gone::text']).toBe('Old section');
    expect(result.added).toEqual(['/::hero::sub']);
    expect(result.orphaned).toEqual(['/::gone::text']);
    expect(result.doc.content_version).toBe(2);
  });

  it('is a no-op when the generation declares exactly the same fields', () => {
    const doc = { content_version: 1, values: { '/::hero::title': 'Mine' } };
    const result = reconcileDoc(doc, { content_version: 1, values: { '/::hero::title': 'Theirs' } });
    expect(result.doc.values).toEqual({ '/::hero::title': 'Mine' });
    expect(result.added).toEqual([]);
    expect(result.orphaned).toEqual([]);
  });
});

describe('the web-crud-db template is a valid consumer of its own contract', () => {
  it('content/site.json validates', () => {
    const result = validateSiteContent(readTemplateJson('content/site.json'));
    if (!result.ok) throw new Error(`template content/site.json is invalid: ${result.errors.join('; ')}`);
    expect(result.value.pages.length).toBeGreaterThan(0);
    // Every field carries real copy (except image URLs, which may be empty) —
    // the template is the example the engine imitates.
    for (const page of result.value.pages) {
      for (const section of page.sections) {
        for (const field of section.fields) {
          if (field.type === 'image') continue;
          expect(field.value.trim().length, `${page.route}::${section.id}::${field.key}`).toBeGreaterThan(0);
          expect(field.value.toLowerCase()).not.toContain('lorem ipsum');
        }
      }
    }
  });

  it('the checked-in app.manifest.json is exactly what the site.json derives to', () => {
    const validated = validateSiteContent(readTemplateJson('content/site.json'));
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    // The template's committed manifest is generated with an empty project_id
    // (the platform fills it in), so derive with the same placeholder.
    expect(readTemplateJson('app.manifest.json')).toEqual(deriveManifest(validated.value, ''));
  });

  it('app/page.tsx renders through getPageContent and stays force-dynamic', () => {
    const page = readFileSync(join(TEMPLATE_DIR, 'app/page.tsx'), 'utf8');
    expect(page).toContain("import { getPageContent } from '@/lib/content'");
    expect(page).toContain("export const dynamic = 'force-dynamic'");
    // Every declared field of the '/' page is actually read by the example page.
    const validated = validateSiteContent(readTemplateJson('content/site.json'));
    if (!validated.ok) return;
    const home = validated.value.pages.find((p) => p.route === '/');
    expect(home).toBeDefined();
    for (const section of home?.sections ?? []) {
      for (const field of section.fields) {
        expect(page, `${section.id}.${field.key} is declared but never rendered`).toContain(
          `'${section.id}', '${field.key}'`,
        );
      }
    }
  });

  it('AGENTS.md instructs the engine to externalise every user-facing string', () => {
    const agents = readFileSync(join(TEMPLATE_DIR, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('content/site.json');
    expect(agents).toContain('getPageContent');
    expect(agents).toMatch(/NEVER in JSX|never in JSX/);
  });
});
