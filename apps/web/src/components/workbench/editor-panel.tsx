/**
 * The editor panel: whatever file is active, plus the banner that says why it
 * is read-only.
 *
 * WHAT IT SUBSCRIBES TO is the point of the file. `activePath` and two fields of
 * the record for that one path — nothing else. Terminal output, presence, the
 * lock table for files that are not open and the container's lifecycle state
 * all change without touching either, so none of them re-render this component.
 * That is the property `workspace.render-isolation.test.tsx` measures: 200
 * `terminal:output` frames used to cost 200 renders here and now cost none.
 */

'use client';

import { useCallback, useRef } from 'react';

import type { Monaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';

import { CodeEditor } from '@/components/code-editor';
import { FileLockedBanner } from '@/components/code-editor/components/file-locked-banner';
import { EditorTabs } from '@/components/workbench/editor-tabs';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  selectActivePath,
  selectSocket,
  useWorkspaceStore,
  type CursorPosition,
} from '@/stores/workspace';
import { useWorkbenchUi } from '@/stores/workbench-ui';

export function EditorPanel() {
  useRenderCount('editor-panel');

  const socket = useWorkspaceStore(selectSocket);
  const activePath = useWorkspaceStore(selectActivePath);
  // Two narrow subscriptions rather than one to the whole record: the content
  // changes when the file is read or saved, `lockedBy` when someone takes or
  // releases the lock, and neither is a reason to re-render for the other.
  const content = useWorkspaceStore((s) =>
    s.activePath ? s.openFiles[s.activePath]?.content : undefined,
  );
  const lockedBy = useWorkspaceStore((s) =>
    s.activePath ? (s.openFiles[s.activePath]?.lockedBy ?? null) : null,
  );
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
      if (namespace) useWorkspaceStore.getState().setEditorInstances(namespace, instance);
    },
    [],
  );

  const handleCursor = useCallback((next: CursorPosition) => {
    useWorkspaceStore.getState().setCursorPosition(next);
  }, []);

  // Dirty is derived at the keystroke, against the content the SERVER last
  // confirmed — not a boolean flipped on the first edit and never re-checked.
  // Undoing back to the saved text clears the dot, which is what the dot means.
  const handleCode = useCallback((value: string) => {
    const store = useWorkspaceStore.getState();
    const path = store.activePath;
    if (!path) return;
    const file = store.openFiles[path];
    if (!file) return;
    store.markFileDirty(path, value !== file.content);
  }, []);

  return (
    <div className="flex h-full w-full flex-col">
      {/* The tab bar subscribes to its own slices, so a keystroke in the editor
          does not re-render it and a tab switch does not re-render Monaco's
          wrapper — only the model attached to it changes. */}
      <EditorTabs />
      {lockedBy && (
        <FileLockedBanner
          path={activePath ?? ''}
          lockedByUsername={lockedBy.username}
        />
      )}
      <div className="min-h-0 flex-1">
        <CodeEditor
          monacoRef={handleMonaco}
          editorRef={handleEditor}
          cursorPosition={handleCursor}
          defaultCode={content ?? ''}
          setCode={handleCode}
          socket={socket}
          currentFile={activePath}
          readOnly={Boolean(lockedBy)}
          onExplainRequest={explain}
        />
      </div>
    </div>
  );
}
