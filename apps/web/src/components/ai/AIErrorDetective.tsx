/**
 * AIErrorDetective
 *
 * Proactively shown inside the terminal panel when a command exits with
 * a non-zero code. Streams an AI diagnosis + fix suggestion and offers
 * action buttons:
 *   - "Apply fix" for code changes
 *   - "Run command" for command fixes (inserts corrected command in terminal)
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

import { Bug, ChevronDown, ChevronUp, X } from 'lucide-react';
import type { Socket } from '@/lib/socket';

import { Button } from '@/components/ui/button';
import { streamDebugError, type DebugErrorParams } from '@/lib/aiClient';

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
  /** Called when user clicks "Run command" — inserts command into terminal */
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
    <div className="mx-2 my-1.5 rounded-xl bg-vessel-raised">
      {/* Title bar. The toggle and the dismiss are two buttons side by side,
          because one button cannot sit inside another. The diagnosis is the
          second thing in the toggle and wraps: it is the answer, and nothing
          else on the block repeats it. */}
      <div className="flex items-start gap-1 py-1.5 pl-3 pr-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-start gap-2 rounded-lg py-1 text-left text-xs leading-5 text-vessel-muted transition-colors hover:text-vessel-text"
        >
          <Bug className="mt-0.5 size-4 shrink-0 text-vessel-danger" aria-hidden="true" />
          <span className="shrink-0 font-semibold text-vessel-text">AI Error Detective</span>
          <span className="min-w-0 flex-1 text-vessel-dim">
            {isStreaming ? 'Analysing…' : diagnosis}
          </span>
          {expanded ? (
            <ChevronUp className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronDown className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          aria-label="Dismiss"
          title="Dismiss"
          onClick={() => {
            cancelRef.current?.();
            onDismiss();
          }}
          className="icon-btn"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      {/* Body */}
      {expanded && (
        <div className="space-y-3 px-3 pb-3">
          {/* FIX explanation line */}
          {fix && <p className="text-[0.8125rem] leading-relaxed text-vessel-dim">{fix}</p>}

          {/* Streaming preview (before patch/command is parsed) */}
          {isStreaming && !patch && !correctedCommand && fullText && (
            <p className="text-xs leading-relaxed text-vessel-muted">
              {fullText.slice(0, 220)}{fullText.length > 220 ? '…' : ''}
            </p>
          )}

          {/* Command block — for fixing wrong commands */}
          {correctedCommand && (
            <div>
              <p className="mb-1.5 text-xs font-medium text-vessel-dim">Corrected command</p>
              <pre className="max-h-24 overflow-auto whitespace-pre-wrap rounded-lg bg-vessel-bg-deep p-3 font-mono text-xs text-vessel-text">
                {correctedCommand}
              </pre>
              {hasCommand && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    onInsertCommand(correctedCommand);
                    onDismiss();
                  }}
                  className="mt-2"
                >
                  Run command
                </Button>
              )}
            </div>
          )}

          {/* Patch block — for code fixes */}
          {patch && (
            <div>
              <p className="mb-1.5 text-xs font-medium text-vessel-dim">Code fix</p>
              {patch === 'NO_FILE_FIX' ? (
                // A sentence, so it is set as one rather than as code.
                <p className="text-xs leading-relaxed text-vessel-muted">
                  No file change can fix this. Check the command, dependencies, or environment.
                </p>
              ) : (
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-vessel-bg-deep p-3 font-mono text-xs text-vessel-text">
                  {patch}
                </pre>
              )}

              {hasApplicableFix && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    onApplyFix(patch);
                    onDismiss();
                  }}
                  className="mt-2"
                >
                  Apply fix
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
