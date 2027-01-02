/**
 * The status bar's subscription.
 *
 * Separate from `<StatusBar/>` because the cursor moves on every keypress and
 * every arrow key: whatever subscribes to `cursorPosition` re-renders at typing
 * speed, and the only thing that should is this. In the page the position was
 * state on the ROOT component, so every caret movement re-rendered the file
 * tree, the notepad, the terminal and the editor's parent.
 *
 * The language comes from the store's `OpenFile.language`, derived from the
 * path by `lib/language.ts` when the tab opened. That is the value the old
 * status bar had no way to obtain and therefore never displayed.
 */

'use client';

import { agentCursorLabel } from '@/components/code-editor/agent-cursor';
import { StatusBar, type AgentWhere } from '@/components/status-bar';
import { useFileLocks } from '@/hooks/use-file-locks';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  selectActiveLanguage,
  selectAgentCursors,
  selectActivePath,
  selectConnection,
  selectContainerState,
  selectCursorPosition,
  useWorkspaceStore,
} from '@/stores/workspace';

export function StatusBarPanel() {
  useRenderCount('status-bar-panel');

  const connection = useWorkspaceStore(selectConnection);
  const containerState = useWorkspaceStore(selectContainerState);
  const activePath = useWorkspaceStore(selectActivePath);
  const language = useWorkspaceStore(selectActiveLanguage);
  const cursorPosition = useWorkspaceStore(selectCursorPosition);
  const agentCursors = useWorkspaceStore(selectAgentCursors);
  const { openFile } = useFileLocks();

  // The most recent run to move, so a file you do not have open still says
  // where the agent is. ponytail: one chip; a list if parallel runs get common.
  const latest = Object.values(agentCursors).at(-1);
  let agent: AgentWhere | null = null;
  if (latest) {
    const { self, participants } = useWorkspaceStore.getState();
    agent = {
      label: agentCursorLabel(latest.startedBy, self?.userId, participants),
      activity: latest.activity,
      path: latest.path,
    };
  }

  return (
    <StatusBar
      connection={connection}
      containerStatus={containerState}
      currentFile={activePath}
      language={language}
      cursorPosition={cursorPosition}
      agent={agent}
      onOpenAgentFile={openFile}
    />
  );
}
