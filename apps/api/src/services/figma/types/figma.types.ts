// Figma integration types — the FigmaContext data contract (figma-context.json
// version "1"), DB row types, and raw Figma REST API response shapes.
//
// FigmaContext is THE cross-repo spine: core-services produces it once per
// generation and stages it at /app/.figma/figma-context.json; the Anton/DAX
// pipelines consume it. Keep it engine-neutral and < ~100 KB (skeleton +
// tokens; deep node detail is fetched on demand via /internal/figma/node).

// ─── figma-context.json schema (version "1") ────────────────────────────────

export interface FigmaContextSource {
  fileKey: string;
  /** Colon form, e.g. "1:23" (REST canonical — never the dash URL form). */
  nodeId: string;
  frameName: string;
  /** Figma file version — for cache/version polling. */
  fileVersion: string;
  /** ISO timestamp of when the context was fetched. */
  fetchedAt: string;
}

export interface FigmaReferenceImage {
  /** OUR re-hosted URL (never a raw Figma S3 URL — those expire). */
  url: string;
  /** Path relative to /app inside the container, e.g. ".figma/assets/reference.png". */
  localPath: string;
  width: number;
  height: number;
  scale: number;
}

export interface FigmaColorToken {
  name: string;
  /** Hex value, e.g. "#1E40AF". */
  value: string;
  /** Number of nodes using this fill — higher = more authoritative. */
  usage: number;
}

export interface FigmaTypographyToken {
  name: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  lineHeight: number;
  letterSpacing: number;
}

export interface FigmaShadowToken {
  name: string;
  /** CSS box-shadow string, e.g. "0 1px 3px rgba(0,0,0,0.1)". */
  value: string;
}

export interface FigmaTokens {
  colors: FigmaColorToken[];
  typography: FigmaTypographyToken[];
  spacing: number[];
  radii: number[];
  shadows: FigmaShadowToken[];
  tailwindConfigHint: string;
}

/** Quick categorical layout hint for a node. */
export type FigmaLayoutIntent = 'vstack' | 'hstack' | 'grid' | 'freeform';

export type FigmaLayoutMode = 'vertical' | 'horizontal' | 'grid' | 'none';

export interface FigmaIrLayout {
  mode: FigmaLayoutMode;
  gap?: number;
  /** [top, right, bottom, left] — CSS order. */
  padding?: [number, number, number, number];
  align?: string;
  justify?: string;
  radius?: number;
}

export interface FigmaIrSize {
  width?: number;
  height?: number;
  /** Responsiveness hint, e.g. "max-w-screen-xl mx-auto". */
  responsive?: string;
}

/**
 * SLIM layout-tree node. NO absolute x/y coordinates anywhere — layout is
 * expressed via auto-layout semantics (mode/gap/padding/align/justify) only.
 * Leaf nodes may carry text/token/componentKey/asset. Subtrees beyond the
 * depth/node budget are omitted with childrenRef:"fetch-on-demand".
 */
export interface FigmaIrNode {
  id: string;
  /** Role tag: page|section|nav|card|button|heading|text|icon|image|list-item|frame... */
  role: string;
  name?: string;
  layoutIntent?: FigmaLayoutIntent;
  layout?: FigmaIrLayout;
  size?: FigmaIrSize;
  /** Text content for text-bearing leaves. */
  text?: string;
  /** Token reference (color or typography token name). */
  token?: string;
  /** Detected component key this node instantiates. */
  componentKey?: string;
  /** Re-hosted asset URL for icon/image leaves. */
  asset?: string;
  /** Repeated-sibling marker: this node repeats a detected component. */
  repeat?: { component: string; count: number };
  children?: FigmaIrNode[];
  /** Skeleton stops here; hydrate via POST /internal/figma/node. */
  childrenRef?: 'fetch-on-demand';
}

export interface FigmaComponentSpec {
  key: string;
  name: string;
  instances: number;
  props: Record<string, unknown>;
}

export interface FigmaAssetRef {
  /** Figma node id (icons) or image ref (image fills). */
  id: string;
  role: 'icon' | 'image';
  name: string;
  type: 'svg' | 'png';
  /** OUR re-hosted URL. */
  url: string;
  /** Path relative to /app inside the container, e.g. ".figma/assets/logo.svg". */
  localPath: string;
  width?: number;
  height?: number;
}

