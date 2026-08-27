/**
 * The Explorer view: the file tree, wired to the store's lock table.
 *
 * `handleFileSelect` used to be 70 lines in the project page that registered
 * TWO one-shot socket handlers per click (`file:opened` and `file:locked`),
 * raced them against each other, and cleaned up whichever lost. All of that is
 * `useFileLocks().openFile` now: the tab opens immediately, the lock and the
 * content arrive as ordinary broadcasts, and there is no per-click listener to
 * leak.
 */

'use client';

import { FileTree } from '@/components/file-tree';
import { useFileLocks } from '@/hooks/use-file-locks';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  selectActivePath,
  selectSocket,
  useWorkspaceStore,
} from '@/stores/workspace';

export function ExplorerPanel() {
  useRenderCount('explorer-panel');

  const socket = useWorkspaceStore(selectSocket);
  const activePath = useWorkspaceStore(selectActivePath);
  const { locks, selfId, openFile } = useFileLocks();

  if (!socket) return null;

  return (
    <FileTree
      socket={socket}
      onFileSelect={openFile}
      activeLocks={locks}
      currentUserId={selfId}
      selectedFile={activePath}
    />
  );
}
