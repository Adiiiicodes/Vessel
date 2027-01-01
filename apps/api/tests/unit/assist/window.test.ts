// Tests for the cursor-window builder.
//
// Bounds are the whole job here. Every interesting case is a cursor at or past
// an edge of the file, because that is where an earlier version silently
// produced a window with no cursor in it.

import { describe, it, expect } from 'vitest';
import {
  buildCursorWindow,
  CURSOR_MARKER,
  ASSIST_WINDOW_BEFORE,
  ASSIST_WINDOW_AFTER,
} from '../../../src/services/assist/window.js';

/** A file of `n` lines, each `line-<i>`, 1-indexed. */
function file(n: number): string {
  return Array.from({ length: n }, (_, i) => `line-${i + 1}`).join('\n');
}

describe('buildCursorWindow — the slice', () => {
  it('takes 40 lines either side of the cursor by default', () => {
    const w = buildCursorWindow({ content: file(500), line: 200, col: 1 });
    expect(w.startLine).toBe(200 - ASSIST_WINDOW_BEFORE);
    expect(w.endLine).toBe(200 + ASSIST_WINDOW_AFTER);
    expect(w.text.split('\n')).toHaveLength(ASSIST_WINDOW_BEFORE + 1 + ASSIST_WINDOW_AFTER);
    expect(w.truncated).toBe(false);
  });

  it('is SYMMETRIC — an earlier version was 40 above and 39 below, off by one', () => {
    const w = buildCursorWindow({ content: file(500), line: 200, col: 1 });
    expect(w.cursorLine - w.startLine).toBe(w.endLine - w.cursorLine);
  });

  it('honours explicit before/after', () => {
    const w = buildCursorWindow({ content: file(100), line: 50, col: 1, before: 2, after: 3 });
    expect([w.startLine, w.endLine]).toEqual([48, 53]);
    expect(w.text.split('\n').map((l) => l.replace(CURSOR_MARKER, ''))).toEqual([
      'line-48',
      'line-49',
      'line-50',
      'line-51',
      'line-52',
      'line-53',
    ]);
  });
});

describe('buildCursorWindow — bounds', () => {
  it('clamps at the top of the file WITHOUT growing the other end', () => {
    const w = buildCursorWindow({ content: file(500), line: 3, col: 1 });
    expect(w.startLine).toBe(1);
    expect(w.endLine).toBe(43);
  });

  it('clamps at the end of the file', () => {
    const w = buildCursorWindow({ content: file(50), line: 50, col: 1 });
    expect([w.startLine, w.endLine]).toEqual([10, 50]);
  });

  it('clamps a cursor line past the end of the file onto the last line', () => {
    // An editor reports this on a trailing empty line. An earlier version silently
    // omitted the marker entirely here and prompted with a cursorless window.
    const w = buildCursorWindow({ content: file(10), line: 9999, col: 1 });
    expect(w.cursorLine).toBe(10);
    expect(w.text).toContain(CURSOR_MARKER);
  });

  it('clamps a zero or negative line onto line 1', () => {
    for (const line of [0, -5, Number.NaN]) {
      const w = buildCursorWindow({ content: file(10), line, col: 1 });
      expect(w.cursorLine).toBe(1);
      expect(w.startLine).toBe(1);
    }
  });

  it('handles an empty file with a one-line window containing only the marker', () => {
    const w = buildCursorWindow({ content: '', line: 1, col: 1 });
    expect(w.text).toBe(CURSOR_MARKER);
    expect([w.startLine, w.endLine, w.totalLines]).toEqual([1, 1, 1]);
  });

  it('splits CRLF files without leaving a stray carriage return on every line', () => {
    const w = buildCursorWindow({ content: 'a\r\nb\r\nc', line: 2, col: 2 });
    expect(w.text).toBe(`a\nb${CURSOR_MARKER}\nc`);
    expect(w.text).not.toContain('\r');
  });
});

describe('buildCursorWindow — the marker', () => {
  it('splices INLINE at the column, which an earlier version could not do at all', () => {
    const w = buildCursorWindow({ content: 'const x = foo(bar);', line: 1, col: 15 });
    expect(w.text).toBe(`const x = foo(${CURSOR_MARKER}bar);`);
  });

  it('accepts a column one past the last character — the end-of-line caret', () => {
    const w = buildCursorWindow({ content: 'abc', line: 1, col: 4 });
    expect(w.text).toBe(`abc${CURSOR_MARKER}`);
    expect(w.cursorCol).toBe(4);
  });

  it('clamps a column past the end of the line', () => {
    const w = buildCursorWindow({ content: 'abc', line: 1, col: 900 });
    expect(w.text).toBe(`abc${CURSOR_MARKER}`);
    expect(w.cursorCol).toBe(4);
  });

  it('clamps a zero column to the start of the line', () => {
    const w = buildCursorWindow({ content: 'abc', line: 1, col: 0 });
    expect(w.text).toBe(`${CURSOR_MARKER}abc`);
  });

  it('marks exactly one line', () => {
    const w = buildCursorWindow({ content: file(20), line: 10, col: 1 });
    expect(w.text.split(CURSOR_MARKER)).toHaveLength(2);
  });
});

describe('buildCursorWindow — the character budget', () => {
  it('sheds lines from the far end first and KEEPS the cursor line', () => {
    // 60 lines of 10 chars either side; a 200-char budget cannot hold them all.
    const w = buildCursorWindow({
      content: Array.from({ length: 200 }, () => 'xxxxxxxxx').join('\n'),
      line: 100,
      col: 1,
      maxChars: 200,
    });
    expect(w.truncated).toBe(true);
    expect(w.text.length).toBeLessThanOrEqual(200);
    expect(w.text).toContain(CURSOR_MARKER);
    expect(w.startLine).toBeLessThanOrEqual(100);
    expect(w.endLine).toBeGreaterThanOrEqual(100);
  });

  it('truncates AROUND the column when the cursor line alone is over budget', () => {
    // An earlier version sliced from the front, which threw the marker away silently.
    const long = 'a'.repeat(500) + 'MID' + 'b'.repeat(500);
    const w = buildCursorWindow({ content: long, line: 1, col: 501, maxChars: 100 });
    expect(w.truncated).toBe(true);
    expect(w.text).toContain(CURSOR_MARKER);
    expect(w.text.length).toBeLessThanOrEqual(100);
  });

  it('leaves a window that fits alone', () => {
    const w = buildCursorWindow({ content: file(5), line: 3, col: 1, maxChars: 10_000 });
    expect(w.truncated).toBe(false);
  });
});

describe('buildCursorWindow — reported coordinates', () => {
  it('reports absolute 1-based bounds so a caller can map the answer back', () => {
    const w = buildCursorWindow({ content: file(1000), line: 700, col: 3 });
    expect(w).toMatchObject({
      startLine: 660,
      endLine: 740,
      cursorLine: 700,
      cursorCol: 3,
      totalLines: 1000,
    });
  });
});
