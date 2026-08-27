/**
 * Terminal output component that displays execution results.
 * Features:
 * - Timestamped output
 * - Color-coded messages (VS Code-style prompt colors)
 * - Execution time display
 * - Error output handling
 * - ANSI color code rendering for prompts
 */

import type React from 'react';

import type { ExecutionResult } from '@/types/terminal';

import { cn } from '@/lib/utils';

import {
  formatExecutionTime,
  formatTimestamp,
  getMessageColor,
  sanitizeTerminalOutput,
} from '../utils';

interface OutputProps {
  result: ExecutionResult;
}

const URL_REGEX = /https?:\/\/[^\s)>\]'"]+/g;

/** Split a plain text segment by URLs and render links inline. */
function renderSegment(text: string, className: string, segKey: number) {
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  URL_REGEX.lastIndex = 0;

  while ((m = URL_REGEX.exec(text)) !== null) {
    if (m.index > last) {
      nodes.push(
        <span key={`${segKey}-t${last}`} className={className}>
          {text.slice(last, m.index)}
        </span>,
      );
    }
    const url = m[0];
    nodes.push(
      <a
        key={`${segKey}-u${m.index}`}
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-cyan-400 underline decoration-cyan-400/50 hover:text-cyan-300 cursor-pointer"
        onClick={(e) => e.stopPropagation()}
      >
        {url}
      </a>,
    );
    last = m.index + url.length;
  }

  if (last < text.length) {
    nodes.push(
      <span key={`${segKey}-t${last}`} className={className}>
        {text.slice(last)}
      </span>,
    );
  }

  return nodes;
}

/**
 * Render text with basic ANSI SGR color support and clickable URLs.
 * Supports: \x1b[1;32m (bold green), \x1b[1;34m (bold blue), \x1b[0m (reset), etc.
 */
function renderAnsi(text: string) {
  const parts: { text: string; className: string }[] = [];
  const regex = /\x1b\[([0-9;]*)m/g;
  let lastIndex = 0;
  let currentClass = '';

  let match;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: text.slice(lastIndex, match.index), className: currentClass });
    }
    const code = match[1];
    if (code === '0' || code === '') {
      currentClass = '';
    } else if (code === '1;32') {
      currentClass = 'font-bold text-green-500';
    } else if (code === '1;34') {
      currentClass = 'font-bold text-blue-400';
    } else if (code === '1;31') {
      currentClass = 'font-bold text-red-500';
    } else if (code === '1;33') {
      currentClass = 'font-bold text-yellow-500';
    } else if (code === '1;36') {
      currentClass = 'font-bold text-cyan-400';
    } else if (code === '1;37') {
      currentClass = 'font-bold text-white';
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push({ text: text.slice(lastIndex), className: currentClass });
  }

  // For each text segment, further split on URLs to make them clickable
  const nodes = parts.flatMap((p, i) => renderSegment(p.text, p.className, i));

  return <>{nodes}</>;
}

const Output = ({ result }: OutputProps) => {
  const timestamp = new Date(result.timestamp ?? 0);
  const messageColor = getMessageColor(result.type);
  const sanitizedStdout = sanitizeTerminalOutput(result.run.stdout || '');
  const sanitizedStderr = sanitizeTerminalOutput(result.run.stderr || '');

  return (
    <div>
      <div className="flex">
        <span className="mr-3 shrink-0 text-[11px] text-[#7d8590] tabular-nums">
          [{formatTimestamp(timestamp)}]
        </span>
        <div className="flex-1 min-w-0">
          {result.type === 'output' && result.language !== 'shell' && (
            <div className="text-[11px] text-[#7d8590]/60 mb-0.5">
              {`${String(result.language).charAt(0).toUpperCase() + String(result.language).slice(1)} v${result.version} (${'executionTime' in result && formatExecutionTime(result.executionTime ?? 0)})`}
            </div>
          )}

          {sanitizedStdout && (
            <div className={cn('whitespace-pre-wrap break-all', messageColor)}>
              {renderAnsi(sanitizedStdout)}
            </div>
          )}

          {sanitizedStderr && (
            <div className="whitespace-pre-wrap break-all text-red-500">
              {sanitizedStderr}
            </div>
          )}

          {result.run.code !== 0 && result.run.code !== undefined && result.type !== 'info' && (
            <div className="text-red-500">
              Process exited with code {result.run.code}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export { Output };
