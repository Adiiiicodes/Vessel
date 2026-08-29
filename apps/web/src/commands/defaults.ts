/**
 * Every action the workbench has, as data.
 *
 * These used to live as the bodies of five `keydown` listeners and a dozen
 * onClick handlers, which meant an action was reachable exactly the way its
 * author had wired it and no other way. Written down here, each one is
 * available from the palette, from a chord, and from a menu item that names its
 * id — and the count of them is a number this file can be asked for.
 *
 * WHY HANDLERS READ `getState()` RATHER THAN CLOSE OVER PROPS. A command is
 * registered once, for the life of the workbench, and runs minutes later. A
 * handler holding a value from registration time is the stale-closure defect
 * that made the project page carry six refs; reading the store at call time is
 * the same discipline `use-workspace-socket` already follows.
 */

'use client';

import { useEffect } from 'react';

import { ClientEvents } from '@vessel/contract';
import { toast } from 'sonner';

import { getModel } from '@/components/code-editor/model-registry';
import {
  acceptAllFileChanges,
  rejectFileChange,
} from '@/components/agent/file-revert';
import { createTerminal } from '@/hooks/use-terminal-stream';
import {
  selectActiveRun,
  selectPendingChange,
  selectRunning,
  useAgentStore,
} from '@/stores/agent';
import { useWorkbenchUi } from '@/stores/workbench-ui';
import { useWorkspaceStore, type GroupId } from '@/stores/workspace';

import { registerCommands, type Command } from './registry';

const ui = () => useWorkbenchUi.getState();
const ws = () => useWorkspaceStore.getState();
const agent = () => useAgentStore.getState();

/**
 * Write one open file to disk.
 *
 * The MODEL's text, not the store's `content`: the store holds the last text
 * the server confirmed, so saving from it would write the file as it was before
 * the user's unsaved edits — the exact inverse of what Ctrl+S is for.
 */
function saveFile(path: string): boolean {
  const store = ws();
  const file = store.openFiles[path];
  if (!file || file.lockedBy) return false;

  const content = getModel(path)?.getValue();
  if (content === undefined) return false;

  if (!store.socket?.connected) {
    toast.warning('Cannot save: not connected to the workspace');
    return false;
  }

  store.setBaselineContent(path, content);
  store.socket.emit(ClientEvents.FileWrite, { path, content });
  return true;
}

