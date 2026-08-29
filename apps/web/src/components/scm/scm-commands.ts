/**
 * Source control in the command palette.
 *
 * TWO LIFETIMES, AND THAT IS THE WHOLE DESIGN OF THIS FILE.
 *
 * NAVIGATION has no state. "Show Source Control" selects a view and opens the
 * side bar, and it has to be reachable when the panel is CLOSED — which is
 * precisely when the panel is not mounted to register it. So it is registered at
 * MODULE SCOPE, once, when this module is first evaluated (side-bar.tsx imports
 * the view statically, so that is at bundle evaluation). This deviates from
 * `registry.ts`'s "commands are registered by components as they mount", and the
 * deviation is safe for the reason that file already documents: re-registering
 * an id REPLACES it rather than throwing, so a double evaluation under HMR is a
 * no-op rather than a crash. It is never disposed because it is never stale —
 * `ui()` is read at call time, exactly as every command in `defaults.ts` does.
 *
 * ACTIONS close over the panel's live socket API. Staging, committing and
 * pushing are meaningless without the working tree the panel is holding, so they
 * are registered on mount and disposed on unmount by the effect's own cleanup —
 * the shape `registerCommands` returns a disposer for.
 *
 * NOTHING IS BOUND TO A CHORD. Every one of these is a palette entry and nothing
 * else, which `registry.ts` says is "the right answer for most of them": the
 * obvious chords here (Mod+Enter to commit) belong to the message box when it
 * has focus, not to the window, and a global one would fire while somebody is
 * typing in the editor.
 */

'use client';

import { useEffect } from 'react';

import { registerCommands, type Command } from '@/commands/registry';
import { useWorkbenchUi } from '@/stores/workbench-ui';

import type { ScmApi } from './use-scm';

const ui = (): ReturnType<typeof useWorkbenchUi.getState> => useWorkbenchUi.getState();

// ── Navigation, registered once ──────────────────────────────────────────────
registerCommands([
  {
    id: 'view.showSourceControl',
    title: 'Show Source Control',
    category: 'View',
    scope: 'global',
    handler: () => {
      ui().selectView('scm');
      // `selectView` TOGGLES when the view is already the active one, so a
      // palette entry that only called it would CLOSE the panel for somebody
      // who was already looking at it. The explorer's own command has the same
      // two lines for the same reason.
      if (ui().sideBarCollapsed) ui().toggleSideBar();
    },
  },
]);

/** What the panel hands its commands. A subset of `ScmApi` plus the one action
 *  the panel owns rather than the socket hook — the push, which is HTTP. */
export interface ScmCommandTarget {
  api: ScmApi;
  push(): void;
  focusMessage(): void;
}

/**
 * Register the acting commands for as long as the panel is mounted.
 *
 * THE HANDLERS READ `target` THROUGH A REF-LIKE CLOSURE — they are re-registered
 * whenever `target` changes, which is what keeps them from acting on a working
 * tree three renders old. `registerCommand` replacing by id makes that free: the
 * new registration overwrites the old one before the old one's cleanup runs, and
 * the cleanup deletes only if the entry is still its own.
 */
export function useScmCommands(target: ScmCommandTarget): void {
  useEffect(() => {
    const { api } = target;
    const commands: Command[] = [
      {
        id: 'scm.refresh',
        title: 'Refresh Source Control',
        category: 'Source Control',
        scope: 'global',
        handler: () => api.refresh(),
      },
      {
        id: 'scm.stageAll',
        title: 'Stage All Changes',
        category: 'Source Control',
        scope: 'global',
        // The paths the panel is SHOWING, never `git add -A`: a bulk action
        // whose scope is "whatever is on disk" can stage a file the user cannot
        // see, and the panel's own list is the only thing they consented to.
        handler: () =>
          api.stage([
            ...(api.status?.unstaged ?? []),
            ...(api.status?.untracked ?? []),
          ]
            .filter((c) => c.state !== 'conflicted')
            .map((c) => c.path)),
        enablement: () =>
          (api.status?.unstaged.length ?? 0) + (api.status?.untracked.length ?? 0) > 0,
      },
      {
        id: 'scm.unstageAll',
        title: 'Unstage All Changes',
        category: 'Source Control',
        scope: 'global',
        handler: () => api.unstage((api.status?.staged ?? []).map((c) => c.path)),
        enablement: () => (api.status?.staged.length ?? 0) > 0,
      },
      {
        id: 'scm.commit',
        title: 'Commit Staged Changes',
        category: 'Source Control',
        scope: 'global',
        // NO MESSAGE ARGUMENT, so this cannot commit with an empty one: it
        // focuses the box, and the box's own button does the commit. A palette
        // entry that committed silently would be a permanent record made by a
        // keystroke somebody was not looking at.
        handler: () => {
          ui().selectView('scm');
          if (ui().sideBarCollapsed) ui().toggleSideBar();
          target.focusMessage();
        },
        enablement: () => (api.status?.staged.length ?? 0) > 0,
      },
      {
        id: 'scm.push',
        title: 'Push',
        category: 'Source Control',
        scope: 'global',
        handler: () => target.push(),
      },
    ];
    return registerCommands(commands);
  }, [target]);
}