export interface FigmaResponsivenessHint {
  nodeId: string;
  fixedWidth?: number;
  suggestion?: string;
  note?: string;
}

export interface FigmaFontRef {
  family: string;
  source: 'google' | 'custom';
  weights: number[];
}

// ─── Deterministic page model (Figma→website template-fill) ──────────────────
export type FigmaTextRole =
  | 'eyebrow'
  | 'heading'
  | 'subheading'
  | 'body'
  | 'button'
  | 'link'
  | 'label';

/** A coloured run within a text — reproduces two-tone headings ("AI That Thinks
 *  <orange>Beneath the Surface.</orange>"). `color` is a hex; absent ⇒ inherit. */
export interface FigmaTextSegment {
  text: string;
  color?: string;
}

export interface FigmaContentText {
  role: FigmaTextRole;
  text: string;
  /** Present only when the text has >1 colour run (else render `text` plainly). */
  segments?: FigmaTextSegment[];
}

export interface FigmaContentItem {
  texts: FigmaContentText[];
  imageUrl?: string;
  /** Where this item's image sits relative to its copy (derived from geometry) —
   *  drives an alternating / side-by-side row instead of a stacked card. */
  imageSide?: 'left' | 'right' | 'top';
  /** The item's own solid background hex, when it is a coloured panel (e.g. a
   *  dark product row) rather than a bare card. */
  background?: string;
}

export interface FigmaContentSection {
  id: string;
  kind: 'nav' | 'hero' | 'steps' | 'features' | 'faq' | 'cta' | 'footer' | 'generic' | 'testimonial' | 'split';
  /** Section-level texts (not inside a repeated item group), in reading order. */
  texts: FigmaContentText[];
  /** Repeated sibling groups: steps, feature cards, FAQ rows, footer columns. */
  items: FigmaContentItem[];
  layout: 'vstack' | 'hstack' | 'grid';
  /** Section illustration / hero image, if any (re-hosted or Figma CDN URL). */
  imageUrl?: string;
  /** How `imageUrl` relates to the copy: 'background' = full-bleed backdrop with
   *  text layered on top (the image covers most of the section); 'inline' = a
   *  standalone illustration block. Absent when there is no image. */
  imageMode?: 'background' | 'inline';
  /** Which side the section image sits on (geometry-derived) — so a hero renders
   *  image-left/right/top exactly as designed, not an arbitrary guess. */
  imageSide?: 'left' | 'right' | 'top';
  /** The section's own solid background hex (its fill or a full-bleed child) — so
   *  the emitter reproduces dark bands / coloured panels instead of plain white. */
  background?: string;
  /** True when `items` are full-width stacked rows (each ≈ the section width),
   *  NOT a card grid — e.g. alternating image+text product rows. */
  itemsAreRows?: boolean;
}

export interface FigmaPageContent {
  frameName: string;
  /** The frame's root background colour (hex), when it has a solid fill. Lets
   *  the emitter pick a DARK vs LIGHT theme — token usage alone is misleading
   *  (white TEXT dominates a dark design, so it must not decide the theme). */
  background?: string;
  /** Dominant corner-radius RATIO (radius / element height) of the design's
   *  buttons and cards, so the emitter reproduces pill vs square shapes from the
   *  geometry instead of a hardcoded radius. Undefined when none detected. */
  buttonRadius?: number;
  cardRadius?: number;
  /** Re-hosted URL of the brand LOGO vector (an exported SVG of a node named
   *  "logo"/"brand-logo"), so the nav/footer render the real wordmark instead of
   *  a text approximation. */
  logoUrl?: string;
  sections: FigmaContentSection[];
}

