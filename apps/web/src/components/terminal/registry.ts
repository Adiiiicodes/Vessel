/**
 * Live xterm instances, by terminal id.
 *
 * The panel's toolbar needs the SCREEN — "download what this terminal shows",
 * "what did the failing command print" — and the screen belongs to the
 * emulator, not to the store. The store holds the bytes; the emulator holds
 * what those bytes drew, which is a different thing the moment a cursor moves.
 *
 * A module-level map rather than a ref threaded through props because the
 * lifetimes do not line up: the emulator is created in an effect, the toolbar
 * is a sibling, and a terminal tab that is not in front is still mounted.
 */

import type { Terminal } from '@xterm/xterm';

import { IS_DEV_ENV } from '@/lib/constants';

declare global {
  interface Window {
    /** Dev-only handle for the browser checks — the same pattern as
     *  `window.__vesselRenderCounts`. Absent in a production build. */
    __vesselTerminals?: Record<string, Terminal>;
  }
}

const terminals = new Map<string, Terminal>();

export function registerTerminal(id: string, term: Terminal): void {
  terminals.set(id, term);
  if (IS_DEV_ENV && typeof window !== 'undefined') {
    (window.__vesselTerminals ??= {})[id] = term;
  }
}

export function unregisterTerminal(id: string): void {
  terminals.delete(id);
  if (IS_DEV_ENV && typeof window !== 'undefined' && window.__vesselTerminals) {
    delete window.__vesselTerminals[id];
  }
}

export function getTerminal(id: string): Terminal | undefined {
  return terminals.get(id);
}

/**
 * The rendered text of a terminal's buffer, blank tail lines trimmed.
 *
 * `translateToString(true)` is xterm's own rendering of one row — the escape
 * sequences are already gone, because they were interpreted rather than
 * stripped. That is the difference between this and the regex sanitiser it
 * replaces: `\x1b[2;1H` moved the cursor here, and was deleted there.
 */
export function screenText(id: string, maxLines = Infinity): string {
  const term = terminals.get(id);
  if (!term) return '';
  const buffer = term.buffer.active;
  const rows: string[] = [];
  for (let y = 0; y < buffer.length; y += 1) {
    rows.push(buffer.getLine(y)?.translateToString(true) ?? '');
  }
  while (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
  return (maxLines === Infinity ? rows : rows.slice(-maxLines)).join('\n');
}
