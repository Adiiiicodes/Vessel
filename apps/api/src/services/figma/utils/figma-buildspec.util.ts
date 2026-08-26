// FigmaBuildSpec — the engine-agnostic, generation-ready view of a Figma design.
//
// This is the piece that makes a Figma → website rebuild EXACT and FUNCTIONAL
// instead of "just a lookalike". The distiller (figma-transform.util) already
// produces a rich FigmaContext (tokens + a deterministic ordered page model +
// assets + full copy); the problem the previous attempt had was that NONE of it
// reached the codegen model — the prompt only pointed at a JSON file and said
// "match it". Here we:
//
//   buildFigmaBuildSpec(context)      → a flat, self-contained FigmaBuildSpec:
//        design system (colors w/ roles, type scale, spacing, radii, shadows,
//        fonts, button/card shape, theme), the ordered section blueprint with
//        VERBATIM copy, the component inventory, staged asset references, and a
//        multi-page plan inferred from the nav links.
//
//   renderFigmaBuildSpecPrompt(spec)  → the bounded, ENFORCING markdown block
//        that gets inlined into the generation prompt (and staged as DESIGN.md):
//        exact tokens, exact copy, "reuse the same system on every page", and
//        the design-philosophy-inheritance rules for the inner pages.
//
// Pure + defensive: never throws; a malformed/empty context degrades to an
// empty-but-valid spec. Deterministic (same context → same spec/prompt).

import type {
  FigmaAssetRef,
  FigmaColorToken,
  FigmaComponentSpec,
  FigmaContext,
  FigmaContentItem,
  FigmaContentSection,
  FigmaContentText,
  FigmaFontRef,
  FigmaPageContent,
  FigmaShadowToken,
  FigmaTypographyToken,
} from '../types/figma.types.js';

// ─── Spec shape ──────────────────────────────────────────────────────────────

/** How a color token is used, derived from its distiller name. */
export type FigmaColorRole = 'surface' | 'text' | 'brand' | 'accent';
/** Coarse typographic tier for a type token. */
export type FigmaTypeRole = 'heading' | 'body' | 'caption';

export interface FigmaBuildColor extends FigmaColorToken {
  role: FigmaColorRole;
}
export interface FigmaBuildTypography extends FigmaTypographyToken {
  role: FigmaTypeRole;
}

/** The shared design system every page of the rebuild must reuse. */
export interface FigmaDesignSystem {
  colors: FigmaBuildColor[];
  typography: FigmaBuildTypography[];
  fonts: FigmaFontRef[];
  /** Distinct spacing values (px) seen in auto-layout gaps/padding. */
  spacing: number[];
  /** Distinct corner radii (px). */
  radii: number[];
  shadows: FigmaShadowToken[];
  /** Button pill-ness 0..1 (1 = fully rounded/pill). Undefined = not detected. */
  buttonRadius?: number;
  /** Card corner-radius ratio (radius / width). Undefined = not detected. */
  cardRadius?: number;
  /** Ready-to-paste tailwind.config color hint. */
  tailwindColorsHint: string;
}

export interface FigmaBuildText {
  role: FigmaContentText['role'];
  text: string;
  /** Present only for multi-colour (two-tone heading) runs. */
  segments?: FigmaContentText['segments'];
}

export interface FigmaBuildItem {
  texts: FigmaBuildText[];
  imageUrl?: string;
  imageSide?: 'left' | 'right' | 'top';
  background?: string;
}

export interface FigmaBuildSection {
  id: string;
  kind: FigmaContentSection['kind'];
  layout: FigmaContentSection['layout'];
  /** Section-level copy in reading order, grouped by role. */
  texts: FigmaBuildText[];
  /** Repeated item groups (cards / steps / faq rows / footer columns). */
  items: FigmaBuildItem[];
  /** Section image + how it relates to the copy + which side it sits on. */
  image?: { url: string; mode: 'background' | 'inline'; side?: 'left' | 'right' | 'top' };
  /** The section's own background hex (dark band / coloured panel). */
  background?: string;
  /** Items are full-width stacked rows, not a card grid. */
  itemsAreRows?: boolean;
}

