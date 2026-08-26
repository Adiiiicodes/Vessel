// Figma IR distiller — raw GET /files/:key/nodes response → FigmaContext.
//
// This is THE stable swap boundary (see figma-mcp.util.ts): everything
// downstream depends only on `figmaFileToDesignContext(...) → FigmaContext`.
//
// What it does:
//   prune     drop absolute x/y coords, blend modes, export settings, vector
//             geometry, invisible nodes — none of that survives into the IR
//   collapse  single-child wrapper frames with no styling of their own
//   tokens    dedupe SOLID fills → named colors w/ usage counts; TEXT styles
//             → typography; itemSpacing+padding → spacing scale; cornerRadius
//             → radii; DROP_SHADOW effects → shadow tokens
//   roles     button / nav / heading / text / icon / image / card / section
//             heuristics + repeated-sibling component detection (structural
//             hash) with repeat markers
//   layout    auto-layout → {mode, gap, padding[t,r,b,l], align, justify} +
//             layoutIntent (vstack|hstack|grid|freeform)
//   hints     near-breakpoint fixed widths → max-w suggestion; N equal-width
//             siblings → grid hint; no auto-layout anywhere → warning
//   budget    skeleton stops at depth 4 OR ~200 nodes; deeper subtrees become
//             childrenRef:"fetch-on-demand" (hydrated via /internal/figma/node)
//
// NO absolute x/y coordinates appear anywhere in the output.

import type {
  FigmaAssetRef,
  FigmaColorToken,
  FigmaComponentSpec,
  FigmaContext,
  FigmaFileNodesResponse,
  FigmaFontRef,
  FigmaIrLayout,
  FigmaIrNode,
  FigmaLayoutIntent,
  FigmaNodeInclude,
  FigmaReferenceImage,
  FigmaResponsivenessHint,
  FigmaShadowToken,
  FigmaTokens,
  FigmaTypographyToken,
  RawFigmaNode,
  RawFigmaPaint,
} from '../types/figma.types.js';
import { buildFigmaContent } from './figma-content.util.js';

// Skeleton budget — keep figma-context.json well under ~100 KB.
const SKELETON_MAX_DEPTH = 4;
const SKELETON_MAX_NODES = 200;
// distillSubtree (on-demand hydration) gets a roomier budget per call.
const SUBTREE_MAX_DEPTH = 8;
const SUBTREE_MAX_NODES = 400;

const ICON_MAX_DIM = 48;
const HEADING_MIN_FONT_SIZE = 24;
const HEADING_MIN_WEIGHT = 600;
const NAV_MAX_HEIGHT = 140;

const GOOGLE_FONTS = new Set([
  'inter', 'roboto', 'open sans', 'lato', 'montserrat', 'poppins', 'raleway',
  'nunito', 'oswald', 'source sans pro', 'merriweather', 'playfair display',
  'rubik', 'work sans', 'dm sans', 'manrope', 'space grotesk', 'outfit',
  'plus jakarta sans', 'figtree', 'sora', 'karla', 'mulish', 'urbanist',
]);

// ─── Public input shapes ─────────────────────────────────────────────────────

/** Re-hosted artefacts the service hands the distiller. */
export interface RenderedRefs {
  /** Rendered frame PNG (already re-hosted). */
  reference?: FigmaReferenceImage | undefined;
  /** Re-hosted exportable assets keyed back to node ids / imageRefs. */
  assets?: FigmaAssetRef[] | undefined;
}

/** Asset candidates the service should export + re-host before distilling. */
export interface AssetCandidates {
  /** Vector-ish nodes to render as SVG icons. */
  icons: Array<{ nodeId: string; name: string }>;
  /** IMAGE fills to download via the imageFills map. */
  images: Array<{ imageRef: string; nodeId: string; name: string }>;
}

// ─── Color helpers ───────────────────────────────────────────────────────────

function channel(v: number): number {
  return Math.round(Math.max(0, Math.min(1, v)) * 255);
}

function rgbToHex(c: { r: number; g: number; b: number }): string {
  const hex = (n: number): string => channel(n).toString(16).padStart(2, '0').toUpperCase();
  return `#${hex(c.r)}${hex(c.g)}${hex(c.b)}`;
}

function luminance(c: { r: number; g: number; b: number }): number {
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}

