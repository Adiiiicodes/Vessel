/**
 * The status bar.
 *
 * IT RENDERED THE WORD "Language:" AND NOTHING AFTER IT. The label was a
 * memoised component called `MemoizedLanguageLabel` containing an icon, a
 * screen-reader string and the literal text `Language:` — with no value beside
 * it, and no prop through which one could arrive. It took `monaco` and `editor`
 * as props and used them for exactly one thing: returning `null` when they were
 * absent. The language was sitting in `editor.getModel().getLanguageId()` the
 * whole time, and in the file extension before that.
 *
 * It is presentational now — every value is a prop, computed by
 * `StatusBarPanel` from the store — and it shows five things that are true:
 * the socket's state, the container's state, the active file, its language, and
 * where the caret is.
 *
 * The socket's state and the container's are SEPARATE indicators on purpose.
 * They are different facts: a connected socket can be looking at a hibernated
 * container, and the page used to conflate them into one string that could
 * describe neither.
 */

import { memo } from 'react';

import { Circle, FileCode, Languages, Wifi, WifiOff } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { ConnectionState, CursorPosition } from '@/stores/workspace';

interface StatusBarProps {
  connection: ConnectionState;
  /** A `WorkspaceState` from the contract, or undefined before the join. */
  containerStatus?: string;
  /** Workspace-relative path of the file in the editor. */
  currentFile?: string | null;
  /** Monaco language id of that file — `plaintext`, never blank. */
  language: string;
  cursorPosition: CursorPosition;
  className?: string;
}

function formatCursorPosition({ line, column, selected }: CursorPosition): string {
  const base = `Ln ${line}, Col ${column}`;
  return selected ? `${base} (${selected} selected)` : base;
}

/**
 * The container's lifecycle colours. `paused` is gone from the contract: it
 * split into `hibernating`/`hibernated` (container kept, resumable) and
 * `stopping`/`stopped` (a real teardown), which is the distinction the old
 * single string could not carry.
 */
function containerColor(status?: string): string {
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
      return 'text-vessel-muted';
  }
}

function containerGlow(status?: string): string {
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

function titleCase(value?: string): string {
  if (!value) return 'Unknown';
  return value.charAt(0).toUpperCase() + value.slice(1);
}

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  idle: 'Offline',
  connecting: 'Connecting',
  connected: 'Connected',
  reconnecting: 'Reconnecting',
  error: 'Disconnected',
};

function connectionColor(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return 'text-vessel-accent';
    case 'connecting':
    case 'reconnecting':
      return 'text-amber-400';
    default:
      return 'text-red-400';
  }
}

const StatusBar = memo(function StatusBar({
  connection,
  containerStatus,
  currentFile,
  language,
  cursorPosition,
  className,
}: StatusBarProps) {
  const Signal = connection === 'connected' ? Wifi : WifiOff;

  return (
    <section
      className={cn(
        `flex h-7 shrink-0 items-center border-t border-white/[0.06]
         bg-vessel-surface/95 backdrop-blur-md`,
        className,
      )}
      role="status"
      aria-label="Editor status bar"
    >
      <div className="flex h-full w-full items-center justify-between gap-x-2 px-3 font-mono text-[11px] text-vessel-muted">
        {/* Left: the two things that can be down. */}
        <div className="flex items-center gap-x-3">
          <div
            className="flex items-center gap-x-1.5"
            data-testid="status-connection"
            aria-label={`Connection: ${CONNECTION_LABEL[connection]}`}
          >
            <Signal
              className={cn('size-3', connectionColor(connection))}
              aria-hidden="true"
            />
            <span className={cn('text-[11px]', connectionColor(connection))}>
              {CONNECTION_LABEL[connection]}
            </span>
          </div>

          <div className="h-3 w-px bg-white/[0.08]" />

          <div
            className="flex items-center gap-x-1.5"
            data-testid="status-container"
            aria-label={`Container status: ${titleCase(containerStatus)}`}
          >
            <Circle
              className={cn(
                'size-2 rounded-full fill-current',
                containerColor(containerStatus),
                containerGlow(containerStatus),
              )}
              aria-hidden="true"
            />
            <span className={cn('text-[11px]', containerColor(containerStatus))}>
              {titleCase(containerStatus)}
            </span>
          </div>

          {currentFile && (
            <>
              <div className="h-3 w-px bg-white/[0.08]" />
              <div className="flex items-center gap-x-1.5" data-testid="status-file">
                <FileCode className="size-3 text-vessel-accent/60" aria-hidden="true" />
                <span className="max-w-[280px] truncate text-vessel-muted/80">
                  {currentFile}
                </span>
              </div>
            </>
          )}
        </div>

        {/* Right: the language, WITH ITS VALUE, and the caret. */}
        <div className="flex items-center gap-x-3">
          <div
            className="flex items-center gap-x-1 text-vessel-muted/70"
            data-testid="status-language"
          >
            <Languages className="size-3.5" aria-hidden="true" />
            <span className="sr-only">Current language:</span>
            <span>{language}</span>
          </div>
          <div className="h-3 w-px bg-white/[0.08]" />
          <div
            className="flex items-center text-vessel-muted/70"
            data-testid="status-cursor"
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

export { StatusBar };
