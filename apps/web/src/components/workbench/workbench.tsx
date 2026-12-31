/**
 * The workbench shell: title bar, activity bar, side bar, editor, panel, status
 * bar.
 *
 * Everything below is either a slot or a subscription; the shell itself holds
 * no workspace state at all. What it does own is the two keyboard shortcuts
 * that belong to the LAYOUT rather than to the editor — Ctrl/Cmd+B for the side
 * bar and Ctrl/Cmd+J for the panel — and the one effect that reads the
 * persisted layout back out of localStorage.
 *
 * The shortcuts are on `window` in the capture phase. Monaco installs its own
 * keydown handling on the editor's DOM node and stops propagation for the keys
 * it claims; a bubble-phase listener on window would therefore work everywhere
 * EXCEPT with the cursor in the editor, which is where it is most of the time.
 */

'use client';

import { useEffect } from 'react';

import { AgentAsks } from '@/components/agent/agent-asks';
import { AgentFilePulse } from '@/components/agent/file-pulse';
import { cn } from '@/lib/utils';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  selectConnection,
  selectConnectionError,
  useWorkspaceStore,
} from '@/stores/workspace';
import { useWorkbenchUi } from '@/stores/workbench-ui';

import { ActivityBar } from './activity-bar';
import { EditorPanel } from './editor-panel';
import { Panel } from './panel';
import { PreviewPane } from './preview-pane';
import { SideBar } from './side-bar';
import { StatusBarPanel } from './status-bar-panel';
import { TitleBar } from './title-bar';

import { CommandPalette } from '@/components/command-palette';
import { WorkspaceGate } from './workspace-gate';

/** Panel height as a fraction of the editor column. Not persisted: dragging it
 *  is a resizable-panel concern and this shell does not have one yet. */
const PANEL_HEIGHT = '38%';

export function Workbench({ workspaceId }: { workspaceId: string }) {
  useRenderCount('workbench');

  const connection = useWorkspaceStore(selectConnection);
  const connectionError = useWorkspaceStore(selectConnectionError);
  const joined = useWorkspaceStore((s) => s.connectionId !== null);
  const panelCollapsed = useWorkbenchUi((s) => s.panelCollapsed);

  // Read the persisted layout AFTER the first client render, so the markup
  // React hydrates matches the markup the server sent. See the header of
  // stores/workbench-ui.ts.
  //
  // A workspace the dashboard just created arrives with `?new=1`: open the
  // agent and the preview over whatever layout was persisted, so the first
  // look shows the build, then drop the flag so a reload does not do it again.
  useEffect(() => {
    void Promise.resolve(useWorkbenchUi.persist.rehydrate()).then(() => {
      const url = new URL(window.location.href);
      if (url.searchParams.get('new') !== '1') return;
      useWorkbenchUi.getState().revealView('agent');
      useWorkbenchUi.setState({ previewOpen: true });
      url.searchParams.delete('new');
      window.history.replaceState(window.history.state, '', url);
    });
  }, []);

  // Mod+B and Mod+J used to be a `keydown` listener here. They are
  // `view.toggleSideBar` and `view.togglePanel` in `commands/defaults.ts` now,
  // dispatched by the one listener `<CommandPalette/>` installs — which is also
  // what makes them findable in the palette by someone who does not know the
  // chord. See the header of `commands/registry.ts` for why five listeners was
  // not a style problem.

  return (
    <main
      className="flex h-full min-w-[821px] flex-col bg-vessel-bg"
      aria-label="Code Editor Workspace"
      data-connection={connection}
    >
      <div className="shrink-0" role="toolbar" aria-label="Editor Controls">
        <TitleBar workspaceId={workspaceId} />
      </div>

      <div className="flex min-h-0 flex-1">
        <ActivityBar />
        <SideBar workspaceId={workspaceId} />

        <div className="flex min-w-0 flex-1 flex-col">
          <WorkspaceGate
            connection={connection}
            joined={joined}
            error={connectionError}
          >
            <div className="min-h-0 flex-1" data-testid="editor-area">
              <EditorPanel />
            </div>
            <div
              className={cn('min-h-0 shrink-0', panelCollapsed && 'hidden')}
              style={{ height: panelCollapsed ? undefined : PANEL_HEIGHT }}
            >
              <Panel />
            </div>
          </WorkspaceGate>
        </div>

        {/* The preview is a sibling of the editor COLUMN, not a panel tab and
            not a side-bar view: a web page needs the height of the window and
            more than 260 pixels of width. It renders nothing when closed. */}
        <PreviewPane workspaceId={workspaceId} />
      </div>

      <StatusBarPanel />
      {/* Mounted last and rendered nothing until it opens. It also registers
          the command table and installs the application's single keydown
          listener — see its header. */}
      <CommandPalette />

      {/* THE AGENT'S FILE WRITES REACH THE EDITOR FROM HERE, and this position
          is load-bearing three ways over — it outlives the Agent panel, its
          effects run after the editor's, and it renders nothing so a keystroke
          does not re-render the shell. Its header has the full argument. */}
      <AgentFilePulse />

      {/* AND THE ASKS, for the same reason and in the same place: a permission
          prompt nobody can see is a turn that dies on its own fuse, and this
          panel is unmounted the moment anyone opens the explorer. It renders
          null, holds the Enter/Escape chord, and raises a toast with the three
          answers only while the Agent view is hidden. */}
      <AgentAsks />
    </main>
  );
}
