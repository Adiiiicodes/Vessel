// window.ts — the N lines of a file around the caret (T075).
//
// An assist call must not ship the whole file. A 4 000-line component is both
// more than the model needs and more than the budget allows, and the part that
// matters is always the same: what is immediately above and below the cursor.
// This builds that slice, marks where the caret is, and reports the absolute
// line numbers it cut at so a caller can map the model's answer back onto the
// real file.
//
// PORTED FROM v1 `src/ai-modules/core/sanitizer.js`
// (`buildContextWindow`), with three deliberate changes, each of which fixes
// something the original gets wrong rather than merely differing from it:
//
//  1. THE WINDOW IS SYMMETRIC. The source computes `half = floor(lines/2)` then
//     `start = idx - half`, `end = idx + half` with `end` used as an EXCLUSIVE
//     slice bound — so its "80-line window" is 40 lines above the cursor, the
//     cursor line, and 39 below. Here it is `before` above and `after` below,
//     both defaulting to 40, both inclusive. The asymmetry was an off-by-one in
//     a slice bound, not a design.
//
//  2. THE COLUMN IS USED. The source's whole API is a line number; `cursor.col`
//     does not exist anywhere in it. So a completion triggered mid-line showed
//     the model the ENTIRE line — including the text to the right of the caret —
//     and then `<CURSOR>` on the line below, which is a description of a
//     different editing position than the one the user is in. Here the marker
//     is spliced INLINE at the column, so `foo(<CURSOR>bar)` reads as what it
//     is. The wire payload carries `{line, col}` precisely so this is possible.
//
//  3. TRUNCATION EATS THE EDGES, NOT THE TAIL. The source applies its 8 000-char
//     cap as `joined.slice(0, MAX)` — from the FRONT — after inserting the
//     marker. In a file with long lines that cuts the `<CURSOR>` marker off
//     entirely and hands the model a window with no caret in it, silently. Here
//     the budget is met by dropping whole lines from whichever end is FARTHER
//     from the cursor, so the cursor line is the last thing to go, and if the
//     cursor line alone is over budget it is truncated around the column rather
//     than from the left.
//
// COORDINATES ARE 1-BASED, both line and column, which is Monaco's convention
// and therefore the one already on the wire — `cursor:update` in the socket
// contract carries `{"position":{"line":1,"column":1}}`. Out-of-range values are
// CLAMPED, never rejected: a cursor one line past the end of the file is what an
// editor reports on an empty trailing line, and 400ing that would break
// completion at the exact place people invoke it most.
//
// Clamping at a file edge does NOT grow the other side. A cursor on line 3 gets
// 2 lines of lead-in, not 40 pulled forward from below. The source behaves the
// same way, and the reason to keep it is that the window's job is to describe a
// neighbourhood, not to hit a line quota.

/** Lines kept above and below the cursor line. 40 + 1 + 40 = 81. */
export const ASSIST_WINDOW_BEFORE = 40;
export const ASSIST_WINDOW_AFTER = 40;

/**
 * Hard character budget for the assembled window, from the source
 * (`MAX_CONTEXT_CHARS`, ~2 000 tokens). Small enough that a pathological file
 * of 4 000-character minified lines cannot blow the prompt budget on its own.
 */
export const ASSIST_MAX_WINDOW_CHARS = 8_000;

/** Spliced in at the caret. The prompts refer to this literal by name. */
export const CURSOR_MARKER = '<CURSOR>';

export interface CursorWindowInput {
  content: string;
  /** 1-based, Monaco convention. Clamped into the file. */
  line: number;
  /** 1-based, Monaco convention. Clamped into the line. */
  col: number;
  before?: number;
  after?: number;
  maxChars?: number;
}

export interface CursorWindow {
  /** The slice, joined with `\n`, with {@link CURSOR_MARKER} at the caret. */
  text: string;
  /** First line included, 1-based inclusive — the caller's map back to the file. */
  startLine: number;
  /** Last line included, 1-based inclusive. */
  endLine: number;
  /** The cursor line AFTER clamping. */
  cursorLine: number;
  /** The cursor column AFTER clamping. */
  cursorCol: number;
  /** Lines in the whole file. */
  totalLines: number;
  /** True when the character budget forced lines or characters to be dropped. */
  truncated: boolean;
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  const v = Math.trunc(value);
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

/**
 * Build the cursor window.
 *
 * Pure and total. An empty file yields a one-line window containing only the
 * marker — which is the correct prompt for "complete this empty file", and a
 * strictly better one than the source's `return ''` (an empty context window
 * asks the model to complete nothing, at the cost of a real API call).
 */
export function buildCursorWindow(input: CursorWindowInput): CursorWindow {
  // Split on both line endings. The source splits on `\n` alone, which leaves a
  // trailing `\r` on EVERY line of a CRLF file — the model then sees a stray
  // control character at every line end and the marker splice lands before it.
  const lines = input.content.split(/\r?\n/);
  const totalLines = lines.length; // always >= 1: ''.split() is ['']

  const cursorLine = clamp(input.line, 1, totalLines);
  const rawCursorText = lines[cursorLine - 1] ?? '';
  // A column one past the last character is legal — that is where the caret sits
  // at end of line, which is where completion is invoked most often.
  const cursorCol = clamp(input.col, 1, rawCursorText.length + 1);

  const before = Math.max(0, input.before ?? ASSIST_WINDOW_BEFORE);
  const after = Math.max(0, input.after ?? ASSIST_WINDOW_AFTER);
  const maxChars = Math.max(1, input.maxChars ?? ASSIST_MAX_WINDOW_CHARS);

  let startLine = Math.max(1, cursorLine - before);
  let endLine = Math.min(totalLines, cursorLine + after);

  /** The marked cursor line — built once; the trimming loop below reuses it. */
  const markedCursorLine =
    rawCursorText.slice(0, cursorCol - 1) + CURSOR_MARKER + rawCursorText.slice(cursorCol - 1);

  const render = (from: number, to: number): string => {
    const out: string[] = [];
    for (let n = from; n <= to; n++) {
      out.push(n === cursorLine ? markedCursorLine : (lines[n - 1] ?? ''));
    }
    return out.join('\n');
  };

  let text = render(startLine, endLine);
  let truncated = false;

  // Shed whole lines from the end that is FARTHER from the cursor until the
  // budget is met. At most `before + after` iterations over an <= 81-line array,
  // so the quadratic re-render is bounded and trivial; doing it by measurement
  // rather than by arithmetic is what makes it correct for mixed line lengths.
  while (text.length > maxChars && (startLine < cursorLine || endLine > cursorLine)) {
    const leadIn = cursorLine - startLine;
    const leadOut = endLine - cursorLine;
    if (leadIn >= leadOut && startLine < cursorLine) startLine++;
    else if (endLine > cursorLine) endLine--;
    else startLine++;
    text = render(startLine, endLine);
    truncated = true;
  }

  // The cursor line alone is over budget (a minified bundle, a data blob). Keep
  // the marker centred and cut both sides, rather than the source's slice from
  // the front which discards the marker and says nothing.
  if (text.length > maxChars) {
    const keep = Math.max(0, maxChars - CURSOR_MARKER.length);
    const half = Math.floor(keep / 2);
    const left = rawCursorText.slice(Math.max(0, cursorCol - 1 - half), cursorCol - 1);
    const right = rawCursorText.slice(cursorCol - 1, cursorCol - 1 + (keep - left.length));
    text = left + CURSOR_MARKER + right;
    truncated = true;
  }

  return { text, startLine, endLine, cursorLine, cursorCol, totalLines, truncated };
}
