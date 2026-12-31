/**
 * The theme-to-token mapping, which is arithmetic and should not need a browser.
 *
 * "Does Solarized Light give the side bar a light background" is a question
 * about numbers, and the answer used to be no for a reason that had nothing to
 * do with rendering: the workbench's colours simply were not derived from the
 * theme at all. `tokensFor` is where that derivation lives now, so this is
 * where it is checked.
 */

import { describe, expect, it, vi } from 'vitest';

import { BRAND_COLORS, EDITOR_COLORS } from './brand';
import {
  defineVesselThemes,
  isBuiltIn,
  modeOf,
  parseHex,
  themeChoices,
  tokensFor,
  vesselTheme,
  type MonacoThemeData,
} from './workbench-theme';

/** Read a `--vessel-*-rgb` triple back as numbers. */
const channels = (tokens: Record<string, string>, name: string): number[] =>
  tokens[name].split(' ').map(Number);

/** Rough perceived brightness of a token, 0–255. */
const brightness = (tokens: Record<string, string>, name: string): number => {
  const [r, g, b] = channels(tokens, name);
  return 0.299 * r + 0.587 * g + 0.114 * b;
};

const solarizedLight: MonacoThemeData = {
  base: 'vs',
  colors: {
    'editor.background': '#FDF6E3',
    'editor.foreground': '#657B83',
    'editorCursor.foreground': '#657B83',
    'editor.selectionBackground': '#EEE8D5',
  },
};

const monokai: MonacoThemeData = {
  base: 'vs-dark',
  colors: {
    'editor.background': '#272822',
    'editor.foreground': '#F8F8F2',
    'editorCursor.foreground': '#F8F8F0',
    'editor.selectionBackground': '#49483E',
  },
};

describe('parseHex', () => {
  it('reads the three hex forms and drops alpha', () => {
    expect(parseHex('#ffffff')).toEqual([255, 255, 255]);
    expect(parseHex('#fff')).toEqual([255, 255, 255]);
    // `editor.selectionBackground` is routinely 8 digits; the alpha is not a
    // colour and blending it against an unknown backdrop would invent one.
    expect(parseHex('#12345678')).toEqual([0x12, 0x34, 0x56]);
  });

  it('answers null rather than NaN for nonsense', () => {
    expect(parseHex(undefined)).toBeNull();
    expect(parseHex('rebeccapurple')).toBeNull();
  });
});

describe('modeOf', () => {
  it('reads the built-ins without a file', () => {
    expect(isBuiltIn('vs-dark')).toBe(true);
    expect(modeOf('vs-dark', null)).toBe('dark');
    expect(modeOf('light', null)).toBe('light');
  });

  it('takes a custom theme s mode from its base', () => {
    expect(modeOf('solarized-light', solarizedLight)).toBe('light');
    expect(modeOf('monokai', monokai)).toBe('dark');
  });
});