/** A page the multi-page site should ship. */
export interface FigmaBuildPage {
  /** Next.js route, e.g. "/" or "/pricing". */
  route: string;
  /** Human page name (nav label or frame name). */
  name: string;
  /** 'home' = the provided Figma frame (match exactly); 'inherited' = a new
   *  page built in the same visual language, inferred from a nav/footer link. */
  kind: 'home' | 'inherited';
  /** The nav/footer link label this page was inferred from. */
  navLabel?: string;
}

export interface FigmaBuildRef {
  localPath: string;
  url: string;
  width: number;
  height: number;
}

/** Engine-agnostic, generation-ready design spec built from a FigmaContext. */
export interface FigmaBuildSpec {
  source: { fileKey: string; nodeId: string; frameName: string; fetchedAt: string };
  /** Overall theme, from the frame background luminance (token usage misleads:
   *  white text dominates a dark design, so colors alone must not decide it). */
  theme: 'dark' | 'light';
  /** Page background hex, when the frame has a solid backdrop. */
  background?: string;
  designSystem: FigmaDesignSystem;
  /** Ordered section blueprint of the home frame with EXACT copy. */
  layout: FigmaBuildSection[];
  /** Detected reusable components (repeated sibling structures). */
  components: FigmaComponentSpec[];
  /** Re-hosted / staged assets (icons + images). Reference by localPath. */
  assets: FigmaAssetRef[];
  /** Brand logo vector, when detected. */
  logo?: { url: string };
  /** Full-frame reference render staged for a vision model / manual check. */
  referenceImage?: FigmaBuildRef;
  /** The multi-page plan: home + inner pages inferred from the nav. */
  pages: FigmaBuildPage[];
  /** Non-fatal caveats to surface to the model. */
  warnings: string[];
}

// ─── Derivation helpers ──────────────────────────────────────────────────────

function colorRole(name: string): FigmaColorRole {
  if (/^surface/i.test(name)) return 'surface';
  if (/^text/i.test(name)) return 'text';
  if (/^brand/i.test(name)) return 'brand';
  return 'accent';
}

function typographyRole(name: string): FigmaTypeRole {
  if (/^heading/i.test(name)) return 'heading';
  if (/^caption/i.test(name)) return 'caption';
  return 'body';
}

/** Relative luminance 0..1 of a "#RRGGBB" hex, or null when unparseable. */
function hexLuminance(hex: string): number | null {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex ?? '').trim());
  if (!m || !m[1]) return null;
  const int = parseInt(m[1], 16);
  const r = (int >> 16) & 255;
  const g = (int >> 8) & 255;
  const b = int & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/** Prefer the frame background; fall back to the surface token; default light. */
function detectTheme(background: string | undefined, colors: FigmaBuildColor[]): 'dark' | 'light' {
  if (background) {
    const l = hexLuminance(background);
    if (l !== null) return l < 0.5 ? 'dark' : 'light';
  }
  const surface = colors.find((c) => c.role === 'surface');
  if (surface) {
    const l = hexLuminance(surface.value);
    if (l !== null) return l < 0.5 ? 'dark' : 'light';
  }
  return 'light';
}

function cloneText(t: FigmaContentText): FigmaBuildText {
  const out: FigmaBuildText = { role: t.role, text: t.text };
  if (t.segments && t.segments.length > 0) out.segments = t.segments.map((s) => ({ ...s }));
  return out;
}

function cloneItem(it: FigmaContentItem): FigmaBuildItem {
  const out: FigmaBuildItem = { texts: (it.texts ?? []).map(cloneText) };
  if (it.imageUrl) out.imageUrl = it.imageUrl;
  if (it.imageSide) out.imageSide = it.imageSide;
  if (it.background) out.background = it.background;
  return out;
}

function toBuildSection(s: FigmaContentSection): FigmaBuildSection {
  const out: FigmaBuildSection = {
    id: s.id,
    kind: s.kind,
    layout: s.layout,
    texts: (s.texts ?? []).map(cloneText),
    items: (s.items ?? []).map(cloneItem),
  };
  if (s.imageUrl) {
    out.image = { url: s.imageUrl, mode: s.imageMode ?? 'inline', ...(s.imageSide ? { side: s.imageSide } : {}) };
  }
  if (s.background) out.background = s.background;
  if (s.itemsAreRows) out.itemsAreRows = true;
  return out;
}

