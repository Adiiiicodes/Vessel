/**
 * The file explorer.
 *
 * TWO THINGS CHANGED IN T089, and the first one is not visible.
 *
 * 1. THE TREE IS IN THE STORE, AND BROADCASTS PATCH IT. This component used to
 *    answer `file:created`, `file:deleted` and `file:renamed` with
 *    `socket.emit('file:tree', {})` — a full re-listing of the container's
 *    filesystem, per event, for every connected client. A generation writing
 *    forty files asked forty complete tree walks of every open browser, the
 *    hub's own listing is capped at 5000 entries and does a `docker exec` scan
 *    behind that, and the tree lost every expanded folder on each round trip
 *    because it was replaced wholesale. `useWorkspaceSocket` now applies the
 *    broadcast to `fileTree` in the store — insert, remove, rebase — and asks
 *    for the whole tree exactly once, on join. The browser check counts
 *    `file:tree` frames during ten synthetic file events: zero.
 *
 * 2. IT CAN BE DRIVEN FROM THE KEYBOARD. Arrow keys over the VISIBLE rows,
 *    left/right for the tree's shape, type-ahead, F2 to rename in place, shift
 *    and ctrl to select more than one thing, Delete for the selection. The
 *    model behind that is `./rows.ts` — pure functions over the row list — so
 *    the rule "ArrowLeft on a collapsed folder goes to its parent" is a table
 *    test rather than a mounted component.
 *
 * FOCUS LIVES ON THE CONTAINER, not on the rows. A tree is ONE tab stop with an
 * `aria-activedescendant`, per the ARIA pattern: making every row focusable puts
 * a thousand-file workspace between the explorer and the editor for anyone
 * tabbing through the page.
 */

'use client';

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { FilePlus, FolderPlus, RefreshCw } from 'lucide-react';

import { ClientEvents } from '@vessel/contract';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import {
  parentPath,
  selectFileTree,
  selectTreeLoaded,
  useWorkspaceStore,
} from '@/stores/workspace';

import { FileTreeItem, InlineEditor } from './file-tree-item';
import {
  keyAction,
  rangeBetween,
  typeAheadTarget,
  visibleRows,
  TYPE_AHEAD_TIMEOUT_MS,
  type TreeRow,
} from './rows';
import type { ContextMenuState, EditorState, FileTreeProps } from './types';

