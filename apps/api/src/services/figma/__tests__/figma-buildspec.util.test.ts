// Unit tests for the FigmaBuildSpec builder + prompt renderer. Feeds a synthetic
// nav+hero+steps+footer frame through the REAL distiller (figmaFileToDesignContext)
// so the spec is exercised on a true FigmaContext, then asserts: design-system
// tokens + roles, dark/light theme detection, the multi-page plan inferred from
// nav links (CTAs/brand excluded), and that the injectable prompt block carries
// the EXACT copy verbatim, the tokens, the routes, and the no-hype rule.

import { describe, it, expect } from 'vitest';
import {
  buildFigmaBuildSpec,
  derivePages,
  renderFigmaBuildSpecPrompt,
} from '../utils/figma-buildspec.util.js';
import { figmaFileToDesignContext } from '../utils/figma-transform.util.js';
import type { FigmaContext, FigmaFileNodesResponse, RawFigmaNode } from '../types/figma.types.js';

// ─── Fixture builders ─────────────────────────────────────────────────────────

let idc = 0;
const id = (): string => `n${idc++}`;

const ORANGE = { r: 1, g: 0.478, b: 0.24 }; // #FF7A3D — saturated → brand-primary
const DARK = { r: 0.043, g: 0.043, b: 0.06 }; // #0B0B0F — near-black backdrop

function text(characters: string, fontSize: number, y: number, x = 0, fontWeight = 400): RawFigmaNode {
  return {
    id: id(),
    name: characters.slice(0, 12),
    type: 'TEXT',
    characters,
    style: { fontFamily: 'Inter', fontSize, fontWeight, lineHeightPx: Math.round(fontSize * 1.3) },
    absoluteBoundingBox: { x, y, width: 200, height: fontSize + 4 },
  } as RawFigmaNode;
}

function frame(
  name: string,
  y: number,
  height: number,
  children: RawFigmaNode[],
  extra: Partial<RawFigmaNode> = {},
): RawFigmaNode {
  return {
    id: id(),
    name,
    type: 'FRAME',
    layoutMode: 'VERTICAL',
    absoluteBoundingBox: { x: 0, y, width: 1200, height },
    children,
    ...extra,
  } as RawFigmaNode;
}

function ctaButton(label: string, y: number, x: number): RawFigmaNode {
  return frame('Button', y, 44, [text(label, 14, y + 4, x + 8)], {
    layoutMode: 'NONE',
    fills: [{ type: 'SOLID', color: ORANGE }],
    cornerRadius: 22, // pill
  } as Partial<RawFigmaNode>);
}

/** A dark-themed landing frame: nav (wordmark + 3 links + a CTA), hero, steps, footer. */
function buildDarkLanding(): FigmaFileNodesResponse {
  idc = 0;
  const nav = frame(
    'Nav',
    0,
    80,
    [
      text('Acme', 20, 20, 20, 700),
      text('Product', 14, 24, 300),
      text('Pricing', 14, 24, 420),
      text('Docs', 14, 24, 520),
      ctaButton('Get Started', 20, 1000),
    ],
    { layoutMode: 'HORIZONTAL' },
  );

  const hero = frame('Hero', 120, 320, [
    text('AI That Thinks Beneath the Surface.', 48, 160, 0, 700),
    text('Build beyond apps.', 16, 220),
    ctaButton('Get Started', 260, 20),
  ]);

  const step = (num: string, title: string, x: number): RawFigmaNode =>
    frame(`Step ${num}`, 540, 120, [
      text(num, 14, 540, x),
      text(title, 20, 560, x, 600),
      text(`${title} step description.`, 14, 590, x),
    ]);
  const steps = frame('How it works', 480, 300, [
    text('How does it work?', 32, 490, 0, 700),
    frame('StepsRow', 540, 200, [step('01', 'Prompt', 0), step('02', 'Agent', 400)], {
      layoutMode: 'HORIZONTAL',
    }),
  ]);

  const footer = frame('Footer', 820, 200, [
    text('Acme', 40, 840, 0, 700),
    text('About', 14, 900),
    text('Blog', 14, 900, 120),
    text('Careers', 14, 900, 240),
  ]);

  const root = frame('Acme', 0, 1040, [nav, hero, steps, footer], {
    fills: [{ type: 'SOLID', color: DARK }],
  });

  return { name: 'Acme File', version: '424242', nodes: { [root.id]: { document: root } } };
}