function saturation(c: { r: number; g: number; b: number }): number {
  const max = Math.max(c.r, c.g, c.b);
  const min = Math.min(c.r, c.g, c.b);
  return max === 0 ? 0 : (max - min) / max;
}

function visibleSolidFill(node: RawFigmaNode): RawFigmaPaint | undefined {
  return (node.fills ?? []).find(
    (f) => f.type === 'SOLID' && f.visible !== false && f.color !== undefined,
  );
}

function visibleImageFill(node: RawFigmaNode): RawFigmaPaint | undefined {
  return (node.fills ?? []).find(
    (f) => f.type === 'IMAGE' && f.visible !== false && typeof f.imageRef === 'string',
  );
}

// ─── Tree walking helpers ────────────────────────────────────────────────────

function isVisible(node: RawFigmaNode): boolean {
  return node.visible !== false;
}

function visibleChildren(node: RawFigmaNode): RawFigmaNode[] {
  return (node.children ?? []).filter(isVisible);
}

function walk(node: RawFigmaNode, fn: (n: RawFigmaNode, depth: number) => void, depth = 0): void {
  if (!isVisible(node)) return;
  fn(node, depth);
  for (const child of node.children ?? []) walk(child, fn, depth + 1);
}

const VECTOR_TYPES = new Set(['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'LINE', 'ELLIPSE', 'POLYGON', 'REGULAR_POLYGON']);

function nodeWidth(node: RawFigmaNode): number | undefined {
  const w = node.absoluteBoundingBox?.width;
  return typeof w === 'number' && Number.isFinite(w) ? Math.round(w) : undefined;
}

function nodeHeight(node: RawFigmaNode): number | undefined {
  const h = node.absoluteBoundingBox?.height;
  return typeof h === 'number' && Number.isFinite(h) ? Math.round(h) : undefined;
}

function isIconish(node: RawFigmaNode): boolean {
  const w = nodeWidth(node) ?? Number.MAX_SAFE_INTEGER;
  const h = nodeHeight(node) ?? Number.MAX_SAFE_INTEGER;
  if (Math.max(w, h) > ICON_MAX_DIM) return false;
  if (VECTOR_TYPES.has(node.type)) return true;
  // Small frame/group whose visible children are ALL vectors → exported icon.
  const kids = visibleChildren(node);
  return kids.length > 0 && kids.every((c) => VECTOR_TYPES.has(c.type));
}

/**
 * Structural hash of a subtree — type + child shapes (NOT text content, so
 * "FeatureCard" siblings with different copy still hash identically).
 */
function structuralHash(node: RawFigmaNode): string {
  const kids = visibleChildren(node).map((c) => structuralHash(c)).join(',');
  const sizeClass = node.layoutMode ?? 'NONE';
  return `${node.type}:${sizeClass}(${kids})`;
}

function sanitizeComponentName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9 _-]/g, ' ').trim() || 'Component';
  return cleaned
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((w) => (w[0] ?? '').toUpperCase() + w.slice(1))
    .join('');
}

// ─── Asset candidate collection (service exports + re-hosts these) ──────────

const MAX_ICON_CANDIDATES = 24;
const MAX_IMAGE_CANDIDATES = 24;

export function collectAssetCandidates(root: RawFigmaNode): AssetCandidates {
  const icons: AssetCandidates['icons'] = [];
  const images: AssetCandidates['images'] = [];
  const seenRefs = new Set<string>();
  const seenIconHashes = new Set<string>();

  const visit = (node: RawFigmaNode): void => {
    if (!isVisible(node)) return;

    const img = visibleImageFill(node);
    if (img?.imageRef && !seenRefs.has(img.imageRef) && images.length < MAX_IMAGE_CANDIDATES) {
      seenRefs.add(img.imageRef);
      images.push({ imageRef: img.imageRef, nodeId: node.id, name: node.name });
    }

    if (isIconish(node) && icons.length < MAX_ICON_CANDIDATES) {
      // Content-shape dedup: identical icons (same structure + name + size)
      // export once. Bare structure alone is too coarse — every plain VECTOR
      // hashes identically — so the name/size disambiguate distinct glyphs.
      const hash = `${structuralHash(node)}|${node.name}|${nodeWidth(node) ?? 0}x${nodeHeight(node) ?? 0}`;
      if (!seenIconHashes.has(hash)) {
        seenIconHashes.add(hash);
        icons.push({ nodeId: node.id, name: node.name });
      }
      return; // don't descend into an icon's vector innards
    }

    for (const child of node.children ?? []) visit(child);
  };
  visit(root);

  return { icons, images };
}

