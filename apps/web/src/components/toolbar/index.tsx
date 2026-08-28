/**
 * Toolbar component that provides menu access and editor actions.
 * Features:
 * - Desktop/mobile responsive menus
 * - File handling actions
 * - Editor command access
 * - Dialog/sheet management
 */

import { useEffect, useRef } from 'react';

import { Monaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';

import { REPO_URL } from '@/lib/constants';
import { useWorkbenchUi } from '@/stores/workbench-ui';
import { useMediaQuery } from '@/hooks/use-media-query';
import { AboutDialog, type AboutDialogRef } from '@/components/about-dialog';
import { LeaveDialog, type LeaveDialogRef } from '@/components/leave-dialog';
import {
  OpenPromptDialog,
  type OpenPromptDialogRef,
} from '@/components/open-prompt-dialog';
import { openSettings } from '@/components/settings-sheet/controller';
import { registerCommand } from '@/commands/registry';
import { useWorkspaceStore } from '@/stores/workspace';

import { DesktopMenu } from './components/desktop-menu';
import { MobileMenu } from './components/mobile-menu';
import type { ToolbarActions } from './types';
import { getOS, openLocal, saveLocal } from './utils';

interface ToolbarProps {
  monaco: Monaco | null;
  editor: monaco.editor.IStandaloneCodeEditor | null;
  onOpenLocal?: () => void;
}

/**
 * Panel visibility is read from the UI store rather than taken as six props.
 * The three `Dispatch<SetStateAction<boolean>>` setters it used to receive were
 * stable, but the three booleans beside them were not: they lived on the
 * project page, so the whole menu tree re-rendered whenever anything on that
 * page changed — which was every socket frame.
 */
const Toolbar = ({ monaco, editor, onOpenLocal }: ToolbarProps) => {
  // The View menu's three checkmarks are now questions about the WORKBENCH —
  // "is the notes view showing", "is the panel open" — rather than three
  // independent booleans that could disagree with what was on screen.
  const activeView = useWorkbenchUi((s) => s.activeView);
  const sideBarCollapsed = useWorkbenchUi((s) => s.sideBarCollapsed);
  const panelCollapsed = useWorkbenchUi((s) => s.panelCollapsed);
  const selectView = useWorkbenchUi((s) => s.selectView);
  const togglePanel = useWorkbenchUi((s) => s.togglePanel);

  const showNotepad = activeView === 'notes' && !sideBarCollapsed;
  const showAIDoc = activeView === 'agent' && !sideBarCollapsed;
  const showTerminal = !panelCollapsed;
  const isDesktop = useMediaQuery('(min-width: 768px)');

  const openPromptDialogRef1 = useRef<OpenPromptDialogRef>(null);
  const leaveDialogRef = useRef<LeaveDialogRef>(null);
  const aboutDialogRef = useRef<AboutDialogRef>(null);

  const modKey = getOS() === 'Mac OS' || getOS() === 'iOS' ? '⌘' : 'Ctrl';

  /**
   * THE SECOND Ctrl+S IS GONE, and now so is the listener that used to say so.
   *
   * That listener answered Ctrl/Cmd+S with `saveLocal(monaco, editor)` — a
   * Blob, an anchor and a click, i.e. a DOWNLOAD — while Monaco's own
   * `save-file` action answered the same chord by writing the file to the
   * workspace. Both fired: Ctrl+S saved the file AND dropped
   * `vessel-28-08-2026-01-42.ts` in Downloads, every time. Saving to the
   * workspace is what Ctrl+S means, so that is the one that stayed; "Save to
   * Local" is on the File menu without a shortcut, because downloading a copy
   * is a deliberate act rather than a reflex.
   *
   * WHAT IS LEFT OF IT IS TWO COMMANDS — T090 finished here. Ctrl+Q and Ctrl+,
   * were the last two chords still handled by a `window.addEventListener` of
   * their own, and they were only ever reachable in principle: this component
   * renders behind `{monaco && editor && …}` in the title bar, and
   * `setEditorInstances` never ran, so the toolbar had not been on screen at
   * all. Fixing that (see `code-editor/index.tsx`) turned the listener ON for
   * the first time, and a live second dispatcher for Ctrl+, — the settings
   * button registers one too — is exactly the duplicate-handler problem this
   * whole mechanism exists to end. So it goes into the registry instead.
   */
  useEffect(
    () =>
      registerCommand({
        id: 'workbench.leave',
        title: 'Leave Workspace',
        category: 'Workbench',
        keybinding: 'Mod+Q',
        scope: 'global',
        handler: () => leaveDialogRef.current?.openDialog(),
      }),
    [],
  );

  useEffect(
    () =>
      registerCommand({
        id: 'file.saveToLocal',
        title: 'Save to Local File',
        category: 'File',
        scope: 'global',
        // No chord on purpose: this is the download that used to hijack Ctrl+S.
        handler: () => {
          const current = useWorkspaceStore.getState();
          if (current.monaco && current.editors[current.activeGroupId]) {
            saveLocal(current.monaco, current.editors[current.activeGroupId]!);
          }
        },
      }),
    [],
  );

  if (!monaco || !editor) return null;

  const executeOpenLocal = () => {
    onOpenLocal?.();
    openLocal(monaco, editor);
  };

  const toolbarActions: ToolbarActions = {
    openLocal: () => {
      if (!editor.getModel()?.getValue()) executeOpenLocal();
      else openPromptDialogRef1.current?.openDialog();
    },
    // TODO: Replace with project file operations when backend is integrated
    openProject: () => {
      // TODO: Implement open from project files
    },
    saveLocal: () => saveLocal(monaco, editor),
    // "Save to Project" IS Ctrl/Cmd+S, and Monaco owns that chord — so the menu
    // entry triggers Monaco's own action rather than reimplementing the save
    // beside it. Two code paths for one save is how this app ended up with two
    // Ctrl+S handlers in the first place.
    saveProject: () => {
      editor.focus();
      editor.trigger('menu', 'save-file', null);
    },
    leaveProject: () => leaveDialogRef.current?.openDialog(),
    settings: () => openSettings(),
    undo: () => {
      editor.focus();
      editor.trigger('keyboard', 'undo', null);
    },
    redo: () => {
      editor.focus();
      editor.trigger('keyboard', 'redo', null);
    },
    cut: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.clipboardCutAction', null);
    },
    copy: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.clipboardCopyAction', null);
    },
    paste: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.clipboardPasteAction', null);
    },
    find: () => editor.trigger('keyboard', 'actions.find', null),
    replace: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.startFindReplaceAction', null);
    },
    toggleLineComment: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.commentLine', null);
    },
    toggleBlockComment: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.blockComment', null);
    },
    uppercase: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.transformToUppercase', null);
    },
    lowercase: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.transformToLowercase', null);
    },
    titleCase: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.transformToTitlecase', null);
    },
    sortLinesAscending: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.sortLinesAscending', null);
    },
    sortLinesDescending: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.sortLinesDescending', null);
    },
    selectAll: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.selectAll', null);
    },
    copyLineUp: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.copyLinesUpAction', null);
    },
    copyLineDown: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.copyLinesDownAction', null);
    },
    moveLineUp: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.moveLinesUpAction', null);
    },
    moveLineDown: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.moveLinesDownAction', null);
    },
    duplicateSelection: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.duplicateSelection', null);
    },
    addCursorAbove: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.insertCursorAbove', null);
    },
    addCursorBelow: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.insertCursorBelow', null);
    },
    selectToBracket: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.smartSelect.expand', null);
    },
    selectHighlights: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.selectHighlights', null);
    },
    expandSelection: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.smartSelect.expand', null);
    },
    shrinkSelection: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.smartSelect.shrink', null);
    },
    commandPalette: () => {
      // Timeout to prevent command palette triggering before editor is focussed
      editor.focus();
      setTimeout(() => {
        editor.trigger('keyboard', 'editor.action.quickCommand', null);
      }, 1);
    },
    zoomIn: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.fontZoomIn', null);
    },
    zoomOut: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.action.fontZoomOut', null);
    },
    foldAll: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.foldAll', null);
    },
    unfoldAll: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.unfoldAll', null);
    },
    toggleFold: () => {
      editor.focus();
      editor.trigger('keyboard', 'editor.fold', null);
    },
    toggleNotepadPanel: () => selectView('notes'),
    toggleTerminalPanel: togglePanel,
    toggleAIDocPanel: () => selectView('agent'),
    manual: () => {
      window.open(`${REPO_URL}/blob/main/manual.md`, '_blank');
    },
    about: () => aboutDialogRef.current?.openDialog(),
  };

  return (
    <>
      {isDesktop ? (
        <DesktopMenu
          modKey={modKey}
          actions={toolbarActions}
          notepad={showNotepad}
          terminal={showTerminal}
          aiDoc={showAIDoc}
        />
      ) : (
        <MobileMenu
          modKey={modKey}
          actions={toolbarActions}
          notepad={showNotepad}
          terminal={showTerminal}
          aiDoc={showAIDoc}
        />
      )}
      <OpenPromptDialog
        ref={openPromptDialogRef1}
        callback={executeOpenLocal}
      />
      {/* The settings sheet is NOT mounted here any more — T092. This
          component and `<SettingsButton/>` are siblings in the title bar and
          each used to mount its own, so the app carried two settings panels,
          two `<EditorConfig/>`s reading every Monaco option, and two theme
          pickers that could disagree. `openSettings()` reaches the surviving
          one. */}
      <LeaveDialog ref={leaveDialogRef} />
      <AboutDialog ref={aboutDialogRef} />
    </>
  );
};

export { Toolbar };
