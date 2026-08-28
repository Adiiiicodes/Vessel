/**
 * AIErrorDetective
 *
 * Proactively shown inside the terminal panel when a command exits with
 * a non-zero code. Streams an AI diagnosis + fix suggestion and offers
 * action buttons:
 *   - "Apply Fix" for code changes
 *   - "Run Command" for command fixes (inserts corrected command in terminal)
 *
 * The AI responds in a structured format:
 *   DIAGNOSIS: <definitive root cause>
 *   FIX: <short explanation>
 *   ```command
 *   <corrected command to run>
 *   ```
 *   OR
 *   ```fix
 *   <corrected file content or NO_FILE_FIX>
 *   ```
 *
 * The component parses these segments and renders them individually.
 */

'use client';

import { useEffect, useRef, useState } from 'react';

import { Bug, ChevronDown, ChevronUp, Play, X, Zap } from 'lucide-react';
import type { Socket } from '@/lib/socket';

import { streamDebugError, type DebugErrorParams } from '@/lib/aiClient';
import { cn } from '@/lib/utils';

export interface TerminalError {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface AIErrorDetectiveProps {
  socket: Socket | null;
  error: TerminalError | null;
  currentFile: string | null;
  fileContent: string;
  language: string;
  projectId?: string;
  /** Current working directory in the container */
  cwd?: string;
  projectType?: string;
  onApplyFix: (newContent: string) => void;
  /** Called when user clicks "Run Command" — inserts command into terminal */
  onInsertCommand?: (command: string) => void;
  onDismiss: () => void;
}

function parseDiagnosis(text: string): string {
  return text.match(/DIAGNOSIS:\s*(.+?)(?=\n|FIX:|$)/s)?.[1]?.trim() ?? '';
}

function parseFix(text: string): string {
  return text.match(/FIX:\s*(.+?)(?=```|$)/s)?.[1]?.trim() ?? '';
}

function parsePatch(text: string): string {
  const m = text.match(/```(?:fix|patch|diff)\n([\s\S]+?)```/);
  return m?.[1]?.trim() ?? '';
}

function parseCommand(text: string): string {
  const m = text.match(/```command\n([\s\S]+?)```/);
  return m?.[1]?.trim() ?? '';
}

export function AIErrorDetective({
  socket,
  error,
  currentFile,
  fileContent,
  language,
  projectId,
  cwd,
  projectType,
  onApplyFix,
  onInsertCommand,
  onDismiss,
}: AIErrorDetectiveProps) {
  const [fullText, setFullText] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const cancelRef = useRef<(() => void) | null>(null);

  // Start analysis whenever a new error arrives
  useEffect(() => {
    if (!error || !socket?.connected) return;

    // Reset state
    setFullText('');
    setIsStreaming(true);
    setExpanded(true);
    cancelRef.current?.();

    const params: DebugErrorParams = {
      command: error.command,
      stdout: error.stdout,
      stderr: error.stderr,
      exitCode: error.exitCode,
      filepath: currentFile ?? 'unknown',
      fileContent,
      language,
      projectId,
      cwd,
      projectType,
    };

    cancelRef.current = streamDebugError(
      socket,
      params,
      (chunk) => setFullText((prev) => prev + chunk),
      () => setIsStreaming(false),
      () => setIsStreaming(false),
    );

    return () => cancelRef.current?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);

  // Cleanup on unmount
  useEffect(() => () => cancelRef.current?.(), []);

  if (!error) return null;

  const diagnosis = parseDiagnosis(fullText);
  const fix = parseFix(fullText);
  const patch = parsePatch(fullText);
  const correctedCommand = parseCommand(fullText);
  const hasApplicableFix = patch && patch !== 'NO_FILE_FIX' && !!currentFile;
  const hasCommand = !!correctedCommand && !!onInsertCommand;

  return (
    <div className="mx-2 my-1.5 overflow-hidden rounded-lg border border-red-500/20 bg-red-500/[0.04] backdrop-blur-sm">
      {/* Title bar */}
      <div
        className="flex cursor-pointer items-center justify-between px-3 py-2 transition-colors hover:bg-red-500/[0.03]"
        onClick={() => setExpanded((v) => !v)}
      >
        <div className="flex items-center gap-2">
          <Bug className="size-4 text-red-400" />
          <span className="text-xs font-medium text-red-300">
            AI Error Detective
            {isStreaming && ' — analysing…'}
            {!isStreaming && diagnosis && ` — ${diagnosis}`}
          </span>
          {isStreaming && (
            <span className="size-1.5 animate-pulse rounded-full bg-vessel-accent" />
          )}
        </div>
        <div className="flex items-center gap-2">
          {expanded ? (
            <ChevronUp className="size-3 text-vessel-muted" />
          ) : (
            <ChevronDown className="size-3 text-vessel-muted" />
          )}
          <X
            className="size-3 text-vessel-muted hover:text-red-300"
            onClick={(e) => {
              e.stopPropagation();
              cancelRef.current?.();
              onDismiss();
            }}
          />
        </div>
      </div>

      {/* Body */}
      {expanded && (
        <div className="space-y-2 px-3 pb-3">
          {/* FIX explanation line */}
          {fix && (
            <p className="text-xs text-vessel-text">{fix}</p>
          )}

          {/* Streaming preview (before patch/command is parsed) */}
          {isStreaming && !patch && !correctedCommand && fullText && (
            <p className="text-xs italic text-vessel-muted">
              {fullText.slice(0, 220)}{fullText.length > 220 ? '…' : ''}
            </p>
          )}

          {/* Command block — for fixing wrong commands */}
          {correctedCommand && (
            <div>
              <div className="mb-1 flex items-center gap-1.5">
                <span className="text-[10px] font-medium uppercase tracking-wider text-green-400">
                  Corrected Command
                </span>
              </div>
              <pre className="max-h-24 overflow-auto rounded bg-black/40 p-2 font-mono text-xs text-green-300 whitespace-pre-wrap">
                {correctedCommand}
              </pre>
              {hasCommand && (
                <button
                  onClick={() => {
                    onInsertCommand(correctedCommand);
                    onDismiss();
                  }}
                  className="mt-2 flex items-center gap-1.5 rounded border border-green-500/30 bg-green-500/20 px-3 py-1.5 text-xs text-green-400 transition-colors hover:bg-green-500/30"
                >
                  <Play className="size-3" />
                  Run Command
                </button>
              )}
            </div>
          )}

          {/* Patch block — for code fixes */}
          {patch && (
            <div>
              <div className="mb-1 flex items-center gap-1.5">
                <span className="text-[10px] font-medium uppercase tracking-wider text-vessel-muted">
                  Code Fix
                </span>
              </div>
              <pre
                className={cn(
                  'max-h-40 overflow-auto rounded bg-black/40 p-2 font-mono text-xs whitespace-pre-wrap',
                  patch === 'NO_FILE_FIX' ? 'text-vessel-muted' : 'text-vessel-text',
                )}
              >
                {patch === 'NO_FILE_FIX'
                  ? 'No file change can fix this. Check the command, dependencies, or environment.'
                  : patch}
              </pre>

              {hasApplicableFix && (
                <button
                  onClick={() => {
                    onApplyFix(patch);
                    onDismiss();
                  }}
                  className="mt-2 flex items-center gap-1.5 rounded border border-vessel-accent/30 bg-vessel-accent/20 px-3 py-1.5 text-xs text-vessel-accent transition-colors hover:bg-vessel-accent/30"
                >
                  <Zap className="size-3" />
                  Apply Fix
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
