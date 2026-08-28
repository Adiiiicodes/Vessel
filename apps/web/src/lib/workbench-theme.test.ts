/**
 * The theme-to-token mapping, which is arithmetic and should not need a browser.
 *
 * "Does Solarized Light give the side bar a light background" is a question
 * about numbers, and the answer used to be no for a reason that had nothing to
 * do with rendering: the workbench's colours simply were not derived from the
 * theme at all. `tokensFor` is where that derivation lives now, so this is
 * where it is checked.
 */

import { describe, expect, it } from 'vitest';

import { modeOf, parseHex, tokensFor, isBuiltIn, type MonacoThemeData } from './workbench-theme';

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