describe('tokensFor', () => {
  it('gives a light theme a light background AND a light surface', () => {
    // The whole point of T092: the surface is the side bar, the panel and the
    // status bar, and it used to stay near-black under a light editor.
    const tokens = tokensFor(solarizedLight);
    expect(brightness(tokens, '--vessel-bg-rgb')).toBeGreaterThan(200);
    expect(brightness(tokens, '--vessel-surface-rgb')).toBeGreaterThan(180);
    expect(brightness(tokens, '--vessel-text-rgb')).toBeLessThan(150);
  });

  it('gives a dark theme a dark surface', () => {
    const tokens = tokensFor(monokai);
    expect(brightness(tokens, '--vessel-bg-rgb')).toBeLessThan(80);
    expect(brightness(tokens, '--vessel-surface-rgb')).toBeLessThan(100);
    expect(brightness(tokens, '--vessel-text-rgb')).toBeGreaterThan(200);
  });

  it('keeps the surface distinct from the editor background', () => {
    // A surface identical to the background makes the side bar invisible.
    for (const theme of [solarizedLight, monokai]) {
      const tokens = tokensFor(theme);
      expect(channels(tokens, '--vessel-surface-rgb')).not.toEqual(
        channels(tokens, '--vessel-bg-rgb'),
      );
    }
  });

  it('walks dim and muted from the text toward the background, in that order', () => {
    // Secondary text has to be quieter than primary and louder than tertiary,
    // whichever direction the theme runs in.
    const dark = tokensFor(monokai);
    expect(brightness(dark, '--vessel-text-rgb')).toBeGreaterThan(
      brightness(dark, '--vessel-dim-rgb'),
    );
    expect(brightness(dark, '--vessel-dim-rgb')).toBeGreaterThan(
      brightness(dark, '--vessel-muted-rgb'),
    );

    const light = tokensFor(solarizedLight);
    expect(brightness(light, '--vessel-text-rgb')).toBeLessThan(
      brightness(light, '--vessel-dim-rgb'),
    );
    expect(brightness(light, '--vessel-dim-rgb')).toBeLessThan(
      brightness(light, '--vessel-muted-rgb'),
    );
  });

  it('puts a readable colour on the accent', () => {
    // Monokai's cursor is nearly white, so text on it must be black.
    expect(channels(tokensFor(monokai), '--vessel-on-accent-rgb')).toEqual([0, 0, 0]);
  });

  it('prefers the theme s own workbench colours to a derived one', () => {
    const withSideBar = tokensFor({
      ...monokai,
      colors: { ...monokai.colors, 'sideBar.background': '#101010' },
    });
    expect(channels(withSideBar, '--vessel-surface-rgb')).toEqual([16, 16, 16]);
  });

  it('survives a theme that states almost nothing', () => {
    const bare: MonacoThemeData = { base: 'vs-dark', colors: {} };
    const tokens = tokensFor(bare);
    // Every token this module owns must still be a valid triple.
    for (const name of [
      '--vessel-bg-rgb',
      '--vessel-surface-rgb',
      '--vessel-text-rgb',
      '--vessel-accent-rgb',
    ]) {
      expect(channels(tokens, name).every((c) => Number.isFinite(c))).toBe(true);
    }
  });
});

/** WCAG relative luminance of `#rrggbb`. */
const luminance = (hex: string): number => {
  const [r, g, b] = (parseHex(hex) ?? [0, 0, 0]).map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('the two themes Vessel designs itself', () => {
  it('paints the editor in the workbench s own background', () => {
    // The whole reason these exist. Monaco's `vs-dark` is a neutral grey, and
    // inside a green workbench it read as a rectangle from another product.
    const dark = vesselTheme('dark');
    expect(dark.base).toBe('vs-dark');
    expect(dark.colors?.['editor.background']).toBe(BRAND_COLORS.background);
    expect(dark.colors?.['editor.foreground']).toBe(BRAND_COLORS.text);
    expect(dark.colors?.['editorCursor.foreground']).toBe(BRAND_COLORS.accent);

    const light = vesselTheme('light');
    expect(light.base).toBe('vs');
    expect(luminance(light.colors?.['editor.background'] ?? '#000000')).toBeGreaterThan(0.8);
  });

  it('keeps every colour it puts text in readable on its background', () => {
    // AA for body text is 4.5:1. Line numbers are held to the 3:1 that applies
    // to non-essential, large or incidental text.
    for (const mode of ['dark', 'light'] as const) {
      const c = EDITOR_COLORS[mode];
      for (const name of [
        'foreground',
        'comment',
        'keyword',
        'string',
        'number',
        'type',
        'call',
        'punctuation',
        'accent',
        'danger',
      ] as const) {
        expect(
          contrast(c[name], c.background),
          `${mode} ${name} on its background`,
        ).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(c.lineNumber, c.background)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('gives every token rule a six-digit colour Monaco can parse', () => {
    for (const mode of ['dark', 'light'] as const) {
      const rules = vesselTheme(mode).rules as Array<{ token: string; foreground: string }>;
      expect(rules.length).toBeGreaterThan(10);
      for (const rule of rules) {
        expect(rule.foreground, rule.token).toMatch(/^[0-9a-f]{6}$/);
      }
    }
  });

  it('repaints Monaco s two built-in names, once per namespace', () => {
    const defineTheme = vi.fn();
    const monaco = { editor: { defineTheme } } as unknown as Parameters<
      typeof defineVesselThemes
    >[0];

    defineVesselThemes(monaco);
    // A remount hands the same namespace over again. It must not redefine.
    defineVesselThemes(monaco);

    expect(defineTheme.mock.calls.map(([name]) => name)).toEqual(['vs-dark', 'vs']);
  });

  it('offers them under the product s name, not Monaco s', () => {
    const labels = Object.fromEntries(themeChoices());
    expect(labels['vs-dark']).toBe('Vessel Dark');
    expect(labels.light).toBe('Vessel Light');
  });
});

