/**
 * The code face, for the two consumers that cannot use a class name.
 *
 * Everything else in the application says `font-mono` and Tailwind resolves it
 * to `var(--font-mono)`. Monaco and xterm take a `fontFamily` STRING and MEASURE
 * it: both lay text out on a grid whose cell width they read off the font once,
 * up front. That makes two things matter that a class name hides:
 *
 *   THE NAME.  `next/font` registers the face under a generated family name and
 *              publishes it only as the value of `--font-mono` on `<html>`. So
 *              the name is read back from there rather than written down here,
 *              where it would be wrong the first time the font changed.
 *
 *   THE TIMING. A web font that has not finished loading measures as its
 *              fallback. An editor that measured the fallback and then painted
 *              the real face puts the caret a little further from the text with
 *              every character. `whenCodeFontReady` is the moment it is safe to
 *              measure, and `codeFontActive` says whether that moment has
 *              already passed.
 *
 * Both of them fail OPEN. Where there is no `document.fonts` (jsdom, a very old
 * browser) the answer is "ready": the fallback stack is all there is, and it is
 * already measurable.
 */

/** What is used until, and unless, the web font arrives. */
export const CODE_FONT_FALLBACK =
  "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

/** The family list to hand to Monaco and xterm. */
export function codeFontFamily(): string {
  if (typeof document === 'undefined') return CODE_FONT_FALLBACK;
  const declared = getComputedStyle(document.documentElement)
    .getPropertyValue('--font-mono')
    .trim();
  return declared ? `${declared}, ${CODE_FONT_FALLBACK}` : CODE_FONT_FALLBACK;
}

/**
 * The one face that has to load: the first family `next/font` declared.
 *
 * `--font-mono` names two. The second is a metric-matched stand-in built from
 * a local system font, which the browser never loads while the first covers
 * the text, so asking whether "the list" is loaded would answer no forever.
 */
function webFace(): string | null {
  if (typeof document === 'undefined') return null;
  const [first] = getComputedStyle(document.documentElement)
    .getPropertyValue('--font-mono')
    .split(',');
  return first?.trim() || null;
}

/** Can the code face be measured right now? */
export function codeFontActive(): boolean {
  const face = webFace();
  if (!face || !document.fonts) return true;
  try {
    return document.fonts.check(`13px ${face}`);
  } catch {
    return true;
  }
}

/** Resolves once the code face has loaded. Never rejects. */
export function whenCodeFontReady(): Promise<void> {
  const face = webFace();
  if (!face || !document.fonts) return Promise.resolve();
  return document.fonts.load(`13px ${face}`).then(
    () => undefined,
    () => undefined,
  );
}
