/**
 * The code face fails OPEN.
 *
 * jsdom has no `document.fonts`, and neither does a browser old enough to
 * matter. In both, Monaco and xterm must still get a family they can measure
 * and must not wait on a promise that never settles: an editor with no font is
 * a blank rectangle, and a terminal that never opens is worse than one set in
 * the fallback.
 */

import { describe, expect, it } from 'vitest';

import {
  CODE_FONT_FALLBACK,
  codeFontActive,
  codeFontFamily,
  whenCodeFontReady,
} from './code-font';

describe('the code font, where the Font Loading API does not exist', () => {
  it('always ends in the fallback stack', () => {
    expect(codeFontFamily().endsWith(CODE_FONT_FALLBACK)).toBe(true);
  });

  it('reports the face as measurable', () => {
    expect(codeFontActive()).toBe(true);
  });

  it('resolves instead of waiting', async () => {
    await expect(whenCodeFontReady()).resolves.toBeUndefined();
  });
});