// ─── Token derivation ────────────────────────────────────────────────────────

interface TextStyleAgg {
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  lineHeight: number;
  letterSpacing: number;
  count: number;
}

function deriveTokens(root: RawFigmaNode): {
  tokens: FigmaTokens;
  fonts: FigmaFontRef[];
  colorTokenByHex: Map<string, string>;
  typographyTokenByKey: Map<string, string>;
} {
  const colorCounts = new Map<string, { color: { r: number; g: number; b: number }; usage: number }>();
  const textStyles = new Map<string, TextStyleAgg>();
  const spacing = new Set<number>();
  const radii = new Set<number>();
  const shadows: FigmaShadowToken[] = [];
  const shadowSeen = new Set<string>();
  const fontWeights = new Map<string, Set<number>>();

  walk(root, (node) => {
    const solid = visibleSolidFill(node);
    if (solid?.color) {
      const hex = rgbToHex(solid.color);
      const entry = colorCounts.get(hex);
      if (entry) entry.usage += 1;
      else colorCounts.set(hex, { color: solid.color, usage: 1 });
    }

    if (node.type === 'TEXT' && node.style) {
      const s = node.style;
      const family = s.fontFamily ?? 'Inter';
      const size = s.fontSize ?? 16;
      const weight = s.fontWeight ?? 400;
      const key = `${family}/${size}/${weight}`;
      const agg = textStyles.get(key);
      if (agg) agg.count += 1;
      else {
        textStyles.set(key, {
          fontFamily: family,
          fontSize: size,
          fontWeight: weight,
          lineHeight: Math.round(s.lineHeightPx ?? size * 1.4),
          letterSpacing: s.letterSpacing ?? 0,
          count: 1,
        });
      }
      const weights = fontWeights.get(family) ?? new Set<number>();
      weights.add(weight);
      fontWeights.set(family, weights);
    }

    if (typeof node.itemSpacing === 'number' && node.itemSpacing > 0) spacing.add(Math.round(node.itemSpacing));
    for (const p of [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft]) {
      if (typeof p === 'number' && p > 0) spacing.add(Math.round(p));
    }
    if (typeof node.cornerRadius === 'number' && node.cornerRadius > 0) {
      radii.add(Math.round(node.cornerRadius));
    }

    for (const effect of node.effects ?? []) {
      if (effect.type !== 'DROP_SHADOW' || effect.visible === false) continue;
      const c = effect.color ?? { r: 0, g: 0, b: 0, a: 0.1 };
      const a = Math.round((c.a ?? 1) * 100) / 100;
      const css = `${Math.round(effect.offset?.x ?? 0)}px ${Math.round(effect.offset?.y ?? 0)}px ${Math.round(effect.radius ?? 0)}px rgba(${channel(c.r)},${channel(c.g)},${channel(c.b)},${a})`;
      if (!shadowSeen.has(css)) {
        shadowSeen.add(css);
        shadows.push({ name: shadows.length === 0 ? 'card' : `shadow-${shadows.length + 1}`, value: css });
      }
    }
  });

  // ── Color naming: most-used saturated color = brand-primary; near-white =
  // surface; near-black = text-primary; the rest become accent-N.
  const colorTokenByHex = new Map<string, string>();
  const colors: FigmaColorToken[] = [];
  const sorted = [...colorCounts.entries()].sort((a, b) => b[1].usage - a[1].usage);
  let brandCount = 0;
  let accentCount = 0;
  const used = new Set<string>();
  const uniqueName = (base: string): string => {
    let name = base;
    let i = 2;
    while (used.has(name)) name = `${base}-${i++}`;
    used.add(name);
    return name;
  };
  for (const [hex, { color, usage }] of sorted) {
    let name: string;
    if (luminance(color) > 0.95) name = uniqueName('surface');
    else if (luminance(color) < 0.12) name = uniqueName('text-primary');
    else if (saturation(color) > 0.25 && brandCount === 0) { name = uniqueName('brand-primary'); brandCount += 1; }
    else if (saturation(color) > 0.25 && brandCount === 1) { name = uniqueName('brand-secondary'); brandCount += 1; }
    else name = uniqueName(`accent-${++accentCount}`);
    colors.push({ name, value: hex, usage });
    colorTokenByHex.set(hex, name);
  }

  // ── Typography naming: headings (size desc) then body styles (usage desc).
  const typographyTokenByKey = new Map<string, string>();
  const typography: FigmaTypographyToken[] = [];
  const styles = [...textStyles.entries()];
  const headings = styles
    .filter(([, s]) => s.fontSize >= HEADING_MIN_FONT_SIZE || s.fontWeight >= HEADING_MIN_WEIGHT)
    .sort((a, b) => b[1].fontSize - a[1].fontSize);
  const bodies = styles
    .filter(([key]) => !headings.some(([hk]) => hk === key))
    .sort((a, b) => b[1].count - a[1].count);
  headings.forEach(([key, s], i) => {
    const name = `heading-${i + 1}`;
    typographyTokenByKey.set(key, name);
    typography.push({ name, fontFamily: s.fontFamily, fontSize: s.fontSize, fontWeight: s.fontWeight, lineHeight: s.lineHeight, letterSpacing: s.letterSpacing });
  });
  bodies.forEach(([key, s], i) => {
    const name = i === 0 ? 'body' : s.fontSize < 14 ? `caption-${i}` : `body-${i + 1}`;
    typographyTokenByKey.set(key, name);
    typography.push({ name, fontFamily: s.fontFamily, fontSize: s.fontSize, fontWeight: s.fontWeight, lineHeight: s.lineHeight, letterSpacing: s.letterSpacing });
  });

  const brand = colors.find((c) => c.name === 'brand-primary');
  const tailwindConfigHint = brand
    ? `/* tailwind.config: extend.colors = { ${colors.slice(0, 6).map((c) => `'${c.name}': '${c.value}'`).join(', ')} } */`
    : '/* derive tailwind colors from tokens.colors */';

  const fonts: FigmaFontRef[] = [...fontWeights.entries()].map(([family, weights]) => ({
    family,
    source: GOOGLE_FONTS.has(family.toLowerCase()) ? 'google' : 'custom',
    weights: [...weights].sort((a, b) => a - b),
  }));

  return {
    tokens: {
      colors,
      typography,
      spacing: [...spacing].sort((a, b) => a - b),
      radii: [...radii].sort((a, b) => a - b),
      shadows,
      tailwindConfigHint,
    },
    fonts,
    colorTokenByHex,
    typographyTokenByKey,
  };
}

