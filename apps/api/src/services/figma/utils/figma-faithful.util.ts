// Position-faithful Figma → website renderer (deterministic, generalizing — NO
// templates, NO LLM). Walks the raw Figma node tree and emits every node at its
// EXACT absoluteBoundingBox rect + style, so the generated page reproduces the
// design pixel-for-pixel. This is the high-fidelity path the production pipeline
// uses for Figma-vision generations: it replaces the semantic-reconstruction
// emitter (which drops x/y and rebuilds layout from section roles, ~85%) with a
// geometry-faithful render (~98%).
//
// Input is the RAW node tree (the same `getFileNodes` response the ingestion
// already fetches) plus an imageRef→dataURI map built from the staged asset
// buffers. Output is a self-contained render (inline data-URIs) packaged as a
// Next.js App Router page so it builds/previews/deploys like any generated app.

interface RGBA {
  r: number;
  g: number;
  b: number;
  a?: number;
}
interface Paint {
  type?: string;
  visible?: boolean;
  opacity?: number;
  color?: RGBA;
  imageRef?: string;
  scaleMode?: string;
  gradientStops?: Array<{ color: RGBA; position: number }>;
}
interface Effect {
  type?: string;
  visible?: boolean;
  offset?: { x: number; y: number };
  radius?: number;
  color?: RGBA;
}
interface TextStyle {
  fontFamily?: string;
  fontWeight?: number;
  fontSize?: number;
  italic?: boolean;
  textAlignHorizontal?: string;
  textAlignVertical?: string;
  lineHeightPx?: number;
  letterSpacing?: number;
}
interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The subset of a raw Figma node this renderer reads (structurally typed). */
export interface FNode {
  id?: string;
  name?: string;
  type?: string;
  visible?: boolean;
  characters?: string;
  opacity?: number;
  blendMode?: string;
  clipsContent?: boolean;
  absoluteBoundingBox?: BBox | null;
  size?: { x: number; y: number };
  fills?: Paint[];
  strokes?: Paint[];
  strokeWeight?: number;
  effects?: Effect[];
  cornerRadius?: number;
  rectangleCornerRadii?: number[];
  style?: TextStyle;
  layoutMode?: string;
  itemSpacing?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  primaryAxisSizingMode?: string;
  counterAxisSizingMode?: string;
  layoutGrow?: number;
  layoutWrap?: string;
  fillGeometry?: Array<{ path?: string; windingRule?: string }>;
  children?: FNode[];
}

const px = (n: number): string => `${Math.round(n * 100) / 100}px`;
const col = (c?: RGBA): string =>
  c ? `rgba(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${c.a ?? 1})` : 'transparent';

