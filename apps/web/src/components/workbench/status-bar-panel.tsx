/**
 * The status bar's subscription.
 *
 * Separate from `<StatusBar/>` because the cursor moves on every keypress and
 * the arrow keys: whatever subscribes to `cursorPosition` re-renders at typing
 * speed, and the only thing that should is this. In the page the position was
 * state on the ROOT component, so every caret movement re-rendered the file
 * tree, the notepad, the terminal and the editor's parent.
 */

'use client';

import { StatusBar } from '@/components/status-bar';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  selectActivePath,
  selectContainerState,
  selectCursorPosition,
  selectEditor,
  selectMonaco,
  useWorkspaceStore,
} from '@/stores/workspace';

export function StatusBarPanel() {
  useRenderCount('status-bar-panel');

  const monaco = useWorkspaceStore(selectMonaco);
  const editor = useWorkspaceStore(selectEditor);
  const cursorPosition = useWorkspaceStore(selectCursorPosition);
  const containerState = useWorkspaceStore(selectContainerState);
  const activePath = useWorkspaceStore(selectActivePath);

  if (!monaco || !editor) return null;

  return (
    <StatusBar
      monaco={monaco}
      editor={editor}
      cursorPosition={cursorPosition}
      containerStatus={containerState}
      currentFile={activePath}
    />
  );
}
