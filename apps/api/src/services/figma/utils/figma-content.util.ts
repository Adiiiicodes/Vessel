// Deterministic Figma "page model" extraction — the source of truth for 100%
// copy fidelity in the Figma→website template-fill path.
//
// Walks the FULL raw node tree (NOT the depth-4 IR skeleton) and produces an
// ordered list of sections, each carrying the EXACT text (grouped by role) plus
// any repeated item groups (steps / feature cards / FAQ rows / footer columns),
// a layout hint, and a section image. A downstream deterministic emitter renders
// verbatim copy from this — no LLM rewrites the words.
//
// Pure + robust: never throws (degrades a bad section to a generic text dump).

import type {
  FigmaPageContent,
  FigmaContentSection,
  FigmaContentItem,
  FigmaContentText,
  FigmaTextRole,
  FigmaTextSegment,
  RawFigmaNode,
  RawFigmaPaint,
} from '../types/figma.types.js';

const HEADING_MIN_FONT_SIZE = 24;
const HEADING_MIN_WEIGHT = 600;
const HERO_FONT_SIZE = 32;
const NAV_MAX_HEIGHT = 160;
const MAX_SECTIONS = 30;
const MAX_TEXTS = 200;
const MAX_TEXT_LEN = 900;
const SHORT_TEXT = 30;

// ─── tiny tree helpers (kept local so this stays a self-contained pure util) ──
function isVis(n: RawFigmaNode): boolean {
  return n.visible !== false;
}
function vChildren(n: RawFigmaNode): RawFigmaNode[] {
  return (n.children ?? []).filter(isVis);
}
/** Text-content signature: the sorted rounded font-sizes of a node's visible
 *  TEXT descendants. Repeated cards share this signature even when a longer
 *  label wraps into an extra wrapper group — which a structure-only hash would
 *  treat as a different shape and wrongly split off (e.g. a 5-step row where one
 *  step's long title nests one level deeper). Empty string when no text. */
function textProfile(n: RawFigmaNode): string {
  const sizes: number[] = [];
  const visit = (x: RawFigmaNode): void => {
    if (!isVis(x)) return;
    if (x.type === 'TEXT' && (x.characters ?? '').trim()) {
      sizes.push(Math.round(x.style?.fontSize ?? 16));
    }
    for (const c of x.children ?? []) visit(c);
  };
  visit(n);
  return sizes.sort((a, b) => a - b).join(',');
}
function yOf(n: RawFigmaNode): number {
  return n.absoluteBoundingBox?.y ?? Number.MAX_SAFE_INTEGER;
}
function xOf(n: RawFigmaNode): number {
  return n.absoluteBoundingBox?.x ?? 0;
}
function heightOf(n: RawFigmaNode): number {
  return n.absoluteBoundingBox?.height ?? 0;
}
function isButtonNode(n: RawFigmaNode): boolean {
  if (/button|btn|\bcta\b/i.test(n.name ?? '')) return true;
  const kids = vChildren(n);
  const solid = (n.fills ?? []).some((f) => f.type === 'SOLID' && f.visible !== false);
  const rounded = typeof n.cornerRadius === 'number' && n.cornerRadius > 0;
  return kids.length <= 2 && kids.some((k) => k.type === 'TEXT') && solid && rounded;
}
function hasText(n: RawFigmaNode): boolean {
  if (n.type === 'TEXT' && (n.characters ?? '').trim()) return true;
  return (n.children ?? []).some(hasText);
}

interface Opts {
  assetUrlByNodeId: Map<string, string>;
  assetUrlByImageRef: Map<string, string>;
}

interface TextHit {
  text: string;
  role: FigmaTextRole;
  y: number;
  x: number;
  size: number;
  segments?: FigmaTextSegment[];
}

