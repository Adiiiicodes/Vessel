/**
 * Monaco editor service functions for editor lifecycle and configuration.
 * Features:
 * - Theme management
 * - Editor initialization
 * - Event handling
 * - Socket integration for real-time collaboration
 */

import type { RefObject } from 'react';

import type { Monaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';
import type { Socket } from '@/lib/socket';
import { toast } from 'sonner';

import { ClientEvents } from '@vessel/contract';

import { EDITOR_SETTINGS_KEY } from '@/lib/constants';
import type { CursorPosition } from '@/stores/workspace';

/**
 * Handle the Monaco editor before mounting.
 *
 * Takes nothing now: the Monaco namespace was only ever used here to register
 * fifty themes, and that is gone. `@monaco-editor/react` calls it with the
 * namespace regardless, which a zero-argument function accepts happily.
 */
export const MOUNT_START = 'vessel:editor-mount-start';
export const MOUNT_END = 'vessel:editor-mount-end';
export const MOUNT_MEASURE = 'vessel:editor-mount';

export const handleBeforeMount = (): void => {
  // `beforeMount` is the first thing Monaco calls and `onMount` the last, so
  // this pair brackets everything the editor does to become usable — which is
  // the window the theme work used to sit in.
  performance.mark(MOUNT_START);

  // NOTHING ELSE HAPPENS HERE ANY MORE — T092.
  //
  // This function used to `require` all fifty-odd `monaco-themes` JSON files
  // and `defineTheme` every one, synchronously, before Monaco was allowed to
  // render. Opening a file paid for forty-nine themes nobody had chosen, and
  // paid again on every remount — which is why T085 called out the file-locked
  // overlay for unmounting the editor.
  //
  // A theme is now loaded when it is CHOSEN (`lib/workbench-theme.ts`), and the
  // stored one is applied by `registerMonaco` as soon as the namespace exists.
};

/**
 * Handle the Monaco editor after mounting.
 * @param editor Monaco editor instance
 * @param monaco Monaco instance
 * @param disposablesRef Disposables reference for cleanup
 * @param setCursorPosition Cursor position setter
 * @param defaultCode Default code to set
 * @param socket Socket instance for real-time sync
 * @param currentFileRef Reference to current file path
 * @param revisionRef Reference to the open file's last known revision
 * @param onExplainRequest Callback fired when user chooses "Explain Selection (AI)"
 */
export const handleOnMount = (
  editor: monaco.editor.IStandaloneCodeEditor,
  monaco: Monaco,
  disposablesRef: RefObject<monaco.IDisposable[]>,
  setCursorPosition: (position: CursorPosition) => void,
  defaultCode?: string,
  socket?: Socket | null,
  currentFileRef?: RefObject<string | null>,
  revisionRef?: RefObject<number>,
  onExplainRequest?: (selection: string) => void,
  onSave?: () => void,
): void => {
  if (defaultCode) {
    editor.setValue(defaultCode);
  }
  editor.focus();

  editor.updateOptions({
    cursorSmoothCaretAnimation: 'on',
    fontFamily: "GeistMono, Consolas, 'Courier New', monospace",
  });

  performance.mark(MOUNT_END);
  try {
    performance.measure(MOUNT_MEASURE, MOUNT_START, MOUNT_END);
  } catch {
    // The start mark is missing only if `beforeMount` never ran, which happens
    // in tests that stub the wrapper. A measurement is not worth an exception.
  }

  const savedSettings = localStorage.getItem(EDITOR_SETTINGS_KEY);

  if (savedSettings) {
    try {
      const parsed = JSON.parse(savedSettings) as Record<string, unknown>;
      editor.updateOptions(parsed);
    } catch (error) {
      console.error('Failed to load saved settings:', error);
    }
  }

  editor.getModel()?.setEOL(monaco.editor.EndOfLineSequence.LF);

  // Disable unwanted validations
  monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
    diagnosticCodesToIgnore: [
      2792, // Ignore "Cannot find module" error
    ],
  });

  // Cursor position tracking and socket emission
  const cursorSelectionDisposable = editor.onDidChangeCursorSelection((e) => {
    setCursorPosition({
      line: e.selection.positionLineNumber,
      column: e.selection.positionColumn,
      selected: editor.getModel()?.getValueLengthInRange(e.selection) || 0,
    });

    // Emit cursor position to the hub. Two frames, not one: the contract split
    // the source platform's `cursor-position` into `cursor:update` and
    // `selection:update`,
    // and a null selection is how a stale remote highlight gets cleared.
    if (socket?.connected && currentFileRef?.current) {
      const path = currentFileRef.current;

      socket.emit(ClientEvents.CursorUpdate, {
        path,
        position: {
          line: e.selection.positionLineNumber,
          column: e.selection.positionColumn,
        },
      });

      socket.emit(ClientEvents.SelectionUpdate, {
        path,
        selection: e.selection.isEmpty()
          ? null
          : {
              start: {
                line: e.selection.startLineNumber,
                column: e.selection.startColumn,
              },
              end: {
                line: e.selection.endLineNumber,
                column: e.selection.endColumn,
              },
            },
      });
    }
  });

  const scrollDisposable = editor.onDidScrollChange(() => {
    // Scroll sync could be implemented here if needed
  });

  // Ctrl/Cmd+S. THE ONLY ONE: a second binding on `window` in the toolbar used
  // to download the buffer to the user's Downloads folder, so one chord both
  // saved to the workspace and dropped a copy on the desktop.
  //
  // The work is `onSave`, in the component, because saving needs the store —
  // the model's text, the lock, the live socket — and a service function
  // holding a socket captured at mount cannot see any of it.
  const saveAction = editor.addAction({
    id: 'save-file',
    label: 'Save File',
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
    run: () => {
      if (!onSave) {
        toast.warning('Cannot save: this editor is not attached to a workspace');
        return;
      }
      onSave();
    },
  });

  // AI "Explain Selection" context menu action
  if (onExplainRequest) {
    const explainAction = editor.addAction({
      id: 'ai-explain-selection',
      label: 'Explain Selection (AI)',
      contextMenuGroupId: 'ai',
      contextMenuOrder: 1,
      precondition: 'editorHasSelection',
      run: (ed) => {
        const sel = ed.getSelection();
        if (!sel) return;
        const selectedText = ed.getModel()?.getValueInRange(sel);
        if (selectedText) onExplainRequest(selectedText);
      },
    });
    disposablesRef.current.push(explainAction);
  }

  disposablesRef.current.push(cursorSelectionDisposable);
  disposablesRef.current.push(scrollDisposable);
  disposablesRef.current.push(saveAction);
};

