// Unit tests for the deterministic page-model extraction (buildFigmaContent):
// a synthetic nav+hero+steps+faq+footer frame, asserting section kinds + that
// the EXACT strings land in the right section/role.

import { describe, it, expect } from 'vitest';
import { buildFigmaContent } from '../utils/figma-content.util.js';
import type { RawFigmaNode } from '../types/figma.types.js';

let idc = 0;
const id = () => `n${idc++}`;

function text(
  characters: string,
  fontSize: number,
  y: number,
  x = 0,
  fontWeight = 400,
): RawFigmaNode {
  return {
    id: id(),
    name: characters.slice(0, 12),
    type: 'TEXT',
    characters,
    style: { fontSize, fontWeight },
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

const opts = { assetUrlByNodeId: new Map(), assetUrlByImageRef: new Map() };

describe('buildFigmaContent', () => {
  const nav = frame(
    'Nav',
    0,
    80,
    [text('Logo', 18, 10), text('Product', 14, 10, 300), text('Pricing', 14, 10, 400)],
    { layoutMode: 'HORIZONTAL' },
  );

  const heroButton = frame('Button', 200, 44, [text('Get Started', 14, 210, 20)], {
    layoutMode: 'NONE',
    fills: [{ type: 'SOLID', color: { r: 1, g: 0.47, b: 0.24 } }],
    cornerRadius: 8,
  } as Partial<RawFigmaNode>);
  const hero = frame('Hero', 120, 300, [
    text('AI That Thinks Beneath the Surface.', 48, 140, 0, 700),
    text('Build beyond apps', 16, 190),
    heroButton,
  ]);

  const step = (num: string, title: string, y: number) =>
    frame(`Step ${num}`, y, 100, [
      text(num, 14, y),
      text(title, 20, y + 20, 0, 600),
      text(`${title} description here.`, 14, y + 40),
    ]);
  const steps = frame('How it works', 460, 400, [
    text('How does it work?', 32, 470, 0, 700),
    frame('StepsRow', 520, 300, [step('01', 'Prompt', 530), step('02', 'Agent', 530)], {
      layoutMode: 'HORIZONTAL',
    }),
  ]);

  const faqRow = (y: number) =>
    frame('FaqRow', y, 50, [text('Do I need to know how to code?', 16, y)]);
  const faq = frame('FAQ', 880, 400, [
    text('Frequently asked questions', 32, 890, 0, 700),
    frame('FaqList', 940, 300, [faqRow(950), faqRow(1010), faqRow(1070)]),
  ]);

  const footer = frame('Footer', 1300, 300, [
    text('MicroDolphin', 64, 1320, 0, 700),
    text('About', 14, 1400),
    text('Blog', 14, 1400, 100),
    text('Careers', 14, 1400, 200),
  ]);

  const root = frame('Frame 28', 0, 1600, [nav, hero, steps, faq, footer]);
  const page = buildFigmaContent(root, opts);

  it('extracts sections in top-to-bottom order with the right kinds', () => {
    expect(page.frameName).toBe('Frame 28');
    expect(page.sections.map((s) => s.kind)).toEqual([
      'nav',
      'hero',
      'steps',
      'faq',
      'footer',
    ]);
  });

  it('places the exact hero headline + button verbatim', () => {
    const h = page.sections[1]!;
    expect(h.texts.find((t) => t.role === 'heading')?.text).toBe(
      'AI That Thinks Beneath the Surface.',
    );
    const allHero = [...h.texts, ...h.items.flatMap((i) => i.texts)];
    expect(allHero.find((t) => t.role === 'button')?.text).toBe('Get Started');
  });

  it('groups steps into items with their numbers + titles', () => {
    const s = page.sections[2]!;
    expect(s.items.length).toBe(2);
    const titles = s.items.flatMap((i) => i.texts.map((t) => t.text));
    expect(titles).toContain('Prompt');
    expect(titles).toContain('Agent');
    expect(titles).toContain('01');
  });

  it('detects faq + footer copy verbatim', () => {
    const f = page.sections[3]!;
    expect(f.kind).toBe('faq');
    expect(f.items.length).toBeGreaterThanOrEqual(2);
    expect(f.items[0]!.texts[0]!.text).toBe('Do I need to know how to code?');

    const foot = page.sections[4]!;
    const footText = foot.texts.map((t) => t.text);
    expect(footText).toContain('MicroDolphin');
  });
});

describe('buildFigmaContent — section normalization', () => {
  const opts2 = { assetUrlByNodeId: new Map(), assetUrlByImageRef: new Map() };

  it('folds an orphan section heading into the steps section that follows it', () => {
    const orphan = frame('Heading', 100, 50, [text('How does it work?', 32, 110, 0, 700)]);
    const stepsRow = frame(
      'Steps',
      170,
      300,
      [
        frame('S1', 180, 100, [text('01', 14, 180), text('Prompt', 20, 200, 0, 600)]),
        frame('S2', 180, 100, [text('02', 14, 180, 300), text('Agent', 20, 200, 300, 600)]),
      ],
      { layoutMode: 'HORIZONTAL' },
    );
    const root = frame('F', 0, 600, [orphan, stepsRow]);
    const page = buildFigmaContent(root, opts2);
    // orphan dropped; its heading now lives in the steps section
    expect(page.sections.length).toBe(1);
    const s = page.sections[0]!;
    expect(s.kind).toBe('steps');
    expect(s.texts.map((t) => t.text)).toContain('How does it work?');
    expect(s.items.length).toBe(2);
  });

  it('groups leading nav fragments into one nav section', () => {
    const links = frame('Links', 0, 40, [
      text('Product', 14, 10),
      text('Pricing', 14, 10, 100),
    ]);
    const logIn = frame('LogIn', 0, 40, [text('Log In', 14, 10, 900)]);
    const getStarted = frame('Cta', 0, 40, [text('Get Started', 14, 10, 1000)]);
    const hero = frame('Hero', 120, 300, [text('Big Headline Here', 48, 150, 0, 700)]);
    const footer = frame('Footer', 900, 120, [text('© 2026 Co', 12, 920)]);
    const root = frame('F', 0, 1100, [links, logIn, getStarted, hero, footer]);
    const page = buildFigmaContent(root, opts2);
    expect(page.sections[0]!.kind).toBe('nav');
    const navText = page.sections[0]!.texts.map((t) => t.text);
    expect(navText).toEqual(
      expect.arrayContaining(['Product', 'Pricing', 'Log In', 'Get Started']),
    );
    // CTA-like nav entries get the button role
    expect(page.sections[0]!.texts.find((t) => t.text === 'Get Started')?.role).toBe('button');
    expect(page.sections[1]!.kind).toBe('hero');
  });

  it('splits footer link columns into items, keeps the wordmark as text', () => {
    const footer = frame('Footer', 1000, 300, [
      text('MicroDolphin', 64, 1020, 0, 700),
      text('PRODUCT\nFeatures\nPricing\nChangelog', 14, 1100),
      text('COMPANY\nAbout\nBlog\nCareers', 14, 1100, 200),
    ]);
    const hero = frame('Hero', 0, 300, [text('Headline', 48, 50, 0, 700)]);
    const root = frame('F', 0, 1400, [hero, footer]);
    const page = buildFigmaContent(root, opts2);
    const foot = page.sections[page.sections.length - 1]!;
    expect(foot.kind).toBe('footer');
    expect(foot.texts.map((t) => t.text)).toContain('MicroDolphin');
    expect(foot.items.length).toBe(2);
    expect(foot.items[0]!.texts[0]!.text).toBe('PRODUCT');
    expect(foot.items[0]!.texts.map((t) => t.text)).toContain('Features');
  });
});