function contextFor(raw: FigmaFileNodesResponse): FigmaContext {
  const ctx = figmaFileToDesignContext(raw, {}, {});
  const key = Object.keys(raw.nodes)[0]!;
  ctx.source.fileKey = 'FILEKEY';
  ctx.source.nodeId = raw.nodes[key]!.document.id;
  return ctx;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('buildFigmaBuildSpec()', () => {
  const context = contextFor(buildDarkLanding());
  const spec = buildFigmaBuildSpec(context);

  it('carries provenance from the context', () => {
    expect(spec.source.fileKey).toBe('FILEKEY');
    expect(spec.source.frameName).toBe('Acme');
  });

  it('detects a DARK theme from the frame background luminance', () => {
    expect(spec.theme).toBe('dark');
    expect(spec.background?.toUpperCase()).toBe('#0B0B0F');
  });

  it('tags color tokens with usage roles (brand/text/surface/accent)', () => {
    const brand = spec.designSystem.colors.find((c) => c.role === 'brand');
    expect(brand?.value.toUpperCase()).toBe('#FF7A3D');
    // Every color carries a role, and the tailwind hint survives.
    expect(spec.designSystem.colors.every((c) => !!c.role)).toBe(true);
    expect(typeof spec.designSystem.tailwindColorsHint).toBe('string');
  });

  it('tags typography roles and preserves the type scale', () => {
    const heading = spec.designSystem.typography.find((t) => t.role === 'heading');
    expect(heading).toBeDefined();
    expect(heading?.fontSize).toBeGreaterThanOrEqual(24);
    expect(spec.designSystem.typography.some((t) => t.role === 'body')).toBe(true);
  });

  it('detects the pill button radius', () => {
    // The CTA has cornerRadius 22 on a 44px-high pill → ratio 1.0.
    expect(spec.designSystem.buttonRadius).toBeGreaterThanOrEqual(0.85);
  });

  it('keeps the ordered section blueprint with EXACT hero copy', () => {
    const kinds = spec.layout.map((s) => s.kind);
    expect(kinds[0]).toBe('nav');
    expect(kinds).toContain('hero');
    expect(kinds).toContain('steps');
    expect(kinds[kinds.length - 1]).toBe('footer');

    const hero = spec.layout.find((s) => s.kind === 'hero')!;
    expect(hero.texts.find((t) => t.role === 'heading')?.text).toBe(
      'AI That Thinks Beneath the Surface.',
    );
  });

  it('groups repeated steps into items with their exact numbers + titles', () => {
    const steps = spec.layout.find((s) => s.kind === 'steps')!;
    expect(steps.items.length).toBe(2);
    const titles = steps.items.flatMap((it) => it.texts.map((t) => t.text));
    expect(titles).toContain('Prompt');
    expect(titles).toContain('Agent');
    expect(titles).toContain('01');
  });
});

describe('derivePages() — multi-page plan', () => {
  const context = contextFor(buildDarkLanding());
  const pages = derivePages(context.content);

  it('always starts with the home route', () => {
    expect(pages[0]).toMatchObject({ route: '/', kind: 'home' });
  });

  it('turns nav LINKS into inner routes', () => {
    const routes = pages.map((p) => p.route);
    expect(routes).toContain('/product');
    expect(routes).toContain('/pricing');
    expect(routes).toContain('/docs');
    expect(pages.filter((p) => p.kind === 'inherited').length).toBeGreaterThanOrEqual(3);
  });

  it('excludes CTAs and the brand wordmark from the page list', () => {
    const routes = pages.map((p) => p.route);
    expect(routes).not.toContain('/get-started'); // CTA button, not a page
    expect(routes).not.toContain('/acme'); // brand wordmark == frame name
  });

  it('caps the page count and dedupes routes', () => {
    expect(pages.length).toBeLessThanOrEqual(7);
    expect(new Set(pages.map((p) => p.route)).size).toBe(pages.length);
  });
});

describe('renderFigmaBuildSpecPrompt()', () => {
  const context = contextFor(buildDarkLanding());
  const spec = buildFigmaBuildSpec(context);

  it('inlines the design system, EXACT copy, routes, and the no-hype rule (staged)', () => {
    const block = renderFigmaBuildSpecPrompt(spec, { staged: true });
    // Exact copy, verbatim — the anti-paraphrase core.
    expect(block).toContain('AI That Thinks Beneath the Surface.');
    // Theme + tokens.
    expect(block).toContain('THEME: dark');
    expect(block).toContain('#FF7A3D');
    // Multi-page plan.
    expect(block).toContain('/pricing');
    expect(block).toContain('MULTI-PAGE');
    // Design-philosophy inheritance + tone guard.
    expect(block.toLowerCase()).toContain('do not use marketing hype');
    expect(block).toContain('app/layout.tsx');
    // Staged file pointer uses the in-container absolute path.
    expect(block).toContain('/app/.figma/figma-context.json');
  });

  it('omits the staged container paths and flags the pre-rendered home when not staged', () => {
    const block = renderFigmaBuildSpecPrompt(spec, { staged: false, homePreRendered: true });
    expect(block).not.toContain('/app/.figma/figma-context.json');
    expect(block).toContain('pixel-faithful');
  });

  it('bounds the copy length of any single line', () => {
    const longText = 'x'.repeat(1000);
    const raw: FigmaFileNodesResponse = {
      name: 'F',
      version: '1',
      nodes: {
        '1:1': {
          document: {
            id: '1:1',
            name: 'Big',
            type: 'FRAME',
            layoutMode: 'VERTICAL',
            absoluteBoundingBox: { x: 0, y: 0, width: 1200, height: 800 },
            fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
            children: [text(longText, 48, 40, 0, 700)],
          } as RawFigmaNode,
        },
      },
    };
    const bigSpec = buildFigmaBuildSpec(contextFor(raw));
    const block = renderFigmaBuildSpecPrompt(bigSpec);
    expect(block).toContain('…'); // truncated
    // The verbatim-copy line (the 'xxxx…' run) is capped ~220 chars, not 1000.
    const copyLine = block.split('\n').find((l) => l.includes('xxxx'))!;
    expect(copyLine).toBeDefined();
    expect(copyLine.length).toBeLessThan(260);
  });
});

describe('buildFigmaBuildSpec() — light theme + empty design', () => {
  it('detects a LIGHT theme from a white background', () => {
    idc = 0;
    const raw: FigmaFileNodesResponse = {
      name: 'F',
      version: '1',
      nodes: {
        '2:1': {
          document: {
            id: '2:1',
            name: 'Bright',
            type: 'FRAME',
            layoutMode: 'VERTICAL',
            absoluteBoundingBox: { x: 0, y: 0, width: 1200, height: 800 },
            fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
            children: [text('Hello there friend', 48, 40, 0, 700)],
          } as RawFigmaNode,
        },
      },
    };
    const spec = buildFigmaBuildSpec(contextFor(raw));
    expect(spec.theme).toBe('light');
  });

  it('degrades a minimal/empty context to a valid spec without throwing', () => {
    const empty = {
      version: '1',
      source: { fileKey: 'k', nodeId: '1:1', frameName: '', fileVersion: '1', fetchedAt: '' },
      referenceImage: null,
      tokens: { colors: [], typography: [], spacing: [], radii: [], shadows: [], tailwindConfigHint: '' },
      ir: { id: '1:1', role: 'page' },
      components: [],
      assets: [],
      responsivenessHints: [],
      fonts: [],
      warnings: [],
      textContent: [],
      content: { frameName: '', sections: [] },
    } as unknown as FigmaContext;
    const spec = buildFigmaBuildSpec(empty);
    expect(spec.layout).toEqual([]);
    expect(spec.pages).toEqual([{ route: '/', name: 'Home', kind: 'home' }]);
    expect(() => renderFigmaBuildSpecPrompt(spec)).not.toThrow();
  });
});
