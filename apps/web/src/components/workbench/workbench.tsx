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
  const toggleSideBar = useWorkbenchUi((s) => s.toggleSideBar);
  const togglePanel = useWorkbenchUi((s) => s.togglePanel);

  // Read the persisted layout AFTER the first client render, so the markup
  // React hydrates matches the markup the server sent. See the header of
  // stores/workbench-ui.ts.
  useEffect(() => {
    void useWorkbenchUi.persist.rehydrate();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key === 'b') {
        event.preventDefault();
        event.stopPropagation();
        toggleSideBar();
      } else if (key === 'j') {
        event.preventDefault();
        event.stopPropagation();
        togglePanel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [toggleSideBar, togglePanel]);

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
    </main>
  );
}
