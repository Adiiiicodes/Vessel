/**
 * The strip across the top: brand, menus, collaborators, voice, settings.
 *
 * It reads the two instances it needs (`monaco`, `editor`) out of the store
 * rather than taking them as props. In the page they were state, threaded
 * through a `MemoizedToolbar` wrapper whose memo was defeated by three
 * `Dispatch<SetStateAction<boolean>>` props and a re-render of the parent on
 * every socket frame — so the toolbar, the settings sheet and the whole menu
 * tree re-rendered per line of terminal output.
 */

'use client';

import { useCallback } from 'react';

import { LeaveButton } from '@/components/leave-button';
import { SettingsButton } from '@/components/settings-button';
import { Toolbar } from '@/components/toolbar';
import { UserList } from '@/components/user-list';
import { VoiceChat } from '@/components/voice-chat';
import { useFileLocks } from '@/hooks/use-file-locks';
import { usePresence } from '@/hooks/use-presence';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  selectEditor,
  selectMonaco,
  selectSocket,
  useWorkspaceStore,
} from '@/stores/workspace';

export function TitleBar({ workspaceId }: { workspaceId: string }) {
  useRenderCount('title-bar');

  const monaco = useWorkspaceStore(selectMonaco);
  const editor = useWorkspaceStore(selectEditor);
  const socket = useWorkspaceStore(selectSocket);
  const { users } = usePresence();
  const { closeFile } = useFileLocks();

  // "Open a local file" replaces what is in the editor, so the workspace file
  // it replaces has to be closed — and its lock released — first.
  const handleOpenLocal = useCallback(() => {
    const path = useWorkspaceStore.getState().activePath;
    if (path) closeFile(path);
  }, [closeFile]);

  return (
    <div
      className="flex w-full items-center justify-between gap-x-2
        border-b border-white/[0.06] bg-[color:var(--toolbar-bg-secondary)]
        px-3 py-1.5 backdrop-blur-xl"
    >
      <div
        className="flex items-center gap-x-3"
        role="group"
        aria-label="Editor Toolbar"
      >
        <div className="flex items-center gap-x-1.5 border-r border-white/[0.06] pr-2">
          <div className="size-2 rounded-full bg-vessel-accent shadow-[0_0_8px_rgba(0,229,255,0.5)]" />
          <span className="font-syne hidden text-xs font-semibold tracking-wide text-vessel-accent/90 sm:inline">
            Vessel
          </span>
        </div>
        {monaco && editor && (
          <Toolbar monaco={monaco} editor={editor} onOpenLocal={handleOpenLocal} />
        )}
      </div>

      <nav aria-label="Collaboration Tools">
        <div className="flex items-center gap-x-1.5 sm:gap-x-2">
          <UserList users={users} />
          <VoiceChat socket={socket} workspaceId={workspaceId} autoJoin />
          <div className="h-4 w-px bg-white/[0.08]" />
          {monaco && editor && <SettingsButton monaco={monaco} editor={editor} />}
          <LeaveButton />
        </div>
      </nav>
    </div>
  );
}