/**
 * Handle changes in the editor.
 * @param value Current value in the editor.
 * @param ev Editor change event.
 * @param skipUpdateRef Skip update reference.
 * @param socket Socket instance for real-time sync.
 * @param currentFileRef Reference to current file path.
 * @param revisionRef Reference to the open file's last known revision.
 */
export const handleOnChange = (
  value: string | undefined,
  ev: monaco.editor.IModelContentChangedEvent,
  skipUpdateRef: RefObject<boolean>,
  socket?: Socket | null,
  currentFileRef?: RefObject<string | null>,
  revisionRef?: RefObject<number>,
): void => {
  if (skipUpdateRef.current) return;

  // Emit the edits themselves, ordered by the revision they were made against.
  // The source platform sent the whole file plus an untyped `diff` field
  // nothing ever read;
  // `file:change` sends only the ranges, and the server rejects a frame whose
  // revision is already behind.
  if (socket?.connected && currentFileRef?.current && value !== undefined) {
    socket.emit(ClientEvents.FileChange, {
      path: currentFileRef.current,
      revision: revisionRef?.current ?? 0,
      edits: ev.changes.map((change) => ({
        start: {
          line: change.range.startLineNumber,
          column: change.range.startColumn,
        },
        end: {
          line: change.range.endLineNumber,
          column: change.range.endColumn,
        },
        text: change.text,
      })),
    });
  }
};
