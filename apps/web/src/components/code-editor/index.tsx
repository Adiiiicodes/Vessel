/**
 * Code editor component that provides collaborative editing.
 * Features:
 * - Monaco editor integration
 * - Multi-cursor support via WebSocket
 * - Real-time code synchronization
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';

import Editor, { type Monaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';
import { useTheme } from 'next-themes';
import type { Socket } from '@/lib/socket';

import {
  ServerEvents,
  type CursorUpdateBroadcastPayload,
  type FileChangedPayload,
  type FileContentPayload,
  type Position,
  type PresenceLeftPayload,
  type Selection,
  type SelectionUpdateBroadcastPayload,
} from '@vessel/contract';

import type { Cursor } from '@/types/operation';

import type { CursorPosition } from '@/stores/workspace';
import { AISuggestions } from '@/components/ai/AISuggestions';

import { LoadingCard } from './components/loading-card';
import * as editorService from './service/editor-service';
import { updateCursor, removeCursor } from './service/cursor-service';

interface CodeEditorProps {
  monacoRef: (monaco: Monaco) => void;
  editorRef: (editor: monaco.editor.IStandaloneCodeEditor) => void;
  cursorPosition: (position: CursorPosition) => void;
  defaultCode?: string;
  setCode: (code: string) => void;
  socket?: Socket | null;
  currentFile?: string | null;
  /**
   * True while someone else holds the lock. The editor is NOT unmounted for
   * this — `updateOptions({ readOnly })` is, and the banner above it says who.
   */
  readOnly?: boolean;
  /** Callback fired when user triggers "Explain Selection (AI)" */
  onExplainRequest?: (selection: string) => void;
}

