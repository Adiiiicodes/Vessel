/**
 * The tab bar.
 *
 * There was no such thing before: the workspace could hold exactly one file
 * open, because there was exactly one Monaco model and opening a file called
 * `setValue` on it. `openOrder` in the store is the tab order and every tab has
 * its own model (`code-editor/model-registry`), so switching tabs is an
 * `editor.setModel` and the file you left keeps its text, its undo stack and —
 * through the saved view state — its cursor and scroll position.
 *
 * A DIRTY TAB CANNOT BE CLOSED BY ACCIDENT is deliberately NOT implemented here.
 * There is no "you have unsaved changes" dialog because there is nowhere for
 * unsaved changes to go: the model is disposed with the tab. That is a real gap
 * and it is written down in the log rather than papered over with a confirm().
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { X } from 'lucide-react';

import { basename } from '@/lib/language';
import { cn } from '@/lib/utils';
import { useFileLocks } from '@/hooks/use-file-locks';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  selectActivePath,
  selectOpenFiles,
  selectOpenOrder,
  useWorkspaceStore,
} from '@/stores/workspace';

interface ContextMenuState {
  path: string;
  x: number;
  y: number;
}

export function EditorTabs() {
  useRenderCount('editor-tabs');

  const openOrder = useWorkspaceStore(selectOpenOrder);
  const openFiles = useWorkspaceStore(selectOpenFiles);
  const activePath = useWorkspaceStore(selectActivePath);
  const { closeFile } = useFileLocks();

  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const activate = useCallback((path: string) => {
    useWorkspaceStore.getState().setActivePath(path);
  }, []);

  const closeOthers = useCallback(
    (keep: string) => {
      for (const path of useWorkspaceStore.getState().openOrder) {
        if (path !== keep) closeFile(path);
      }
      useWorkspaceStore.getState().setActivePath(keep);
    },
    [closeFile],
  );

  const closeAll = useCallback(() => {
    for (const path of useWorkspaceStore.getState().openOrder) closeFile(path);
  }, [closeFile]);

  /**
   * Ctrl/Cmd+W closes the active tab.
   *
   * In a normal browser tab this chord is RESERVED — Chrome and Firefox close
   * the window before the page is consulted, and `preventDefault()` on it is
   * ignored. It is bound anyway because it costs nothing and it is the correct
   * chord wherever the app is not a browser tab (an installed PWA, a desktop
   * shell) and for synthetic input; what it must not do is claim to work.
   * `Alt+W` is bound beside it as the one that always reaches us.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if (key !== 'w') return;
      const chord = (event.ctrlKey || event.metaKey) && !event.shiftKey;
      const altChord = event.altKey && !event.ctrlKey && !event.metaKey;
      if (!chord && !altChord) return;

      const path = useWorkspaceStore.getState().activePath;
      if (!path) return;
      event.preventDefault();
      event.stopPropagation();
      closeFile(path);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [closeFile]);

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

  if (openOrder.length === 0) {
    return (
      <div
        data-testid="editor-tabs"
        className="flex h-9 shrink-0 items-center border-b border-white/[0.06] bg-[#0a0d12] px-3 text-[11px] text-[#7d8590]"
      >
        No file open — pick one from the Explorer.
      </div>
    );
  }

  return (
    <div
      data-testid="editor-tabs"
      role="tablist"
      aria-label="Open editors"
      className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-white/[0.06] bg-[#0a0d12]"
    >
      {openOrder.map((path) => {
        const file = openFiles[path];
        if (!file) return null;
        const active = path === activePath;

        return (
          <div
            key={path}
            role="tab"
            aria-selected={active}
            data-testid={`tab-${path}`}
            data-dirty={file.dirty ? 'true' : 'false'}
            title={path}
            tabIndex={active ? 0 : -1}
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
              closeFile(path);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              setMenu({ path, x: event.clientX, y: event.clientY });
            }}
            className={cn(
              `group flex min-w-[120px] max-w-[220px] shrink-0 cursor-pointer items-center gap-x-2
               border-r border-t-2 border-r-white/[0.06] px-3 text-[12px] transition-colors`,
              active
                ? 'border-t-[#00e5ff] bg-[#0d1117] text-[#e6edf3]'
                : 'border-t-transparent text-[#7d8590] hover:bg-[#0d1117]/60 hover:text-[#e6edf3]',
            )}
          >
            {file.lockedBy && (
              <span className="sr-only">locked by {file.lockedBy.username}, read only</span>
            )}
            <span className="truncate">{basename(path)}</span>

            {/* The dirty dot and the close button share a slot: the dot is what
                you see until you reach for the ×, which is how every editor
                does it and why closing a modified tab needs a deliberate hover. */}
            <span className="ml-auto flex size-4 shrink-0 items-center justify-center">
              {file.dirty && (
                <span
                  data-testid={`tab-dirty-${path}`}
                  aria-label="Unsaved changes"
                  className="size-2 rounded-full bg-[#00e5ff] group-hover:hidden"
                />
              )}
              <button
                type="button"
                aria-label={`Close ${basename(path)}`}
                data-testid={`tab-close-${path}`}
                onClick={(event) => {
                  event.stopPropagation();
                  closeFile(path);
                }}
                className={cn(
                  'rounded p-0.5 text-[#7d8590] hover:bg-white/[0.08] hover:text-[#e6edf3]',
                  file.dirty ? 'hidden group-hover:block' : 'opacity-0 group-hover:opacity-100',
                )}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </span>
          </div>
        );
      })}

      {menu && (
        <div
          ref={menuRef}
          role="menu"
          data-testid="tab-context-menu"
          style={{ left: menu.x, top: menu.y }}
          className="fixed z-50 min-w-[160px] rounded-md border border-white/[0.08] bg-[#161b22] py-1 text-[12px] shadow-xl"
        >
          {[
            { label: 'Close', testid: 'tab-menu-close', run: () => closeFile(menu.path) },
            {
              label: 'Close Others',
              testid: 'tab-menu-close-others',
              run: () => closeOthers(menu.path),
            },
            { label: 'Close All', testid: 'tab-menu-close-all', run: closeAll },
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
              className="block w-full px-3 py-1.5 text-left text-[#e6edf3] hover:bg-white/[0.06]"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
