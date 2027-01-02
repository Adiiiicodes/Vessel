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

import { Bot, Circle, FileCode, Languages, Wifi, WifiOff } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { ConnectionState, CursorPosition } from '@/stores/workspace';

/** Where an agent is working, for the chip. */
export interface AgentWhere {
  label: string;
  activity: 'read' | 'edit' | 'write';
  path: string;
}

const AGENT_VERB: Record<AgentWhere['activity'], string> = {
  read: 'reading',
  edit: 'editing',
  write: 'writing',
};

interface StatusBarProps {
  connection: ConnectionState;
  /** A `WorkspaceState` from the contract, or undefined before the join. */
  containerStatus?: string;
  /** Workspace-relative path of the file in the editor. */
  currentFile?: string | null;
  /** Monaco language id of that file — `plaintext`, never blank. */
  language: string;
  cursorPosition: CursorPosition;
  /** A running agent's position, or null when none is working. */
  agent?: AgentWhere | null;
  onOpenAgentFile?: (path: string) => void;
  className?: string;
}

function formatCursorPosition({ line, column, selected }: CursorPosition): string {
  const base = `Ln ${line}, Col ${column}`;
  return selected ? `${base} (${selected} selected)` : base;
}

/**
 * The container's lifecycle colours. `paused` is gone from the contract: it
 * split into `hibernating`/`hibernated` (container kept, resumable) and
 * `stopping`/`stopped` (an actual teardown), which is the distinction the old
 * single string could not carry.
 *
 * THE `field-*` STATE COLOURS, here and for the connection. The bar is painted
 * in the bottle green, which is the same green in both themes, so a state on it
 * cannot borrow the theme's own: the light theme's are dark enough to vanish.
 * The colour goes on the dot or the icon and the word beside it stays chalk, so
 * the state is never carried by colour alone.
 */
function containerColor(status?: string): string {
  switch (status) {
    case 'running':
      return 'text-vessel-field-ok';
    case 'starting':
    case 'hibernating':
    case 'hibernated':
    case 'stopping':
      return 'text-vessel-field-warn';
    case 'stopped':
    case 'error':
      return 'text-vessel-field-danger';
    default:
      return 'text-vessel-on-field/70';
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
      return 'text-vessel-field-ok';
    case 'connecting':
    case 'reconnecting':
      return 'text-vessel-field-warn';
    default:
      return 'text-vessel-field-danger';
  }
}

const StatusBar = memo(function StatusBar({
  connection,
  containerStatus,
  currentFile,
  language,
  cursorPosition,
  agent,
  onOpenAgentFile,
  className,
}: StatusBarProps) {
  const Signal = connection === 'connected' ? Wifi : WifiOff;

  return (
    <section
      className={cn(
        'flex h-6 shrink-0 items-center bg-vessel-field text-[0.6875rem] text-vessel-on-field/85',
        className,
      )}
      role="status"
      aria-label="Editor status bar"
    >
      <div className="flex h-full w-full items-center justify-between gap-x-2 px-3">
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
            <span className="text-vessel-on-field">{CONNECTION_LABEL[connection]}</span>
          </div>

          <div className="h-3 w-px bg-vessel-on-field/20" />

          <div
            className="flex items-center gap-x-1.5"
            data-testid="status-container"
            aria-label={`Container status: ${titleCase(containerStatus)}`}
          >
            <Circle
              className={cn('size-2 fill-current', containerColor(containerStatus))}
              aria-hidden="true"
            />
            <span className="text-vessel-on-field">{titleCase(containerStatus)}</span>
          </div>

          {currentFile && (
            <>
              <div className="h-3 w-px bg-vessel-on-field/20" />
              <div className="flex items-center gap-x-1.5" data-testid="status-file">
                <FileCode className="size-3" aria-hidden="true" />
                <span className="max-w-[17.5rem] truncate">{currentFile}</span>
              </div>
            </>
          )}
        </div>

        {agent && (
          <button
            type="button"
            data-testid="status-agent"
            onClick={() => onOpenAgentFile?.(agent.path)}
            title={`Open ${agent.path}`}
            className="flex min-w-0 items-center gap-x-1.5 rounded px-1.5 hover:bg-vessel-on-field/10"
          >
            <Bot className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {agent.label} · {AGENT_VERB[agent.activity]}{' '}
              <span className="text-vessel-on-field">{agent.path.split('/').pop()}</span>
            </span>
          </button>
        )}

        {/* Right: the language, WITH ITS VALUE, and the caret. */}
        <div className="flex items-center gap-x-3">
          <div className="flex items-center gap-x-1" data-testid="status-language">
            <Languages className="size-3.5" aria-hidden="true" />
            <span className="sr-only">Current language:</span>
            <span>{language}</span>
          </div>
          <div className="h-3 w-px bg-vessel-on-field/20" />
          <div
            className="flex items-center tabular-nums"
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