const CodeEditor = memo(function CodeEditor({
  monacoRef,
  editorRef,
  cursorPosition,
  defaultCode,
  setCode,
  socket,
  currentFile,
  readOnly = false,
  onExplainRequest,
}: CodeEditorProps) {
  const { resolvedTheme } = useTheme();

  const [theme, setTheme] = useState<string>('vs-dark');

  // Stateful editor instance so AISuggestions re-renders when editor mounts
  const [editorState, setEditorState] = useState<monaco.editor.IStandaloneCodeEditor | null>(null);

  const editorInstanceRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(
    null,
  );
  const monacoInstanceRef = useRef<Monaco | null>(null);
  const skipUpdateRef = useRef(false);
  const currentFileRef = useRef<string | null>(null);
  const cursorDecorationsRef = useRef<
    Record<string, monaco.editor.IEditorDecorationsCollection>
  >({});
  const cleanupTimeoutsRef = useRef<Record<string, NodeJS.Timeout>>({});
  const disposablesRef = useRef<monaco.IDisposable[]>([]);
  const userNamesRef = useRef<Map<string, string>>(new Map());
  // The revision our next `file:change` will claim to be based on. The server
  // rejects an edit whose revision is behind the file's current one, so this
  // has to track every authoritative revision we are told about.
  const revisionRef = useRef(0);
  // Cursor and selection are separate events now; a remote caret is drawn from
  // both, so the last selection seen for a user is kept until it is replaced.
  const remoteSelectionsRef = useRef<Map<string, Selection>>(new Map());

  // Keep currentFileRef in sync
  useEffect(() => {
    currentFileRef.current = currentFile ?? null;
  }, [currentFile]);

  // Initialize editor theme
  useEffect(() => {
    const storedTheme =
      localStorage.getItem('editorTheme') ||
      (resolvedTheme === 'dark' ? 'vs-dark' : 'light');
    setTheme(storedTheme);
    localStorage.setItem('editorTheme', storedTheme);
  }, [resolvedTheme]);

  // Apply theme changes
  useEffect(() => {
    editorInstanceRef.current?.updateOptions({ theme });
  }, [theme]);

  // Push the store's copy of the file into the editor.
  //
  // `skipUpdateRef` matters here and did not exist at the old call site: the
  // project page called `editor.setValue(content)` from its `file:content`
  // handler, Monaco fired `onChange`, and `handleOnChange` emitted a
  // `file:change` describing the whole file as one edit — on OPEN, before the
  // user had typed anything.
  useEffect(() => {
    const editor = editorState;
    if (!editor || defaultCode === undefined) return;
    if (editor.getValue() === defaultCode) return;
    skipUpdateRef.current = true;
    editor.setValue(defaultCode);
    skipUpdateRef.current = false;
  }, [editorState, defaultCode]);

  // Read-only is an OPTION, not a different component. The source swapped the
  // editor for a full-screen overlay, which unmounted Monaco and re-registered
  // all sixty themes when the overlay was dismissed.
  useEffect(() => {
    editorState?.updateOptions({ readOnly });
  }, [editorState, readOnly]);

  // Listen for remote file updates.
  //
  // BOTH halves have to exist before this is worth attaching, and the editor is
  // the half that arrives LAST: Monaco calls `onMount` after the first render,
  // so `editorInstanceRef.current` is still null while this effect first runs.
  // Depending on `[socket]` alone therefore meant it ran once, bailed, and —
  // a ref not being reactive — never ran again: no remote edit, ever. The fix
  // is to depend on the editor rather than to look at it, and `editorState` is
  // that same instance held in state, assigned in `onMount` beside the refs.
  useEffect(() => {
    if (!socket || !editorState) return;

    // `file:content` carries the revision of the file we just opened and
    // `file:changed` the revision AFTER someone else's edits. Both land in
    // revisionRef, because that is the number our own edits are stamped with.
    const handleFileContent = (data: FileContentPayload) => {
      if (data.path !== currentFileRef.current) return;
      revisionRef.current = data.revision;
    };

    const handleFileChanged = (data: FileChangedPayload) => {
      if (data.path !== currentFileRef.current) return;
      revisionRef.current = data.revision;

      const editor = editorState;
      const monacoInstance = monacoInstanceRef.current;
      if (!monacoInstance) return;

      // The contract sends EDITS, not the whole file. codex broadcast the
      // entire content on every keystroke plus an untyped `diff` nothing read,
      // which is what made two people typing overwrite each other.
      skipUpdateRef.current = true;
      editor.executeEdits(
        'remote',
        data.edits.map((change) => ({
          range: new monacoInstance.Range(
            change.start.line,
            change.start.column,
            change.end.line,
            change.end.column,
          ),
          text: change.text,
        })),
      );
      skipUpdateRef.current = false;
    };

    socket.on(ServerEvents.FileContent, handleFileContent);
    socket.on(ServerEvents.FileChanged, handleFileChanged);
    return () => {
      socket.off(ServerEvents.FileContent, handleFileContent);
      socket.off(ServerEvents.FileChanged, handleFileChanged);
    };
  }, [socket, editorState]);

  // Draw one remote caret from the last position and selection seen for a user.
  const drawRemoteCursor = useCallback((userId: string, position: Position) => {
    const selection = remoteSelectionsRef.current.get(userId);

    // The frontend Cursor tuple: [line, column, selStartLine, selStartCol,
    // selEndLine, selEndCol].
    const cursor: Cursor = [
      position.line,
      position.column,
      selection?.start.line,
      selection?.start.column,
      selection?.end.line,
      selection?.end.column,
    ];

    updateCursor(
      userId,
      cursor,
      editorInstanceRef,
      monacoInstanceRef,
      cursorDecorationsRef,
      cleanupTimeoutsRef,
      undefined, // followUserId
      userNamesRef.current,
    );
  }, []);

  // Listen for remote cursor positions. The same defect and the same fix as
  // above: the guard reads the editor out of state, so the effect re-runs at
  // the moment it mounts instead of bailing forever. Both refs are assigned in
  // `onMount` immediately before `setEditorState`, so a non-null `editorState`
  // is also a guarantee that they are set.
  useEffect(() => {
    if (!socket || !editorState) return;

    const handleUserCursor = (data: CursorUpdateBroadcastPayload) => {
      // Only show cursors for the currently open file
      if (data.path !== currentFileRef.current) return;
      userNamesRef.current.set(data.userId, data.username);
      drawRemoteCursor(data.userId, data.position);
    };

    // Selection is its own event now — codex packed it into the cursor frame,
    // which meant a highlight could never be cleared without moving the caret.
    const handleUserSelection = (data: SelectionUpdateBroadcastPayload) => {
      if (data.path !== currentFileRef.current) return;
      userNamesRef.current.set(data.userId, data.username);

      if (data.selection) {
        remoteSelectionsRef.current.set(data.userId, data.selection);
        drawRemoteCursor(data.userId, data.selection.end);
      } else {
        remoteSelectionsRef.current.delete(data.userId);
      }
    };

    const handleUserLeft = (data: PresenceLeftPayload) => {
      removeCursor(data.userId, cursorDecorationsRef);
      userNamesRef.current.delete(data.userId);
      remoteSelectionsRef.current.delete(data.userId);
    };

    socket.on(ServerEvents.CursorUpdate, handleUserCursor);
    socket.on(ServerEvents.SelectionUpdate, handleUserSelection);
    socket.on(ServerEvents.PresenceLeft, handleUserLeft);

    return () => {
      socket.off(ServerEvents.CursorUpdate, handleUserCursor);
      socket.off(ServerEvents.SelectionUpdate, handleUserSelection);
      socket.off(ServerEvents.PresenceLeft, handleUserLeft);
    };
  }, [socket, editorState, drawRemoteCursor]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      // Clean up Monaco disposables
      disposablesRef.current.forEach((disposable) => disposable.dispose());
      disposablesRef.current = [];

      // Clean up decorations
      Object.values(cursorDecorationsRef.current).forEach((decoration) =>
        decoration.clear(),
      );
      cursorDecorationsRef.current = {};

      // Clean up timeouts
      Object.values(cleanupTimeoutsRef.current).forEach((timeout) =>
        clearTimeout(timeout),
      );
      cleanupTimeoutsRef.current = {};
    };
  }, []);

  // Stable callback for explain requests — lifted up to parent via onExplainRequest
  const handleExplainSelection = useCallback((sel: string) => {
    onExplainRequest?.(sel);
  }, [onExplainRequest]);

  const handleEditorMount = (
    editor: monaco.editor.IStandaloneCodeEditor,
    monaco: Monaco,
  ) => {
    // Set up refs first
    editorInstanceRef.current = editor;
    monacoInstanceRef.current = monaco;
    setEditorState(editor); // triggers re-render so AISuggestions gets the instance

    // Call the provided ref callbacks
    editorRef(editor);
    monacoRef(monaco);

    // Set up the editor with the default configuration
    editorService.handleOnMount(
      editor,
      monaco,
      disposablesRef,
      cursorPosition,
      defaultCode,
      socket,
      currentFileRef,
      revisionRef,
      handleExplainSelection,
    );
  };

  // Detect language from file extension (used by AISuggestions + AIDocPanel)
  const language = (() => {
    const ext = currentFile?.split('.').pop()?.toLowerCase();
    const map: Record<string, string> = {
      ts: 'typescript', tsx: 'typescript',
      js: 'javascript', jsx: 'javascript',
      py: 'python', json: 'json',
      html: 'html', css: 'css', md: 'markdown',
    };
    return (ext && map[ext]) || 'plaintext';
  })();

  return (
    <div className="relative flex h-full w-full">
      <div className="flex-1">
        <Editor
          defaultLanguage="html"
          theme={theme}
          loading={<LoadingCard />}
          beforeMount={editorService.handleBeforeMount}
          onMount={handleEditorMount}
          onChange={(
            value: string | undefined,
            ev: monaco.editor.IModelContentChangedEvent,
          ) => {
            editorService.handleOnChange(
              value,
              ev,
              skipUpdateRef,
              socket,
              currentFileRef,
              revisionRef,
            );
            setCode(value || '');
          }}
        />
      </div>

      {/* AI inline completion ghost text + status badge */}
      {socket && editorState && (
        <AISuggestions
          socket={socket}
          editor={editorState}
          currentFile={currentFile ?? null}
          language={language}
        />
      )}
    </div>
  );
});

export { CodeEditor };
