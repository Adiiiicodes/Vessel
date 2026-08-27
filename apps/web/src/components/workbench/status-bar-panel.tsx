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

import { StatusBar } from '@/components/status-bar';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  selectActiveLanguage,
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

  return (
    <StatusBar
      connection={connection}
      containerStatus={containerState}
      currentFile={activePath}
      language={language}
      cursorPosition={cursorPosition}
    />
  );
}
