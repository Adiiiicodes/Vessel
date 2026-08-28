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
import {
  SettingsSheet,
  type SettingsSheetRef,
} from '@/components/settings-sheet';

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
  const settingsSheetRef = useRef<SettingsSheetRef>(null);
  const leaveDialogRef = useRef<LeaveDialogRef>(null);
  const aboutDialogRef = useRef<AboutDialogRef>(null);

  const modKey = getOS() === 'Mac OS' || getOS() === 'iOS' ? '⌘' : 'Ctrl';

  /**
   * THE SECOND Ctrl+S IS GONE.
   *
   * This listener used to answer Ctrl/Cmd+S with `saveLocal(monaco, editor)` —
   * a Blob, an anchor element and a click, i.e. a DOWNLOAD into the user's
   * Downloads folder. Monaco's own `save-file` action answers the same chord by
   * writing the file to the workspace over `file:write`. Both fired. Pressing
   * Ctrl+S in the editor saved the file AND dropped `vessel-28-08-2026-01-42.ts`
   * on the desktop, every time, and neither handler knew about the other.
   *
   * Saving to the workspace is what Ctrl+S means, so that is the one that
   * stayed; "Save to Local" is still on the File menu, without a shortcut,
   * because downloading a copy is a deliberate act rather than a reflex.
   *
   * The two Shift variants that were here were both `// TODO` with a
   * `preventDefault()` in front of them, which is worse than not binding the
   * chord at all: Ctrl+Shift+S was swallowed and did nothing.
   */
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey) return;

      switch (event.key) {
        case 'q':
          event.preventDefault();
          leaveDialogRef.current?.openDialog();
          break;
        case ',':
          event.preventDefault();
          settingsSheetRef.current?.openDialog();
          break;
      }
    }

    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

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
    settings: () => settingsSheetRef.current?.openDialog(),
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
      <SettingsSheet ref={settingsSheetRef} monaco={monaco} editor={editor} />
      <LeaveDialog ref={leaveDialogRef} />
      <AboutDialog ref={aboutDialogRef} />
    </>
  );
};

export { Toolbar };