// ─── two-tone text (per-character colour runs) ────────────────────────────────
function rgbToHex(c?: { r: number; g: number; b: number } | null): string | null {
  if (!c) return null;
  const h = (v: number): string =>
    Math.round(Math.max(0, Math.min(1, v)) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`.toUpperCase();
}
function firstSolidHex(fills?: RawFigmaPaint[]): string | null {
  const f = (fills ?? []).find((p) => p.type === 'SOLID' && p.visible !== false && p.color);
  return f?.color ? rgbToHex(f.color) : null;
}
/** Split `text` into coloured runs from Figma's per-character style overrides.
 *  Returns ``undefined`` for single-colour text (the common case — render the
 *  plain string). Runs that match the base colour carry no `color` (inherit). */
function textSegments(node: RawFigmaNode, text: string): FigmaTextSegment[] | undefined {
  const ov = node.characterStyleOverrides;
  const table = node.styleOverrideTable;
  if (!ov || ov.length === 0 || !table) return undefined;
  const base = firstSolidHex(node.fills);
  const colorAt = (i: number): string | null => {
    const id = ov[i] ?? 0;
    if (!id) return base;
    return firstSolidHex(table[String(id)]?.fills) ?? base;
  };
  const runs: FigmaTextSegment[] = [];
  for (let i = 0; i < text.length; i++) {
    const col = colorAt(i);
    const color = col && col !== base ? col : undefined;
    const last = runs[runs.length - 1];
    if (last && last.color === color) last.text += text[i]!;
    else runs.push({ text: text[i]!, ...(color ? { color } : {}) });
  }
  return runs.length >= 2 && runs.some((r) => r.color) ? runs : undefined;
}

interface Budget {
  n: number;
}

/** Reading order: top-to-bottom (8px row tolerance), then left-to-right. */
function readingOrder(a: TextHit, b: TextHit): number {
  const ra = Math.round(a.y / 8);
  const rb = Math.round(b.y / 8);
  return ra !== rb ? ra - rb : a.x - b.x;
}

function fontRole(size: number, weight: number): FigmaTextRole {
  if (size >= HERO_FONT_SIZE || (size >= HEADING_MIN_FONT_SIZE && weight >= HEADING_MIN_WEIGHT)) {
    return 'heading';
  }
  if (size >= HEADING_MIN_FONT_SIZE) return 'subheading';
  return 'body';
}

/** Collect TEXT nodes under `node`, skipping any subtree whose id is in `skip`
 *  (those are extracted separately as repeated items). */
function collectTexts(
  node: RawFigmaNode,
  inButton: boolean,
  navFooter: boolean,
  skip: Set<string>,
  out: TextHit[],
  budget: Budget,
): void {
  if (!isVis(node) || budget.n <= 0 || skip.has(node.id)) return;
  const within = inButton || isButtonNode(node);
  if (node.type === 'TEXT') {
    const raw = (node.characters ?? '').trim();
    if (!raw) return;
    const text = raw.length > MAX_TEXT_LEN ? raw.slice(0, MAX_TEXT_LEN) : raw;
    const size = node.style?.fontSize ?? 16;
    const weight = node.style?.fontWeight ?? 400;
    let role: FigmaTextRole;
    if (within) role = 'button';
    // Short text in a nav/footer reads as a link — UNLESS it's heading-sized
    // (a section title or the big footer wordmark must keep its heading role).
    else if (navFooter && text.length <= SHORT_TEXT && size < HEADING_MIN_FONT_SIZE) role = 'link';
    else role = fontRole(size, weight);
    // Two-tone runs only matter for titles ("… <accent>works?</accent>"); a
    // stray per-character override in body copy (e.g. one white letter) would
    // just render an invisible glyph, so restrict segments to heading roles.
    const segments =
      role === 'heading' || role === 'subheading' ? textSegments(node, text) : undefined;
    out.push({ text, role, y: yOf(node), x: xOf(node), size, ...(segments ? { segments } : {}) });
    budget.n -= 1;
    return;
  }
  for (const c of node.children ?? []) {
    collectTexts(c, within, navFooter, skip, out, budget);
  }
}

function nodeArea(n: RawFigmaNode): number {
  const b = n.absoluteBoundingBox;
  return b ? Math.max(0, b.width) * Math.max(0, b.height) : 0;
}

/** First real CONTENT image under `node` PLUS the fraction of `node`'s area the
 *  image covers (→ a full-bleed backdrop vs a small inline illustration).
 *  Deliberately ignores icon/logo/vector assets (assetUrlByNodeId): those are
 *  inline marks — rendering one as a section image blows a tiny logo up to
 *  viewport width. Only raster image fills qualify. */
interface RawBBox { x: number; y: number; width: number; height: number }

function sectionImageInfo(
  node: RawFigmaNode,
  opts: Opts,
): { url?: string; cover: number; imgBox?: RawBBox } {
  let url: string | undefined;
  let imgNode: RawFigmaNode | undefined;
  const visit = (n: RawFigmaNode): void => {
    if (url || !isVis(n)) return;
    const imgFill = (n.fills ?? []).find(
      (f) => f.type === 'IMAGE' && f.visible !== false && typeof f.imageRef === 'string',
    );
    if (imgFill?.imageRef) {
      const u = opts.assetUrlByImageRef.get(imgFill.imageRef);
      if (u) {
        url = u;
        imgNode = n;
        return;
      }
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(node);
  const sa = nodeArea(node);
  const cover = url && imgNode && sa > 0 ? nodeArea(imgNode) / sa : 0;
  const imgBox = imgNode?.absoluteBoundingBox ?? undefined;
  return { ...(url !== undefined ? { url } : {}), cover, ...(imgBox ? { imgBox } : {}) };
}

/** Which side an image sits relative to its container (geometry-derived). A wide
 *  image sitting in the container's top band is 'top'; otherwise left/right by the
 *  image centre vs the container centre. Returns undefined without geometry. */
function imageSideOf(imgBox: RawBBox | undefined, container: RawFigmaNode): 'left' | 'right' | 'top' | undefined {
  const cb = container.absoluteBoundingBox;
  if (!imgBox || !cb || !cb.width || !cb.height) return undefined;
  const spansTop = imgBox.width >= cb.width * 0.6 && imgBox.y <= cb.y + cb.height * 0.2;
  if (spansTop) return 'top';
  const imgCx = imgBox.x + imgBox.width / 2;
  const containerCx = cb.x + cb.width / 2;
  return imgCx < containerCx ? 'left' : 'right';
}

/** The container's own solid background hex, or a near-full-bleed child rect's
 *  fill (a coloured band painted by a backing rectangle rather than the frame). */
function sectionBackground(node: RawFigmaNode): string | undefined {
  const own = firstSolidHex(node.fills);
  if (own) return own;
  const cb = node.absoluteBoundingBox;
  if (!cb || !cb.width || !cb.height) return undefined;
  const area = cb.width * cb.height;
  for (const c of node.children ?? []) {
    if (!isVis(c)) continue;
    const hex = firstSolidHex(c.fills);
    if (hex && nodeArea(c) >= area * 0.8) return hex;
  }
  return undefined;
}

function sectionImage(node: RawFigmaNode, opts: Opts): string | undefined {
  return sectionImageInfo(node, opts).url;
}

/** Largest repeated-sibling group (≥2 container children sharing a text-content
 *  profile) anywhere in the section — these become the section's `items`.
 *
 *  Grouping by `textProfile` (not a structural hash) is what lets a steps/feature
 *  row keep ALL its cards when one card's longer copy wraps into a deeper
 *  wrapper. Members must be CONTAINERS that hold text (bare TEXT siblings — nav
 *  / footer link rows — are excluded so they don't masquerade as cards). The
 *  group is returned in visual order (top→bottom, then left→right) so the
 *  emitter renders the steps/cards in the same order the design shows them. */
function findItemGroup(section: RawFigmaNode): RawFigmaNode[] {
  let best: RawFigmaNode[] = [];
  const visit = (n: RawFigmaNode): void => {
    const kids = vChildren(n);
    if (kids.length >= 2) {
      const byProfile = new Map<string, RawFigmaNode[]>();
      for (const k of kids) {
        if (k.type === 'TEXT' || !hasText(k)) continue;
        const sig = textProfile(k);
        if (!sig) continue;
        const arr = byProfile.get(sig);
        if (arr) arr.push(k);
        else byProfile.set(sig, [k]);
      }
      for (const group of byProfile.values()) {
        if (group.length >= 2 && group.length > best.length) best = group;
      }
    }
    for (const k of kids) visit(k);
  };
  visit(section);
  return [...best].sort((a, b) => {
    const ra = Math.round(yOf(a) / 8);
    const rb = Math.round(yOf(b) / 8);
    return ra !== rb ? ra - rb : xOf(a) - xOf(b);
  });
}

function toContentText(h: TextHit): FigmaContentText {
  return h.segments
    ? { role: h.role, text: h.text, segments: h.segments }
    : { role: h.role, text: h.text };
}

const NUM_RE = /^0?\d{1,2}$/;

function classify(
  i: number,
  total: number,
  sectionNode: RawFigmaNode,
  texts: TextHit[],
  items: FigmaContentItem[],
): FigmaContentSection['kind'] {
  const h = heightOf(sectionNode);
  const linkish = texts.filter(
    (t) => t.role === 'link' || (t.role === 'body' && t.text.length <= 24),
  ).length;
  const hasButton =
    texts.some((t) => t.role === 'button') ||
    items.some((it) => it.texts.some((t) => t.role === 'button'));
  const hasHeading = texts.some((t) => t.role === 'heading');

  // Item-based kinds win first — a steps/faq/features section that happens to be
  // last must NOT be mistaken for a footer just because it has repeated items.
  if (items.length >= 2) {
    const numbered = items.filter((it) =>
      it.texts.some((t) => NUM_RE.test(t.text.trim())),
    ).length;
    const questions = items.filter((it) =>
      it.texts.some((t) => t.text.trim().endsWith('?')),
    ).length;
    if (numbered >= 2) return 'steps';
    if (questions >= 1) return 'faq';
    // Footer columns are repeated LINK groups at the very bottom.
    if (i === total - 1 && linkish >= 2) return 'footer';
    return 'features';
  }

  if (i === 0 && h > 0 && h <= NAV_MAX_HEIGHT && texts.length >= 2) return 'nav';
  if (i === total - 1 && linkish >= 3) return 'footer';
  if (i > 0 && i < total - 1 && hasHeading && hasButton && texts.length <= 6) return 'cta';
  return 'generic';
}

function extractSection(
  sectionNode: RawFigmaNode,
  i: number,
  total: number,
  opts: Opts,
  budget: Budget,
): { section: FigmaContentSection; maxSize: number } | null {
  try {
    const navFooter = i === 0 || i === total - 1;

    const itemNodes = findItemGroup(sectionNode);
    const consumed = new Set(itemNodes.map((n) => n.id));

    const sectionHits: TextHit[] = [];
    collectTexts(sectionNode, false, navFooter, consumed, sectionHits, budget);
    sectionHits.sort(readingOrder);

    // eyebrow: a short leading text that sits above the first heading.
    const firstHeadingIdx = sectionHits.findIndex((t) => t.role === 'heading');
    if (
      sectionHits.length > 1 &&
      firstHeadingIdx > 0 &&
      sectionHits[0]!.text.length <= SHORT_TEXT &&
      sectionHits[0]!.role !== 'button'
    ) {
      sectionHits[0]!.role = 'eyebrow';
    }

    const items: FigmaContentItem[] = itemNodes.map((it) => {
      const hits: TextHit[] = [];
      collectTexts(it, false, navFooter, new Set(), hits, budget);
      hits.sort(readingOrder);
      const itImg = sectionImageInfo(it, opts);
      const item: FigmaContentItem = { texts: hits.map(toContentText) };
      if (itImg.url) {
        item.imageUrl = itImg.url;
        const side = imageSideOf(itImg.imgBox, it);
        if (side) item.imageSide = side;
      }
      const itemBg = sectionBackground(it);
      if (itemBg) item.background = itemBg;
      return item;
    });

    const texts = sectionHits.map(toContentText);
    const imgInfo = sectionImageInfo(sectionNode, opts);
    const img = imgInfo.url;
    // Keep image-only sections (a hero illustration / showcase graphic with no
    // copy) — dropping them was why the rendered page lost the design's imagery.
    if (texts.length === 0 && items.length === 0 && !img) return null;

    const kind = classify(i, total, sectionNode, sectionHits, items);
    // Full-width repeated items are STACKED ROWS (e.g. alternating image+text
    // product rows), not a card grid — detect by geometry so the emitter renders
    // full-bleed rows instead of squeezing them into columns.
    const secW = sectionNode.absoluteBoundingBox?.width ?? 0;
    const itemsAreRows =
      itemNodes.length >= 2 &&
      secW > 0 &&
      itemNodes.every((it) => (it.absoluteBoundingBox?.width ?? 0) >= secW * 0.8) &&
      // Content-rich rows only (an image or ≥2 lines of copy). Guards against a
      // stack of full-width but trivial nodes — e.g. a hero's Name/Email/Sign-up
      // form fields — being mislabelled as product rows.
      items.every((it) => !!it.imageUrl || it.texts.length >= 2);
    const layout: FigmaContentSection['layout'] = itemsAreRows
      ? 'vstack'
      : items.length >= 3
        ? 'grid'
        : sectionNode.layoutMode === 'HORIZONTAL'
          ? 'hstack'
          : 'vstack';

    const section: FigmaContentSection = {
      id: sectionNode.id,
      kind,
      texts,
      items,
      layout,
    };
    if (itemsAreRows) section.itemsAreRows = true;
    const secBg = sectionBackground(sectionNode);
    if (secBg) section.background = secBg;
    if (img) {
      section.imageUrl = img;
      // A large image under a section that also has copy is a backdrop the text
      // sits on top of; a small one (or a section with no copy) is a standalone
      // illustration. This drives overlay-vs-block rendering in the emitter.
      section.imageMode = imgInfo.cover >= 0.5 && texts.length > 0 ? 'background' : 'inline';
      const side = imageSideOf(imgInfo.imgBox, sectionNode);
      if (side) section.imageSide = side;
    }

    const maxSize = sectionHits.reduce((m, t) => Math.max(m, t.size), 0);
    return { section, maxSize };
  } catch {
    return null;
  }
}

// ─── Section normalization ───────────────────────────────────────────────────
// The raw frame's direct children are more granular than logical sections (the
// nav buttons, search bar, and a section heading are often separate top-level
// frames). This pass merges those fragments into clean sections so the emitter
// renders nav / hero / steps / faq / cta / footer instead of 11 slivers.

const CTA_RE = /\b(get started|getting started|ready to|start (building|now|free)|sign ?up|book a|try (it|now))\b/i;
const NAV_CTA_RE = /\b(get ?started|log ?in|sign ?up|sign ?in|get ?demo|book|try|contact)\b/i;
const MERGE_TARGET_KINDS = new Set<FigmaContentSection['kind']>(['steps', 'faq', 'features', 'cta']);

function isImageOnly(s: FigmaContentSection): boolean {
  return s.texts.length === 0 && s.items.length === 0 && !!s.imageUrl;
}

function isHeadingOnly(s: FigmaContentSection): boolean {
  return (
    s.items.length === 0 &&
    s.texts.length > 0 &&
    s.texts.length <= 2 &&
    s.texts.every((t) => t.role === 'heading' || t.role === 'subheading')
  );
}

function isNavable(s: FigmaContentSection): boolean {
  return (
    s.items.length === 0 &&
    s.texts.length > 0 &&
    !s.texts.some((t) => t.role === 'heading' || t.role === 'subheading') &&
    s.texts.every(
      (t) =>
        t.role === 'link' ||
        t.role === 'button' ||
        (t.role === 'body' && t.text.length <= SHORT_TEXT),
    )
  );
}

/** Is this multi-line text a link COLUMN (PRODUCT / Features / …) vs a prose
 *  tagline? Columns have a short, punctuation-free first line + short rows. */
function asColumn(text: string): FigmaContentText[] | null {
  if (!text.includes('\n')) return null;
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  if (lines[0]!.length > 18 || /[.,!?]/.test(lines[0]!)) return null;
  if (!lines.slice(1).every((l) => l.length <= 30)) return null;
  return [
    { role: 'label', text: lines[0]! },
    ...lines.slice(1).map((l): FigmaContentText => ({ role: 'link', text: l })),
  ];
}

function normalizeSections(input: FigmaContentSection[]): FigmaContentSection[] {
  let secs = input.map((s) => ({ ...s, texts: [...s.texts], items: [...s.items] }));

  // Rule 1 — fold an orphan heading into the content section that follows it.
  const folded: FigmaContentSection[] = [];
  for (let i = 0; i < secs.length; i++) {
    const s = secs[i]!;
    const next = secs[i + 1];
    if (next && isHeadingOnly(s) && (MERGE_TARGET_KINDS.has(next.kind) || next.items.length > 0)) {
      next.texts = [...s.texts, ...next.texts];
      continue;
    }
    folded.push(s);
  }
  secs = folded;

  // Rule 2 — group the leading nav fragments (before the first content section).
  const firstContent = secs.findIndex(
    (s) => s.kind === 'hero' || s.items.length > 0 || s.texts.some((t) => t.role === 'heading'),
  );
  if (firstContent > 0 && secs.slice(0, firstContent).every(isNavable)) {
    const navTexts: FigmaContentText[] = secs.slice(0, firstContent).flatMap((s) =>
      s.texts.map((t): FigmaContentText => ({
        role: t.role === 'button' || NAV_CTA_RE.test(t.text) ? 'button' : 'link',
        text: t.text,
      })),
    );
    secs = [
      { id: secs[0]!.id, kind: 'nav', texts: navTexts, items: [], layout: 'hstack' },
      ...secs.slice(firstContent),
    ];
  }

  // Rule 3 — fold a tiny search/prompt-bar section right after the hero.
  const heroIdx = secs.findIndex((s) => s.kind === 'hero');
  if (heroIdx >= 0 && heroIdx + 1 < secs.length) {
    const adj = secs[heroIdx + 1]!;
    if (
      adj.items.length === 0 &&
      adj.texts.length === 1 &&
      adj.texts[0]!.role !== 'heading' &&
      adj.texts[0]!.text.length <= 60
    ) {
      secs[heroIdx]!.texts.push({ role: 'body', text: adj.texts[0]!.text });
      secs.splice(heroIdx + 1, 1);
    }
  }

  // Rule 4 — late (not last) "Get started…"-style section becomes a CTA.
  for (let i = 1; i < secs.length - 1; i++) {
    const s = secs[i]!;
    if (s.kind !== 'generic') continue;
    const main = s.texts.find((t) => t.role === 'heading' || t.role === 'subheading');
    if (main && CTA_RE.test(main.text)) s.kind = 'cta';
  }

  // Rule 4b — fold an adjacent image-only section into a neighbouring content
  // section that sits BESIDE it (a separate top-level frame at the same y), so
  // the emitter renders a side-by-side SPLIT (image on one side, copy on the
  // other) instead of two stacked blocks. Applies to steps/features lists AND to
  // a text section that has a heading + prose (the classic "heading + paragraph |
  // image" split row). The image side is taken from document adjacency: a donor
  // AFTER the copy is on the right, BEFORE it is on the left.
  {
    const absorbed = new Set<string>();
    const isSplittableCopy = (s: FigmaContentSection): boolean =>
      s.kind === 'steps' ||
      s.kind === 'features' ||
      ((s.kind === 'generic' || s.kind === 'hero' || s.kind === 'cta') &&
        s.texts.some((t) => t.role === 'heading' || t.role === 'subheading') &&
        s.texts.some((t) => t.role === 'body'));
    for (let i = 0; i < secs.length; i++) {
      const s = secs[i]!;
      if (s.imageUrl || !isSplittableCopy(s)) continue;
      const next = secs[i + 1];
      const prev = secs[i - 1];
      let donor: FigmaContentSection | null = null;
      let side: 'left' | 'right' = 'right';
      if (next && isImageOnly(next) && !absorbed.has(next.id)) {
        donor = next;
        side = 'right';
      } else if (prev && isImageOnly(prev) && !absorbed.has(prev.id)) {
        donor = prev;
        side = 'left';
      }
      if (donor && donor.imageUrl) {
        s.imageUrl = donor.imageUrl;
        s.imageMode = 'inline';
        s.imageSide = side;
        if (s.kind === 'generic' || s.kind === 'hero') s.kind = 'split';
        absorbed.add(donor.id);
      }
    }
    if (absorbed.size > 0) secs = secs.filter((s) => !absorbed.has(s.id));
  }

  // Rule 5 — footer: detect the last section + split link columns into items.
  if (secs.length > 0) {
    const f = secs[secs.length - 1]!;
    const hasColumns = f.texts.some((t) => asColumn(t.text) !== null);
    if (f.kind === 'footer' || hasColumns) {
      f.kind = 'footer';
      const kept: FigmaContentText[] = [];
      const cols: FigmaContentItem[] = [...f.items];
      for (const t of f.texts) {
        const col = asColumn(t.text);
        if (col) cols.push({ texts: col });
        else kept.push(t);
      }
      f.texts = kept;
      f.items = cols;
    }
  }

  return secs;
}

/** The page's effective background colour for theme detection.
 *
 *  The frame's OWN fill is often a default white even on a dark design — the
 *  real backdrop is a full-bleed child rectangle drawn behind everything. So
 *  prefer the largest direct child that covers ≥80% of the frame and has a
 *  solid fill; fall back to the frame's own fill. This is what lets the emitter
 *  pick a dark theme for designs whose dark comes from a child, not root.fills. */
function pageBackground(root: RawFigmaNode): string | undefined {
  const rootHex = firstSolidHex(root?.fills) ?? undefined;
  const fa = nodeArea(root);
  if (fa <= 0) return rootHex;
  let best: { hex: string; area: number } | undefined;
  for (const c of vChildren(root)) {
    const a = nodeArea(c);
    if (a < fa * 0.8) continue;
    const hex = firstSolidHex(c.fills);
    if (!hex) continue;
    if (!best || a > best.area) best = { hex, area: a };
  }
  return best?.hex ?? rootHex;
}

// ─── Flat-frame reconstruction ───────────────────────────────────────────────
// Some designs (portfolio / landing templates exported from a single artboard)
// are FLAT: the logical sections were never grouped into frames — the nav links,
// the hero heading, the about photo, and each project card are all separate
// top-level children. The per-child sectioning above then emits a dozen sparse
// slivers (and small-scale designs lose their headings to the absolute font
// thresholds). When we detect this shape we rebuild real sections by: dropping
// decoration, sizing headings RELATIVE to the page body, grouping repeated card
// frames, and banding the remaining fragments under heading "anchors".

function hasImageFill(n: RawFigmaNode): boolean {
  const here = (n.fills ?? []).some(
    (f) => f.type === 'IMAGE' && f.visible !== false && typeof f.imageRef === 'string',
  );
  if (here) return true;
  return (n.children ?? []).some(hasImageFill);
}

const DECO_TYPES = new Set([
  'VECTOR',
  'LINE',
  'RECTANGLE',
  'ELLIPSE',
  'STAR',
  'REGULAR_POLYGON',
  'BOOLEAN_OPERATION',
]);
/** A pure shape (no text, no image) drawn as decoration — a squiggle vector, a
 *  divider line, an accent rectangle. These are noise in the section model. */
function isDecoration(n: RawFigmaNode): boolean {
  if (!isVis(n)) return true;
  if (hasText(n)) return false;
  if (hasImageFill(n)) return false;
  return DECO_TYPES.has(n.type ?? '');
}

function countTexts(n: RawFigmaNode): number {
  let c = n.type === 'TEXT' && (n.characters ?? '').trim() ? 1 : 0;
  for (const k of n.children ?? []) c += countTexts(k);
  return c;
}

const ALNUM_RE = /[A-Za-z0-9]/;

/** The page's dominant body font size (the mode over multi-char alphanumeric
 *  texts). Section titles are sized RELATIVE to this, so a design drawn at a
 *  small absolute scale (body ~5px, headings ~22px) still resolves its
 *  headings — the absolute 24px threshold would miss them all. */
function pageBodySize(root: RawFigmaNode): number {
  const counts = new Map<number, number>();
  const visit = (n: RawFigmaNode): void => {
    if (!isVis(n)) return;
    if (n.type === 'TEXT') {
      const t = (n.characters ?? '').trim();
      if (t.length >= 2 && ALNUM_RE.test(t)) {
        const s = Math.round(n.style?.fontSize ?? 16);
        counts.set(s, (counts.get(s) ?? 0) + 1);
      }
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  let mode = 16;
  let best = -1;
  for (const [s, c] of counts) {
    if (c > best || (c === best && s < mode)) {
      best = c;
      mode = s;
    }
  }
  return mode;
}

/** Collect TEXT hits with RELATIVE heading sizing + decorative-glyph dropping —
 *  the flat-path counterpart of collectTexts. A lone punctuation glyph (a giant
 *  decorative quote mark) is skipped so it can't win heading detection. */
function collectFlatTexts(
  node: RawFigmaNode,
  inButton: boolean,
  navFooter: boolean,
  skip: Set<string>,
  headingMin: number,
  out: TextHit[],
  budget: Budget,
): void {
  if (!isVis(node) || budget.n <= 0 || skip.has(node.id)) return;
  const within = inButton || isButtonNode(node);
  if (node.type === 'TEXT') {
    const raw = (node.characters ?? '').trim();
    if (!raw || !ALNUM_RE.test(raw)) return; // drop empty + decorative glyphs
    const text = raw.length > MAX_TEXT_LEN ? raw.slice(0, MAX_TEXT_LEN) : raw;
    const size = node.style?.fontSize ?? 16;
    const weight = node.style?.fontWeight ?? 400;
    let role: FigmaTextRole;
    if (within) role = 'button';
    else if (navFooter && text.length <= SHORT_TEXT && size < headingMin) role = 'link';
    else if (size >= headingMin) role = 'heading';
    else if (size >= headingMin * 0.8 && weight >= HEADING_MIN_WEIGHT) role = 'subheading';
    else role = 'body';
    const segments =
      role === 'heading' || role === 'subheading' ? textSegments(node, text) : undefined;
    out.push({ text, role, y: yOf(node), x: xOf(node), size, ...(segments ? { segments } : {}) });
    budget.n -= 1;
    return;
  }
  for (const c of node.children ?? []) {
    collectFlatTexts(c, within, navFooter, skip, headingMin, out, budget);
  }
}

/** Normalize a node name for repeat detection (strip trailing index/suffix). */
function normName(n: RawFigmaNode): string {
  return (n.name ?? '').toLowerCase().replace(/[\s\d:_\-#]+$/g, '').trim();
}

/** The largest group (≥2) of sibling blocks that read as repeated cards — same
 *  normalized name (the 4 "Project" frames) — returned in visual order. Unlike
 *  findItemGroup this matches by NAME so cards whose copy differs in length
 *  (and thus textProfile) still group. */
function findRepeatedCards(nodes: RawFigmaNode[]): RawFigmaNode[] {
  const byName = new Map<string, RawFigmaNode[]>();
  for (const n of nodes) {
    if (n.type === 'TEXT' || !hasText(n)) continue;
    const k = normName(n) || n.type || '';
    const arr = byName.get(k);
    if (arr) arr.push(n);
    else byName.set(k, [n]);
  }
  let best: RawFigmaNode[] = [];
  for (const grp of byName.values()) if (grp.length >= 2 && grp.length > best.length) best = grp;
  return [...best].sort((a, b) => {
    const ra = Math.round(yOf(a) / 8);
    const rb = Math.round(yOf(b) / 8);
    return ra !== rb ? ra - rb : xOf(a) - xOf(b);
  });
}

function buildBandSection(
  blocks: RawFigmaNode[],
  bandIdx: number,
  opts: Opts,
  headingMin: number,
  budget: Budget,
): FigmaContentSection | null {
  if (blocks.length === 0) return null;
  const cards = findRepeatedCards(blocks);
  const cardIds = new Set(cards.map((c) => c.id));
  const items: FigmaContentItem[] = cards.map((c) => {
    const hits: TextHit[] = [];
    collectFlatTexts(c, false, false, new Set(), headingMin, hits, budget);
    hits.sort(readingOrder);
    const img = sectionImage(c, opts);
    const item: FigmaContentItem = { texts: hits.map(toContentText) };
    if (img) item.imageUrl = img;
    return item;
  });

  const hits: TextHit[] = [];
  for (const b of blocks) {
    if (cardIds.has(b.id)) continue;
    collectFlatTexts(b, false, false, new Set(), headingMin, hits, budget);
  }
  hits.sort(readingOrder);

  // eyebrow: a short lead-in above the first heading.
  const firstHeadingIdx = hits.findIndex((t) => t.role === 'heading');
  if (hits.length > 1 && firstHeadingIdx > 0 && hits[0]!.text.length <= SHORT_TEXT && hits[0]!.role !== 'button') {
    hits[0]!.role = 'eyebrow';
  }
  const texts = hits.map(toContentText);

  // First real (non-card) image in the band → a section illustration (inline).
  let img: string | undefined;
  for (const b of blocks) {
    if (cardIds.has(b.id)) continue;
    const u = sectionImage(b, opts);
    if (u) {
      img = u;
      break;
    }
  }

  let kind: FigmaContentSection['kind'];
  const titleText = (texts.find((t) => t.role === 'heading')?.text ?? '').toLowerCase();
  const hasHeading = texts.some((t) => t.role === 'heading');
  if (bandIdx === 0) kind = 'hero';
  else if (items.length >= 2) kind = 'features';
  else if (/testimonial|review|what .*say|kind words/.test(titleText)) kind = 'testimonial';
  else if (img && hasHeading) kind = 'split'; // text + side illustration (about)
  else kind = 'generic';

  const layout: FigmaContentSection['layout'] = items.length >= 3 ? 'grid' : 'vstack';
  const section: FigmaContentSection = { id: blocks[0]!.id, kind, texts, items, layout };
  if (img) {
    section.imageUrl = img;
    section.imageMode = 'inline'; // flat-path section images are side illustrations, not backdrops
  }
  return section;
}

/** Rebuild logical sections from a flat/fragmented frame (engaged by the
 *  outcome-based gate in buildFigmaContent). Returns [] to signal "couldn't
 *  reconstruct — use the default path". */
function reconstructFlat(root: RawFigmaNode, opts: Opts, budget: Budget): FigmaContentSection[] {
  const bodySize = pageBodySize(root);
  // Heading threshold RELATIVE to the design's own body size — the artboard may be
  // authored at any scale (these templates are ~295px wide, so their "headings"
  // are only ~7px over ~3px body). An absolute px floor (was 12) missed every
  // section heading on small artboards, collapsing the rebuild into one band.
  const headingMin = Math.max(bodySize * 1.4, 6);
  const blocks = vChildren(root)
    .filter((c) => !isDecoration(c))
    .sort((a, b) => yOf(a) - yOf(b));
  if (blocks.length < 3) return [];

  const titleSize = (n: RawFigmaNode): number => {
    let m = 0;
    const visit = (x: RawFigmaNode): void => {
      if (!isVis(x)) return;
      if (x.type === 'TEXT') {
        const t = (x.characters ?? '').trim();
        // Headlines run long ("Write a headlines to engage your customers or
        // explain your value"); a 60-char cap missed them, so the hero headline
        // fell before the first anchor and was swept into the nav. 110 still
        // excludes body paragraphs (which are longer).
        if (t.length >= 2 && t.length <= 110 && ALNUM_RE.test(t)) m = Math.max(m, x.style?.fontSize ?? 0);
      }
      for (const c of x.children ?? []) visit(c);
    };
    visit(n);
    return m;
  };

  const lastIdx = blocks.length - 1;
  const anchorIdx = blocks
    .map((b, i) => (titleSize(b) >= headingMin ? i : -1))
    .filter((i) => i >= 0 && i !== lastIdx);
  if (anchorIdx.length === 0) return [];

  const firstAnchor = anchorIdx[0]!;
  const footerBlock = blocks[lastIdx]!;

  const bandRange = (a: number): [number, number] => {
    const start = yOf(blocks[anchorIdx[a]!]!);
    const end = a + 1 < anchorIdx.length ? yOf(blocks[anchorIdx[a + 1]!]!) : yOf(footerBlock);
    return [start, end];
  };
  const bestBand = (b: RawFigmaNode): number => {
    const y0 = yOf(b);
    const y1 = y0 + heightOf(b);
    let best = 0;
    let bestOv = -Infinity;
    for (let a = 0; a < anchorIdx.length; a++) {
      const [s, e] = bandRange(a);
      const ov = Math.min(y1, e) - Math.max(y0, s);
      if (ov > bestOv) {
        bestOv = ov;
        best = a;
      }
    }
    return best;
  };

  const sections: FigmaContentSection[] = [];

  // nav — the blocks before the first heading anchor.
  const navBlocks = blocks.slice(0, firstAnchor);
  if (navBlocks.length) {
    const hits: TextHit[] = [];
    for (const nb of navBlocks) collectFlatTexts(nb, false, true, new Set(), headingMin, hits, budget);
    hits.sort(readingOrder);
    if (hits.length) {
      sections.push({
        id: navBlocks[0]!.id,
        kind: 'nav',
        layout: 'hstack',
        items: [],
        texts: hits.map((h) => ({
          role: h.role === 'button' || NAV_CTA_RE.test(h.text) ? 'button' : 'link',
          text: h.text,
        })),
      });
    }
  }

  // content bands.
  for (let a = 0; a < anchorIdx.length; a++) {
    const bandBlocks = blocks.filter((b, i) => i >= firstAnchor && i !== lastIdx && bestBand(b) === a);
    const sec = buildBandSection(bandBlocks, a, opts, headingMin, budget);
    if (sec) sections.push(sec);
  }

  // footer — the last block.
  if (footerBlock.id !== blocks[firstAnchor]!.id) {
    const hits: TextHit[] = [];
    collectFlatTexts(footerBlock, false, true, new Set(), headingMin, hits, budget);
    hits.sort(readingOrder);
    if (hits.length) {
      sections.push({ id: footerBlock.id, kind: 'footer', layout: 'vstack', items: [], texts: hits.map(toContentText) });
    }
  }

  return sections;
}

function maxCornerRadius(n: RawFigmaNode): number {
  let m = typeof n.cornerRadius === 'number' ? n.cornerRadius : 0;
  for (const c of n.children ?? []) m = Math.max(m, maxCornerRadius(c));
  return m;
}

/** Median pill-ratio (radius / half-height, capped at 1) over the design's
 *  button-like nodes. 1 → fully pill (rounded-full), ~0 → square. The radius
 *  often lives on a "BG" rect CHILD, so we take the subtree max. */
function pageButtonRadius(root: RawFigmaNode): number | undefined {
  const ratios: number[] = [];
  const visit = (n: RawFigmaNode): void => {
    if (!isVis(n)) return;
    if (isButtonNode(n) || /\b(button|btn|cta)\b/i.test(n.name ?? '')) {
      const h = heightOf(n);
      const r = maxCornerRadius(n);
      if (h > 4 && r > 0) ratios.push(Math.min(r / (h / 2), 1));
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  if (!ratios.length) return undefined;
  ratios.sort((a, b) => a - b);
  return ratios[Math.floor(ratios.length / 2)];
}

/** Median corner-radius RATIO (radius / width) over the design's card frames —
 *  drives the emitter's card rounding (cards aren't pills, so measure vs width). */
function pageCardRadius(root: RawFigmaNode): number | undefined {
  const ratios: number[] = [];
  const visit = (n: RawFigmaNode): void => {
    if (!isVis(n)) return;
    const w = n.absoluteBoundingBox?.width ?? 0;
    const r = typeof n.cornerRadius === 'number' ? n.cornerRadius : 0;
    if (/\b(card|project|item|tile|box)\b/i.test(n.name ?? '') && w > 40 && r > 0 && hasText(n)) {
      ratios.push(r / w);
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  if (!ratios.length) return undefined;
  ratios.sort((a, b) => a - b);
  return ratios[Math.floor(ratios.length / 2)];
}

/** Unwrap a single dominant content WRAPPER: many designs nest their whole page
 *  inside one group/frame (so the page frame has just that wrapper + a little
 *  decoration). Splice such a wrapper's children up to the top so the real
 *  sections are visible. Repeats a few levels; preserves any sibling nav/footer.
 *  Only fires when one child holds the BULK (≥60%) of the page text — a frame
 *  that merely has a few texts is a real section, not a wrapper. */
const WRAPPER_TYPES = new Set(['GROUP', 'FRAME', 'INSTANCE', 'COMPONENT', 'SECTION']);
function unwrapDominantWrappers(children: RawFigmaNode[]): RawFigmaNode[] {
  let cur = children;
  for (let pass = 0; pass < 4; pass++) {
    const total = cur.reduce((s, c) => s + countTexts(c), 0);
    if (total < 6) break;
    let changed = false;
    const out: RawFigmaNode[] = [];
    for (const c of cur) {
      const kids = vChildren(c);
      const ct = countTexts(c);
      if (WRAPPER_TYPES.has(c.type ?? '') && kids.length >= 3 && ct >= total * 0.6 && ct >= 6) {
        out.push(...kids);
        changed = true;
      } else {
        out.push(c);
      }
    }
    if (!changed) break;
    cur = out;
  }
  return cur;
}

/** The re-hosted SVG URL of the brand logo: the topmost node named
 *  logo / brand-logo / wordmark that has an exported asset. */
function pageLogo(root: RawFigmaNode, opts: Opts): string | undefined {
  let best: { url: string; y: number } | undefined;
  const visit = (n: RawFigmaNode): void => {
    if (!isVis(n)) return;
    if (/\b(brand[\s-]?logo|^logo$|wordmark)\b/i.test(n.name ?? '')) {
      const url = opts.assetUrlByNodeId.get(n.id);
      if (url && (!best || yOf(n) < best.y)) best = { url, y: yOf(n) };
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return best?.url;
}

/**
 * Build the ordered, deterministic page model from the raw frame tree.
 */
export function buildFigmaContent(root: RawFigmaNode, opts: Opts): FigmaPageContent {
  const frameName = root?.name ?? '';
  const background = pageBackground(root);
  const buttonRadius = pageButtonRadius(root);
  const cardRadius = pageCardRadius(root);
  const logoUrl = pageLogo(root, opts);
  const withBg = (p: FigmaPageContent): FigmaPageContent => ({
    ...p,
    ...(background ? { background } : {}),
    ...(buttonRadius !== undefined ? { buttonRadius } : {}),
    ...(cardRadius !== undefined ? { cardRadius } : {}),
    ...(logoUrl ? { logoUrl } : {}),
  });
  try {
    const rawChildren = vChildren(root);
    if (rawChildren.length === 0) return withBg({ frameName, sections: [] });

    // Unwrap a single dominant content container (the whole page nested in one
    // group), so the real sections become top-level. Keeps `root` for theme.
    const unwrapped = unwrapDominantWrappers(rawChildren);
    const sectionRoot: RawFigmaNode =
      unwrapped.length === rawChildren.length && unwrapped.every((c, i) => c === rawChildren[i])
        ? root
        : ({ ...root, children: unwrapped } as RawFigmaNode);
    const children = vChildren(sectionRoot);

    const budget: Budget = { n: MAX_TEXTS };

    const ordered = [...children].sort((a, b) => yOf(a) - yOf(b)).slice(0, MAX_SECTIONS);

    const extracted = ordered
      .map((sec, i) => extractSection(sec, i, ordered.length, opts, budget))
      .filter((x): x is { section: FigmaContentSection; maxSize: number } => x !== null);

    // Hero: the biggest-heading non-items section (a generic/cta candidate),
    // excluding the nav (first) and footer (last). The hero's headline is the
    // largest type on the page, so this reliably distinguishes it from a real
    // late CTA that shares the heading+button shape.
    let heroIdx = -1;
    let heroSize = 0;
    const last = extracted.length - 1;
    extracted.forEach((e, idx) => {
      const k = e.section.kind;
      if (
        (k === 'generic' || k === 'cta') &&
        idx !== 0 &&
        idx !== last &&
        e.maxSize > heroSize
      ) {
        heroSize = e.maxSize;
        heroIdx = idx;
      }
    });
    if (heroIdx >= 0 && heroSize >= HEADING_MIN_FONT_SIZE) {
      extracted[heroIdx]!.section.kind = 'hero';
    }

    const defaultSections = normalizeSections(extracted.map((e) => e.section));

    // Flat/fragmented frame → the per-child path above shattered it into many
    // sparse single-text slivers (the logical sections were never grouped into
    // frames). Detect that OUTCOME (not a structural guess — a well-structured
    // frame with rich item-groups produces ZERO sparse generics) and rebuild
    // real sections from heading-anchored y-bands instead.
    const countThin = (secs: FigmaContentSection[]): number =>
      secs.filter((s) => s.kind === 'generic' && s.items.length === 0 && s.texts.length <= 2).length;
    // Total content carried by a section set — copy + item groups + images. The
    // rebuild must not be kept if it DROPS content (e.g. flattens a photo gallery
    // and loses its items/images); a rebuild that merely re-groups the same
    // content into fewer, cleaner sections keeps ~the same richness.
    const richness = (secs: FigmaContentSection[]): number =>
      secs.reduce(
        (n, s) =>
          n +
          s.texts.length +
          s.items.length +
          (s.imageUrl ? 1 : 0) +
          s.items.reduce((m, it) => m + it.texts.length + (it.imageUrl ? 1 : 0), 0),
        0,
      );
    const defThin = countThin(defaultSections);
    // Try the heading-anchored rebuild whenever the per-child path came out thin
    // (many sparse generic slivers), and KEEP it only if it's genuinely less
    // fragmented — a self-correcting gate that needs no structural guess and
    // can't regress a well-structured design (whose default has ~0 thin sections).
    if (defThin >= 2 && children.length >= 6) {
      const flat = reconstructFlat(sectionRoot, opts, { n: MAX_TEXTS });
      // Keep the rebuild only when it is genuinely less fragmented AND does not
      // drop content (a rebuild that flattens a photo gallery loses items/images
      // → lower richness → rejected, so the default path's gallery is preserved).
      if (
        flat.length >= 3 &&
        countThin(flat) < defThin &&
        richness(flat) >= richness(defaultSections) * 0.8
      ) {
        return withBg({ frameName, sections: flat });
      }
    }

    return withBg({ frameName, sections: defaultSections });
  } catch {
    return withBg({ frameName, sections: [] });
  }
}
