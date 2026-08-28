/**
 * What fills the editor column before the hub has answered.
 *
 * The gate opens on the FIRST `workspace:joined` and never closes again, which
 * is the whole reason it is a component and not a ternary. Gating on
 * `connection === 'connected'` would unmount the editor the moment the socket
 * dropped — and unmounting the editor destroys every Monaco model, every undo
 * stack and every saved view state, so a two-second network blip would cost the
 * user their cursor position in eight files. A reconnect shows as an amber
 * "Reconnecting" in the status bar instead, over an editor that is still there.
 */

'use client';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Spinner } from '@/components/spinner';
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
    <div
      className="flex h-full items-center justify-center p-2"
      role="status"
      aria-live="polite"
      data-testid="workspace-gate"
    >
      <Alert className="flex max-w-md gap-x-3 border border-white/[0.08] bg-vessel-surface/80 shadow-[0_0_60px_rgba(0,229,255,0.08)] backdrop-blur-xl">
        {!failed && <Spinner className="size-6 text-vessel-accent" />}
        <div>
          <AlertTitle className="font-medium text-vessel-text">
            {failed ? 'Could not open the workspace' : 'Loading workspace'}
          </AlertTitle>
          <AlertDescription className="text-vessel-muted">
            {error ?? 'Connecting to your workspace. Please wait…'}
          </AlertDescription>
        </div>
      </Alert>
    </div>
  );
}