const newTerminalId = () => `t-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Close a tab AND release its lock — `useFileLocks.closeFile`'s body, not the
 * store action underneath it.
 *
 * The store action only forgets the tab. The lock goes back to the hub in a
 * separate `file:close`, and only if NO group still has the file open, which is
 * why the question is asked after the close rather than before it. Calling the
 * bare store action instead was this command's first bug and the tab strip's
 * own suite caught it: the tab vanished and the file stayed locked, so nobody
 * else could edit a file nobody had open.
 */
function closeTab(path: string, groupId?: GroupId): void {
  const store = ws();
  store.closeFile(path, groupId);
  if (useWorkspaceStore.getState().openFiles[path]) return;
  store.socket?.emit(ClientEvents.FileClose, { path });
}

/** The active tab of the active group — what "this file" means to a command. */
function activePath(): string | null {
  const store = ws();
  return store.groups[store.activeGroupId].activePath;
}

/**
 * The table.
 *
 * `openPalette` is passed in rather than imported so the palette owns its own
 * open state; the command only needs a way to ask for it.
 */
export function buildDefaultCommands(openPalette: () => void): Command[] {
  return [
    // ── the palette itself ──
    {
      id: 'workbench.showCommands',
      title: 'Show All Commands',
      category: 'Workbench',
      keybinding: 'Mod+Shift+P',
      scope: 'global',
      handler: openPalette,
    },

    // ── files ──
    {
      id: 'file.save',
      title: 'Save',
      category: 'File',
      keybinding: 'Mod+S',
      // Monaco's own action handles this while the editor has focus, so the
      // window listener stands down and the file is written exactly once.
      scope: 'editor',
      enablement: () => activePath() !== null,
      handler: () => {
        const path = activePath();
        if (path) saveFile(path);
      },
    },
    {
      id: 'file.saveAll',
      title: 'Save All',
      category: 'File',
      keybinding: 'Mod+Alt+S',
      scope: 'global',
      enablement: () => Object.values(ws().openFiles).some((f) => f.dirty),
      handler: () => {
        const dirty = Object.values(ws().openFiles).filter((f) => f.dirty);
        const written = dirty.filter((file) => saveFile(file.path)).length;
        if (written === 0) toast.info('Nothing to save.');
      },
    },

    // ── editor tabs ──
    {
      id: 'editor.close',
      title: 'Close Editor',
      category: 'Editor',
      // Both chords, one command — the alternate notation the chord table
      // splits on. Alt+W is here because Mod+W is the browser's tab, and a
      // browser that closes the tab out from under an IDE is a bad afternoon.
      keybinding: 'Mod+W, Alt+W',
      scope: 'global',
      enablement: () => activePath() !== null,
      handler: () => {
        const store = ws();
        const path = store.groups[store.activeGroupId].activePath;
        if (path) closeTab(path, store.activeGroupId);
      },
    },
    {
      id: 'editor.closeAll',
      title: 'Close All Editors',
      category: 'Editor',
      scope: 'global',
      enablement: () => ws().openOrder.length > 0,
      handler: () => {
        for (const path of [...ws().openOrder]) closeTab(path);
      },
    },
    {
      id: 'editor.split',
      title: 'Split Editor',
      category: 'Editor',
      keybinding: 'Mod+\\',
      scope: 'global',
      enablement: () => activePath() !== null,
      handler: () => ws().splitEditor(),
    },

    // ── view ──
    {
      id: 'view.toggleSideBar',
      title: 'Toggle Side Bar',
      category: 'View',
      keybinding: 'Mod+B',
      scope: 'global',
      handler: () => ui().toggleSideBar(),
    },
    {
      id: 'view.togglePanel',
      title: 'Toggle Panel',
      category: 'View',
      keybinding: 'Mod+J',
      scope: 'global',
      handler: () => ui().togglePanel(),
    },
    {
      id: 'view.togglePreview',
      title: 'Toggle Preview',
      category: 'View',
      scope: 'global',
      handler: () => ui().togglePreview(),
    },
    {
      id: 'view.showExplorer',
      title: 'Show Explorer',
      category: 'View',
      scope: 'global',
      handler: () => {
        ui().selectView('explorer');
        if (ui().sideBarCollapsed) ui().toggleSideBar();
      },
    },
    {
      id: 'view.showTerminal',
      title: 'Show Terminal',
      category: 'View',
      scope: 'global',
      handler: () => ui().revealPanelTab('terminal'),
    },
    {
      id: 'view.showOutput',
      title: 'Show Output',
      category: 'View',
      scope: 'global',
      handler: () => ui().revealPanelTab('output'),
    },
    {
      id: 'view.showProblems',
      title: 'Show Problems',
      category: 'View',
      scope: 'global',
      handler: () => ui().revealPanelTab('problems'),
    },

    // ── terminal ──
    {
      id: 'terminal.new',
      title: 'Create New Terminal',
      category: 'Terminal',
      keybinding: 'Mod+Shift+`',
      scope: 'global',
      handler: () => {
        const store = ws();
        const id = newTerminalId();
        createTerminal(id, 80, 24, `Terminal ${store.terminalOrder.length + 1}`);
        store.setActiveTerminal(id);
        ui().revealPanelTab('terminal');
      },
    },

    // ── the agent ──
    //
    // All three REVEAL the view before acting. A command that starts a turn in
    // a panel the user cannot see is a command whose effect is invisible, and
    // `revealView` is the action that opens the side bar as well as selecting
    // the view — which `selectView` deliberately does not, because it is a
    // toggle.
    {
      id: 'agent.newThread',
      title: 'New Agent Thread',
      category: 'Agent',
      scope: 'global',
      // The workspace id arrives when the Agent view first mounts. Before that
      // there is nothing to create a thread ON, and a command that answers a
      // click with a 404 is worse than one that is not offered.
      enablement: () => agent().workspaceId !== null,
      handler: () => {
        ui().revealView('agent');
        void agent().newThread();
      },
    },
    {
      id: 'agent.stopRun',
      title: 'Stop Agent Run',
      category: 'Agent',
      scope: 'global',
      enablement: () => selectRunning(useAgentStore.getState()),
      handler: () => {
        ui().revealView('agent');
        void agent().stop();
      },
    },
    // ── the agent's diff review ──
    //
    // All three act on the ACTIVE RUN, read at call time. A command registered
    // once at mount cannot close over a run that did not exist yet, and the run
    // these apply to is whichever one the panel is showing.
    {
      id: 'agent.acceptAllChanges',
      title: 'Accept All Agent Changes',
      category: 'Agent',
      scope: 'global',
      enablement: () => {
        const run = selectActiveRun(useAgentStore.getState());
        return run !== null && run.changes.some((change) => change.review === 'pending');
      },
      handler: () => {
        ui().revealView('agent');
        const run = selectActiveRun(useAgentStore.getState());
        if (!run) return;
        const kept = acceptAllFileChanges(run.runId);
        toast.success(`Kept ${kept} file${kept === 1 ? '' : 's'}`);
      },
    },
    {
      id: 'agent.rejectFile',
      title: 'Reject Agent Change in This File',
      category: 'Agent',
      scope: 'global',
      // THE FILE IS THE ACTIVE TAB, which is the only thing "this file" can
      // mean from a palette. Absent from the list unless that exact path has a
      // change waiting, because a command that reports "nothing to reject" is a
      // command that should not have been offered.
      enablement: () => {
        const path = activePath();
        return path !== null && selectPendingChange(useAgentStore.getState(), path) !== null;
      },
      handler: () => {
        const path = activePath();
        const runId = useAgentStore.getState().activeRunId;
        if (!path || !runId) return;
        ui().revealView('agent');
        rejectFileChange(runId, path);
      },
    },
    {
      id: 'agent.undoRun',
      title: 'Undo Last Agent Run',
      category: 'Agent',
      scope: 'global',
      // Only once the turn is over: opencode refuses to revert a busy session
      // and is right to — rewriting files underneath a running turn races its
      // own writes (§ 6.7).
      enablement: () => {
        const run = selectActiveRun(useAgentStore.getState());
        return (
          run !== null &&
          run.terminal &&
          run.changes.length > 0 &&
          run.revertState !== 'undone' &&
          run.revertState !== 'undoing'
        );
      },
      handler: () => {
        ui().revealView('agent');
        const run = selectActiveRun(useAgentStore.getState());
        if (run) void agent().undoRun(run.runId);
      },
    },
    {
      id: 'agent.focusComposer',
      title: 'Focus Agent Composer',
      category: 'Agent',
      // Mod+Alt+I, because Mod+Shift+I is the browser's developer tools and a
      // chord an IDE cannot actually receive is not a chord.
      keybinding: 'Mod+Alt+I',
      scope: 'global',
      handler: () => {
        ui().revealView('agent');
        agent().focusComposer();
      },
    },

    // ── workspace ──
    {
      id: 'workspace.refreshExplorer',
      title: 'Refresh Explorer',
      category: 'Workspace',
      scope: 'global',
      handler: () => ws().socket?.emit(ClientEvents.FileTree, {}),
    },
  ];
}

/**
 * Register the table for the life of the workbench.
 *
 * One effect, empty deps: `openPalette` is held in a ref by the caller, so a
 * re-render does not churn the registry.
 */
export function useDefaultCommands(openPalette: () => void): void {
  useEffect(() => registerCommands(buildDefaultCommands(openPalette)), [openPalette]);
}
