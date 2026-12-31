/**
 * What fills the editor column before the hub has answered.
 *
 * The gate opens on the FIRST `workspace:joined` and never closes again, which
 * is the whole reason it is a component and not a ternary. Gating on
 * `connection === 'connected'` would unmount the editor the moment the socket
 * dropped — and unmounting the editor destroys every Monaco model, every undo
 * stack and every saved view state, so a two-second network blip would cost the
 * user their cursor position in eight files. A reconnect shows as "Reconnecting"
 * beside an amber icon in the status bar instead, over an editor that is still
 * there.
 */

'use client';

import { Spinner } from '@/components/spinner';
import { cn } from '@/lib/utils';
import type { ConnectionState } from '@/stores/workspace';

interface WorkspaceGateProps {
  connection: ConnectionState;
  /** True once `workspace:joined` has arrived at least once. */
  joined: boolean;
  error: string | null;
  children: React.ReactNode;
}

export function WorkspaceGate({
  connection,
  joined,
  error,
  children,
}: WorkspaceGateProps) {
  if (joined) return <>{children}</>;

  const failed = connection === 'error';

  return (
    <div className="h-full" role="status" aria-live="polite" data-testid="workspace-gate">
      {/* An alert inside the status region, as it always was: a failure to open
          the workspace is announced when it happens, not when the reader is
          next idle. */}
      <div role="alert" className="flex h-full flex-col">
        <div className={cn('view-header justify-start', failed && 'text-vessel-danger')}>
          {!failed && <Spinner size="sm" />}
          {failed ? 'Could not open the workspace' : 'Loading workspace'}
        </div>
        <p className="max-w-prose p-3 text-[0.8125rem] leading-relaxed text-vessel-muted">
          {error ?? 'Connecting to your workspace…'}
        </p>
      </div>
    </div>
  );
}
