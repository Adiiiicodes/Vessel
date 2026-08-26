// Unit tests for the IR distiller — asserts the pinned figma-context.json
// contract on a hand-written raw fixture: no absolute coordinates in the
// output, tokens derived, roles tagged, repeated components detected, and
// fetch-on-demand applied to deep subtrees.

import { describe, it, expect } from 'vitest';
import {
  figmaFileToDesignContext,
  distillSubtree,
  collectAssetCandidates,
} from '../utils/figma-transform.util.js';
import type {
  FigmaFileNodesResponse,
  FigmaIrNode,
  RawFigmaNode,
} from '../types/figma.types.js';

// ─── Fixture builders ─────────────────────────────────────────────────────────

const WHITE = { r: 1, g: 1, b: 1 };
const BLUE = { r: 0.12, g: 0.25, b: 0.69 }; // #1F40B0-ish
const GRAY = { r: 0.5, g: 0.5, b: 0.5 };

function bbox(width: number, height: number): { x: number; y: number; width: number; height: number } {
  return { x: 123, y: 456, width, height };
}

function text(
  id: string,
  characters: string,
  style: { fontSize: number; fontWeight: number },
): RawFigmaNode {
  return {
    id,
    name: characters.slice(0, 12),
    type: 'TEXT',
    characters,
    absoluteBoundingBox: bbox(200, style.fontSize * 1.2),
    style: {
      fontFamily: 'Inter',
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeightPx: Math.round(style.fontSize * 1.3),
      letterSpacing: 0,
    },
  };
}

function featureCard(id: string, title: string): RawFigmaNode {
  return {
    id,
    name: 'Feature Card',
    type: 'FRAME',
    layoutMode: 'VERTICAL',
    itemSpacing: 12,
    paddingTop: 24, paddingRight: 24, paddingBottom: 24, paddingLeft: 24,
    cornerRadius: 16,
    fills: [{ type: 'SOLID', color: WHITE }],
    absoluteBoundingBox: bbox(440, 280),
    children: [
      { id: `${id}-icon`, name: 'icon', type: 'VECTOR', absoluteBoundingBox: bbox(24, 24) },
      text(`${id}-title`, title, { fontSize: 20, fontWeight: 600 }),
      text(`${id}-body`, 'Some supporting copy.', { fontSize: 16, fontWeight: 400 }),
    ],
  };
}

function deepChain(id: string, levels: number): RawFigmaNode {
  let node: RawFigmaNode = {
    id: `${id}-leaf`,
    name: 'Leaf',
    type: 'FRAME',
    fills: [{ type: 'SOLID', color: GRAY }],
    absoluteBoundingBox: bbox(100, 100),
    children: [text(`${id}-leaf-text`, 'deep text', { fontSize: 14, fontWeight: 400 })],
  };
  for (let i = levels; i > 0; i--) {
    node = {
      id: `${id}-${i}`,
      name: `Level ${i}`,
      type: 'FRAME',
      layoutMode: 'VERTICAL',
      itemSpacing: 8,
      fills: [{ type: 'SOLID', color: GRAY }],
      absoluteBoundingBox: bbox(400, 400),
      children: [node, text(`${id}-${i}-label`, `label ${i}`, { fontSize: 14, fontWeight: 400 })],
    };
  }
  return node;
}