const FileTree = memo(function FileTree({
  socket,
  onFileSelect,
  activeLocks,
  currentUserId,
  selectedFile,
}: FileTreeProps) {
  const nodes = useWorkspaceStore(selectFileTree);
  const loaded = useWorkspaceStore(selectTreeLoaded);
  const truncated = useWorkspaceStore((s) => s.treeTruncated);

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [focused, setFocused] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const typeAhead = useRef({ buffer: '', at: 0 });

  const rows = useMemo(() => visibleRows(nodes, expanded), [nodes, expanded]);

  /**
   * The tree is asked for ONCE.
   *
   * Every later change arrives as `file:created` / `file:deleted` /
   * `file:renamed` and is applied to the store by `useWorkspaceSocket`. The
   * refresh button below is the only other caller, and it is there for the case
   * this design cannot cover: a change made inside the container by something
   * that does not broadcast — a build script, a `git checkout` in the terminal.
   */
  const requestedFor = useRef<FileTreeProps['socket'] | null>(null);
  useEffect(() => {
    if (!socket || loaded || requestedFor.current === socket) return;
    // The `loaded` flag is the real guard and it is correct in production. The
    // ref is for StrictMode: development double-invokes the effect before the
    // reply can arrive, so the guard has not flipped yet and the tree would be
    // asked for twice on every mount. Keyed on the SOCKET, so a reconnect asks
    // again — the new connection has told this client nothing.
    requestedFor.current = socket;
    socket.emit(ClientEvents.FileTree, {});
  }, [socket, loaded]);

  // Keep the focus ring on something that still exists after a delete.
  useEffect(() => {
    if (focused && !rows.some((r) => r.node.path === focused)) setFocused(null);
  }, [rows, focused]);

  const focusRow = useCallback((path: string) => {
    setFocused(path);
    // `block: 'nearest'` scrolls only when the row is off screen, so holding
    // ArrowDown does not jerk the list to the middle on every step.
    document.getElementById(`tree-row-${path}`)?.scrollIntoView({ block: 'nearest' });
  }, []);

  const toggle = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const open = useCallback(
    (row: TreeRow) => {
      if (row.node.type === 'directory') toggle(row.node.path);
      else onFileSelect(row.node.path);
    },
    [onFileSelect, toggle],
  );

  // ── selection ──────────────────────────────────────────────────────────────

  const selectOnly = useCallback((path: string) => {
    setSelected(new Set([path]));
    setAnchor(path);
  }, []);

  const click = useCallback(
    (row: TreeRow, event: React.MouseEvent) => {
      containerRef.current?.focus();
      focusRow(row.node.path);

      if (event.shiftKey && anchor) {
        setSelected(new Set(rangeBetween(rows, anchor, row.node.path)));
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        setSelected((prev) => {
          const next = new Set(prev);
          if (next.has(row.node.path)) next.delete(row.node.path);
          else next.add(row.node.path);
          return next;
        });
        setAnchor(row.node.path);
        return;
      }
      selectOnly(row.node.path);
      open(row);
    },
    [anchor, rows, focusRow, open, selectOnly],
  );

  // ── the wire ───────────────────────────────────────────────────────────────

  const commitRename = useCallback(
    (from: string, name: string) => {
      const trimmed = name.trim();
      setEditor(null);
      if (!socket || !trimmed) return;
      const parent = parentPath(from);
      const to = parent ? `${parent}/${trimmed}` : trimmed;
      if (to === from) return;
      socket.emit(ClientEvents.FileRename, { from, to });
    },
    [socket],
  );

  const commitCreate = useCallback(
    (parent: string, name: string, type: 'file' | 'directory') => {
      const trimmed = name.trim();
      setEditor(null);
      if (!socket || !trimmed) return;
      const path = parent ? `${parent}/${trimmed}` : trimmed;
      socket.emit(ClientEvents.FileCreate, { path, type });
      // The new file appears when `file:created` arrives; expanding its parent
      // now means it is visible the moment it does.
      if (parent) setExpanded((prev) => new Set(prev).add(parent));
    },
    [socket],
  );

  const confirmDelete = useCallback(() => {
    if (!pendingDelete || !socket) return;
    for (const path of pendingDelete) {
      const row = rows.find((r) => r.node.path === path);
      socket.emit(ClientEvents.FileDelete, {
        path,
        // Required for a non-empty directory; harmless on a file.
        recursive: row?.node.type === 'directory',
      });
    }
    setPendingDelete(null);
    setSelected(new Set());
  }, [pendingDelete, socket, rows]);

  /** The directory a "new file" belongs in: the folder itself, or its parent. */
  const creationParent = useCallback(
    (path: string | null): string => {
      if (!path) return '';
      const row = rows.find((r) => r.node.path === path);
      if (!row) return '';
      return row.node.type === 'directory' ? row.node.path : parentPath(row.node.path);
    },
    [rows],
  );

  const startCreate = useCallback(
    (type: 'file' | 'directory', at: string | null) => {
      const parent = creationParent(at);
      if (parent) setExpanded((prev) => new Set(prev).add(parent));
      setEditor({ mode: 'create', parent, type, initial: '' });
      setMenu(null);
    },
    [creationParent],
  );

  // ── keyboard ───────────────────────────────────────────────────────────────

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (editor) return; // the inline input owns the keyboard

      // Type-ahead: any bare printable character. Checked BEFORE the action
      // table so a file called `Delete me.txt` is still reachable by typing.
      if (
        event.key.length === 1 &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key !== ' '
      ) {
        event.preventDefault();
        const now = Date.now();
        const buffer =
          now - typeAhead.current.at > TYPE_AHEAD_TIMEOUT_MS
            ? event.key
            : typeAhead.current.buffer + event.key;
        typeAhead.current = { buffer, at: now };
        const target = typeAheadTarget(rows, focused, buffer);
        if (target) {
          focusRow(target);
          selectOnly(target);
        }
        return;
      }

      const action = keyAction(event.key, rows, focused, expanded);
      if (action.kind === 'none') return;
      event.preventDefault();

      switch (action.kind) {
        case 'focus':
          focusRow(action.path);
          if (event.shiftKey && anchor) {
            setSelected(new Set(rangeBetween(rows, anchor, action.path)));
          } else {
            selectOnly(action.path);
          }
          break;
        case 'expand':
          setExpanded((prev) => new Set(prev).add(action.path));
          break;
        case 'collapse':
          setExpanded((prev) => {
            const next = new Set(prev);
            next.delete(action.path);
            return next;
          });
          break;
        case 'open': {
          const row = rows.find((r) => r.node.path === action.path);
          if (row) open(row);
          break;
        }
        case 'rename': {
          const row = rows.find((r) => r.node.path === action.path);
          if (row) setEditor({ mode: 'rename', path: row.node.path, initial: row.node.name });
          break;
        }
        case 'delete': {
          const paths = selected.size > 0 ? [...selected] : focused ? [focused] : [];
          if (paths.length > 0) setPendingDelete(paths);
          break;
        }
      }
    },
    [editor, rows, focused, expanded, anchor, selected, focusRow, selectOnly, open],
  );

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

  const refresh = useCallback(() => {
    socket?.emit(ClientEvents.FileTree, {});
  }, [socket]);

  const menuTarget = menu?.path ?? null;

  return (
    <div className="flex h-full flex-col bg-vessel-surface">
      <div className="ide-panel-header flex items-center justify-between px-3 py-2.5">
        <span className="flex items-center gap-x-1.5 text-[11px] font-semibold uppercase tracking-widest text-vessel-muted">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-vessel-accent/70">
            <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>
          </svg>
          Explorer
        </span>
        <div className="flex items-center gap-0.5">
          <button
            onClick={() => startCreate('file', focused)}
            data-testid="tree-new-file"
            className="rounded-md p-1.5 text-vessel-muted transition-all hover:bg-white/[0.06] hover:text-vessel-text"
            aria-label="New file"
            title="New File"
          >
            <FilePlus className="size-3.5" />
          </button>
          <button
            onClick={() => startCreate('directory', focused)}
            data-testid="tree-new-folder"
            className="rounded-md p-1.5 text-vessel-muted transition-all hover:bg-white/[0.06] hover:text-vessel-text"
            aria-label="New folder"
            title="New Folder"
          >
            <FolderPlus className="size-3.5" />
          </button>
          <button
            onClick={refresh}
            data-testid="tree-refresh"
            className="rounded-md p-1.5 text-vessel-muted transition-all hover:bg-white/[0.06] hover:text-vessel-text"
            aria-label="Refresh file tree"
            title="Re-read the whole tree (for changes made outside the editor)"
          >
            <RefreshCw className={cn('size-3.5', !loaded && 'animate-spin')} />
          </button>
        </div>
      </div>

      {truncated && (
        <p
          data-testid="tree-truncated"
          className="border-b border-amber-500/20 bg-amber-500/[0.06] px-3 py-1.5 text-[11px] text-amber-300/80"
        >
          This listing hit the workspace’s entry cap — some files are not shown.
        </p>
      )}

      <ScrollArea className="flex-1">
        <div
          ref={containerRef}
          role="tree"
          aria-label="File explorer"
          aria-activedescendant={focused ? `tree-row-${focused}` : undefined}
          aria-multiselectable="true"
          tabIndex={0}
          data-testid="file-tree"
          onKeyDown={onKeyDown}
          onContextMenu={(event) => {
            if ((event.target as HTMLElement).closest('[role="treeitem"]')) return;
            event.preventDefault();
            setMenu({ x: event.clientX, y: event.clientY, path: null });
          }}
          className="min-h-[200px] py-1 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-vessel-accent/40"
        >
          {!loaded ? (
            <div className="px-3 py-4 text-xs text-vessel-muted/60">
              <div className="flex items-center gap-2">
                <div className="size-3 animate-spin rounded-full border border-vessel-accent/30 border-t-vessel-accent" />
                Loading files...
              </div>
            </div>
          ) : rows.length === 0 && !editor ? (
            <div className="flex flex-col items-center justify-center px-3 py-8 text-center">
              <div className="mb-3 rounded-xl bg-white/[0.03] p-3">
                <FilePlus className="size-6 text-vessel-muted/40" />
              </div>
              <p className="mb-1 text-xs font-medium text-vessel-muted/80">No files yet</p>
              <p className="mb-4 text-[11px] text-vessel-muted/50">Create a file to get started</p>
              <div className="flex gap-2">
                <button
                  onClick={() => startCreate('file', null)}
                  className="flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-[11px] text-vessel-text transition-all hover:border-vessel-accent/20 hover:bg-vessel-accent/10 hover:text-vessel-accent"
                >
                  <FilePlus className="size-3" />
                  New File
                </button>
                <button
                  onClick={() => startCreate('directory', null)}
                  className="flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-[11px] text-vessel-text transition-all hover:border-vessel-accent/20 hover:bg-vessel-accent/10 hover:text-vessel-accent"
                >
                  <FolderPlus className="size-3" />
                  New Folder
                </button>
              </div>
            </div>
          ) : (
            <>
              {editor?.mode === 'create' && editor.parent === '' && (
                <InlineEditor
                  depth={0}
                  initial=""
                  testid="tree-create-input"
                  onCommit={(name) => commitCreate('', name, editor.type)}
                  onCancel={() => setEditor(null)}
                />
              )}
              {rows.map((row) => {
                const lock = activeLocks[row.node.path];
                const heldByOther =
                  lock !== undefined && lock.lockedBy.userId !== currentUserId;

                return (
                  <div key={row.node.path}>
                    {editor?.mode === 'rename' && editor.path === row.node.path ? (
                      <InlineEditor
                        depth={row.depth}
                        initial={editor.initial}
                        testid={`tree-rename-${row.node.path}`}
                        onCommit={(name) => commitRename(row.node.path, name)}
                        onCancel={() => setEditor(null)}
                      />
                    ) : (
                      <FileTreeItem
                        row={row}
                        expanded={expanded.has(row.node.path)}
                        active={selectedFile === row.node.path}
                        focused={focused === row.node.path}
                        selected={selected.has(row.node.path)}
                        lockedByUsername={heldByOther ? lock.lockedBy.username : null}
                        onClick={click}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          containerRef.current?.focus();
                          focusRow(row.node.path);
                          if (!selected.has(row.node.path)) selectOnly(row.node.path);
                          setMenu({ x: event.clientX, y: event.clientY, path: row.node.path });
                        }}
                      />
                    )}

                    {editor?.mode === 'create' && editor.parent === row.node.path && (
                      <InlineEditor
                        depth={row.depth + 1}
                        initial=""
                        testid="tree-create-input"
                        onCommit={(name) => commitCreate(editor.parent, name, editor.type)}
                        onCancel={() => setEditor(null)}
                      />
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>
      </ScrollArea>

      {menu && (
        <div
          ref={menuRef}
          role="menu"
          data-testid="tree-context-menu"
          style={{ left: menu.x, top: menu.y }}
          className="fixed z-50 min-w-[170px] rounded-md border border-white/[0.08] bg-vessel-elevated py-1 text-[12px] shadow-xl"
        >
          {[
            {
              label: 'New File',
              testid: 'tree-menu-new-file',
              run: () => startCreate('file', menuTarget),
            },
            {
              label: 'New Folder',
              testid: 'tree-menu-new-folder',
              run: () => startCreate('directory', menuTarget),
            },
            ...(menuTarget
              ? [
                  {
                    label: 'Rename',
                    testid: 'tree-menu-rename',
                    run: () => {
                      const row = rows.find((r) => r.node.path === menuTarget);
                      if (row) {
                        setEditor({ mode: 'rename', path: row.node.path, initial: row.node.name });
                      }
                    },
                  },
                  {
                    label:
                      selected.size > 1 ? `Delete ${selected.size} items` : 'Delete',
                    testid: 'tree-menu-delete',
                    run: () =>
                      setPendingDelete(selected.size > 0 ? [...selected] : [menuTarget]),
                  },
                ]
              : []),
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

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(isOpen) => !isOpen && setPendingDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingDelete && pendingDelete.length > 1
                ? `Delete ${pendingDelete.length} items?`
                : `Delete ${pendingDelete?.[0]?.split('/').pop() ?? ''}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              This cannot be undone. Directories are deleted with everything in them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="tree-delete-confirm"
              onClick={confirmDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
});

export { FileTree };
export type { FileTreeProps };
