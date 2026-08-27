/**
 * The shared notepad, subscribed to the notepad slice and nothing else.
 *
 * `version` is the contract's optimistic-concurrency counter, not decoration:
 * the store drops an update whose version is behind the one it holds, so a
 * straggler frame cannot overwrite newer text.
 */

'use client';

import { Notepad } from '@/components/notepad';
import { useRenderCount } from '@/hooks/use-render-count';
import { selectSelf, selectSocket, useWorkspaceStore } from '@/stores/workspace';

export function NotepadPanel({ workspaceId }: { workspaceId: string }) {
  useRenderCount('notepad-panel');

  const socket = useWorkspaceStore(selectSocket);
  const self = useWorkspaceStore(selectSelf);
  const content = useWorkspaceStore((s) => s.notepadContent);
  const version = useWorkspaceStore((s) => s.notepadVersion);

  return (
    <Notepad
      markdown={content}
      socket={socket}
      workspaceId={workspaceId}
      version={version}
      updatedBy={self?.username ?? 'anonymous'}
    />
  );
}
