/**
 * Status bar component that displays editor information.
 * Features:
 * - Current language display
 * - Cursor position tracking
 * - Selection feedback
 * - Container status indicator
 * - Current file path
 */

import { memo } from 'react';

import { Monaco } from '@monaco-editor/react';
import { Circle, FileCode, Languages } from 'lucide-react';
import type * as monaco from 'monaco-editor';

import { cn } from '@/lib/utils';



type StatusBarCursorPosition = {
  readonly line: number;
  readonly column: number;
  readonly selected?: number;
};

interface StatusBarProps {
  monaco: Monaco | null;
  editor: monaco.editor.IStandaloneCodeEditor | null;
  readonly cursorPosition: StatusBarCursorPosition;
  containerStatus?: string;
  currentFile?: string | null;
  className?: string;
}

const MemoizedLanguageLabel = memo(function MemoizedLanguagesIcon() {
  return (
    <span className="flex items-center gap-x-1">
      <Languages className="size-3.5" aria-hidden="true" />
      <span className="sr-only">Current language:</span>
      Language:
    </span>
  );
});

function formatCursorPosition({
  line,
  column,
  selected,
}: StatusBarCursorPosition): string {
  const basePosition = `Ln ${line}, Col ${column}`;
  return selected ? `${basePosition} (${selected} selected)` : basePosition;
}

// The status is a `WorkspaceState` from the contract now, not a free string.
// `paused` is gone: it split into `hibernating`/`hibernated` (container kept,
// resumable) and `stopping`/`stopped` (a real teardown), which is the
// distinction the old single string could not carry.
function getContainerStatusColor(status?: string): string {
  switch (status) {
    case 'running':
      return 'text-emerald-400';
    case 'starting':
    case 'hibernating':
    case 'hibernated':
    case 'stopping':
      return 'text-amber-400';
    case 'stopped':
    case 'error':
      return 'text-red-400';
    default:
      return 'text-[#7d8590]';
  }
}

function getContainerDotGlow(status?: string): string {
  switch (status) {
    case 'running':
      return 'shadow-[0_0_6px_rgba(52,211,153,0.5)]';
    case 'starting':
    case 'hibernating':
    case 'hibernated':
    case 'stopping':
      return 'shadow-[0_0_6px_rgba(251,191,36,0.4)]';
    case 'stopped':
    case 'error':
      return 'shadow-[0_0_6px_rgba(248,113,113,0.4)]';
    default:
      return '';
  }
}

function formatContainerStatus(status?: string): string {
  if (!status) return 'Unknown';
  return status.charAt(0).toUpperCase() + status.slice(1);
}

const StatusBar = memo(function StatusBar({
  monaco,
  editor,
  cursorPosition,
  containerStatus,
  currentFile,
  className,
}: StatusBarProps) {
  if (!monaco || !editor) return null;

  return (
    <section
      className={cn(
        `animate-fade-in fixed inset-x-0 bottom-0 z-20 h-7
        border-t border-white/[0.06] bg-[#0d1117]/95 backdrop-blur-md`,
        className,
      )}
      role="status"
      aria-label="Editor status bar"
    >
      <div
        className="flex h-full items-center justify-between gap-x-2 px-3 text-[11px]
          font-mono text-[#7d8590]"
      >
        {/* Left side: Container status and current file */}
        <div className="flex items-center gap-x-3">
          <div
            className="flex items-center gap-x-1.5"
            aria-label={`Container status: ${formatContainerStatus(containerStatus)}`}
          >
            <Circle
              className={cn(
                'size-2 fill-current rounded-full',
                getContainerStatusColor(containerStatus),
                getContainerDotGlow(containerStatus),
              )}
              aria-hidden="true"
            />
            <span className={cn(
              'text-[11px]',
              getContainerStatusColor(containerStatus),
            )}>
              {formatContainerStatus(containerStatus)}
            </span>
          </div>

          {currentFile && (
            <>
              <div className="h-3 w-px bg-white/[0.08]" />
              <div className="flex items-center gap-x-1.5">
                <FileCode className="size-3 text-[#00e5ff]/60" aria-hidden="true" />
                <span className="max-w-[250px] truncate text-[#7d8590]/80">
                  {currentFile}
                </span>
              </div>
            </>
          )}
        </div>

        {/* Right side: Language and cursor position */}
        <div className="flex items-center gap-x-3">
          <div className="flex items-center text-[#7d8590]/70">
            <MemoizedLanguageLabel />
          </div>
          <div className="h-3 w-px bg-white/[0.08]" />
          <div
            className="flex items-center text-[#7d8590]/70"
            aria-live="polite"
            aria-atomic="true"
          >
            {formatCursorPosition(cursorPosition)}
          </div>
        </div>
      </div>
    </section>
  );
});

StatusBar.displayName = 'StatusBar';

export { StatusBar, type StatusBarCursorPosition };