/** The full figma-context.json payload (version "1"). */
export interface FigmaContext {
  version: '1';
  source: FigmaContextSource;
  referenceImage: FigmaReferenceImage | null;
  tokens: FigmaTokens;
  ir: FigmaIrNode;
  components: FigmaComponentSpec[];
  assets: FigmaAssetRef[];
  responsivenessHints: FigmaResponsivenessHint[];
  fonts: FigmaFontRef[];
  warnings: string[];
  /**
   * Every visible TEXT node's content, in document (reading) order — the
   * COMPLETE copy of the frame, independent of the depth-4 IR skeleton budget
   * (which prunes deep subtrees to fetch-on-demand stubs). Lets the engine feed
   * the model the exact headlines/labels/body it cannot reliably OCR from the
   * downscaled reference image. Capped to keep figma-context.json bounded.
   */
  textContent: string[];
  /**
   * Deterministic page model — ordered sections with EXACT copy grouped by role
   * + repeated item groups, tokens, and images. Source of truth for the
   * template-fill codegen that reproduces the design 1:1 without an LLM
   * rewriting the copy.
   */
  content: FigmaPageContent;
}

// ─── DB row types ────────────────────────────────────────────────────────────

export type FigmaConnectionStatus = 'active' | 'revoked';

export interface FigmaConnectionRecord {
  id: string;
  userId: string;
  figmaUserId: string | null;
  figmaHandle: string | null;
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string;
  expiresAt: Date;
  scopes: string;
  status: FigmaConnectionStatus;
  createdAt: Date;
  updatedAt: Date;
}

// ─── Raw Figma REST API shapes (subset we consume) ──────────────────────────

/** Raw node from GET /v1/files/:key/nodes. Loose on purpose — we prune hard. */
export interface RawFigmaNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  children?: RawFigmaNode[];
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number } | null;
  fills?: RawFigmaPaint[];
  strokes?: RawFigmaPaint[];
  cornerRadius?: number;
  rectangleCornerRadii?: number[];
  layoutMode?: 'HORIZONTAL' | 'VERTICAL' | 'NONE';
  itemSpacing?: number;
  paddingLeft?: number;
  paddingRight?: number;
  paddingTop?: number;
  paddingBottom?: number;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  layoutSizingHorizontal?: string;
  layoutSizingVertical?: string;
  characters?: string;
  /** Per-character style-override index (parallel to `characters`); 0 = base. */
  characterStyleOverrides?: number[];
  /** Override id → partial style; we read its `fills` for two-tone text runs. */
  styleOverrideTable?: Record<string, { fills?: RawFigmaPaint[] }>;
  style?: {
    fontFamily?: string;
    fontWeight?: number;
    fontSize?: number;
    lineHeightPx?: number;
    letterSpacing?: number;
  };
  effects?: Array<{
    type: string;
    visible?: boolean;
    color?: { r: number; g: number; b: number; a?: number };
    offset?: { x: number; y: number };
    radius?: number;
    spread?: number;
  }>;
  componentId?: string;
  /** Editor-only noise we always drop. */
  blendMode?: string;
  exportSettings?: unknown[];
  constraints?: unknown;
  strokeGeometry?: unknown;
  fillGeometry?: unknown;
}

export interface RawFigmaPaint {
  type: string;
  visible?: boolean;
  opacity?: number;
  color?: { r: number; g: number; b: number; a?: number };
  imageRef?: string;
  gradientStops?: Array<{ color: { r: number; g: number; b: number; a?: number }; position: number }>;
}

/** GET /v1/files/:key/nodes?ids=... */
export interface FigmaFileNodesResponse {
  name: string;
  version: string;
  lastModified?: string;
  nodes: Record<
    string,
    {
      document: RawFigmaNode;
      components?: Record<string, { key: string; name: string; description?: string }>;
      styles?: Record<string, { key: string; name: string; styleType: string }>;
    }
  >;
}

/** GET /v1/images/:key?ids=... */
export interface FigmaImagesResponse {
  err: string | null;
  images: Record<string, string | null>;
}

/** GET /v1/files/:key/images */
export interface FigmaImageFillsResponse {
  meta: { images: Record<string, string> };
}

/** GET /v1/me */
export interface FigmaMeResponse {
  id: string;
  handle: string;
  email?: string;
  img_url?: string;
}

/** POST /v1/oauth/token and /v1/oauth/refresh */
export interface FigmaOAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  user_id?: number | string;
  error?: string;
  message?: string;
}

// ─── Service-layer shapes ────────────────────────────────────────────────────

/** Result of parseFigmaUrl — fileKey + canonical colon-form nodeId. */
export interface ParsedFigmaUrl {
  fileKey: string;
  nodeId: string;
}

export type FigmaNodeInclude = 'layout' | 'styles' | 'text' | 'children' | 'effects';
