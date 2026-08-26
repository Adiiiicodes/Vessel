// The content contract: `content/site.json` → `app.manifest.json` + a flat content doc.
//
// The generated app ships a self-describing content file (see the web-crud-db
// template's `content/site.json` and its AGENTS.md rule). Everything the hosted
// admin panel needs is derived from it deterministically — no TSX parsing, no AST:
//
//   • `deriveManifest()`   = the same page/section/field tree with `value`s stripped,
//                            plus the header the panel renders itself from (§2.2/§2.5).
//   • `flattenSiteContent()` = `{ "<route>::<sectionId>::<fieldKey>": value }`, the
//                            EXACT shape `admin-runtime/src/lib/api/types.ts`
//                            documents as `ContentDoc`. The flat form is what makes
//                            per-field saves and diffs exact.
//
// Compatibility rules that must not drift (plan R7):
//   • `manifest_version` is present from the first row ever written.
//   • Unknown OBJECT keys are ignored, never rejected — a newer generator may add
//     fields an older core-services has never heard of.
//   • Unknown field TYPES are preserved verbatim, so the runtime can render them
//     read-only instead of crashing.
//
// Nothing here does I/O, so it is shared by the provisioning path (which reads the
// file out of the container) and the admin API (which reads the stored doc).

/** Field types the panel can edit. Others are kept and rendered read-only. */
export const KNOWN_FIELD_TYPES = ['text', 'textarea', 'richtext', 'image'] as const;
export type ManifestFieldType = (typeof KNOWN_FIELD_TYPES)[number];

export function isKnownFieldType(type: string): boolean {
  return (KNOWN_FIELD_TYPES as readonly string[]).includes(type);
}

/** Must match `admin-runtime/src/lib/manifest.ts` FIELD_PATH_SEPARATOR exactly. */
export const FIELD_PATH_SEPARATOR = '::';

export const MANIFEST_VERSION = 1;
export const DEFAULT_OUTPUT_TYPE = 'web-db';
export const DEFAULT_CAPABILITIES = ['content', 'publish'];

// Bounds. A generated file is model output: it must never be able to make a
// manifest or a doc large enough to hurt the API or the app's own database.
export const MAX_PAGES = 100;
export const MAX_SECTIONS_PER_PAGE = 80;
export const MAX_FIELDS_PER_SECTION = 80;
export const MAX_TOTAL_FIELDS = 1200;
export const MAX_VALUE_LENGTH = 20_000;
export const MAX_ID_LENGTH = 96;
const MAX_ERRORS = 20;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export interface ManifestField {
  key: string;
  type: string;
  label: string;
  help?: string;
  maxLength?: number;
  minTier?: string;
  capability?: string;
}

export interface ManifestSection {
  id: string;
  label: string;
  help?: string;
  fields: ManifestField[];
}

export interface ManifestPage {
  route: string;
  label: string;
  sections: ManifestSection[];
}

export interface AppManifest {
  manifest_version: number;
  project_id: string;
  output_type: string;
  capabilities: string[];
  pages: ManifestPage[];
}

/** A field address, `"<route>::<sectionId>::<fieldKey>"`. */
export type FieldPath = string;

export interface ContentDoc {
  content_version: number;
  values: Record<FieldPath, string>;
}

/** `content/site.json` — the manifest tree plus a `value` per field. */
export interface SiteContentField extends ManifestField {
  value: string;
}
export interface SiteContentSection extends ManifestSection {
  fields: SiteContentField[];
}
export interface SiteContentPage extends ManifestPage {
  sections: SiteContentSection[];
}
export interface SiteContentFile {
  content_version: number;
  pages: SiteContentPage[];
}

export type SiteContentValidation =
  | { ok: true; value: SiteContentFile }
  | { ok: false; errors: string[] };

export function fieldPath(route: string, sectionId: string, fieldKey: string): FieldPath {
  return [route, sectionId, fieldKey].join(FIELD_PATH_SEPARATOR);
}

