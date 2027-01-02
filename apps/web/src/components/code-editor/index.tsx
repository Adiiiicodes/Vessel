/**
 * Monaco, one model per open file, and one instance per editor group.
 *
 * WHAT CHANGED IN T085. There used to be a single model whose text was replaced
 * on every file open — so opening a second file destroyed the first one's undo
 * stack, folding, markers and cursor, and the language had to be re-applied by
 * hand from an inline extension map. Now each open file owns a
 * `monaco.editor.ITextModel` keyed by `file:///app/<path>` (see
 * `./model-registry`), switching tabs is `editor.setModel`, and the cursor and
 * scroll position ride along in the store as Monaco's own view state.
 *
 * WHAT CHANGED IN T086. The component takes a `groupId` and there can be two of
 * it. The MODEL stays shared — the same file in both groups is the same
 * `ITextModel`, which is why an edit on the left appears on the right with no
 * synchronisation code at all — while the VIEW STATE is stored per group, which
 * is why the two sides keep their own cursors and scroll offsets.
 *
 * Sharing the model has one consequence that has to be handled rather than
 * hoped about: `onDidChangeModelContent` fires on BOTH editors for one
 * keystroke. Emitting `file:change` from both would send the hub two frames for
 * one edit and applying a remote `file:changed` in both would insert it twice.
 * `primaryGroupFor` names exactly one group per path — the first in layout
 * order that has it open — and only that one speaks.
 *
 * The remote-editing listeners below are T079's fix and the comment above the
 * first of them is still the important one: they guard on `editorState`, not on
 * a ref, because a ref changing is not a re-render and Monaco calls `onMount`
 * after the first one.
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';

import Editor, { type Monaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';
import { useTheme } from 'next-themes';
import { toast } from 'sonner';
import type { Socket } from '@/lib/socket';

import {
  ClientEvents,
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

import { detectLanguage } from '@/lib/language';
import {
  primaryGroupFor,
  selectAgentCursors,
  selectOpenFiles,
  selectOpenOrder,
  useWorkspaceStore,
  type AgentCursor,
  type CursorPosition,
  type GroupId,
} from '@/stores/workspace';
import { AISuggestions } from '@/components/ai/AISuggestions';

import { LoadingCard } from './components/loading-card';
import {
  acquireModel,
  getModel,
  isManaged,
  reconcile,
  retainRegistry,
  releaseRegistry,
} from './model-registry';
import * as editorService from './service/editor-service';
import { updateCursor, removeCursor } from './service/cursor-service';
import {
  AGENT_CARET_COLORS,
  agentCursorKey,
  agentCursorLabel,
  locateAgentCursor,
} from './agent-cursor';

interface CodeEditorProps {
  /** Which editor group this instance is. Scopes the view state and the wire. */
  groupId: GroupId;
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
  /** Mount the AI ghost-text provider. Exactly one group may, per namespace. */
  withSuggestions?: boolean;
  /** Callback fired when user triggers "Explain Selection (AI)" */
  onExplainRequest?: (selection: string) => void;
}

