/**
 * One group's tab bar.
 *
 * There was no such thing before T085: the workspace could hold exactly one file
 * open, because there was exactly one Monaco model and opening a file called
 * `setValue` on it. Each group's `openOrder` is its tab order and every open
 * file has its own model (`code-editor/model-registry`), so switching tabs is an
 * `editor.setModel` and the file you left keeps its text, its undo stack and —
 * through the saved view state — its cursor and scroll position.
 *
 * T086 made this component take a `groupId`. Everything it does is scoped to
 * that group: its tabs, its active tab, its close buttons. The two things that
 * are NOT scoped are the keyboard chords, which belong to whichever group has
 * focus — they check `activeGroupId` inside the handler rather than being
 * registered by only one instance, because "which group is active" changes and
 * a listener registered under the old answer would go on answering it.
 *
 * A DIRTY TAB CANNOT BE CLOSED BY ACCIDENT is deliberately NOT implemented here.
 * There is no "you have unsaved changes" dialog because there is nowhere for
 * unsaved changes to go: the model is disposed with the last tab showing it.
 * That is a real gap and it is written down in the log rather than papered over
 * with a confirm().
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { Columns2, X } from 'lucide-react';

import { basename } from '@/lib/language';
import { cn } from '@/lib/utils';
import { useFileLocks } from '@/hooks/use-file-locks';
import { useRenderCount } from '@/hooks/use-render-count';
import { selectPulses, useAgentStore } from '@/stores/agent';
import {
  selectActiveGroupId,
  selectOpenFiles,
  useWorkspaceStore,
  type GroupId,
} from '@/stores/workspace';

interface ContextMenuState {
  path: string;
  x: number;
  y: number;
}

/**
 * The tab being dragged, held in a module variable rather than only in the
 * drag event's `dataTransfer`.
 *
 * `dataTransfer.getData()` is deliberately empty during `dragover` in every
 * browser — the drag data is protected until the drop — so a drop target that
 * wants to know WHICH tab is coming (to draw an insertion line, or to refuse a
 * drop) cannot read it. One module variable answers that, and the dataTransfer
 * is still set so a drag out of the window degrades to plain text rather than
 * to nothing.
 */
let dragged: { path: string; from: GroupId } | null = null;

const DRAG_MIME = 'application/vessel-editor-tab';