// ─── Layout mapping ──────────────────────────────────────────────────────────

function mapAlign(v: string | undefined): string | undefined {
  switch (v) {
    case 'MIN': return 'start';
    case 'CENTER': return 'center';
    case 'MAX': return 'end';
    case 'SPACE_BETWEEN': return 'space-between';
    case 'BASELINE': return 'baseline';
    default: return undefined;
  }
}

function buildLayout(node: RawFigmaNode): FigmaIrLayout | undefined {
  const mode: FigmaIrLayout['mode'] =
    node.layoutMode === 'HORIZONTAL' ? 'horizontal'
    : node.layoutMode === 'VERTICAL' ? 'vertical'
    : 'none';
  if (mode === 'none' && !node.paddingTop && !node.paddingLeft && !node.cornerRadius) return undefined;

  const layout: FigmaIrLayout = { mode };
  if (typeof node.itemSpacing === 'number' && node.itemSpacing > 0) layout.gap = Math.round(node.itemSpacing);
  const pt = Math.round(node.paddingTop ?? 0);
  const pr = Math.round(node.paddingRight ?? 0);
  const pb = Math.round(node.paddingBottom ?? 0);
  const pl = Math.round(node.paddingLeft ?? 0);
  if (pt || pr || pb || pl) layout.padding = [pt, pr, pb, pl];
  const justify = mapAlign(node.primaryAxisAlignItems);
  if (justify) layout.justify = justify;
  const align = mapAlign(node.counterAxisAlignItems);
  if (align) layout.align = align;
  if (typeof node.cornerRadius === 'number' && node.cornerRadius > 0) layout.radius = Math.round(node.cornerRadius);
  return layout;
}