export function parseFieldPath(
  path: FieldPath,
): { route: string; sectionId: string; fieldKey: string } | null {
  const parts = path.split(FIELD_PATH_SEPARATOR);
  if (parts.length !== 3) return null;
  const [route, sectionId, fieldKey] = parts;
  if (!route || !sectionId || !fieldKey) return null;
  return { route, sectionId, fieldKey };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(source: Record<string, unknown>, key: string): string | undefined {
  const raw = source[key];
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function optionalPositiveInt(source: Record<string, unknown>, key: string): number | undefined {
  const raw = source[key];
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

/**
 * Validate + normalise a parsed `content/site.json`.
 *
 * Deliberately TOLERANT about anything cosmetic (a missing label falls back to the
 * key, an unknown type is preserved, extra keys are dropped) and STRICT about
 * anything structural (no pages, a duplicate field path, a non-string value),
 * because a structurally broken file must produce "no admin panel" rather than a
 * broken one.
 */
export function validateSiteContent(input: unknown): SiteContentValidation {
  const errors: string[] = [];
  const push = (message: string): void => {
    if (errors.length < MAX_ERRORS) errors.push(message);
  };

  if (!isRecord(input)) return { ok: false, errors: ['content must be a JSON object'] };

  const rawVersion = input.content_version;
  const contentVersion =
    typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion > 0
      ? rawVersion
      : 1;

  const rawPages = input.pages;
  if (!Array.isArray(rawPages) || rawPages.length === 0) {
    return { ok: false, errors: ['content.pages must be a non-empty array'] };
  }
  if (rawPages.length > MAX_PAGES) push(`content.pages exceeds ${MAX_PAGES} pages`);

  const seenPaths = new Set<FieldPath>();
  const seenRoutes = new Set<string>();
  const pages: SiteContentPage[] = [];
  let totalFields = 0;

  for (const [pageIndex, rawPage] of rawPages.slice(0, MAX_PAGES).entries()) {
    const where = `pages[${pageIndex}]`;
    if (!isRecord(rawPage)) {
      push(`${where} must be an object`);
      continue;
    }
    const route = typeof rawPage.route === 'string' ? rawPage.route.trim() : '';
    if (!route.startsWith('/')) {
      push(`${where}.route must be a route starting with "/"`);
      continue;
    }
    if (route.length > MAX_ID_LENGTH) {
      push(`${where}.route is longer than ${MAX_ID_LENGTH} characters`);
      continue;
    }
    if (seenRoutes.has(route)) {
      push(`${where}.route "${route}" is declared twice`);
      continue;
    }
    seenRoutes.add(route);

    const rawSections = rawPage.sections;
    if (!Array.isArray(rawSections) || rawSections.length === 0) {
      push(`${where}.sections must be a non-empty array`);
      continue;
    }

    const sections: SiteContentSection[] = [];
    for (const [sectionIndex, rawSection] of rawSections.slice(0, MAX_SECTIONS_PER_PAGE).entries()) {
      const sWhere = `${where}.sections[${sectionIndex}]`;
      if (!isRecord(rawSection)) {
        push(`${sWhere} must be an object`);
        continue;
      }
      const id = typeof rawSection.id === 'string' ? rawSection.id.trim() : '';
      if (!ID_PATTERN.test(id) || id.length > MAX_ID_LENGTH) {
        push(`${sWhere}.id must be a short machine name (got "${id}")`);
        continue;
      }
      const rawFields = rawSection.fields;
      if (!Array.isArray(rawFields) || rawFields.length === 0) {
        push(`${sWhere}.fields must be a non-empty array`);
        continue;
      }

      const fields: SiteContentField[] = [];
      for (const [fieldIndex, rawField] of rawFields.slice(0, MAX_FIELDS_PER_SECTION).entries()) {
        const fWhere = `${sWhere}.fields[${fieldIndex}]`;
        if (!isRecord(rawField)) {
          push(`${fWhere} must be an object`);
          continue;
        }
        const key = typeof rawField.key === 'string' ? rawField.key.trim() : '';
        if (!ID_PATTERN.test(key) || key.length > MAX_ID_LENGTH) {
          push(`${fWhere}.key must be a short machine name (got "${key}")`);
          continue;
        }
        const type = typeof rawField.type === 'string' ? rawField.type.trim() : '';
        if (type.length === 0) {
          push(`${fWhere}.type must be a non-empty string`);
          continue;
        }
        const rawValue = rawField.value;
        let value: string;
        if (rawValue === undefined || rawValue === null) {
          value = '';
        } else if (typeof rawValue === 'string') {
          value = rawValue;
        } else {
          push(`${fWhere}.value must be a string`);
          continue;
        }
        if (value.length > MAX_VALUE_LENGTH) {
          push(`${fWhere}.value exceeds ${MAX_VALUE_LENGTH} characters`);
          continue;
        }

        const path = fieldPath(route, id, key);
        if (seenPaths.has(path)) {
          push(`duplicate field "${path}"`);
          continue;
        }
        seenPaths.add(path);
        totalFields += 1;
        if (totalFields > MAX_TOTAL_FIELDS) {
          push(`content declares more than ${MAX_TOTAL_FIELDS} fields`);
          break;
        }

        const help = optionalString(rawField, 'help');
        const maxLength = optionalPositiveInt(rawField, 'maxLength');
        const minTier = optionalString(rawField, 'minTier');
        const capability = optionalString(rawField, 'capability');
        fields.push({
          key,
          type,
          label: optionalString(rawField, 'label') ?? key,
          ...(help !== undefined ? { help } : {}),
          ...(maxLength !== undefined ? { maxLength } : {}),
          ...(minTier !== undefined ? { minTier } : {}),
          ...(capability !== undefined ? { capability } : {}),
          value,
        });
      }

      if (fields.length === 0) continue;
      const sectionHelp = optionalString(rawSection, 'help');
      sections.push({
        id,
        label: optionalString(rawSection, 'label') ?? id,
        ...(sectionHelp !== undefined ? { help: sectionHelp } : {}),
        fields,
      });
    }

    if (sections.length === 0) continue;
    pages.push({
      route,
      label: optionalString(rawPage, 'label') ?? route,
      sections,
    });
  }

  if (pages.length === 0) {
    push('content declares no usable pages');
    return { ok: false, errors };
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { content_version: contentVersion, pages } };
}

/** Parse JSON text then validate it. Malformed JSON is an ordinary failure. */
export function parseSiteContent(text: string): SiteContentValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, errors: [`content is not valid JSON: ${(err as Error).message}`] };
  }
  return validateSiteContent(parsed);
}

