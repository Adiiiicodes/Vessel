/**
 * Apply a `file:changed` frame's edits to a string, the way Monaco applies them
 * to a model.
 *
 * THIS EXISTS BECAUSE THE STORE AND THE MODEL HAVE TO AGREE. A remote edit
 * lands in two places — `model.pushEditOperations` in the editor, and
 * `openFiles[path].content` in the store — and the editor's content-sync effect
 * exists precisely to notice when those two disagree and to make the model
 * match the store. So a store that recorded the new REVISION and kept the old
 * CONTENT was not merely stale: it was an instruction to the sync effect to
 * throw the remote edit away, which is defect (iii) exactly.
 *
 * The semantics copied here are `pushEditOperations`'s, and the one that
 * matters is that the edits are SIMULTANEOUS: every range is an offset into the
 * document as it was before any of them were applied, not into the partially
 * edited result. Applying them left to right would shift every subsequent range
 * by the length delta of the ones before it. Sorting by start offset and
 * splicing from the END is what keeps the earlier offsets valid, and it is why
 * this is not a three-line `reduce`.
 *
 * Positions are 1-based in both line and column — Monaco's convention, which
 * the contract's `Position` follows, and which `new monaco.Range(...)` in the
 * editor consumes without translation. Out-of-range positions are CLAMPED
 * rather than rejected: a frame that names a line past the end of our copy
 * means we have diverged from the hub, and dropping the text at the end of the
 * file is a better answer than throwing inside a socket handler.
 */

import type { TextEdit } from '@vessel/contract';

/** Byte-free offset of the first character of each 1-based line. */
function lineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

/** A 1-based line/column to an absolute offset, clamped into the document. */
function offsetOf(
  content: string,
  starts: number[],
  line: number,
  column: number,
): number {
  if (line < 1) return 0;
  if (line > starts.length) return content.length;
  const start = starts[line - 1];
  // The line ends at the next line's start (minus its newline), or at EOF.
  const end = line < starts.length ? starts[line] - 1 : content.length;
  const offset = start + Math.max(0, column - 1);
  return Math.min(offset, end);
}

/**
 * `content` with `edits` applied, exactly as Monaco would apply them.
 *
 * Overlapping ranges are not defined by the contract and are not defended
 * against here — Monaco does not accept them either.
 */
export function applyTextEdits(content: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return content;

  const starts = lineStarts(content);
  const resolved = edits.map((edit) => ({
    start: offsetOf(content, starts, edit.start.line, edit.start.column),
    end: offsetOf(content, starts, edit.end.line, edit.end.column),
    text: edit.text,
  }));

  // Descending, so each splice leaves the offsets of the edits still to come
  // untouched. `end - start` breaks the tie for two edits at the same offset so
  // the order is total and the result does not depend on the sort's stability.
  resolved.sort((a, b) => b.start - a.start || b.end - a.end);

  let next = content;
  for (const edit of resolved) {
    const from = Math.min(edit.start, edit.end);
    const to = Math.max(edit.start, edit.end);
    next = next.slice(0, from) + edit.text + next.slice(to);
  }
  return next;
}