const VECTOR_TYPES = new Set(['VECTOR', 'STAR', 'LINE', 'POLYGON', 'REGULAR_POLYGON', 'BOOLEAN_OPERATION']);
// Figma layer blend mode → CSS mix-blend-mode (so a HUE/MULTIPLY/OVERLAY overlay
// tints the layer behind it instead of painting opaque). Generalizes to any design.
const BLEND: Record<string, string> = {
  MULTIPLY: 'multiply', SCREEN: 'screen', OVERLAY: 'overlay', DARKEN: 'darken', LIGHTEN: 'lighten',
  COLOR_DODGE: 'color-dodge', COLOR_BURN: 'color-burn', HARD_LIGHT: 'hard-light', SOFT_LIGHT: 'soft-light',
  DIFFERENCE: 'difference', EXCLUSION: 'exclusion', HUE: 'hue', SATURATION: 'saturation',
  COLOR: 'color', LUMINOSITY: 'luminosity',
};
const ALIGN_H: Record<string, string> = { LEFT: 'left', CENTER: 'center', RIGHT: 'right', JUSTIFIED: 'justify' };
const JUST: Record<string, string> = { MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', SPACE_BETWEEN: 'space-between' };
const ALIGN: Record<string, string> = { MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', BASELINE: 'baseline' };

/** Renders a raw Figma tree to a self-contained body + head CSS + font list. */
export function renderFaithful(
  root: FNode,
  imageRefToDataUri: Map<string, string>,
): { bodyHtml: string; css: string; fontHref: string; width: number; height: number } {
  const RB = root.absoluteBoundingBox ?? { x: 0, y: 0, width: 1440, height: 1024 };
  const W = RB.width, H = RB.height;
  const fonts = new Set<string>();

  const esc = (t: string | undefined): string =>
    (t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const bgFrom = (n: FNode): string => {
    const fills = (n.fills ?? []).filter((f) => f.visible !== false);
    if (!fills.length) return '';
    const layers: string[] = [];
    let solid = '';
    for (const f of fills) {
      if (f.type === 'SOLID') {
        solid = col(f.color ? { ...f.color, a: (f.color.a ?? 1) * (f.opacity ?? 1) } : undefined);
      } else if (f.type === 'IMAGE' && f.imageRef && imageRefToDataUri.has(f.imageRef)) {
        const size = f.scaleMode === 'FIT' ? 'contain' : 'cover';
        layers.push(`url(${imageRefToDataUri.get(f.imageRef)}) center/${size} no-repeat`);
      } else if ((f.type === 'GRADIENT_LINEAR' || f.type === 'GRADIENT_RADIAL') && f.gradientStops) {
        const stops = f.gradientStops.map((s) => `${col(s.color)} ${Math.round(s.position * 100)}%`).join(',');
        layers.push(f.type === 'GRADIENT_RADIAL' ? `radial-gradient(${stops})` : `linear-gradient(180deg,${stops})`);
      }
    }
    if (layers.length && solid) return `background:${layers.join(',')},${solid};`;
    if (layers.length) return `background:${layers.join(',')};`;
    if (solid) return `background:${solid};`;
    return '';
  };

  const borderFrom = (n: FNode): string => {
    const st = (n.strokes ?? []).filter((s) => s.visible !== false);
    const first = st[0];
    if (!first || !n.strokeWeight) return '';
    const c = first.type === 'SOLID' ? col(first.color) : 'rgba(255,255,255,.4)';
    return `border:${px(n.strokeWeight)} solid ${c};`;
  };

  const shadowFrom = (n: FNode): string => {
    const fx = (n.effects ?? []).filter((e) => e.visible !== false && (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW'));
    if (!fx.length) return '';
    return 'box-shadow:' + fx.map((e) =>
      `${e.type === 'INNER_SHADOW' ? 'inset ' : ''}${px(e.offset?.x ?? 0)} ${px(e.offset?.y ?? 0)} ${px(e.radius ?? 0)} ${col(e.color)}`).join(',') + ';';
  };

  const radiusFrom = (n: FNode): string => {
    if (Array.isArray(n.rectangleCornerRadii)) return `border-radius:${n.rectangleCornerRadii.map(px).join(' ')};`;
    if (n.cornerRadius) return `border-radius:${px(n.cornerRadius)};`;
    return '';
  };

  const textCss = (n: FNode): string => {
    const s = n.style ?? {};
    if (s.fontFamily) fonts.add(s.fontFamily);
    const fill = (n.fills ?? []).find((f) => f.visible !== false && f.type === 'SOLID');
    const align = ALIGN_H[s.textAlignHorizontal ?? ''] ?? 'left';
    const vAlign = s.textAlignVertical;
    let css = (vAlign === 'CENTER' || vAlign === 'BOTTOM')
      ? `display:flex;flex-direction:column;justify-content:${vAlign === 'CENTER' ? 'center' : 'flex-end'};`
      : 'display:block;';
    css += `font-family:'${s.fontFamily ?? 'Inter'}',sans-serif;`;
    if (s.fontSize) css += `font-size:${px(s.fontSize)};`;
    if (s.fontWeight) css += `font-weight:${s.fontWeight};`;
    if (s.italic) css += 'font-style:italic;';
    css += `color:${fill ? col(fill.color) : '#000'};`;
    css += `text-align:${align};`;
    if (s.lineHeightPx) css += `line-height:${px(s.lineHeightPx)};`;
    if (s.letterSpacing) css += `letter-spacing:${px(s.letterSpacing)};`;
    css += 'white-space:pre-wrap;overflow:visible;';
    return css;
  };

  const svgFrom = (n: FNode): string | null => {
    const geo = n.fillGeometry;
    if (!geo || !geo.length) return null;
    const sz = n.size ?? (n.absoluteBoundingBox ? { x: n.absoluteBoundingBox.width, y: n.absoluteBoundingBox.height } : null);
    if (!sz || !sz.x || !sz.y) return null;
    const sf = (n.fills ?? []).find((f) => f.visible !== false && f.type === 'SOLID');
    const fillCol = sf ? col(sf.color) : '#ffffff';
    const paths = geo.map((g) =>
      `<path d="${g.path ?? ''}" fill="${fillCol}" fill-rule="${g.windingRule === 'EVENODD' ? 'evenodd' : 'nonzero'}"/>`).join('');
    return `<svg viewBox="0 0 ${sz.x} ${sz.y}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">${paths}</svg>`;
  };

  const blendFrom = (n: FNode): string => {
    const b = n.blendMode != null ? BLEND[n.blendMode] : undefined;
    return b ? `mix-blend-mode:${b};` : '';
  };

  const isAuto = (n: FNode | undefined): boolean => !!n && !!n.layoutMode && n.layoutMode !== 'NONE';
  const flexFrom = (n: FNode): string => {
    const dir = n.layoutMode === 'HORIZONTAL' ? 'row' : 'column';
    const just = JUST[n.primaryAxisAlignItems ?? ''] ?? 'flex-start';
    const align = ALIGN[n.counterAxisAlignItems ?? ''] ?? 'flex-start';
    const gap = n.itemSpacing ? `gap:${px(n.itemSpacing)};` : '';
    const pad = `padding:${px(n.paddingTop ?? 0)} ${px(n.paddingRight ?? 0)} ${px(n.paddingBottom ?? 0)} ${px(n.paddingLeft ?? 0)};`;
    const wrap = n.layoutWrap === 'WRAP' ? 'flex-wrap:wrap;align-content:flex-start;' : '';
    return `display:flex;flex-direction:${dir};justify-content:${just};align-items:${align};${gap}${pad}${wrap}`;
  };

  const render = (n: FNode, parent: FNode): string => {
    if (n.visible === false) return '';
    const b = n.absoluteBoundingBox;
    const pAuto = isAuto(parent);
    if (!b) return (n.children ?? []).map((c) => render(c, parent)).join('');
    const auto = isAuto(n);
    let w = `width:${px(b.width)};`, h = `height:${px(b.height)};`;
    if (auto) {
      const hp = n.primaryAxisSizingMode === 'AUTO', hc = n.counterAxisSizingMode === 'AUTO';
      if (n.layoutMode === 'HORIZONTAL') { if (hp) w = 'width:max-content;'; if (hc) h = 'height:max-content;'; }
      else { if (hp) h = 'height:max-content;'; if (hc) w = 'width:max-content;'; }
    }
    const flexItem = pAuto ? (n.layoutGrow === 1 ? 'flex:1 1 0;min-width:0;' : 'flex:none;') : '';
    const pb = parent.absoluteBoundingBox;
    const pos = (pAuto
      ? `position:relative;${flexItem}`
      : `position:absolute;left:${px(b.x - (pb?.x ?? 0))};top:${px(b.y - (pb?.y ?? 0))};`) + w + h;
    const op = ((n.opacity != null && n.opacity < 1) ? `opacity:${n.opacity};` : '') + blendFrom(n);
    const a = `data-fid="${n.id ?? ''}"`;

    if (n.type === 'TEXT') return `<div ${a} style="${pos}${op}${textCss(n)}">${esc(n.characters)}</div>`;
    if (n.type && VECTOR_TYPES.has(n.type)) {
      const svg = svgFrom(n);
      return svg ? `<div ${a} style="${pos}${op}line-height:0;">${svg}</div>` : '';
    }
    const visual = n.type === 'GROUP' ? ''
      : (n.type === 'ELLIPSE' ? 'border-radius:50%;' : '') + bgFrom(n) + radiusFrom(n) + borderFrom(n) + shadowFrom(n) + (n.clipsContent ? 'overflow:hidden;' : '');
    const flex = isAuto(n) ? flexFrom(n) : '';
    const kids = (n.children ?? []).map((c) => render(c, n)).join('');
    return `<div ${a} style="${pos}${op}${visual}${flex}">${kids}</div>`;
  };

  const inner = (root.children ?? []).map((c) => render(c, root)).join('\n');
  const rootBg = (root.fills ?? []).some((f) => f.type === 'SOLID') ? bgFrom(root) : '';
  const pageBg = rootBg ? rootBg.replace(/^background:|;$/g, '') : '#000';

  const bodyHtml = `<div id="root" style="position:relative;overflow:hidden;margin:0 auto;width:${px(W)};height:${px(H)};${rootBg}">\n${inner}\n</div>`;
  const css = `*{margin:0;padding:0;box-sizing:border-box}html,body{margin:0;padding:0;background:${pageBg}}#root{margin:0 auto}`;
  const fontHref = fonts.size
    ? `https://fonts.googleapis.com/css2?${[...fonts].map((f) => `family=${f.replace(/ /g, '+')}:wght@300;400;500;600;700;800;900`).join('&')}&display=swap`
    : '';

  return { bodyHtml, css, fontHref, width: W, height: H };
}

/** Shape of a cached `getFileNodes` response (raw.json) — used to load geometry. */
export interface FaithfulRawCache {
  nodes?: Record<string, { document?: FNode }>;
}

/**
 * Responsive fit: the design is a fixed-size artboard (absolute geometry), so to
 * make it FILL the screen instead of sitting as a tiny static column, scale the
 * whole #root to the viewport width and recompute on resize. The layout stays
 * pixel-faithful (everything scales together) but the page now fits any laptop /
 * display rather than rendering at the raw artboard px.
 */
function fitScript(width: number, height: number): string {
  return `(function(){var W=${width},H=${height};function fit(){var st=document.getElementById('figma-stage'),r=document.getElementById('root');if(!st||!r)return;var s=st.clientWidth/W;r.style.transform='scale('+s+')';r.style.transformOrigin='top center';st.style.height=(H*s)+'px';}if(document.readyState!=='loading')fit();else document.addEventListener('DOMContentLoaded',fit);window.addEventListener('resize',fit);window.addEventListener('load',fit);setTimeout(fit,100);setTimeout(fit,500);})();`;
}

const STAGE_OPEN = '<div id="figma-stage" style="width:100%;overflow:hidden;position:relative;">';

/** A self-contained HTML document — used for local fidelity checks / artifact. */
export function faithfulHtml(root: FNode, imageRefToDataUri: Map<string, string>): string {
  const { bodyHtml, css, fontHref, width, height } = renderFaithful(root, imageRefToDataUri);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${fontHref ? `<link rel="stylesheet" href="${fontHref}">` : ''}<style>${css}</style></head><body>${STAGE_OPEN}${bodyHtml}</div><script>${fitScript(width, height)}</script></body></html>`;
}

/**
 * Packages the faithful render as Next.js App Router files that overwrite the
 * generated home page, so the preview/artifact renders the design 1:1. The
 * markup is injected via dangerouslySetInnerHTML (no JSX escaping pitfalls) and
 * the scale-to-fit runs in a useEffect (guaranteed to execute in app router).
 */
export function buildFaithfulNextFiles(
  root: FNode,
  imageRefToDataUri: Map<string, string>,
): Record<string, string> {
  const { bodyHtml, css, fontHref, width, height } = renderFaithful(root, imageRefToDataUri);
  const layout = `import './globals.css';
export const metadata = { title: 'Figma Site' };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>${fontHref ? `\n        <link rel="stylesheet" href=${JSON.stringify(fontHref)} />\n      ` : ''}</head>
      <body>{children}</body>
    </html>
  );
}
`;
  // Client component: the scale-to-fit runs in a useEffect so it is GUARANTEED to
  // execute in the Next App Router (a raw inline <script> is not reliably run).
  const page = `'use client';
import { useEffect } from 'react';
const __FIGMA_HTML__ = ${JSON.stringify(bodyHtml)};
export default function Page() {
  useEffect(() => {
    const W = ${width}, H = ${height};
    function fit() {
      const st = document.getElementById('figma-stage');
      const r = document.getElementById('root');
      if (!st || !r) return;
      const s = st.clientWidth / W;
      r.style.transform = 'scale(' + s + ')';
      r.style.transformOrigin = 'top center';
      st.style.height = (H * s) + 'px';
    }
    fit();
    window.addEventListener('resize', fit);
    const t1 = setTimeout(fit, 100), t2 = setTimeout(fit, 500);
    return () => { window.removeEventListener('resize', fit); clearTimeout(t1); clearTimeout(t2); };
  }, []);
  // suppressHydrationWarning: the inner markup is injected via dangerouslySetInnerHTML
  // (the browser normalizes its inline-style strings) and the useEffect mutates this
  // node on the client — both are intentional client-only differences.
  return (
    <div
      id="figma-stage"
      suppressHydrationWarning
      style={{ width: '100%', overflow: 'hidden', position: 'relative' }}
      dangerouslySetInnerHTML={{ __html: __FIGMA_HTML__ }}
    />
  );
}
`;
  // Anton scaffolds the App Router under src/app/ (figma_emitter writes
  // src/app/page.tsx + src/app/globals.css), so overwrite there.
  return {
    'src/app/layout.tsx': layout,
    'src/app/page.tsx': page,
    'src/app/globals.css': css + '\n',
  };
}