// ── Multi-page inference ──
// A real multi-page site's inner pages are exactly what the nav links to. We
// turn each plain nav LINK into a route (buttons are CTAs, labels are column
// headers — neither is a page), filtering out auth/CTA verbs, external links,
// and the brand wordmark, then fall back to footer links when the nav is thin.

const MAX_PAGES = 7; // home + up to 6 inner pages
const PAGE_LABEL_MAX = 24;
const PAGE_CTA_RE =
  /\b(get\s*started|getting\s*started|sign\s*up|sign\s*in|log\s*in|log\s*out|login|logout|register|subscribe|download|buy|book|demo|try|start\s*(free|now|building|trial)|request|join|get\s*a|talk\s*to|contact\s*sales)\b/i;

function slugify(label: string): string {
  return label
    .toLowerCase()
    .trim()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function collectFooterLinks(footer: FigmaContentSection | undefined): FigmaContentText[] {
  if (!footer) return [];
  const out: FigmaContentText[] = [...(footer.texts ?? [])];
  for (const it of footer.items ?? []) out.push(...(it.texts ?? []));
  return out;
}

/** Home page + inner pages inferred from nav (then footer) links. */
export function derivePages(content: FigmaPageContent): FigmaBuildPage[] {
  const homeName = (content.frameName ?? '').trim() || 'Home';
  const pages: FigmaBuildPage[] = [{ route: '/', name: homeName, kind: 'home' }];
  const brandSlug = slugify(homeName);
  const seen = new Set<string>(['/']);

  const consider = (t: FigmaContentText): void => {
    if (pages.length >= MAX_PAGES) return;
    if (t.role !== 'link') return; // buttons = CTAs, labels = column headers
    const label = (t.text ?? '').trim();
    if (!label || label.length > PAGE_LABEL_MAX) return;
    if (label.includes('\n')) return;
    if (PAGE_CTA_RE.test(label)) return;
    if (/[.@]|https?:/i.test(label)) return; // external / email / file
    const slug = slugify(label);
    if (!slug || slug === brandSlug) return;
    const route = `/${slug}`;
    if (seen.has(route)) return;
    seen.add(route);
    pages.push({ route, name: label, kind: 'inherited', navLabel: label });
  };

  const nav = content.sections.find((s) => s.kind === 'nav');
  for (const t of nav?.texts ?? []) consider(t);
  // Nav yielded little (or there was no nav) → mine the footer link columns.
  if (pages.length < 3) {
    const footer = content.sections.find((s) => s.kind === 'footer');
    for (const t of collectFooterLinks(footer)) consider(t);
  }
  return pages;
}

// ─── Public: build the spec ──────────────────────────────────────────────────

/**
 * Transform a distilled FigmaContext into the flat, generation-ready
 * FigmaBuildSpec. Pure — the same context always yields the same spec.
 */
export function buildFigmaBuildSpec(context: FigmaContext): FigmaBuildSpec {
  const content: FigmaPageContent =
    context.content ?? { frameName: context.source?.frameName ?? '', sections: [] };
  const tokens = context.tokens ?? {
    colors: [],
    typography: [],
    spacing: [],
    radii: [],
    shadows: [],
    tailwindConfigHint: '',
  };

  const colors: FigmaBuildColor[] = (tokens.colors ?? []).map((c) => ({
    ...c,
    role: colorRole(c.name),
  }));
  const typography: FigmaBuildTypography[] = (tokens.typography ?? []).map((t) => ({
    ...t,
    role: typographyRole(t.name),
  }));

  const theme = detectTheme(content.background, colors);

  const designSystem: FigmaDesignSystem = {
    colors,
    typography,
    fonts: (context.fonts ?? []).map((f) => ({ ...f, weights: [...f.weights] })),
    spacing: [...(tokens.spacing ?? [])],
    radii: [...(tokens.radii ?? [])],
    shadows: (tokens.shadows ?? []).map((s) => ({ ...s })),
    tailwindColorsHint: tokens.tailwindConfigHint ?? '',
    ...(content.buttonRadius !== undefined ? { buttonRadius: content.buttonRadius } : {}),
    ...(content.cardRadius !== undefined ? { cardRadius: content.cardRadius } : {}),
  };

  const spec: FigmaBuildSpec = {
    source: {
      fileKey: context.source?.fileKey ?? '',
      nodeId: context.source?.nodeId ?? '',
      frameName: context.source?.frameName ?? '',
      fetchedAt: context.source?.fetchedAt ?? '',
    },
    theme,
    designSystem,
    layout: (content.sections ?? []).map(toBuildSection),
    components: (context.components ?? []).map((c) => ({ ...c })),
    assets: (context.assets ?? []).map((a) => ({ ...a })),
    pages: derivePages(content),
    warnings: [...(context.warnings ?? [])],
  };
  if (content.background) spec.background = content.background;
  if (content.logoUrl) spec.logo = { url: content.logoUrl };
  const ref = context.referenceImage;
  if (ref) {
    spec.referenceImage = {
      localPath: ref.localPath,
      url: ref.url,
      width: ref.width,
      height: ref.height,
    };
  }
  return spec;
}

// ─── Public: render the injectable prompt block ──────────────────────────────

export interface RenderPromptOptions {
  /** The design files (context/assets/reference) are present in the container
   *  at their localPaths under `stageRoot`. Default true. */
  staged?: boolean;
  /** In-container root the localPaths are relative to. Default "/app". */
  stageRoot?: string;
  /** The home page is separately injected as a pixel-faithful render, so tell
   *  the model to keep app/page.tsx and focus on the inner pages + shared shell. */
  homePreRendered?: boolean;
}

// Prompt-size budgets (the block is inlined into the generation prompt).
const PROMPT_MAX_SECTIONS = 24;
const PROMPT_MAX_TEXT_LEN = 220;
const PROMPT_MAX_ITEMS = 12;
const PROMPT_MAX_ITEM_TEXTS = 8;
const PROMPT_MAX_ASSETS = 12;
const PROMPT_MAX_COLORS = 12;
const PROMPT_MAX_TYPE = 10;
const PROMPT_MAX_SPACING = 12;
const PROMPT_MAX_RADII = 8;
const PROMPT_MAX_SHADOWS = 4;

function truncate(s: string, max = PROMPT_MAX_TEXT_LEN): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function fmtText(t: FigmaBuildText): string {
  const base = `[${t.role}] "${truncate(t.text)}"`;
  const accents = (t.segments ?? []).filter((s) => s.color);
  if (accents.length > 0) {
    const runs = accents.map((s) => `"${truncate(s.text, 40)}"=${s.color}`).join(', ');
    return `${base} (colour these runs: ${runs})`;
  }
  return base;
}

function inContainer(root: string, localPath: string): string {
  const base = root.replace(/\/$/, '');
  const rel = localPath.replace(/^\//, '');
  return `${base}/${rel}`;
}

function describeButtonShape(ratio: number | undefined): string | null {
  if (ratio === undefined) return null;
  if (ratio >= 0.85) return 'buttons are pills (rounded-full)';
  if (ratio >= 0.25) return `buttons have rounded corners (radius ≈ ${Math.round(ratio * 100)}% of half-height)`;
  return 'buttons have square/subtle corners';
}

function describeCardShape(ratio: number | undefined): string | null {
  if (ratio === undefined) return null;
  if (ratio >= 0.12) return 'cards are strongly rounded';
  if (ratio >= 0.03) return 'cards have modestly rounded corners';
  return 'cards have square/subtle corners';
}

/**
 * Render the bounded, enforcing prompt block. This is the exact text to inline
 * into the generation prompt (and to stage as /app/.figma/DESIGN.md). It inlines
 * the design system + verbatim copy + the multi-page inheritance rules, rather
 * than merely pointing at a JSON file.
 */
export function renderFigmaBuildSpecPrompt(
  spec: FigmaBuildSpec,
  opts: RenderPromptOptions = {},
): string {
  const staged = opts.staged !== false;
  const root = opts.stageRoot ?? '/app';
  const L: string[] = [];

  L.push('=== FIGMA DESIGN — REBUILD THIS EXACTLY (source of truth) ===');
  L.push(
    `You are building a real, working, multi-page website from a Figma design` +
      `${spec.source.frameName ? ` named "${spec.source.frameName}"` : ''}. Match it faithfully: ` +
      `the SAME section order, the SAME layout, the SAME spacing rhythm, the EXACT colors, the ` +
      `EXACT typography, and — most important — the EXACT copy below (do NOT paraphrase, translate, ` +
      `shorten, or invent words). Build real, responsive, semantic React/Next.js (flexbox/grid, not ` +
      `absolute-positioned divs); every nav link and button must actually work (navigate or scroll), ` +
      `never be inert.`,
  );

  if (opts.homePreRendered) {
    L.push(
      'NOTE: the home page (app/page.tsx) is already replaced with a pixel-faithful render of this ' +
        'frame — do NOT overwrite it. Your job is the shared shell (nav/footer/tokens) and the inner ' +
        'pages listed below, all matching this design system.',
    );
  }

  // Theme.
  L.push('');
  L.push(
    `THEME: ${spec.theme}${spec.background ? ` (page background ${spec.background})` : ''}. ` +
      `Keep this ${spec.theme} base across every page; do not flip it.`,
  );

  // Design system.
  L.push('');
  L.push('DESIGN SYSTEM — put these in tailwind.config and REUSE them on every page (never hardcode ad-hoc values):');
  if (spec.designSystem.colors.length > 0) {
    L.push('Colors:');
    for (const c of spec.designSystem.colors.slice(0, PROMPT_MAX_COLORS)) {
      L.push(`  - ${c.name}: ${c.value} (${c.role}, used ${c.usage}×)`);
    }
    if (spec.designSystem.tailwindColorsHint) {
      L.push(`  tailwind hint: ${spec.designSystem.tailwindColorsHint}`);
    }
  }
  if (spec.designSystem.typography.length > 0) {
    L.push('Typography (load the font families — Google Fonts via next/font or a <link>):');
    for (const t of spec.designSystem.typography.slice(0, PROMPT_MAX_TYPE)) {
      L.push(
        `  - ${t.name}: ${t.fontFamily} ${t.fontSize}px / weight ${t.fontWeight}` +
          `${t.lineHeight ? `, line-height ${t.lineHeight}px` : ''} (${t.role})`,
      );
    }
  }
  if (spec.designSystem.fonts.length > 0) {
    L.push(
      `Fonts: ${spec.designSystem.fonts
        .map((f) => `${f.family} (${f.source}${f.weights.length ? `, weights ${f.weights.join('/')}` : ''})`)
        .join('; ')}`,
    );
    const custom = spec.designSystem.fonts.filter((f) => f.source === 'custom');
    if (custom.length > 0) {
      L.push(
        `  (${custom.map((f) => f.family).join(', ')} are not Google Fonts — use the closest ` +
          'available family or a system fallback of the same style.)',
      );
    }
  }
  if (spec.designSystem.spacing.length > 0) {
    L.push(`Spacing scale (px): ${spec.designSystem.spacing.slice(0, PROMPT_MAX_SPACING).join(', ')}`);
  }
  if (spec.designSystem.radii.length > 0) {
    L.push(`Corner radii (px): ${spec.designSystem.radii.slice(0, PROMPT_MAX_RADII).join(', ')}`);
  }
  const btn = describeButtonShape(spec.designSystem.buttonRadius);
  const card = describeCardShape(spec.designSystem.cardRadius);
  if (btn || card) L.push(`Shape: ${[btn, card].filter(Boolean).join('; ')}.`);
  if (spec.designSystem.shadows.length > 0) {
    L.push(
      `Shadows: ${spec.designSystem.shadows
        .slice(0, PROMPT_MAX_SHADOWS)
        .map((s) => `${s.name} = ${s.value}`)
        .join(' | ')}`,
    );
  }

  // Assets + reference.
  const assetLines: string[] = [];
  if (spec.logo) assetLines.push(`  - brand logo: ${spec.logo.url}`);
  for (const a of spec.assets.slice(0, PROMPT_MAX_ASSETS)) {
    assetLines.push(`  - ${a.role} "${a.name}" (${a.type}): ${a.localPath}`);
  }
  if (assetLines.length > 0) {
    L.push('');
    L.push(
      "ASSETS — these files are ALREADY in the project's /public directory. Reference each " +
        'by its EXACT root-relative URL below in <img src="…"> or next/image (e.g. ' +
        'src="/figma-assets/hero-1a2b.png"). Every design image must be used where the design ' +
        'places it. Do NOT invent image URLs, use placeholders or stock photos, and do NOT copy ' +
        'the files anywhere else — reference these paths verbatim:',
    );
    L.push(...assetLines);
  }
  if (spec.referenceImage) {
    const rp = staged ? inContainer(root, spec.referenceImage.localPath) : spec.referenceImage.localPath;
    L.push(`Reference render of the full design: ${rp} (${spec.referenceImage.width}×${spec.referenceImage.height}).`);
  }
  if (staged) {
    L.push(`Full machine-readable context (deeper detail): ${inContainer(root, '.figma/figma-context.json')}.`);
  }

  // Section blueprint.
  if (spec.layout.length > 0) {
    L.push('');
    L.push(
      'HOME PAGE — sections in order, using this EXACT copy verbatim. Reproduce each ' +
        "section's background colour (bg) and image side exactly; a section marked " +
        '"full-width rows" is a vertical stack of full-bleed rows (image beside text, ' +
        'often on alternating sides), NOT a card grid:',
    );
    spec.layout.slice(0, PROMPT_MAX_SECTIONS).forEach((s, i) => {
      const bits: string[] = [s.layout];
      if (s.itemsAreRows) bits.push('full-width rows (NOT a card grid)');
      if (s.background) bits.push(`bg ${s.background}`);
      const imgDesc = s.image
        ? ` — ${s.image.mode} image${s.image.side ? ` on the ${s.image.side}` : ''}: ${s.image.url}`
        : '';
      L.push(`${i + 1}. ${s.kind.toUpperCase()} (${bits.join(', ')})${imgDesc}:`);
      for (const t of s.texts) L.push(`    - ${fmtText(t)}`);
      s.items.slice(0, PROMPT_MAX_ITEMS).forEach((it, j) => {
        const parts = it.texts.slice(0, PROMPT_MAX_ITEM_TEXTS).map(fmtText).join(', ');
        const meta: string[] = [];
        if (it.imageUrl) meta.push(`image on the ${it.imageSide ?? 'top'}: ${it.imageUrl}`);
        if (it.background) meta.push(`panel bg ${it.background}`);
        L.push(`    • item ${j + 1}: ${parts}${meta.length ? ` (${meta.join('; ')})` : ''}`);
      });
    });
  }

  // Multi-page plan + inheritance.
  L.push('');
  L.push('MULTI-PAGE — ship these routes, ALL sharing the same design system, nav, and footer:');
  for (const p of spec.pages) {
    L.push(
      `  - ${p.route}  ${p.name}` +
        (p.kind === 'home'
          ? ' (HOME — match the design above exactly)'
          : ' (inherit the design language — a new page in the same visual system)'),
    );
  }
  L.push(
    'Put the shared nav + footer in app/layout.tsx (or a shared component under components/) so every ' +
      'page reuses them structurally, and put the tokens in tailwind.config so colors/type/spacing are ' +
      'identical everywhere. For each inherited page, write real, specific copy in the SAME plain, ' +
      'concrete tone as the source design — do NOT use marketing hype, buzzword adjectives, or ' +
      'gratuitous exclamation marks (that reads as AI-generated). Reuse the same section components ' +
      '(hero/cards/cta/footer) so the inner pages feel like the same product.',
  );

  // Warnings.
  if (spec.warnings.length > 0) {
    L.push('');
    L.push(`NOTES: ${spec.warnings.join(' ')}`);
  }

  return L.join('\n');
}
