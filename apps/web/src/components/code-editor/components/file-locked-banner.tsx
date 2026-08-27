/**
 * "Someone else is editing this" — as a strip above the editor, not instead of
 * it.
 *
 * The source rendered `FileLockedOverlay`, a full-screen panel, in place of
 * `<CodeEditor/>`. Three things followed from that. You could not READ a file
 * someone else was editing, which is the common case in a review. Monaco was
 * unmounted, so its models, undo stacks and view states went with it. And
 * dismissing the overlay remounted the editor, which re-ran `handleBeforeMount`
 * and re-registered all sixty monaco-themes themes — every time.
 *
 * The banner replaces it: the file opens read-only, the editor stays mounted,
 * and `editor.updateOptions({ readOnly: true })` is what stops the typing.
 */

import { Lock } from 'lucide-react';

import { basename } from '@/lib/language';

interface FileLockedBannerProps {
  /** Workspace-relative path of the file being viewed. */
  path: string;
  /** Display name of the user holding the lock. */
  lockedByUsername: string;
}

export function FileLockedBanner({ path, lockedByUsername }: FileLockedBannerProps) {
  return (
    <div
      data-testid="file-locked-banner"
      role="status"
      aria-live="polite"
      className="flex shrink-0 items-center gap-x-2 border-b border-amber-500/20
        bg-amber-500/[0.07] px-3 py-1.5 text-[12px] text-amber-200/90"
    >
      <Lock className="size-3.5 shrink-0 text-amber-400/80" aria-hidden="true" />
      <span className="truncate">
        <span className="font-mono text-amber-100">{basename(path)}</span> is locked by{' '}
        <span className="font-semibold text-amber-300">{lockedByUsername}</span> — read-only
        until they close it.
      </span>
    </div>
  );
}