export function EditorTabs({ groupId = 'left' }: { groupId?: GroupId }) {
  useRenderCount(`editor-tabs-${groupId}`);

  const openOrder = useWorkspaceStore((s) => s.groups[groupId].openOrder);
  const groupActivePath = useWorkspaceStore((s) => s.groups[groupId].activePath);
  const openFiles = useWorkspaceStore(selectOpenFiles);
  const activeGroupId = useWorkspaceStore(selectActiveGroupId);
  const splitAvailable = useWorkspaceStore((s) => s.groupOrder.length === 1);
  // ONE SUBSCRIPTION FOR THE WHOLE BAR, not one per tab: a hook cannot be
  // called inside the map, and the record is reference-stable between writes so
  // a tab bar in a workspace with no agent activity never re-renders for this.
  const pulses = useAgentStore(selectPulses);
  const { closeFile } = useFileLocks();

  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const activate = useCallback(
    (path: string) => {
      useWorkspaceStore.getState().setGroupActivePath(groupId, path);
    },
    [groupId],
  );

  const closeOthers = useCallback(
    (keep: string) => {
      for (const path of useWorkspaceStore.getState().groups[groupId].openOrder) {
        if (path !== keep) closeFile(path, groupId);
      }
      useWorkspaceStore.getState().setGroupActivePath(groupId, keep);
    },
    [closeFile, groupId],
  );

  const closeAll = useCallback(() => {
    for (const path of useWorkspaceStore.getState().groups[groupId].openOrder) {
      closeFile(path, groupId);
    }
  }, [closeFile, groupId]);

  const split = useCallback((path?: string) => {
    useWorkspaceStore.getState().splitEditor(path);
  }, []);

  /**
   * Ctrl/Cmd+W closes the active tab; Ctrl/Cmd+\ splits it into the other group.
   *
   * In a normal browser tab Ctrl+W is RESERVED — Chrome and Firefox close the
   * window before the page is consulted, and `preventDefault()` on it is
   * ignored. It is bound anyway because it costs nothing and it is the correct
   * chord wherever the app is not a browser tab (an installed PWA, a desktop
   * shell) and for synthetic input; what it must not do is claim to work.
   * `Alt+W` is bound beside it as the one that always reaches us.
   *
   * Both instances of this component register the listener and both check
   * `activeGroupId` when the key arrives. Registering it from only the active
   * group would mean re-registering on every focus change, and a chord that is
   * briefly bound to nothing is worse than one that is bound twice and agrees
   * with itself.
   */
  // Mod+W, Alt+W and Mod+\ used to be a `keydown` listener here, and the
  // `stopImmediatePropagation` in it was the tell: this component is mounted
  // ONCE PER EDITOR GROUP, so both copies listened on `window`, and the second
  // one saw the first one's effect on `activeGroupId` and closed a second tab.
  // A component defending itself against a copy of itself is what a missing
  // dispatcher looks like. They are `editor.close` and `editor.split` in
  // `commands/defaults.ts` now — registered once, not once per group, and both
  // read the active group at dispatch time.

  // Dismiss the context menu on anything that is not the menu.
  useEffect(() => {
    if (!menu) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      setMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const drop = useCallback(
    (event: React.DragEvent, index?: number) => {
      event.preventDefault();
      event.stopPropagation();
      setDropIndex(null);
      let payload = dragged;
      if (!payload) {
        try {
          payload = JSON.parse(event.dataTransfer.getData(DRAG_MIME)) as typeof dragged;
        } catch {
          payload = null;
        }
      }
      dragged = null;
      if (!payload) return;
      useWorkspaceStore.getState().moveTab(payload.path, payload.from, groupId, index);
    },
    [groupId],
  );

  if (openOrder.length === 0) {
    return (
      <div
        data-testid="editor-tabs"
        data-group={groupId}
        className="flex h-9 shrink-0 items-center border-b border-white/[0.06] bg-vessel-bg-deep px-3 text-[11px] text-vessel-muted"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => drop(event)}
      >
        No file open — pick one from the Explorer.
      </div>
    );
  }

  return (
    <div
      data-testid="editor-tabs"
      data-group={groupId}
      data-group-active={activeGroupId === groupId ? 'true' : 'false'}
      role="tablist"
      aria-label={`Open editors (${groupId} group)`}
      className="flex h-9 shrink-0 items-stretch border-b border-white/[0.06] bg-vessel-bg-deep"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => drop(event)}
    >
      <div className="flex min-w-0 flex-1 items-stretch overflow-x-auto">
        {openOrder.map((path, index) => {
          const file = openFiles[path];
          if (!file) return null;
          const active = path === groupActivePath;

          return (
            <div
              key={path}
              role="tab"
              aria-selected={active}
              data-testid={`tab-${path}`}
              data-group={groupId}
              data-dirty={file.dirty ? 'true' : 'false'}
              data-agent-pulse={pulses[path] === undefined ? undefined : 'true'}
              title={path}
              tabIndex={active ? 0 : -1}
              draggable
              onDragStart={(event) => {
                dragged = { path, from: groupId };
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData(DRAG_MIME, JSON.stringify(dragged));
                event.dataTransfer.setData('text/plain', path);
              }}
              onDragEnd={() => {
                dragged = null;
                setDropIndex(null);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setDropIndex(index);
              }}
              onDrop={(event) => drop(event, index)}
              onClick={() => activate(path)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  activate(path);
                }
              }}
              // Middle-click closes, the way it does in every browser and editor.
              // `onAuxClick` rather than `onMouseDown`: the button is only known
              // to have been the middle one once it is released.
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                closeFile(path, groupId);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({ path, x: event.clientX, y: event.clientY });
              }}
              className={cn(
                `group relative flex min-w-[120px] max-w-[220px] shrink-0 cursor-pointer items-center gap-x-2
                 border-r border-t-2 border-r-white/[0.06] px-3 text-[12px] transition-colors`,
                active
                  ? 'border-t-vessel-accent bg-vessel-surface text-vessel-text'
                  : 'border-t-transparent text-vessel-muted hover:bg-vessel-surface/60 hover:text-vessel-text',
              )}
            >
              {dropIndex === index && (
                <span
                  aria-hidden="true"
                  data-testid={`tab-drop-marker-${groupId}`}
                  className="absolute inset-y-0 left-0 w-0.5 bg-vessel-accent"
                />
              )}
              {file.lockedBy && (
                <span className="sr-only">locked by {file.lockedBy.username}, read only</span>
              )}
              {/* The agent just wrote this file. Two seconds, in the corner —
                  a file that changed under a tab you are not looking at is
                  still a thing that happened to your workspace. */}
              {pulses[path] !== undefined && (
                <span
                  data-testid={`tab-agent-pulse-${path}`}
                  data-group={groupId}
                  aria-label="Changed by the agent"
                  className="size-1.5 shrink-0 animate-ping rounded-full bg-vessel-accent"
                />
              )}
              <span className="truncate">{basename(path)}</span>

              {/* The dirty dot and the close button share a slot: the dot is what
                  you see until you reach for the ×, which is how every editor
                  does it and why closing a modified tab needs a deliberate hover. */}
              <span className="ml-auto flex size-4 shrink-0 items-center justify-center">
                {file.dirty && (
                  <span
                    data-testid={`tab-dirty-${path}`}
                    data-group={groupId}
                    aria-label="Unsaved changes"
                    className="size-2 rounded-full bg-vessel-accent group-hover:hidden"
                  />
                )}
                <button
                  type="button"
                  aria-label={`Close ${basename(path)}`}
                  data-testid={`tab-close-${path}`}
                  data-group={groupId}
                  onClick={(event) => {
                    event.stopPropagation();
                    closeFile(path, groupId);
                  }}
                  className={cn(
                    'rounded p-0.5 text-vessel-muted hover:bg-white/[0.08] hover:text-vessel-text',
                    file.dirty ? 'hidden group-hover:block' : 'opacity-0 group-hover:opacity-100',
                  )}
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            </div>
          );
        })}
      </div>

      {splitAvailable && (
        <button
          type="button"
          data-testid={`editor-split-${groupId}`}
          aria-label="Split editor right"
          title="Split editor right (Ctrl+\)"
          onClick={() => {
            useWorkspaceStore.getState().setActiveGroup(groupId);
            split(groupActivePath ?? undefined);
          }}
          className="shrink-0 px-2 text-vessel-muted transition-colors hover:bg-white/[0.06] hover:text-vessel-text"
        >
          <Columns2 className="size-4" aria-hidden="true" />
        </button>
      )}

      {menu && (
        <div
          ref={menuRef}
          role="menu"
          data-testid="tab-context-menu"
          style={{ left: menu.x, top: menu.y }}
          className="fixed z-50 min-w-[180px] rounded-md border border-white/[0.08] bg-vessel-elevated py-1 text-[12px] shadow-xl"
        >
          {[
            { label: 'Close', testid: 'tab-menu-close', run: () => closeFile(menu.path, groupId) },
            {
              label: 'Close Others',
              testid: 'tab-menu-close-others',
              run: () => closeOthers(menu.path),
            },
            { label: 'Close All', testid: 'tab-menu-close-all', run: closeAll },
            {
              label: 'Split Right',
              testid: 'tab-menu-split',
              run: () => {
                useWorkspaceStore.getState().setActiveGroup(groupId);
                split(menu.path);
              },
            },
          ].map((item) => (
            <button
              key={item.testid}
              type="button"
              role="menuitem"
              data-testid={item.testid}
              onClick={() => {
                item.run();
                setMenu(null);
              }}
              className="block w-full px-3 py-1.5 text-left text-vessel-text hover:bg-white/[0.06]"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