/** N>=2 visible children of (roughly) equal width → grid-able row. */
function equalWidthChildren(node: RawFigmaNode): number {
  const kids = visibleChildren(node);
  if (kids.length < 2) return 0;
  const widths = kids.map((k) => nodeWidth(k)).filter((w): w is number => w !== undefined);
  if (widths.length !== kids.length) return 0;
  const first = widths[0]!;
  if (first <= 0) return 0;
  return widths.every((w) => Math.abs(w - first) <= Math.max(4, first * 0.05)) ? kids.length : 0;
}

function layoutIntentFor(node: RawFigmaNode): FigmaLayoutIntent | undefined {
  if (visibleChildren(node).length === 0) return undefined;
  if (node.layoutMode === 'HORIZONTAL') {
    return equalWidthChildren(node) >= 2 ? 'grid' : 'hstack';
  }
  if (node.layoutMode === 'VERTICAL') return 'vstack';
  return 'freeform';
}

// ─── IR construction ─────────────────────────────────────────────────────────

interface DistillCtx {
  budget: { nodes: number };
  maxDepth: number;
  maxNodes: number;
  colorTokenByHex: Map<string, string>;
  typographyTokenByKey: Map<string, string>;
  componentKeyByHash: Map<string, string>;
  assetUrlByNodeId: Map<string, string>;
  assetUrlByImageRef: Map<string, string>;
  rootWidth: number | undefined;
  hints: FigmaResponsivenessHint[];
  warnings: string[];
}

/** Collapse chains of styling-less single-child wrapper frames. */
function collapseWrappers(node: RawFigmaNode): RawFigmaNode {
  let current = node;
  for (let i = 0; i < 5; i++) {
    const kids = visibleChildren(current);
    const isWrapper =
      (current.type === 'FRAME' || current.type === 'GROUP') &&
      kids.length === 1 &&
      !visibleSolidFill(current) &&
      !visibleImageFill(current) &&
      !(current.effects ?? []).some((e) => e.visible !== false) &&
      !(typeof current.cornerRadius === 'number' && current.cornerRadius > 0) &&
      !(current.paddingTop || current.paddingRight || current.paddingBottom || current.paddingLeft);
    if (!isWrapper) return current;
    current = kids[0]!;
  }
  return current;
}

function roleFor(node: RawFigmaNode, depth: number, ctx: DistillCtx, indexInParent: number): string {
  if (depth === 0) return 'page';

  if (node.type === 'TEXT') {
    const size = node.style?.fontSize ?? 16;
    const weight = node.style?.fontWeight ?? 400;
    return size >= HEADING_MIN_FONT_SIZE || weight >= HEADING_MIN_WEIGHT ? 'heading' : 'text';
  }

  if (isIconish(node)) return 'icon';
  if (visibleImageFill(node)) return 'image';

  // Button: frame with a single TEXT child + a visible fill + a radius.
  const kids = visibleChildren(node);
  if (
    kids.length === 1 &&
    kids[0]!.type === 'TEXT' &&
    visibleSolidFill(node) !== undefined &&
    typeof node.cornerRadius === 'number' &&
    node.cornerRadius > 0
  ) {
    return 'button';
  }

  // Nav: top-of-page wide horizontal bar.
  const w = nodeWidth(node);
  const h = nodeHeight(node);
  if (
    depth === 1 &&
    indexInParent === 0 &&
    node.layoutMode === 'HORIZONTAL' &&
    h !== undefined && h <= NAV_MAX_HEIGHT &&
    (ctx.rootWidth === undefined || (w !== undefined && w >= ctx.rootWidth * 0.85))
  ) {
    return 'nav';
  }

  if (ctx.componentKeyByHash.has(structuralHash(node))) return 'card';
  if (depth === 1) return 'section';
  return 'frame';
}

