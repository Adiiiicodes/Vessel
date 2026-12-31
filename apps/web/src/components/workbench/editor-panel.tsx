/**
 * The editor area: one column per editor group.
 *
 * WHAT IT SUBSCRIBES TO is the point of the file. `EditorPanel` itself watches
 * ONE value — which groups exist — and each `EditorGroupView` watches its own
 * group's active path and two fields of the record for that one path. Terminal
 * output, presence, the lock table for files that are not open and the
 * container's lifecycle state all change without touching either, so none of
 * them re-render this component. That is the property
 * `stores/render-isolation.test.tsx` measures: 200 `terminal:output` frames used
 * to cost 200 renders here and now cost none.
 *
 * The groups are equal-width flex columns. There is no draggable divider
 * between them yet: the split is symmetric, and a persisted ratio is a second
 * piece of layout state to get wrong before anyone has asked for it.
 */

'use client';

import { useCallback, useRef } from 'react';

import type { Monaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';

import { AgentChangeBanner } from '@/components/agent/file-pulse';
import { CodeEditor } from '@/components/code-editor';
import { FileLockedBanner } from '@/components/code-editor/components/file-locked-banner';
import { EditorTabs } from '@/components/workbench/editor-tabs';
import { useRenderCount } from '@/hooks/use-render-count';
import { cn } from '@/lib/utils';
import {
  selectGroupOrder,
  selectSocket,
  useWorkspaceStore,
  type CursorPosition,
  type GroupId,
} from '@/stores/workspace';
import { useWorkbenchUi } from '@/stores/workbench-ui';

function EditorGroupView({ groupId }: { groupId: GroupId }) {
  useRenderCount(`editor-group-${groupId}`);

  const socket = useWorkspaceStore(selectSocket);
  const activePath = useWorkspaceStore((s) => s.groups[groupId].activePath);
  // Two narrow subscriptions rather than one to the whole record: the content
  // changes when the file is read or saved, `lockedBy` when someone takes or
  // releases the lock, and neither is a reason to re-render for the other.
  const content = useWorkspaceStore((s) => {
    const path = s.groups[groupId].activePath;
    return path ? s.openFiles[path]?.content : undefined;
  });
  const lockedBy = useWorkspaceStore((s) => {
    const path = s.groups[groupId].activePath;
    return path ? (s.openFiles[path]?.lockedBy ?? null) : null;
  });
  // The inline-completion provider registers itself on the Monaco NAMESPACE,
  // not on an editor, so mounting `AISuggestions` twice would offer every
  // suggestion twice. The first group carries it.
  const suggestions = useWorkspaceStore((s) => s.groupOrder[0] === groupId);
  const explain = useWorkbenchUi((s) => s.explain);

  // Monaco hands the namespace and the editor to two different callbacks in the
  // same `onMount`, the namespace first. It waits here for its partner so the
  // store is written once, with both.
  const pendingMonaco = useRef<Monaco | null>(null);

  const handleMonaco = useCallback((instance: Monaco) => {
    pendingMonaco.current = instance;
  }, []);

  const handleEditor = useCallback(
    (instance: monaco.editor.IStandaloneCodeEditor) => {
      const namespace = pendingMonaco.current;
      if (namespace) {
        useWorkspaceStore.getState().setEditorInstances(namespace, instance, groupId);
      }
    },
    [groupId],
  );

  const handleCursor = useCallback((next: CursorPosition) => {
    useWorkspaceStore.getState().setCursorPosition(next);
  }, []);

  // Dirty is derived at the keystroke, against the content the SERVER last
  // confirmed — not a boolean flipped on the first edit and never re-checked.
  // Undoing back to the saved text clears the dot, which is what the dot means.
  const handleCode = useCallback(
    (value: string) => {
      const store = useWorkspaceStore.getState();
      const path = store.groups[groupId].activePath;
      if (!path) return;
      const file = store.openFiles[path];
      if (!file) return;
      store.markFileDirty(path, value !== file.content);
    },
    [groupId],
  );

  return (
    <div className="flex h-full min-w-0 flex-col">
      {/* The tab bar subscribes to its own slices, so a keystroke in the editor
          does not re-render it and a tab switch does not re-render Monaco's
          wrapper — only the model attached to it changes. */}
      <EditorTabs groupId={groupId} />
      {lockedBy && (
        <FileLockedBanner
          path={activePath ?? ''}
          lockedByUsername={lockedBy.username}
        />
      )}
      {/* The agent rewrote this file while the browser held unsaved edits. A
          CLEAN file is refreshed in place and says nothing; a dirty one is
          never overwritten without a click. See `components/agent/file-pulse`. */}
      <AgentChangeBanner path={activePath} />
      <div className="min-h-0 flex-1">
        <CodeEditor
          groupId={groupId}
          monacoRef={handleMonaco}
          editorRef={handleEditor}
          cursorPosition={handleCursor}
          defaultCode={content ?? ''}
          setCode={handleCode}
          socket={socket}
          currentFile={activePath}
          readOnly={Boolean(lockedBy)}
          withSuggestions={suggestions}
          onExplainRequest={explain}
        />
      </div>
    </div>
  );
}

export function EditorPanel() {
  useRenderCount('editor-panel');

  const groupOrder = useWorkspaceStore(selectGroupOrder);

  return (
    <div className="flex h-full w-full bg-vessel-bg" data-testid="editor-groups">
      {groupOrder.map((groupId, index) => (
        <div
          key={groupId}
          data-testid={`editor-group-${groupId}`}
          onFocusCapture={() => useWorkspaceStore.getState().setActiveGroup(groupId)}
          onMouseDownCapture={() => useWorkspaceStore.getState().setActiveGroup(groupId)}
          className={cn(
            'flex min-w-0 flex-1 flex-col',
            index > 0 && 'border-l border-vessel-line',
          )}
        >
          <EditorGroupView groupId={groupId} />
        </div>
      ))}
    </div>
  );
}
