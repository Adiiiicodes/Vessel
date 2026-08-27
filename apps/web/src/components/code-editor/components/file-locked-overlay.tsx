/**
 * Overlay component displayed when a file is locked by another user.
 * Shows the lock holder's username and prevents editing.
 */

import { Lock, RefreshCw, X } from 'lucide-react';

interface FileLockedOverlayProps {
  /** The filename that is locked */
  filename: string;
  /** Username of the user who holds the lock */
  lockedByUsername: string;
  /** Callback to retry opening the file */
  onRetry?: () => void;
  /** Callback to dismiss the overlay */
  onDismiss?: () => void;
}

export function FileLockedOverlay({
  filename,
  lockedByUsername,
  onRetry,
  onDismiss,
}: FileLockedOverlayProps) {
  // Extract just the filename from path for display
  const displayName = filename.split('/').pop() || filename;

  return (
    <div
      className="relative flex h-full w-full flex-col items-center justify-center gap-4 bg-[#0d1117]"
      role="alert"
      aria-live="polite"
    >
      {/* Dismiss button in top-right corner */}
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="absolute right-4 top-4 rounded-md p-2 text-[#7d8590] transition-colors hover:bg-[#161b22] hover:text-[#e6edf3]"
          aria-label="Dismiss"
        >
          <X className="size-5" />
        </button>
      )}

      <div
        className="flex size-16 items-center justify-center rounded-2xl"
        style={{
          background: 'rgba(245, 158, 11, 0.08)',
          border: '1px solid rgba(245, 158, 11, 0.2)',
          boxShadow: '0 0 30px rgba(245, 158, 11, 0.08)',
        }}
      >
        <Lock className="size-8 text-amber-400/80" />
      </div>

      <div className="text-center">
        <h2
          className="mb-2 text-xl font-bold text-[#e6edf3]"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          File Locked
        </h2>
        <p
          className="mb-1 text-sm text-[#7d8590]"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          <span
            className="font-mono text-[#e6edf3]"
            style={{ fontFamily: 'var(--font-dm-mono)' }}
          >
            {displayName}
          </span>{' '}
          is currently being edited by
        </p>
        <p
          className="text-lg font-semibold text-amber-500"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          {lockedByUsername}
        </p>
      </div>

      <p
        className="max-w-xs text-center text-xs text-[#7d8590]"
        style={{ fontFamily: 'var(--font-dm-mono)' }}
      >
        This file will become available once the other user closes it.
      </p>

      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-2 flex items-center gap-2 rounded-lg border border-[#00e5ff]/20 bg-[#00e5ff]/[0.06] px-4 py-2 text-sm font-medium text-[#00e5ff] transition-all hover:bg-[#00e5ff]/[0.12] hover:shadow-[0_0_20px_rgba(0,229,255,0.1)]"
          style={{ fontFamily: 'var(--font-dm-sans)' }}
        >
          <RefreshCw className="size-4" />
          Try Again
        </button>
      )}
    </div>
  );
}
