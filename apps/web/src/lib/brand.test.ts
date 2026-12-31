/**
 * The literals in `brand.ts` against the stylesheet they are copies of.
 *
 * `brand.ts` exists because four consumers cannot read a CSS variable (the
 * manifest, the theme-colour meta tag, xterm, Monaco), so it repeats a handful
 * of values from `globals.css` as hex. Its own header says "change a colour in
 * globals.css and change it here; there is no third place" — which is a rule a
 * person has to remember. This is the check that remembers it for them: the
 * stylesheet is read as text, and every literal is compared with the token it
 * claims to be.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { BRAND_COLORS, EDITOR_COLORS, TERMINAL_ANSI } from './brand';

const css = readFileSync(path.resolve(__dirname, '../app/globals.css'), 'utf8');

/** The first `selector { … }` block in the stylesheet, as text. */
const block = (selector: string): string => {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, `${selector} block exists`).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf('\n}', start));
};

/** `--vessel-<name>-rgb: r g b;` in a block, as `#rrggbb`. */
const token = (source: string, name: string): string => {
  const match = new RegExp(`--vessel-${name}-rgb:\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)`).exec(source);
  expect(match, `--vessel-${name}-rgb is declared`).not.toBeNull();
  return `#${match!
    .slice(1, 4)
    .map((channel) => Number(channel).toString(16).padStart(2, '0'))
    .join('')}`;
};

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('the palette s literals', () => {
  const dark = block(':root');
  const light = block('.light');

  it('are the dark theme s tokens, digit for digit', () => {
    expect(BRAND_COLORS.background).toBe(token(dark, 'bg'));
    expect(BRAND_COLORS.deep).toBe(token(dark, 'bg-deep'));
    expect(BRAND_COLORS.surface).toBe(token(dark, 'surface'));
    expect(BRAND_COLORS.text).toBe(token(dark, 'text'));
    expect(BRAND_COLORS.muted).toBe(token(dark, 'muted'));
    expect(BRAND_COLORS.accent).toBe(token(dark, 'accent'));
    expect(BRAND_COLORS.accentAlt).toBe(token(dark, 'accent-2'));
    expect(BRAND_COLORS.field).toBe(token(dark, 'field'));
  });

  it('paint the editor in each theme s own page colour and ink', () => {
    expect(EDITOR_COLORS.dark.background).toBe(token(dark, 'bg'));
    expect(EDITOR_COLORS.dark.foreground).toBe(token(dark, 'text'));
    expect(EDITOR_COLORS.dark.accent).toBe(token(dark, 'accent'));
    expect(EDITOR_COLORS.dark.widget).toBe(token(dark, 'elevated'));

    expect(EDITOR_COLORS.light.background).toBe(token(light, 'bg'));
    expect(EDITOR_COLORS.light.foreground).toBe(token(light, 'text'));
    expect(EDITOR_COLORS.light.accent).toBe(token(light, 'accent'));
    expect(EDITOR_COLORS.light.widget).toBe(token(light, 'elevated'));
  });

  it('give the terminal its state colours from the same tokens', () => {
    expect(TERMINAL_ANSI.dark.red).toBe(token(dark, 'danger'));
    expect(TERMINAL_ANSI.dark.green).toBe(token(dark, 'ok'));
    expect(TERMINAL_ANSI.dark.yellow).toBe(token(dark, 'warn'));
    expect(TERMINAL_ANSI.light.red).toBe(token(light, 'danger'));
    expect(TERMINAL_ANSI.light.green).toBe(token(light, 'ok'));
    expect(TERMINAL_ANSI.light.yellow).toBe(token(light, 'warn'));
  });

  it('keep every terminal colour readable on the terminal s surface', () => {
    const surfaces = { dark: token(dark, 'surface'), light: token(light, 'surface') };
    for (const mode of ['dark', 'light'] as const) {
      for (const [name, colour] of Object.entries(TERMINAL_ANSI[mode])) {
        // `black` on the dark screen is the screen: see the note in brand.ts.
        if (mode === 'dark' && name === 'black') continue;
        expect(contrast(colour, surfaces[mode]), `${mode} ${name}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe('the stylesheet s own text colours', () => {
  // Every ink on every surface it can sit on, in both themes. `muted` is the
  // floor the design allows for text, so it is the one that fails first.
  const surfaces = ['bg-deep', 'bg', 'surface', 'raised', 'elevated'];
  const inks = ['text', 'dim', 'muted', 'accent', 'ok', 'warn', 'danger'];

  for (const [mode, selector] of [
    ['dark', ':root'],
    ['light', '.light'],
  ] as const) {
    it(`meet WCAG AA on every surface in the ${mode} theme`, () => {
      const source = block(selector);
      for (const ink of inks) {
        for (const surface of surfaces) {
          expect(
            contrast(token(source, ink), token(source, surface)),
            `${ink} on ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }

  it('keep what sits on the accent, the danger fill and the field readable', () => {
    const dark = block(':root');
    const light = block('.light');
    expect(contrast(token(dark, 'on-accent'), token(dark, 'accent'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(light, 'on-accent'), token(light, 'accent'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(dark, 'on-danger'), token(dark, 'danger'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(light, 'on-danger'), token(light, 'danger'))).toBeGreaterThanOrEqual(4.5);
    // The field and what sits on it are declared once and do not change with
    // the theme, so there is only one pair of each to check.
    for (const ink of ['on-field', 'field-ok', 'field-warn', 'field-danger']) {
      expect(contrast(token(dark, ink), token(dark, 'field')), ink).toBeGreaterThanOrEqual(4.5);
    }
  });
});