function distillNode(
  node: RawFigmaNode,
  depth: number,
  ctx: DistillCtx,
  indexInParent: number,
): FigmaIrNode | null {
  if (!isVisible(node)) return null;
  const collapsed = depth === 0 ? node : collapseWrappers(node);
  ctx.budget.nodes += 1;

  const ir: FigmaIrNode = {
    id: collapsed.id,
    role: roleFor(collapsed, depth, ctx, indexInParent),
  };
  if (collapsed.name) ir.name = collapsed.name;

  const layout = buildLayout(collapsed);
  if (layout) ir.layout = layout;
  const intent = layoutIntentFor(collapsed);
  if (intent) ir.layoutIntent = intent;

  // Size: width only (NEVER x/y). Root gets a responsive suggestion when the
  // frame is designed at a desktop breakpoint width.
  const width = nodeWidth(collapsed);
  if (width !== undefined && (depth === 0 || ir.role === 'section' || ir.role === 'nav')) {
    ir.size = { width };
    if (depth === 0 && width >= 1200 && width <= 1600) {
      ir.size.responsive = 'max-w-screen-xl mx-auto w-full';
      ctx.hints.push({ nodeId: collapsed.id, fixedWidth: width, suggestion: 'max-w-screen-xl mx-auto w-full' });
    }
  }

  // Text + token bindings.
  if (collapsed.type === 'TEXT') {
    if (collapsed.characters) ir.text = collapsed.characters;
    const s = collapsed.style;
    if (s) {
      const key = `${s.fontFamily ?? 'Inter'}/${s.fontSize ?? 16}/${s.fontWeight ?? 400}`;
      const token = ctx.typographyTokenByKey.get(key);
      if (token) ir.token = token;
    }
  } else {
    const solid = visibleSolidFill(collapsed);
    if (solid?.color) {
      const token = ctx.colorTokenByHex.get(rgbToHex(solid.color));
      if (token) ir.token = token;
    }
  }

  // Asset bindings (re-hosted URLs).
  if (ir.role === 'icon') {
    const url = ctx.assetUrlByNodeId.get(collapsed.id);
    if (url) ir.asset = url;
    return ir; // icons are leaves — vector innards never enter the IR
  }
  if (ir.role === 'image') {
    const imgFill = visibleImageFill(collapsed);
    if (imgFill?.imageRef) {
      const url = ctx.assetUrlByImageRef.get(imgFill.imageRef);
      if (url) ir.asset = url;
    }
  }

  // Component binding for repeated structures.
  const componentKey = ctx.componentKeyByHash.get(structuralHash(collapsed));
  if (componentKey && depth > 0) ir.componentKey = componentKey;

  // Buttons keep their single text child inline as `text` instead of a subtree.
  if (ir.role === 'button') {
    const textChild = visibleChildren(collapsed)[0];
    if (textChild?.characters) ir.text = textChild.characters;
    return ir;
  }

  const kids = visibleChildren(collapsed);
  if (kids.length === 0) return ir;

  // Repeat marker: >=3 identical-hash siblings → a detected component grid.
  const hashes = kids.map((k) => structuralHash(k));
  const counts = new Map<string, number>();
  for (const h of hashes) counts.set(h, (counts.get(h) ?? 0) + 1);
  for (const [hash, count] of counts) {
    const key = ctx.componentKeyByHash.get(hash);
    if (key && count >= 3) {
      ir.repeat = { component: key, count };
      break;
    }
  }

  // Depth/node budget: deeper subtrees are fetch-on-demand.
  if (depth + 1 >= ctx.maxDepth || ctx.budget.nodes + kids.length > ctx.maxNodes) {
    ir.childrenRef = 'fetch-on-demand';
    return ir;
  }

  const children = kids
    .map((k, i) => distillNode(k, depth + 1, ctx, i))
    .filter((c): c is FigmaIrNode => c !== null);
  if (children.length > 0) ir.children = children;

  // Grid hint for equal-width sibling rows.
  const n = equalWidthChildren(collapsed);
  if (n >= 2 && collapsed.layoutMode === 'HORIZONTAL') {
    ctx.hints.push({
      nodeId: collapsed.id,
      note: `${n} equal-width siblings → grid grid-cols-${n} gap-6, stack on mobile`,
    });
  }

  return ir;
}

// ─── Component detection ─────────────────────────────────────────────────────