const CodeEditor = memo(function CodeEditor({
  groupId,
  monacoRef,
  editorRef,
  cursorPosition,
  defaultCode,
  setCode,
  socket,
  currentFile,
  readOnly = false,
  withSuggestions = true,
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
  /** The path whose model the editor is currently showing. */
  const attachedPathRef = useRef<string | null>(null);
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
  const groupIdRef = useRef<GroupId>(groupId);
  groupIdRef.current = groupId;

  const agentCursors = useWorkspaceStore(selectAgentCursors);
  /** key → what was last drawn for it: a keystroke must not redraw (and
   *  re-animate) a caret that has not moved, and a move whose text has since
   *  been replaced keeps its place instead of jumping to line 1. */
  const agentDrawnRef = useRef<
    Map<string, { signature: string; at: Cursor; move: AgentCursor }>
  >(new Map());
  const agentModelRef = useRef<monaco.editor.ITextModel | null>(null);
  const openFiles = useWorkspaceStore(selectOpenFiles);
  const openOrder = useWorkspaceStore(selectOpenOrder);
  const activePath = currentFile ?? null;
  const file = activePath ? openFiles[activePath] : undefined;

  /**
   * Does THIS group speak for `path` on the wire? See the header.
   *
   * A path no group has open answers TRUE, not false. That is the standalone
   * case — a `<CodeEditor/>` mounted outside the workbench, which is how the
   * component's own suite drives it — and refusing to speak for a file nobody
   * claims would silently disable remote editing there.
   */
  const isPrimaryFor = useCallback((path: string | null): boolean => {
    if (!path) return false;
    const owner = primaryGroupFor(useWorkspaceStore.getState(), path);
    return owner === null || owner === groupIdRef.current;
  }, []);

  // Keep currentFileRef in sync
  useEffect(() => {
    currentFileRef.current = activePath;
  }, [activePath]);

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

  // ── Per-file models ────────────────────────────────────────────────────────

  /**
   * Attach the active file's model, saving the outgoing file's view state on
   * the way out and restoring the incoming file's on the way in.
   *
   * `saveViewState` carries the cursor, the selection, the scroll offset and the
   * folded regions — everything that makes returning to a tab feel like
   * returning rather than reopening. It is stored per file AND PER GROUP rather
   * than in a ref per editor, which is why returning to a tab you have not
   * looked at for ten minutes puts the caret back, and why the same file open
   * on both sides of a split has two independent cursors.
   */
  useEffect(() => {
    const editor = editorState;
    const namespace = monacoInstanceRef.current;
    if (!editor || !namespace) return;

    const previous = attachedPathRef.current;
    if (previous && previous !== activePath) {
      useWorkspaceStore
        .getState()
        .setFileViewState(groupId, previous, editor.saveViewState());
    }

    // Every tab in this group closed. Detach rather than leave the editor
    // pointing at a model `reconcile` is about to dispose.
    if (!activePath || !file) {
      if (previous) {
        editor.setModel(null);
        attachedPathRef.current = null;
      }
      return;
    }

    const model = acquireModel(namespace, activePath, file.content, file.language);
    const outgoing = editor.getModel();
    if (outgoing !== model) {
      // Attaching a model fires `onDidChangeModelContent`; without this the
      // wrapper's `onChange` would report a whole-file edit for every switch.
      skipUpdateRef.current = true;
      editor.setModel(model);
      skipUpdateRef.current = false;

      // `@monaco-editor/react` creates its OWN model for the editor it mounts —
      // an `inmemory://model/1` with no file behind it. The first file to open
      // orphans it, and an orphaned model is not collected: it keeps its
      // tokenizer state and its worker mirror for the life of the page.
      if (outgoing && !isManaged(outgoing) && !outgoing.isDisposed()) {
        outgoing.dispose();
      }

      const saved = useWorkspaceStore.getState().groups[groupId].viewStates[activePath];
      if (saved) {
        editor.restoreViewState(saved as monaco.editor.ICodeEditorViewState);
      }
    }
    attachedPathRef.current = activePath;
    revisionRef.current = file.revision;
  }, [editorState, activePath, file, groupId]);

  /**
   * Bring a model up to date with the content the server confirmed — the reply
   * to `file:read`, and anyone else's `file:write`.
   *
   * A DIRTY file is left alone. Overwriting unsaved work because a broadcast
   * arrived is the one failure this whole arrangement must not have.
   */
  useEffect(() => {
    if (!activePath || !file || file.dirty) return;
    const model = getModel(activePath);
    if (!model || model.getValue() === file.content) return;
    skipUpdateRef.current = true;
    model.setValue(file.content);
    skipUpdateRef.current = false;
  }, [activePath, file]);

  /**
   * The agent's caret (`agent:cursor`), drawn with the same machinery as a
   * teammate's. After the two effects above, so the model is attached and up to
   * date. Re-resolved when the text changes, because an `edit`'s caret is found
   * by text and the agent's own write moves it.
   */
  useEffect(() => {
    const drawn = agentDrawnRef.current;
    // THIS editor's decorations only. `removeCursor` also deletes matching DOM
    // document-wide, which would take the same run's caret out of the other
    // split group without that group knowing to redraw it.
    const clear = (key: string) => {
      cursorDecorationsRef.current[key]?.clear();
      delete cursorDecorationsRef.current[key];
      drawn.delete(key);
    };
    const attached = editorState && activePath && attachedPathRef.current === activePath;
    const showing = attached ? editorState.getModel() : null;
    if (showing !== agentModelRef.current) {
      for (const key of [...drawn.keys()]) clear(key);
      agentModelRef.current = showing;
    }
    if (!showing) return;

    const { self, participants } = useWorkspaceStore.getState();
    const wanted = new Set<string>();
    for (const c of Object.values(agentCursors)) {
      if (c.path !== activePath) continue;
      const key = agentCursorKey(c.runId);
      const before = drawn.get(key);
      const at = locateAgentCursor(showing, c, before?.move === c ? before.at : null);
      const label = agentCursorLabel(c.startedBy, self?.userId, participants);
      const signature = `${at.join(',')}|${label}`;
      wanted.add(key);
      // A reload (`setValue`) destroys every decoration on the model, so an
      // unchanged signature is not enough: the caret must still be there.
      const gone = cursorDecorationsRef.current[key]?.getRanges().length === 0;
      if (before?.signature === signature && !gone) continue;
      userNamesRef.current.set(key, label);
      updateCursor(
        key,
        at,
        editorInstanceRef,
        monacoInstanceRef,
        cursorDecorationsRef,
        cleanupTimeoutsRef,
        undefined,
        userNamesRef.current,
        AGENT_CARET_COLORS,
      );
      drawn.set(key, { signature, at, move: c });
    }
    for (const key of [...drawn.keys()]) {
      if (!wanted.has(key)) clear(key);
    }
  }, [editorState, activePath, file, agentCursors]);

  /** Dispose the model of anything no group has open any more. */
  useEffect(() => {
    reconcile(openOrder);
  }, [openOrder]);

  // Read-only is an OPTION, not a different component. An earlier version swapped the
  // editor for a full-screen overlay, which unmounted Monaco and re-registered
  // all sixty monaco-themes themes when the overlay was dismissed.
  useEffect(() => {
    editorState?.updateOptions({ readOnly });
  }, [editorState, readOnly]);

  // ── Remote edits ───────────────────────────────────────────────────────────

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
      // One model, possibly two editors: applying the edits from both would
      // insert the remote change twice.
      if (!isPrimaryFor(data.path)) return;

      const monacoInstance = monacoInstanceRef.current;
      if (!monacoInstance) return;

      // THE EDIT GOES TO THE MODEL, NOT THROUGH THE EDITOR — T081.
      //
      // `editor.executeEdits` begins with
      //     if (this._configuration.options.get(EditorOption.readOnly)) {
      //         // read only editor cannot be modified
      //         return false;
      //     }
      // and read-only is exactly the state of a client that does not hold the
      // file's lock. So the ONE person who has the file open purely to watch
      // somebody else work on it — the observer, the reviewer, the pair — was
      // the one person for whom live editing did not happen. Nothing failed and
      // nothing logged: `executeEdits` returns a boolean nobody read, so the
      // frame arrived, the revision advanced, and the text on the screen simply
      // stayed where it was.
      //
      // A model has no `readOnly`; the option belongs to the view and its job is
      // to stop the USER typing, which it still does. `pushEditOperations` is the
      // model-level equivalent — same edits, same undo participation, and it
      // does not consult a view option to decide whether a remote change is
      // allowed to exist.
      //
      // Two browsers is the only place this shows up. A single-client test
      // holds every lock it opens, so it is never read-only, so it never takes
      // this branch.
      const model = getModel(data.path);
      if (!model) return;

      // The contract sends EDITS, not the whole file. An earlier version
      // broadcast the whole content on every keystroke plus an untyped `diff`
      // nothing read,
      // which is what made two people typing overwrite each other.
      skipUpdateRef.current = true;
      model.pushEditOperations(
        null,
        data.edits.map((change) => ({
          range: new monacoInstance.Range(
            change.start.line,
            change.start.column,
            change.end.line,
            change.end.column,
          ),
          text: change.text,
        })),
        () => null,
      );
      skipUpdateRef.current = false;
    };

    socket.on(ServerEvents.FileContent, handleFileContent);
    socket.on(ServerEvents.FileChanged, handleFileChanged);
    return () => {
      socket.off(ServerEvents.FileContent, handleFileContent);
      socket.off(ServerEvents.FileChanged, handleFileChanged);
    };
  }, [socket, editorState, isPrimaryFor]);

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

    // Selection is its own event now — an earlier version packed it into the
    // cursor frame,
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
    retainRegistry();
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

      // The models go with the LAST editor. Nothing else holds them, and
      // dropping the reference does not free a model's worker mirror or undo
      // history — but a collapsing split must not take the surviving group's
      // models with it, which is what the retain count is for.
      releaseRegistry();
      attachedPathRef.current = null;
    };
  }, []);

  // Stable callback for explain requests — lifted up to parent via onExplainRequest
  const handleExplainSelection = useCallback((sel: string) => {
    onExplainRequest?.(sel);
  }, [onExplainRequest]);

  /**
   * Ctrl/Cmd+S. Sends the MODEL's text — not a captured `value` — because that
   * is the only copy guaranteed to be current, and reads the socket out of the
   * store rather than closing over the one that existed at mount.
   *
   * Monaco dispatches an action to the editor that has focus, so in a split view
   * this saves the file in the group you are typing in — which is also the
   * ACTIVE group, because focusing an editor makes its group active.
   *
   * There was a second Ctrl+S in this app, on `window` in the toolbar, which
   * downloaded the buffer to the user's Downloads folder. Two handlers, one
   * chord: a save both wrote the file to the workspace and dropped a copy on
   * the desktop. The toolbar's is gone; this is the only one.
   */
  const handleSave = useCallback(() => {
    const store = useWorkspaceStore.getState();
    const path = currentFileRef.current;
    if (!path) return;

    const openFile = store.openFiles[path];
    if (openFile?.lockedBy) return; // read-only; the hub would refuse it anyway

    const content = getModel(path)?.getValue() ?? editorInstanceRef.current?.getValue();
    if (content === undefined) return;

    if (!store.socket?.connected) {
      toast.warning('Cannot save: not connected to the workspace');
      return;
    }

    store.setBaselineContent(path, content);
    store.socket.emit(ClientEvents.FileWrite, { path, content });
  }, []);

  const handleEditorMount = (
    editor: monaco.editor.IStandaloneCodeEditor,
    monacoNamespace: Monaco,
  ) => {
    // Set up refs first
    editorInstanceRef.current = editor;
    monacoInstanceRef.current = monacoNamespace;
    setEditorState(editor); // triggers re-render so AISuggestions gets the instance

    // THE NAMESPACE GOES FIRST, AND THAT IS NOT A STYLE CHOICE.
    //
    // `editor-panel.handleEditor` is the other end of these two callbacks, and
    // it writes BOTH instances to the store in one go — so it parks the
    // namespace in a ref and does the write when the editor arrives:
    //
    //     const namespace = pendingMonaco.current;
    //     if (namespace) setEditorInstances(namespace, instance, groupId);
    //
    // Called in the other order, `pendingMonaco.current` is still null, the
    // `if` fails, and `setEditorInstances` never runs for the life of the page.
    // Nothing throws. The store simply keeps `monaco: null`, and `title-bar`
    // renders its two children behind `{monaco && editor && …}` — so the
    // TOOLBAR AND THE SETTINGS BUTTON WERE BOTH INVISIBLE, which is also why
    // neither of the two settings sheets T092 went looking for had ever
    // actually mounted.
    monacoRef(monacoNamespace);
    editorRef(editor);

    // Focus decides which group is ACTIVE, and therefore which file the split
    // view's Ctrl+S and the status bar are talking about. Monaco swallows the
    // DOM focus event for its own textarea, so this is Monaco's own signal
    // rather than a React `onFocus` on the container.
    const focusDisposable = editor.onDidFocusEditorWidget(() => {
      useWorkspaceStore.getState().setActiveGroup(groupIdRef.current);
    });
    disposablesRef.current.push(focusDisposable);

    // Set up the editor with the default configuration
    editorService.handleOnMount(
      editor,
      monacoNamespace,
      disposablesRef,
      cursorPosition,
      defaultCode,
      socket,
      currentFileRef,
      revisionRef,
      handleExplainSelection,
      handleSave,
    );
  };

  const language = file?.language ?? detectLanguage(activePath);

  return (
    <div className="relative flex h-full w-full">
      {/* `min-w-0`: Monaco writes its width onto its own element in pixels, and
          a flex item will not shrink below its content. Without it, the column
          never narrows when the preview pane or a second group opens, and the
          editor's right edge (minimap, scrollbar, the ends of long lines) stays
          underneath whatever took the space. */}
      <div className="min-w-0 flex-1">
        <Editor
          defaultLanguage="plaintext"
          theme={theme}
          loading={<LoadingCard />}
          beforeMount={editorService.handleBeforeMount}
          onMount={handleEditorMount}
          onChange={(
            value: string | undefined,
            ev: monaco.editor.IModelContentChangedEvent,
          ) => {
            // One keystroke on a shared model fires this on both editors. Only
            // the group that speaks for the file puts it on the wire.
            if (isPrimaryFor(currentFileRef.current)) {
              editorService.handleOnChange(
                value,
                ev,
                skipUpdateRef,
                socket,
                currentFileRef,
                revisionRef,
              );
            }
            if (!skipUpdateRef.current) setCode(value || '');
          }}
        />
      </div>

      {/* AI inline completion ghost text + status badge */}
      {socket && editorState && withSuggestions && (
        <AISuggestions
          socket={socket}
          editor={editorState}
          currentFile={activePath}
          language={language}
        />
      )}
    </div>
  );
});

export { CodeEditor };
