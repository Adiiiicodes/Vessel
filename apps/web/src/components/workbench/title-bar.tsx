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

import Link from 'next/link';

import { VesselMark } from '@/components/brand/wordmark';
import { LeaveButton } from '@/components/leave-button';
import { SettingsButton } from '@/components/settings-button';
import { Toolbar } from '@/components/toolbar';
import { UserList } from '@/components/user-list';
import { VoiceChat } from '@/components/voice-chat';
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

  return (
    <div className="flex h-10 w-full items-center justify-between gap-x-2 border-b border-vessel-line bg-vessel-bg-deep px-3">
      <div
        className="flex items-center gap-x-3"
        role="group"
        aria-label="Editor Toolbar"
      >
        <Link
          href="/dashboard"
          aria-label="Back to dashboard"
          className="flex items-center gap-x-1.5 text-vessel-text"
        >
          <VesselMark className="size-5" />
          <span className="display hidden text-xl sm:inline">Vessel</span>
        </Link>
        {monaco && editor && (
          <Toolbar monaco={monaco} editor={editor} />
        )}
      </div>

      <nav aria-label="Collaboration Tools">
        <div className="flex items-center gap-x-1.5 sm:gap-x-2">
          <UserList users={users} />
          <VoiceChat socket={socket} workspaceId={workspaceId} />
          <div className="h-4 w-px bg-vessel-line" />
          {monaco && editor && <SettingsButton monaco={monaco} editor={editor} />}
          <LeaveButton />
        </div>
      </nav>
    </div>
  );
}