function buildFixture(): FigmaFileNodesResponse {
  const root: RawFigmaNode = {
    id: '1:23',
    name: 'Landing Page',
    type: 'FRAME',
    layoutMode: 'VERTICAL',
    itemSpacing: 64,
    counterAxisAlignItems: 'CENTER',
    fills: [{ type: 'SOLID', color: WHITE }],
    absoluteBoundingBox: bbox(1440, 3200),
    blendMode: 'NORMAL',
    exportSettings: [],
    children: [
      {
        id: '1:24',
        name: 'Navbar',
        type: 'FRAME',
        layoutMode: 'HORIZONTAL',
        itemSpacing: 32,
        paddingTop: 16, paddingRight: 64, paddingBottom: 16, paddingLeft: 64,
        primaryAxisAlignItems: 'SPACE_BETWEEN',
        counterAxisAlignItems: 'CENTER',
        absoluteBoundingBox: bbox(1440, 80),
        children: [
          { id: '1:30', name: 'logo', type: 'VECTOR', absoluteBoundingBox: bbox(24, 24) },
          text('1:31', 'Home', { fontSize: 16, fontWeight: 400 }),
        ],
      },
      {
        id: '1:40',
        name: 'Hero',
        type: 'FRAME',
        layoutMode: 'VERTICAL',
        itemSpacing: 24,
        counterAxisAlignItems: 'CENTER',
        absoluteBoundingBox: bbox(1440, 600),
        children: [
          text('1:41', 'Ship faster', { fontSize: 48, fontWeight: 700 }),
          {
            id: '1:42',
            name: 'CTA',
            type: 'FRAME',
            cornerRadius: 8,
            fills: [{ type: 'SOLID', color: BLUE }],
            absoluteBoundingBox: bbox(180, 48),
            children: [text('1:43', 'Get started', { fontSize: 16, fontWeight: 600 })],
          },
          {
            id: '1:45',
            name: 'hero-img',
            type: 'RECTANGLE',
            fills: [{ type: 'IMAGE', imageRef: 'img-ref-1' }],
            absoluteBoundingBox: bbox(1200, 400),
          },
        ],
      },
      {
        id: '1:80',
        name: 'Features',
        type: 'FRAME',
        layoutMode: 'HORIZONTAL',
        itemSpacing: 24,
        absoluteBoundingBox: bbox(1440, 320),
        children: [
          featureCard('2:1', 'Fast'),
          featureCard('2:2', 'Secure'),
          featureCard('2:3', 'Simple'),
        ],
      },
      deepChain('3:1', 6),
    ],
  };

  return {
    name: 'Test File',
    version: '987654',
    nodes: { '1:23': { document: root } },
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('figmaFileToDesignContext()', () => {
  const ctx = figmaFileToDesignContext(buildFixture(), { 'img-ref-1': 'https://storage/test/hero.png' });
  const json = JSON.stringify(ctx);

  function findNodes(node: FigmaIrNode, pred: (n: FigmaIrNode) => boolean, acc: FigmaIrNode[] = []): FigmaIrNode[] {
    if (pred(node)) acc.push(node);
    for (const child of node.children ?? []) findNodes(child, pred, acc);
    return acc;
  }

  it('emits NO absolute coordinates or editor noise', () => {
    expect(json).not.toContain('absoluteBoundingBox');
    expect(json).not.toContain('"x":');
    expect(json).not.toContain('"y":');
    expect(json).not.toContain('blendMode');
    expect(json).not.toContain('exportSettings');
  });

  it('stays small and JSON-serializable', () => {
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThan(100 * 1024);
    expect(ctx.version).toBe('1');
    expect(ctx.source.fileVersion).toBe('987654');
    expect(ctx.source.frameName).toBe('Landing Page');
  });

  it('derives color, typography, spacing, and radii tokens', () => {
    expect(ctx.tokens.colors.length).toBeGreaterThan(0);
    const colorValues = ctx.tokens.colors.map((c) => c.value);
    expect(colorValues).toContain('#FFFFFF');
    const surface = ctx.tokens.colors.find((c) => c.value === '#FFFFFF');
    expect(surface?.usage).toBeGreaterThan(1);

    const h1 = ctx.tokens.typography.find((t) => t.name === 'heading-1');
    expect(h1?.fontSize).toBe(48);
    expect(h1?.fontWeight).toBe(700);
    expect(ctx.tokens.typography.some((t) => t.name === 'body')).toBe(true);

    expect(ctx.tokens.spacing).toContain(64);
    expect(ctx.tokens.spacing).toContain(24);
    expect(ctx.tokens.radii).toContain(8);
    expect(ctx.tokens.radii).toContain(16);
  });

  it('tags roles: page, nav, heading, button, icon, image', () => {
    expect(ctx.ir.role).toBe('page');

    const nav = findNodes(ctx.ir, (n) => n.role === 'nav')[0];
    expect(nav?.id).toBe('1:24');
    expect(nav?.layout?.mode).toBe('horizontal');
    expect(nav?.layout?.justify).toBe('space-between');
    expect(nav?.layout?.padding).toEqual([16, 64, 16, 64]);

    const heading = findNodes(ctx.ir, (n) => n.role === 'heading' && n.text === 'Ship faster')[0];
    expect(heading?.token).toBe('heading-1');

    const button = findNodes(ctx.ir, (n) => n.role === 'button')[0];
    expect(button?.id).toBe('1:42');
    expect(button?.text).toBe('Get started');

    expect(findNodes(ctx.ir, (n) => n.role === 'icon').length).toBeGreaterThan(0);
    const image = findNodes(ctx.ir, (n) => n.role === 'image')[0];
    expect(image?.asset).toBe('https://storage/test/hero.png');
  });

  it('detects repeated siblings as components with a repeat marker', () => {
    const card = ctx.components.find((c) => c.name === 'Feature Card');
    expect(card).toBeDefined();
    expect(card?.instances).toBe(3);

    const features = findNodes(ctx.ir, (n) => n.id === '1:80')[0];
    expect(features?.repeat).toEqual({ component: card!.key, count: 3 });
    expect(features?.layoutIntent).toBe('grid');
  });

  it('applies fetch-on-demand beyond the depth budget', () => {
    const deferred = findNodes(ctx.ir, (n) => n.childrenRef === 'fetch-on-demand');
    expect(deferred.length).toBeGreaterThan(0);
  });

  it('emits responsiveness hints for the desktop-width root and grid rows', () => {
    const rootHint = ctx.responsivenessHints.find((h) => h.nodeId === '1:23');
    expect(rootHint?.fixedWidth).toBe(1440);
    expect(rootHint?.suggestion).toBe('max-w-screen-xl mx-auto w-full');

    const gridHint = ctx.responsivenessHints.find((h) => h.nodeId === '1:80');
    expect(gridHint?.note).toContain('grid-cols-3');
  });

  it('collects fonts and does not warn when auto-layout is present', () => {
    const inter = ctx.fonts.find((f) => f.family === 'Inter');
    expect(inter?.source).toBe('google');
    expect(inter?.weights).toContain(700);
    expect(ctx.warnings.length).toBe(0);
  });

  it('warns when the frame has no auto-layout anywhere', () => {
    const raw: FigmaFileNodesResponse = {
      name: 'F',
      version: '1',
      nodes: {
        '9:1': {
          document: {
            id: '9:1',
            name: 'Static',
            type: 'FRAME',
            absoluteBoundingBox: bbox(1440, 900),
            fills: [{ type: 'SOLID', color: WHITE }],
            children: [text('9:2', 'hello world', { fontSize: 16, fontWeight: 400 })],
          },
        },
      },
    };
    const staticCtx = figmaFileToDesignContext(raw, {});
    expect(staticCtx.warnings.some((w) => w.includes('auto-layout'))).toBe(true);
  });
});

describe('distillSubtree()', () => {
  const card = featureCard('5:1', 'Fast');

  it('distills a subtree with layout + text and no absolute coordinates', () => {
    const ir = distillSubtree(card);
    expect(JSON.stringify(ir)).not.toContain('absoluteBoundingBox');
    expect(ir.layout?.mode).toBe('vertical');
    expect(ir.layout?.padding).toEqual([24, 24, 24, 24]);
    expect(ir.layout?.radius).toBe(16);
    expect(ir.children?.some((c) => c.text === 'Fast')).toBe(true);
  });

  it('honors the include filter', () => {
    const ir = distillSubtree(card, ['layout']);
    expect(ir.layout).toBeDefined();
    expect(ir.children).toBeUndefined();
    expect(ir.text).toBeUndefined();
  });
});

describe('collectAssetCandidates()', () => {
  it('finds icon nodes and image fills, deduping identical icons', () => {
    const fixture = buildFixture();
    const root = fixture.nodes['1:23']!.document;
    const candidates = collectAssetCandidates(root);

    expect(candidates.icons.some((i) => i.nodeId === '1:30')).toBe(true);
    expect(candidates.images).toEqual([
      { imageRef: 'img-ref-1', nodeId: '1:45', name: 'hero-img' },
    ]);
    // The three FeatureCard icons are structurally identical → exported once.
    const cardIcons = candidates.icons.filter((i) => i.nodeId.endsWith('-icon'));
    expect(cardIcons.length).toBe(1);
  });
});