function detectComponents(root: RawFigmaNode): {
  componentKeyByHash: Map<string, string>;
  components: FigmaComponentSpec[];
} {
  const componentKeyByHash = new Map<string, string>();
  const components: FigmaComponentSpec[] = [];
  const usedKeys = new Set<string>();

  walk(root, (node) => {
    const kids = visibleChildren(node);
    if (kids.length < 2) return;
    const counts = new Map<string, { count: number; sample: RawFigmaNode }>();
    for (const kid of kids) {
      if (visibleChildren(kid).length === 0) continue; // leaves aren't components
      const hash = structuralHash(kid);
      const entry = counts.get(hash);
      if (entry) entry.count += 1;
      else counts.set(hash, { count: 1, sample: kid });
    }
    for (const [hash, { count, sample }] of counts) {
      if (count < 2 || componentKeyByHash.has(hash)) continue;
      let key = sanitizeComponentName(sample.name);
      let i = 2;
      while (usedKeys.has(key)) key = `${sanitizeComponentName(sample.name)}${i++}`;
      usedKeys.add(key);
      componentKeyByHash.set(hash, key);

      const props: Record<string, unknown> = {};
      const hasText = sample.children?.some((c) => c.type === 'TEXT');
      const hasIcon = sample.children?.some((c) => VECTOR_TYPES.has(c.type) || isIconish(c));
      const hasImage = sample.children?.some((c) => visibleImageFill(c) !== undefined);
      if (hasText) props['title'] = 'string';
      if (hasIcon) props['icon'] = 'asset';
      if (hasImage) props['image'] = 'asset';
      components.push({ key, name: sample.name, instances: count, props });
    }
  });

  return { componentKeyByHash, components };
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * THE distiller boundary: raw /files/:key/nodes response (+ re-hosted asset
 * maps) → the full FigmaContext (figma-context.json schema, version "1").
 *
 * @param raw            raw GET /v1/files/:key/nodes?ids=<nodeId>&depth=N body
 * @param imageFillsMap  imageRef → OUR re-hosted URL (from /files/:key/images,
 *                       downloaded + re-uploaded by the service)
 * @param renderedRefs   re-hosted reference PNG + exported assets
 */
export function figmaFileToDesignContext(
  raw: FigmaFileNodesResponse,
  imageFillsMap: Record<string, string>,
  renderedRefs: RenderedRefs = {},
): FigmaContext {
  const entryKey = Object.keys(raw.nodes)[0];
  const entry = entryKey !== undefined ? raw.nodes[entryKey] : undefined;
  if (!entry?.document) {
    throw new Error('figmaFileToDesignContext: response contains no document node');
  }
  const root = entry.document;

  const { tokens, fonts, colorTokenByHex, typographyTokenByKey } = deriveTokens(root);
  const { componentKeyByHash, components } = detectComponents(root);

  const assetUrlByNodeId = new Map<string, string>();
  const assetUrlByImageRef = new Map<string, string>();
  const assets: FigmaContext['assets'] = renderedRefs.assets ?? [];
  // Prefer the STAGED localPath over the re-hosted url: the deterministic
  // template-fill bundles these files into the project's /public (the emitter
  // copies & rewrites them), so the site is self-contained and — critically —
  // images still render when storage re-hosting is unavailable (self-hosted /
  // local dev leave asset.url empty). The signed url is the fallback.
  for (const asset of assets) {
    const ref = asset.localPath || asset.url;
    if (!ref) continue;
    if (asset.role === 'icon') assetUrlByNodeId.set(asset.id, ref);
    else assetUrlByImageRef.set(asset.id, ref);
  }
  // Image fills whose URLs came via the fills map directly (skip empties).
  for (const [ref, url] of Object.entries(imageFillsMap)) {
    if (url && !assetUrlByImageRef.has(ref)) assetUrlByImageRef.set(ref, url);
  }

  const ctx: DistillCtx = {
    budget: { nodes: 0 },
    maxDepth: SKELETON_MAX_DEPTH,
    maxNodes: SKELETON_MAX_NODES,
    colorTokenByHex,
    typographyTokenByKey,
    componentKeyByHash,
    assetUrlByNodeId,
    assetUrlByImageRef,
    rootWidth: nodeWidth(root),
    hints: [],
    warnings: [],
  };

  const ir = distillNode(root, 0, ctx, 0);
  if (!ir) {
    throw new Error('figmaFileToDesignContext: root node is not visible');
  }

  // No auto-layout anywhere → weak responsiveness signal; flag for review.
  let sawAutoLayout = false;
  let fixedNoAutoLayout: RawFigmaNode | null = null;
  walk(root, (n) => {
    if (n.layoutMode === 'HORIZONTAL' || n.layoutMode === 'VERTICAL') sawAutoLayout = true;
    else if (!fixedNoAutoLayout && nodeWidth(n) !== undefined && visibleChildren(n).length > 0) {
      fixedNoAutoLayout = n;
    }
  });
  if (!sawAutoLayout) {
    ctx.warnings.push(
      'No auto-layout detected anywhere in the frame — responsiveness signal is weak; review the generated layout.',
    );
    const flagged = fixedNoAutoLayout as RawFigmaNode | null;
    if (flagged) {
      ctx.warnings.push(
        `node ${flagged.id} fixed width with no auto-layout/constraint signal — review responsiveness`,
      );
    }
  }

  // Complete copy extraction — walk the FULL raw tree (no depth budget) and
  // collect every visible TEXT node's characters in document order. The IR
  // skeleton above stops at depth 4, dropping deep text (hero headline, step
  // labels, footer columns) to fetch-on-demand stubs the engine rarely
  // hydrates; this flat list carries the exact strings regardless of depth so
  // the model reproduces real copy instead of inventing placeholders.
  const TEXT_CONTENT_MAX = 250;
  const TEXT_ITEM_MAX_CHARS = 280;
  const textContent: string[] = [];
  walk(root, (n) => {
    if (textContent.length >= TEXT_CONTENT_MAX) return;
    if (typeof n.characters === 'string') {
      const t = n.characters.replace(/\s+/g, ' ').trim();
      if (t) {
        textContent.push(t.length > TEXT_ITEM_MAX_CHARS ? `${t.slice(0, TEXT_ITEM_MAX_CHARS)}…` : t);
      }
    }
  });

  return {
    version: '1',
    source: {
      fileKey: '', // filled by the service (it knows the request fileKey)
      nodeId: root.id,
      frameName: root.name,
      fileVersion: raw.version,
      fetchedAt: new Date().toISOString(),
    },
    referenceImage: renderedRefs.reference ?? null,
    tokens,
    ir,
    components,
    assets,
    responsivenessHints: ctx.hints,
    fonts,
    warnings: ctx.warnings,
    textContent,
    content: buildFigmaContent(root, { assetUrlByNodeId, assetUrlByImageRef }),
  };
}

/**
 * Distill ONE raw node subtree for /internal/figma/node (the
 * childrenRef:"fetch-on-demand" hydration path). Same pruning + role/layout
 * mapping as the skeleton but with a roomier per-call budget, and an optional
 * `include` filter ("layout"|"styles"|"text"|"children"|"effects") to slim
 * the response further.
 */
export function distillSubtree(
  rawNode: RawFigmaNode,
  include?: FigmaNodeInclude[] | undefined,
): FigmaIrNode {
  const { colorTokenByHex, typographyTokenByKey } = deriveTokens(rawNode);
  const { componentKeyByHash } = detectComponents(rawNode);

  const ctx: DistillCtx = {
    budget: { nodes: 0 },
    maxDepth: SUBTREE_MAX_DEPTH,
    maxNodes: SUBTREE_MAX_NODES,
    colorTokenByHex,
    typographyTokenByKey,
    componentKeyByHash,
    assetUrlByNodeId: new Map(),
    assetUrlByImageRef: new Map(),
    rootWidth: nodeWidth(rawNode),
    hints: [],
    warnings: [],
  };

  const ir = distillNode(rawNode, 0, ctx, 0);
  if (!ir) throw new Error('distillSubtree: node is not visible');
  // Subtree roots aren't the page — re-derive a useful role at depth 1 rules.
  if (ir.role === 'page') ir.role = roleFor(rawNode, 1, ctx, 1);

  if (!include || include.length === 0) return ir;

  const want = new Set<FigmaNodeInclude>(include);
  const filter = (node: FigmaIrNode): FigmaIrNode => {
    const out: FigmaIrNode = { id: node.id, role: node.role };
    if (node.name) out.name = node.name;
    if (want.has('layout')) {
      if (node.layout) out.layout = node.layout;
      if (node.layoutIntent) out.layoutIntent = node.layoutIntent;
      if (node.size) out.size = node.size;
    }
    if (want.has('styles')) {
      if (node.token) out.token = node.token;
      if (node.componentKey) out.componentKey = node.componentKey;
      if (node.asset) out.asset = node.asset;
    }
    if (want.has('text') && node.text) out.text = node.text;
    if (want.has('children')) {
      if (node.children) out.children = node.children.map(filter);
      if (node.childrenRef) out.childrenRef = node.childrenRef;
      if (node.repeat) out.repeat = node.repeat;
    }
    return out;
  };
  return filter(ir);
}
