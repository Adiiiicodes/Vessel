/**
 * The workspace page.
 *
 * It used to be 1,095 lines: twenty-three `useState`s, eight refs shadowing
 * them, 200 lines of socket handlers and the layout, in one component. It is
 * now the layout, a connection and a gate — every panel below subscribes to the
 * slice of the store it needs and to nothing else, so a terminal chunk no
 * longer re-renders the editor and a lock change no longer re-renders the
 * terminal.
 *
 * What lived here and where it went:
 *
 *   socket lifecycle, join/retry, every `sock.on(…)`  →  useWorkspaceSocket
 *   roster, locks, open file, terminal output, state  →  stores/workspace
 *   panel visibility, the AI selection                →  stores/workbench-ui
 *   handleFileSelect's two racing one-shot handlers   →  useFileLocks.openFile
 */

'use client';

import { useParams } from 'next/navigation';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@/components/ui/resizable';
import { Spinner } from '@/components/spinner';
import { AgentPanel } from '@/components/workbench/agent-panel';
import { EditorPanel } from '@/components/workbench/editor-panel';
import { ExplorerPanel } from '@/components/workbench/explorer-panel';
import { NotepadPanel } from '@/components/workbench/notepad-panel';
import { StatusBarPanel } from '@/components/workbench/status-bar-panel';
import { TerminalPanel } from '@/components/workbench/terminal-panel';
import { TitleBar } from '@/components/workbench/title-bar';
import { useWorkspaceSocket } from '@/hooks/use-workspace-socket';
import { cn } from '@/lib/utils';
import {
  selectConnection,
  selectConnectionError,
  useWorkspaceStore,
} from '@/stores/workspace';
import { useWorkbenchUi } from '@/stores/workbench-ui';

const HANDLE = 'ide-resize-handle data-[resize-handle-active]:bg-[#00e5ff]/40';

export default function Project() {
  const params = useParams();
  const projectId = String(params.projectId);

  useWorkspaceSocket(projectId);

  const connection = useWorkspaceStore(selectConnection);
  const connectionError = useWorkspaceStore(selectConnectionError);
  const showNotepad = useWorkbenchUi((s) => s.showNotepad);
  const showTerminal = useWorkbenchUi((s) => s.showTerminal);
  const showAIDoc = useWorkbenchUi((s) => s.showAIDoc);

  // The workbench mounts once the hub has answered `workspace:join`. Before
  // that there is no roster, no lock table and no file tree to render, and a
  // half-populated IDE is worse than a spinner.
  const ready = connection === 'connected';

  return (
    <main
      className="flex h-full min-w-[821px] flex-col bg-[#090c10]"
      aria-label="Code Editor Workspace"
    >
      <div className="h-10 flex-shrink-0" role="toolbar" aria-label="Editor Controls">
        <TitleBar workspaceId={projectId} />
      </div>

      {ready ? (
        <ResizablePanelGroup className="!h-[calc(100%-56px)]" direction="horizontal">
          <ResizablePanel
            className="border-t border-white/[0.06]"
            role="region"
            aria-label="File Explorer"
            collapsible
            minSize={10}
            defaultSize={15}
          >
            <ExplorerPanel />
          </ResizablePanel>
          <ResizableHandle aria-label="Resize Handle" className={cn(HANDLE, 'w-px')} />

          <ResizablePanel
            className={cn(
              '[&>div]:h-full border-t border-white/[0.06]',
              !showNotepad && 'hidden',
            )}
            role="region"
            aria-label="Notepad"
            collapsible
            minSize={10}
            defaultSize={15}
          >
            <NotepadPanel workspaceId={projectId} />
          </ResizablePanel>
          <ResizableHandle
            aria-label="Resize Handle"
            className={cn(HANDLE, 'w-px', !showNotepad && 'hidden')}
          />

          <ResizablePanel defaultSize={70} minSize={10}>
            <ResizablePanelGroup direction="vertical">
              <ResizablePanel
                className="z-[1]"
                role="region"
                aria-label="Code Editor"
                defaultSize={75}
                minSize={10}
              >
                <ResizablePanelGroup
                  direction="horizontal"
                  className="border-t border-white/[0.06]"
                >
                  <ResizablePanel defaultSize={60} minSize={10}>
                    <EditorPanel />
                  </ResizablePanel>
                  <ResizableHandle
                    aria-label="Resize Handle"
                    className={cn(HANDLE, 'w-px', !showAIDoc && 'hidden')}
                  />
                  <ResizablePanel
                    defaultSize={28}
                    minSize={10}
                    collapsible
                    className={cn(!showAIDoc && 'hidden')}
                  >
                    <AgentPanel />
                  </ResizablePanel>
                </ResizablePanelGroup>
              </ResizablePanel>

              <ResizableHandle
                aria-label="Resize Handle"
                className={cn(HANDLE, 'h-px', !showTerminal && 'hidden')}
              />
              <ResizablePanel
                className={cn(!showTerminal && 'hidden')}
                role="region"
                aria-label="Terminal"
                collapsible
                minSize={10}
                defaultSize={25}
              >
                <TerminalPanel />
              </ResizablePanel>
            </ResizablePanelGroup>
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        <div
          className="fixed left-0 top-0 flex size-full items-center justify-center bg-[#090c10] p-2"
          role="status"
          aria-live="polite"
        >
          <Alert className="flex max-w-md gap-x-3 border border-white/[0.08] bg-[#0d1117]/80 shadow-[0_0_60px_rgba(0,229,255,0.08)] backdrop-blur-xl">
            {connection !== 'error' && <Spinner className="size-6 text-[#00e5ff]" />}
            <div>
              <AlertTitle className="font-medium text-[#e6edf3]">
                {connection === 'error' ? 'Could not open the workspace' : 'Loading workspace'}
              </AlertTitle>
              <AlertDescription className="text-[#7d8590]">
                {connectionError ?? 'Connecting to your workspace. Please wait…'}
              </AlertDescription>
            </div>
          </Alert>
        </div>
      )}

      <StatusBarPanel />
    </main>
  );
}