/** `content/site.json` → the flat `ContentDoc` the panel reads and writes. */
export function flattenSiteContent(file: SiteContentFile): ContentDoc {
  const values: Record<FieldPath, string> = {};
  for (const page of file.pages) {
    for (const section of page.sections) {
      for (const field of section.fields) {
        values[fieldPath(page.route, section.id, field.key)] = field.value;
      }
    }
  }
  return { content_version: file.content_version, values };
}

/** `content/site.json` → `app.manifest.json` v1 (the same tree, values stripped). */
export function deriveManifest(
  file: SiteContentFile,
  projectId: string,
  options: { outputType?: string; capabilities?: string[] } = {},
): AppManifest {
  return {
    manifest_version: MANIFEST_VERSION,
    project_id: projectId,
    output_type: options.outputType ?? DEFAULT_OUTPUT_TYPE,
    capabilities: [...(options.capabilities ?? DEFAULT_CAPABILITIES)],
    pages: file.pages.map((page) => ({
      route: page.route,
      label: page.label,
      sections: page.sections.map((section) => ({
        id: section.id,
        label: section.label,
        ...(section.help ? { help: section.help } : {}),
        fields: section.fields.map(({ value: _value, ...field }) => ({ ...field })),
      })),
    })),
  };
}

/** Every field path the manifest declares, in render order. */
export function manifestFieldPaths(manifest: AppManifest): FieldPath[] {
  const paths: FieldPath[] = [];
  for (const page of manifest.pages) {
    for (const section of page.sections) {
      for (const field of section.fields) {
        paths.push(fieldPath(page.route, section.id, field.key));
      }
    }
  }
  return paths;
}

/** path → field, for validating writes against what the app actually declares. */
export function manifestFieldIndex(manifest: AppManifest): Map<FieldPath, ManifestField> {
  const index = new Map<FieldPath, ManifestField>();
  for (const page of manifest.pages) {
    for (const section of page.sections) {
      for (const field of section.fields) {
        index.set(fieldPath(page.route, section.id, field.key), field);
      }
    }
  }
  return index;
}

/**
 * Shape-check a stored manifest read back out of the app's database. Tolerant by
 * design (unknown keys survive a round trip untouched); it only proves the tree is
 * walkable.
 */
export function isAppManifest(value: unknown): value is AppManifest {
  if (!isRecord(value)) return false;
  if (typeof value.manifest_version !== 'number') return false;
  if (!Array.isArray(value.pages) || value.pages.length === 0) return false;
  return value.pages.every(
    (page) =>
      isRecord(page) &&
      typeof page.route === 'string' &&
      Array.isArray(page.sections) &&
      page.sections.every(
        (section) => isRecord(section) && typeof section.id === 'string' && Array.isArray(section.fields),
      ),
  );
}

/** Shape-check a stored content doc. */
export function isContentDoc(value: unknown): value is ContentDoc {
  if (!isRecord(value)) return false;
  return isRecord(value.values);
}

export interface DocReconciliation {
  doc: ContentDoc;
  /** Paths the new generation added; seeded with their generated defaults. */
  added: FieldPath[];
  /** Paths the new generation dropped; RETAINED in the doc, hidden by the panel. */
  orphaned: FieldPath[];
}

/**
 * Merge a freshly generated doc into the one the user has been editing.
 *
 * The single most damaging bug this feature could have is a refine run that
 * clobbers published copy (plan §3 / R3), so the rule is absolute: an existing
 * path KEEPS its existing value. New paths appear with the generated default;
 * paths the new generation no longer declares stay in the doc (the panel never
 * renders them and never counts them as a change) so a later regeneration that
 * brings a section back finds the user's words still there.
 */
export function reconcileDoc(existing: ContentDoc, incoming: ContentDoc): DocReconciliation {
  const values: Record<FieldPath, string> = { ...existing.values };
  const added: FieldPath[] = [];
  for (const [path, value] of Object.entries(incoming.values)) {
    if (path in values) continue;
    values[path] = value;
    added.push(path);
  }
  const incomingPaths = new Set(Object.keys(incoming.values));
  const orphaned = Object.keys(existing.values).filter((path) => !incomingPaths.has(path));
  return {
    doc: { content_version: incoming.content_version, values },
    added,
    orphaned,
  };
}
