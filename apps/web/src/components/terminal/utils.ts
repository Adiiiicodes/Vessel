/**
 * Utility functions for formatting terminal output.
 * Features:
 * - Execution time formatting
 * - Timestamp formatting
 * - Message type coloring
 *
 * 
 */

import {
  ExecutionResultType,
  type ExecutionResult,
} from '@/types/terminal';

const ANSI_OSC_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function isPrintableChar(char: string) {
  return char >= ' ' || char === '\t';
}

export const sanitizeTerminalOutput = (value: string): string => {
  if (!value) return '';

  // Only strip OSC sequences up-front (window title, hyperlinks, etc.)
  // Everything else is handled char-by-char so we never accidentally split
  // a multi-byte escape sequence and leave its tail as visible garbage.
  const normalized = value
    .replace(/\r\n/g, '\n')
    .replace(ANSI_OSC_REGEX, '');

  let result = '';
  let currentLine = '';
  let index = 0;

  while (index < normalized.length) {
    const char = normalized[index];

    if (char === '\x1b') {
      const remaining = normalized.slice(index);

      // SGR color code (e.g. \x1b[1;32m, \x1b[0m) — keep for renderAnsi
      const sgrMatch = remaining.match(/^\x1b\[([0-9;]*)m/);
      if (sgrMatch) {
        currentLine += sgrMatch[0];
        index += sgrMatch[0].length;
        continue;
      }

      // Cursor-to-column-0 (\x1b[G, \x1b[0G) or erase-line (\x1b[K, \x1b[2K)
      // These are how PTY programs (npm, yarn) implement spinner overwrites.
      // Treat them as \r so the current line is cleared, not appended.
      const lineResetMatch = remaining.match(/^\x1b\[[0-9;]*[GK]/);
      if (lineResetMatch) {
        currentLine = '';
        index += lineResetMatch[0].length;
        continue;
      }

      // Any other CSI sequence (\x1b[ ... final-byte) — skip entirely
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

export const formatExecutionTime = (ms: number) => {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  return `${(ms / 1000).toFixed(2)}s`;
};

export const formatTimestamp = (date: Date) => {
  return date.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
};

export const getMessageColor = (type?: ExecutionResultType) => {
  switch (type) {
    case ExecutionResultType.WARNING:
      return 'text-yellow-500';
    case ExecutionResultType.ERROR:
      return 'text-red-500';
    case ExecutionResultType.INFO:
      return 'text-blue-500';
    default:
      return '';
  }
};

const formatLogEntry = (result: ExecutionResult): string => {
  const timestamp = formatTimestamp(result.timestamp ?? new Date());

  // Add execution details if available
  const executionDetails =
    result.language && result.version && result.executionTime
      ? ` - ${result.language} v${result.version} (${result.executionTime}ms)`
      : '';

  // For error messages
  if (result.run.stderr) {
    return `[${timestamp}]${executionDetails}\n${sanitizeTerminalOutput(result.run.stdout || 'Error:')} ${sanitizeTerminalOutput(result.run.stderr)}${
      result.run.code ? `\nProcess exited with code ${result.run.code}` : ''
    }`;
  }

  // For regular output
  const message = result.run.stdout
    ? sanitizeTerminalOutput(result.run.stdout).trimEnd()
    : 'No output';

  return `[${timestamp}]${executionDetails}\n${message}`;
};

export const handleDownloadLogs = (results: ExecutionResult[]) => {
  const logs = results.map(formatLogEntry).join('\n\n');

  const blob = new Blob([logs], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;

  const now = new Date();
  const datePart = `${String(now.getDate()).padStart(2, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${now.getFullYear()}`;
  const timePart = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}-${String(now.getSeconds()).padStart(2, '0')}`;
  a.download = `codex-terminal-${datePart}--${timePart}.txt`;

  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};
