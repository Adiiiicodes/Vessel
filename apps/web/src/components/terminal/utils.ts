/**
 * What is left of the terminal's text handling after xterm.js took the screen.
 *
 * `sanitizeTerminalOutput` was the imported terminal's ANSI handling: a
 * character-by-character walk that kept SGR colour codes for a React renderer,
 * turned `\r`, `\x1b[K` and `\x1b[G` into "clear the current line" so npm's
 * spinner would overwrite, and DELETED every other CSI sequence. That last arm
 * is why nothing full-screen ever worked: `\x1b[2;1H` — put the cursor on row 2
 * — was thrown away, because a line list has no cursor to put anywhere.
 *
 * The pty no longer goes through it. xterm.js interprets those sequences
 * instead of stripping them, and `registry.screenText()` reads the RESULT —
 * `translateToString()` on the buffer's rows, which is the text the escape
 * codes drew rather than the text left over once they were deleted.
 *
 * The function survives for the one job it is still the right tool for: text
 * that is going somewhere with no terminal on the other end. Today that is the
 * assistant — a model reading `\x1b[1;32m` learns nothing from it — and the
 * caller is `AIErrorDetective` by way of the panel's diagnose request.
 */

/** OSC — window title, hyperlinks. Never printable, always safe to drop. */
const ANSI_OSC_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function isPrintableChar(char: string) {
  return char >= ' ' || char === '\t';
}

export const sanitizeTerminalOutput = (value: string): string => {
  if (!value) return '';

  const normalized = value.replace(/\r\n/g, '\n').replace(ANSI_OSC_REGEX, '');

  let result = '';
  let currentLine = '';
  let index = 0;

  while (index < normalized.length) {
    const char = normalized[index];

    if (char === '\x1b') {
      const remaining = normalized.slice(index);

      // Cursor-to-column-0 (\x1b[G) or erase-line (\x1b[K): treat as \r so a
      // progress line is replaced rather than appended.
      const lineResetMatch = remaining.match(/^\x1b\[[0-9;]*[GK]/);
      if (lineResetMatch) {
        currentLine = '';
        index += lineResetMatch[0].length;
        continue;
      }

      // Every other CSI sequence, SGR colours included — the destination is
      // plain text now, so a colour is as meaningless as a cursor move.
      const csiMatch = remaining.match(/^\x1b\[[0-9;?<>!=]*[A-Za-z@`~\\^_{}|]/);
      if (csiMatch) {
        index += csiMatch[0].length;
        continue;
      }

      // 3-char sequences: ESC ( x  ESC ) x  ESC # x  (charset designation etc.)
      if (index + 2 < normalized.length && '()#%'.includes(normalized[index + 1])) {
        index += 3;
        continue;
      }

      // Any other ESC + one char — skip both
      index += 2;
      continue;
    }

    if (char === '\r') {
      currentLine = '';
      index++;
      continue;
    }

    if (char === '\n') {
      result += `${currentLine}\n`;
      currentLine = '';
      index++;
      continue;
    }

    if (isPrintableChar(char)) {
      currentLine += char;
    }
    index++;
  }

  return result + currentLine;
};

/**
 * Save some text as a file.
 *
 * What it is GIVEN is the difference from the version this replaces. The old
 * download walked an `ExecutionResult[]` — the React renderer's own shape — and
 * ran every entry back through the sanitiser, so the file contained the
 * half-interpreted text the list had managed to show. The caller now passes
 * `screenText(id)`: the emulator's own rendering of its buffer.
 */
export const downloadText = (filename: string, text: string): void => {
  const blob = new Blob([text], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
};
