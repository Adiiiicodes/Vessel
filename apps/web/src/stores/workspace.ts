/**
 * The workspace store.
 *
 * WHY THIS EXISTS. Every piece of live state in the IDE — the roster, the lock
 * table, the open file, the terminal's output, the container's lifecycle state
 * — used to be a `useState` in ONE component: `app/project/[projectId]/page.tsx`,
 * 1,095 lines, twenty-three pieces of state and eight refs shadowing them
 * because the socket handlers were registered once and closed over stale
 * values. Every frame that arrived re-rendered the whole page, and the editor
 * with it: 200 `terminal:output` frames produced 200 editor renders, measured.
 *
 * The refs were the tell. `currentFileRef`, `usersRef`, `teamIdRef`,
 * `isLoadingRef`, `editorRef`, `monacoRef` all existed for the same reason —
 * a handler registered inside a `useEffect` that must not re-register cannot
 * read React state — and each one is a second copy of a value that can drift
 * from the first. A store outside React has no stale-closure problem to solve:
 * a handler calls `useWorkspaceStore.getState()` and gets the truth.
 *
 * THE SHAPE IS CHOSEN FOR RE-RENDER ISOLATION, not for tidiness. Slices are
 * flat and keyed by id (`Record<path, …>`, `Record<terminalId, …>`) so that
 * appending a line to a terminal replaces exactly one object reference and
 * leaves `openFiles`, `locks` and `participants` pointing at the same objects
 * they did before. A panel that selects `openFiles` therefore does not re-render
 * when a terminal streams — which is the property `workspace.render-isolation
 * .test.tsx` asserts with 200 frames and a render counter.
 *
 * The socket is HELD HERE, and that is deliberate: half a dozen components
 * (FileTree, Notepad, VoiceChat, AIDocPanel, AISuggestions) take a `socket`
 * prop, and drilling it through the workbench shell would re-render every one
 * of them whenever the shell re-rendered for any other reason. It is written
 * once per connection, so selecting it is stable.
 *
 * TWO EDITOR GROUPS (T086). `openFiles` is keyed by PATH and holds everything
 * that is true of a file wherever it is shown — its content, its dirty flag,
 * its revision, who holds its lock. The GROUPS hold which tabs are where: an
 * ordered list of paths, one active tab, and one Monaco view state per path.
 * That division is what makes the same file in two groups one model with two
 * cursors: the model is keyed by path (`code-editor/model-registry`), the
 * cursor is keyed by group AND path. `openOrder`, `activePath` and `editor` are
 * DERIVED from the groups on every group mutation — see `withDerived` — so the
 * dozen components written against the single-group store did not have to
 * change, and so `reconcile()` disposes a model only when the LAST group
 * showing it lets go.
 */

import { create } from 'zustand';

import type {
  ActorRef,
  AgentCursorPayload,
  FileLock,
  FileNode,
  Presence,
  Selection,
  TextEdit,
  WorkspaceState,
} from '@vessel/contract';

import type { Monaco } from '@monaco-editor/react';
import type * as monacoNs from 'monaco-editor';

import { detectLanguage } from '@/lib/language';
import type { Socket } from '@/lib/socket';
import { applyTextEdits } from '@/lib/text-edits';

// ─────────────────────────────────────────────────────────────────────────────
// Value types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The connection's own state, which is NOT the workspace's state: a socket can
 * be `connected` while the container behind it is `hibernated`. The page
 * conflated the two into one `isLoading` boolean and a `containerStatus`
 * string, and could not render "reconnecting" at all.
 */
export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

/** One file open in a tab. */
export interface OpenFile {
  path: string;
  /** Monaco language id, derived from the path once and kept. */
  language: string;
  /** The text the SERVER last confirmed — the baseline `dirty` is measured against. */
  content: string;
  /** Set when the local text differs from `content`. Cleared by `file:written`. */
  dirty: boolean;
  /**
   * The revision our next `file:change` claims to be based on. Advanced by
   * `file:content` (the read) and `file:changed` (someone else's edit).
   */
  revision: number;
  /**
   * Who else holds the lock on this path. Non-null ⇒ the editor shows this
   * file READ-ONLY with a banner naming the holder — it does not unmount.
   */
  lockedBy: ActorRef | null;
}

/**
 * An editor group: a column of tabs with its own active tab.
 *
 * There are exactly two ids, and they are `left` and `right` rather than
 * generated, because that is the whole vocabulary the UI has: a split makes the
 * other one, closing its last tab collapses it, and a stable id means a tab
 * dragged across and back lands where it started. A generated id would need a
 * separate ordering list and would make every test say `groups[ids[1]]`.
 *
 * `viewStates` is per GROUP as well as per path, and that is the difference
 * between a split view and two windows onto the same scroll position: the model
 * is shared (one `ITextModel`, keyed by path, so an edit on the left appears on
 * the right) while the cursor, the selection, the scroll offset and the folded
 * regions are not. `unknown` rather than `ICodeEditorViewState` so this module
 * does not drag the whole of monaco-editor into every consumer's type graph;
 * the editor casts it back.
 */
export type GroupId = 'left' | 'right';

export interface EditorGroup {
  id: GroupId;
  /** Tab order, left to right. */
  openOrder: string[];
  /** This group's active tab. Null only while the group is empty. */
  activePath: string | null;
  /** Monaco view state per path, for THIS group's editor. */
  viewStates: Record<string, unknown>;
}

/** The two ids, in the order they are laid out. */
export const GROUP_IDS: readonly GroupId[] = ['left', 'right'];

/** The other one. A split from `left` opens `right` and vice versa. */
export function siblingGroup(id: GroupId): GroupId {
  return id === 'left' ? 'right' : 'left';
}

/**
 * One chunk of terminal output. `seq` is the hub's per-terminal counter so a
 * gap is detectable; `input` and `info` are locally-produced lines (the echoed
 * command, the exit notice) and carry the seq they were appended after.
 */
export interface TerminalLine {
  seq: number;
  stream: 'stdout' | 'stderr' | 'input' | 'info';
  data: string;
  /** When the line was opened. Coalesced chunks keep the first one's stamp. */
  at: number;
}

export interface TerminalSession {
  id: string;
  name: string;
  lines: TerminalLine[];
  /** null until a command has finished. 0 is a real value and is not null. */
  exitCode: number | null;
  cwd: string;
  /** Last size reported to the hub, so a resize that changes nothing is not sent. */
  cols: number;
  rows: number;
}

/** Someone else's caret, keyed by connection — a user with two tabs has two. */
export interface RemoteCursor {
  connectionId: string;
  userId: string;
  username: string;
  path: string;
  line: number;
  column: number;
  selection: Selection | null;
}

/**
 * Where a running agent is working (`agent:cursor`), keyed by run. `line` and
 * `find` are what the tool said; the editor resolves them against the file.
 */
export interface AgentCursor {
  runId: string;
  startedBy: string;
  path: string;
  activity: 'read' | 'edit' | 'write';
  line: number | null;
  find: string | null;
}

/**
 * An agent caret with no news for this long is dropped. The run's end clears it
 * normally; this is for the API process that died before saying so. Long
 * enough for a slow model to think between two tool calls.
 */
export const AGENT_CURSOR_SILENCE_MS = 120_000;
const agentCursorTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Where the local caret is. Fed by Monaco, read by the status bar. */
export interface CursorPosition {
  line: number;
  column: number;
  selected: number;
}

/** The REST project record, fetched before the socket is opened. */
export interface ProjectMeta {
  projectId: string;
  name: string;
  teamId: string;
  type?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Store
// ─────────────────────────────────────────────────────────────────────────────

export interface WorkspaceStore {
  // ── connection ──
  workspaceId: string | null;
  socket: Socket | null;
  connection: ConnectionState;
  connectionError: string | null;
  /** Who we are, per the hub's `workspace:joined`. */
  self: ActorRef | null;
  connectionId: string | null;
  project: ProjectMeta | null;

  // ── collaboration ──
  participants: Presence[];
  locks: Record<string, FileLock>;
  cursors: Record<string, RemoteCursor>;
  agentCursors: Record<string, AgentCursor>;

  // ── files ──
  openFiles: Record<string, OpenFile>;
  /**
   * DERIVED from the groups: every open path, group order then tab order, with
   * duplicates removed. It is what `reconcile()` frees models against, so a file
   * open in BOTH groups appears once and its model survives closing either one.
   */
  openOrder: string[];
  /** DERIVED: the active group's active tab. */
  activePath: string | null;

  groups: Record<GroupId, EditorGroup>;
  /** Which groups exist right now, laid out left to right. */
  groupOrder: GroupId[];
  /** The group a bare `openFile` lands in and Ctrl+S saves from. */
  activeGroupId: GroupId;

  cursorPosition: CursorPosition;

  /**
   * The mounted Monaco namespace and the editor of each group.
   *
   * They live here for the same reason the socket does: the toolbar, the
   * settings sheet and the editor panel all need them, they are assigned
   * exactly once per group (in `onMount`) and never again, and the alternative
   * is the `editor`/`monaco` state-plus-ref pair the page kept in order to hand
   * them back down through four levels of props. `editor` is DERIVED — it is
   * the active group's, which is the one the toolbar's commands should act on.
   */
  monaco: Monaco | null;
  editors: Record<GroupId, monacoNs.editor.IStandaloneCodeEditor | null>;
  editor: monacoNs.editor.IStandaloneCodeEditor | null;

  // ── explorer ──
  /**
   * The file tree, PATCHED IN PLACE by `file:created` / `file:deleted` /
   * `file:renamed` rather than refetched. See `applyFileCreated` below.
   */
  fileTree: FileNode[];
  treeRoot: string;
  treeLoaded: boolean;
  /** The listing hit the hub's entry or depth cap — the tree is incomplete. */
  treeTruncated: boolean;

  // ── terminals ──
  terminals: Record<string, TerminalSession>;
  terminalOrder: string[];
  activeTerminalId: string | null;

  // ── container ──
  containerState: WorkspaceState;
  previewUrl: string | null;

  // ── notepad ──
  notepadContent: string;
  notepadVersion: number;

  // ── actions: connection ──
  setWorkspaceId(id: string): void;
  setSocket(socket: Socket | null): void;
  setConnection(state: ConnectionState, error?: string | null): void;
  setProject(project: ProjectMeta | null): void;
  setIdentity(self: ActorRef, connectionId: string): void;

  // ── actions: presence ──
  setParticipants(presence: Presence[]): void;
  addParticipant(presence: Presence): void;
  removeParticipant(userId: string, connectionId: string): void;

  // ── actions: locks ──
  setLocks(locks: FileLock[]): void;
  upsertLock(lock: FileLock): void;
  releaseLock(path: string): void;
  dropLocksUnder(path: string): void;
  renameLocks(from: string, to: string): void;

  // ── actions: files ──
  /** Open (or focus) `path` in `groupId`, defaulting to the active group. */
  openFile(path: string, init?: Partial<OpenFile>, groupId?: GroupId): void;
  /** Close in ONE group, or — with no group — everywhere the file is open. */
  closeFile(path: string, groupId?: GroupId): void;
  setActivePath(path: string | null): void;
  setGroupActivePath(groupId: GroupId, path: string | null): void;
  setActiveGroup(groupId: GroupId): void;
  /** Show `path` (default: the active tab) in the OTHER group and focus it. */
  splitEditor(path?: string): void;
  /** Move a tab between groups, or reorder it within one. */
  moveTab(path: string, from: GroupId, to: GroupId, index?: number): void;
  setFileContent(path: string, content: string, revision: number): void;
  setBaselineContent(path: string, content: string): void;
  setFileRevision(path: string, revision: number): void;
  /**
   * Somebody else's keystrokes: move `content` AND `revision` in one write.
   *
   * The two must not be separable. See the implementation for why splitting
   * them is what made live editing appear not to work at all.
   */
  applyRemoteEdits(path: string, edits: readonly TextEdit[], revision: number): void;
  markFileDirty(path: string, dirty: boolean): void;
  setFileViewState(groupId: GroupId, path: string, viewState: unknown): void;
  setFileLockedBy(path: string, lockedBy: ActorRef | null): void;
  renameOpenFile(from: string, to: string): void;
  setCursorPosition(position: CursorPosition): void;
  setEditorInstances(
    monaco: Monaco,
    editor: monacoNs.editor.IStandaloneCodeEditor,
    groupId: GroupId,
  ): void;

  // ── actions: explorer ──
  setFileTree(root: string, nodes: FileNode[], truncated?: boolean): void;
  applyFileCreated(path: string, type: FileNode['type'], size?: number): void;
  applyFileDeleted(path: string): void;
  applyFileRenamed(from: string, to: string): void;

  // ── actions: cursors ──
  setRemoteCursor(cursor: RemoteCursor): void;
  setRemoteSelection(connectionId: string, selection: Selection | null): void;
  dropRemoteCursors(userId: string): void;
  /** Apply one `agent:cursor` frame: move the run's caret, or drop it. */
  setAgentCursor(payload: AgentCursorPayload): void;

  // ── actions: terminals ──
  ensureTerminal(id: string, name?: string): void;
  appendTerminalOutput(
    id: string,
    stream: TerminalLine['stream'],
    data: string,
    seq?: number,
  ): void;
  setTerminalExit(id: string, exitCode: number): void;
  setTerminalCwd(id: string, cwd: string): void;
  setTerminalSize(id: string, cols: number, rows: number): void;
  renameTerminal(id: string, name: string): void;
  removeTerminal(id: string): void;
  clearTerminal(id: string): void;
  setActiveTerminal(id: string): void;

  // ── actions: container / notepad ──
  setContainerState(state: WorkspaceState, previewUrl?: string | null): void;
  setNotepad(content: string, version: number): void;

  reset(): void;
}

const emptyGroup = (id: GroupId): EditorGroup => ({
  id,
  openOrder: [],
  activePath: null,
  viewStates: {},
});

/** Everything that is not an action. `reset()` restores exactly this. */
const initialState = {
  workspaceId: null,
  socket: null,
  connection: 'idle' as ConnectionState,
  connectionError: null,
  self: null,
  connectionId: null,
  project: null,

  participants: [] as Presence[],
  locks: {} as Record<string, FileLock>,
  cursors: {} as Record<string, RemoteCursor>,
  agentCursors: {} as Record<string, AgentCursor>,

  openFiles: {} as Record<string, OpenFile>,
  openOrder: [] as string[],
  activePath: null,
  groups: { left: emptyGroup('left'), right: emptyGroup('right') } as Record<
    GroupId,
    EditorGroup
  >,
  groupOrder: ['left'] as GroupId[],
  activeGroupId: 'left' as GroupId,
  cursorPosition: { line: 1, column: 1, selected: 0 } as CursorPosition,
  monaco: null as Monaco | null,
  editors: { left: null, right: null } as Record<
    GroupId,
    monacoNs.editor.IStandaloneCodeEditor | null
  >,
  editor: null as monacoNs.editor.IStandaloneCodeEditor | null,

  fileTree: [] as FileNode[],
  treeRoot: '',
  treeLoaded: false,
  treeTruncated: false,

  terminals: {} as Record<string, TerminalSession>,
  terminalOrder: [] as string[],
  activeTerminalId: null,

  containerState: 'unassigned' as WorkspaceState,
  previewUrl: null,

  notepadContent: '',
  notepadVersion: 0,
};

/** `a/b` is under `a`; `a/bc` is not. The earlier check was `startsWith`. */
function isSameOrNested(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}

function remapPath(current: string, from: string, to: string): string {
  if (current === from) return to;
  if (current.startsWith(`${from}/`)) return `${to}${current.slice(from.length)}`;
  return current;
}

/** The parent directory of a path, or `''` for a path at the root. */
export function parentPath(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut === -1 ? '' : path.slice(0, cut);
}

/**
 * Recompute the three fields the rest of the app reads.
 *
 * `openOrder` and `activePath` predate the groups and forty call sites read
 * them; keeping them as a projection rather than a second source of truth is
 * what let the split land without touching the status bar, the toolbar, the AI
 * panels or the terminal. The projection also has the right meaning for the
 * only place it really matters: `openOrder` is the UNION, so `reconcile()`
 * disposes a model when the last group showing that file closes it, not the
 * first.
 */
function withDerived(
  groups: Record<GroupId, EditorGroup>,
  groupOrder: GroupId[],
  activeGroupId: GroupId,
  editors: Record<GroupId, monacoNs.editor.IStandaloneCodeEditor | null>,
): Pick<
  WorkspaceStore,
  'groups' | 'groupOrder' | 'activeGroupId' | 'editors' | 'openOrder' | 'activePath' | 'editor'
> {
  const openOrder: string[] = [];
  const seen = new Set<string>();
  for (const id of groupOrder) {
    for (const path of groups[id].openOrder) {
      if (seen.has(path)) continue;
      seen.add(path);
      openOrder.push(path);
    }
  }
  return {
    groups,
    groupOrder,
    activeGroupId,
    editors,
    openOrder,
    activePath: groups[activeGroupId]?.activePath ?? null,
    editor: editors[activeGroupId] ?? null,
  };
}

/** Drop `path` from one group, moving its active tab to the NEIGHBOUR. */
function withoutTab(group: EditorGroup, path: string): EditorGroup {
  if (!group.openOrder.includes(path)) return group;
  const index = group.openOrder.indexOf(path);
  const openOrder = group.openOrder.filter((p) => p !== path);
  const viewStates = { ...group.viewStates };
  delete viewStates[path];

  // Closing the active tab focuses its NEIGHBOUR, not the first tab — which is
  // what every editor does and what the muscle memory expects.
  const activePath =
    group.activePath === path
      ? (openOrder[index] ?? openOrder[index - 1] ?? null)
      : group.activePath;

  return { ...group, openOrder, activePath, viewStates };
}

/**
 * Remove every group left with no tabs, unless that would leave none at all.
 *
 * A group with no tabs is not a thing a user can see or do anything with: it
 * would be an empty column beside the file they are reading. The LAST group is
 * exempt — an empty workbench is one empty editor, not zero.
 */
function collapseEmpty(
  groups: Record<GroupId, EditorGroup>,
  groupOrder: GroupId[],
  activeGroupId: GroupId,
): { groupOrder: GroupId[]; activeGroupId: GroupId } {
  const surviving = groupOrder.filter((id) => groups[id].openOrder.length > 0);
  if (surviving.length === 0) return { groupOrder: ['left'], activeGroupId: 'left' };
  return {
    groupOrder: surviving,
    activeGroupId: surviving.includes(activeGroupId) ? activeGroupId : surviving[0],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Tree patching
//
// The explorer used to answer every `file:created` / `file:deleted` /
// `file:renamed` broadcast with `socket.emit('file:tree', {})` — a full
// re-listing of the container's filesystem, per event, for every connected
// client. A generation that writes forty files therefore cost N clients forty
// whole tree walks each, and the tree flickered back to its collapsed state on
// the way. These functions are the replacement: the tree is a value in the
// store and a broadcast is a patch to it.
// ─────────────────────────────────────────────────────────────────────────────

function sortSiblings(nodes: FileNode[]): FileNode[] {
  return [...nodes].sort((a, b) => {
    if (a.type === 'directory' && b.type !== 'directory') return -1;
    if (a.type !== 'directory' && b.type === 'directory') return 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Insert `node` under its parent, creating any missing intermediate directories.
 *
 * The missing-directory case is real: `file:created` for `src/a/b/c.ts` may be
 * the first this client hears of `src/a/b` when another user made the whole
 * chain in one operation, and a patch that dropped the node because its parent
 * was unknown would silently lose a file until the next full refresh.
 */
function insertNode(nodes: FileNode[], path: string, node: FileNode): FileNode[] {
  const parent = parentPath(path);
  if (parent === '') {
    if (nodes.some((n) => n.path === path)) return nodes;
    return sortSiblings([...nodes, node]);
  }

  const segments = parent.split('/');
  const walk = (level: FileNode[], depth: number, prefix: string): FileNode[] => {
    const name = segments[depth];
    const here = prefix ? `${prefix}/${name}` : name;
    const index = level.findIndex((n) => n.path === here);
    const existing =
      index === -1
        ? ({ path: here, name, type: 'directory', children: [] } as FileNode)
        : level[index];
    const children = existing.children ?? [];
    const nextChildren =
      depth === segments.length - 1
        ? children.some((n) => n.path === path)
          ? children
          : sortSiblings([...children, node])
        : walk(children, depth + 1, here);
    const replaced: FileNode = { ...existing, type: 'directory', children: nextChildren };
    if (index === -1) return sortSiblings([...level, replaced]);
    const copy = [...level];
    copy[index] = replaced;
    return copy;
  };

  return walk(nodes, 0, '');
}

/** Drop `path` and everything under it. Returns the SAME array when absent, so
 *  a broadcast about a file this client never listed costs no re-render. */
function removeNode(nodes: FileNode[], path: string): FileNode[] {
  let changed = false;
  const next: FileNode[] = [];
  for (const node of nodes) {
    if (node.path === path) {
      changed = true;
      continue;
    }
    if (node.children && isSameOrNested(node.path, path)) {
      const children = removeNode(node.children, path);
      if (children !== node.children) {
        changed = true;
        next.push({ ...node, children });
        continue;
      }
    }
    next.push(node);
  }
  return changed ? next : nodes;
}

/** Find a node by path, anywhere in the tree. */
function findNode(nodes: FileNode[], path: string): FileNode | undefined {
  for (const node of nodes) {
    if (node.path === path) return node;
    if (node.children && isSameOrNested(node.path, path)) {
      const found = findNode(node.children, path);
      if (found) return found;
    }
  }
  return undefined;
}

/** Rewrite a subtree's paths after its root moved. Names follow the path. */
function rebaseNode(node: FileNode, from: string, to: string): FileNode {
  const path = remapPath(node.path, from, to);
  return {
    ...node,
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    children: node.children?.map((child) => rebaseNode(child, from, to)),
  };
}

export const useWorkspaceStore = create<WorkspaceStore>()((set, get) => ({
  ...initialState,

  // ── connection ────────────────────────────────────────────────────────────

  setWorkspaceId: (workspaceId) => set({ workspaceId }),

  setSocket: (socket) => set({ socket }),

  setConnection: (connection, error = null) =>
    set({ connection, connectionError: error }),

  setProject: (project) => set({ project }),

  setIdentity: (self, connectionId) => set({ self, connectionId }),

  // ── presence ──────────────────────────────────────────────────────────────

  setParticipants: (participants) => set({ participants }),

  addParticipant: (presence) =>
    set((state) =>
      state.participants.some((p) => p.connectionId === presence.connectionId)
        ? state
        : { participants: [...state.participants, presence] },
    ),

  removeParticipant: (userId, connectionId) =>
    set((state) => ({
      participants: state.participants.filter((p) =>
        connectionId ? p.connectionId !== connectionId : p.userId !== userId,
      ),
    })),

  // ── locks ─────────────────────────────────────────────────────────────────

  setLocks: (locks) =>
    set({
      locks: Object.fromEntries(locks.map((lock) => [lock.path, lock])),
    }),

  upsertLock: (lock) =>
    set((state) => ({ locks: { ...state.locks, [lock.path]: lock } })),

  releaseLock: (path) =>
    set((state) => {
      if (!(path in state.locks)) return state;
      const locks = { ...state.locks };
      delete locks[path];
      return { locks };
    }),

  dropLocksUnder: (path) =>
    set((state) => ({
      locks: Object.fromEntries(
        Object.entries(state.locks).filter(([p]) => !isSameOrNested(path, p)),
      ),
    })),

  renameLocks: (from, to) =>
    set((state) => ({
      locks: Object.fromEntries(
        Object.entries(state.locks).map(([p, lock]) => {
          if (!isSameOrNested(from, p)) return [p, lock];
          const next = remapPath(p, from, to);
          return [next, { ...lock, path: next }];
        }),
      ),
    })),

  // ── files ─────────────────────────────────────────────────────────────────

  openFile: (path, init, groupId) =>
    set((state) => {
      const gid = groupId ?? state.activeGroupId;
      const existing = state.openFiles[path];
      const file: OpenFile = existing
        ? { ...existing, ...init }
        : {
            path,
            language: detectLanguage(path),
            content: '',
            dirty: false,
            revision: 0,
            lockedBy: null,
            ...init,
          };

      const group = state.groups[gid];
      const nextGroup: EditorGroup = group.openOrder.includes(path)
        ? { ...group, activePath: path }
        : { ...group, openOrder: [...group.openOrder, path], activePath: path };

      const groupOrder = state.groupOrder.includes(gid)
        ? state.groupOrder
        : [...state.groupOrder, gid].sort(
            (a, b) => GROUP_IDS.indexOf(a) - GROUP_IDS.indexOf(b),
          );

      return {
        openFiles: { ...state.openFiles, [path]: file },
        ...withDerived(
          { ...state.groups, [gid]: nextGroup },
          groupOrder,
          gid,
          state.editors,
        ),
      };
    }),

  /**
   * Close a tab.
   *
   * With no `groupId` this closes the file EVERYWHERE, which is what
   * `file:deleted` means and what the old single-group signature did. With one,
   * it closes that group's tab and leaves the other group's alone — and the
   * `OpenFile` record survives, because the other group is still showing it.
   */
  closeFile: (path, groupId) =>
    set((state) => {
      const targets = groupId ? [groupId] : state.groupOrder;
      if (!targets.some((id) => state.groups[id].openOrder.includes(path))) {
        return state;
      }

      const groups = { ...state.groups };
      for (const id of targets) groups[id] = withoutTab(groups[id], path);

      const stillOpen = GROUP_IDS.some((id) => groups[id].openOrder.includes(path));
      const openFiles = { ...state.openFiles };
      if (!stillOpen) delete openFiles[path];

      const { groupOrder, activeGroupId } = collapseEmpty(
        groups,
        state.groupOrder,
        state.activeGroupId,
      );

      return {
        openFiles,
        ...withDerived(groups, groupOrder, activeGroupId, state.editors),
      };
    }),

  setActivePath: (path) =>
    set((state) => {
      const gid = state.activeGroupId;
      const group = state.groups[gid];
      if (group.activePath === path) return state;
      return {
        ...withDerived(
          { ...state.groups, [gid]: { ...group, activePath: path } },
          state.groupOrder,
          gid,
          state.editors,
        ),
      };
    }),

  setGroupActivePath: (groupId, path) =>
    set((state) => {
      const group = state.groups[groupId];
      if (group.activePath === path && state.activeGroupId === groupId) return state;
      return {
        ...withDerived(
          { ...state.groups, [groupId]: { ...group, activePath: path } },
          state.groupOrder,
          groupId,
          state.editors,
        ),
      };
    }),

  setActiveGroup: (groupId) =>
    set((state) => {
      if (state.activeGroupId === groupId || !state.groupOrder.includes(groupId)) {
        return state;
      }
      return {
        ...withDerived(state.groups, state.groupOrder, groupId, state.editors),
      };
    }),

  /**
   * Split: show a file in the other group.
   *
   * It does NOT move the tab — the point of a split is reading two places at
   * once, and half of those are two places in the SAME file. The model is
   * shared, so an edit shows in both immediately; the view states are not, so
   * each side keeps its own scroll position.
   */
  splitEditor: (path) =>
    set((state) => {
      const source = state.groups[state.activeGroupId];
      const target = siblingGroup(state.activeGroupId);
      const subject = path ?? source.activePath;
      if (!subject || !state.openFiles[subject]) return state;

      const group = state.groups[target];
      const nextGroup: EditorGroup = group.openOrder.includes(subject)
        ? { ...group, activePath: subject }
        : { ...group, openOrder: [...group.openOrder, subject], activePath: subject };

      const groupOrder = state.groupOrder.includes(target)
        ? state.groupOrder
        : [...state.groupOrder, target].sort(
            (a, b) => GROUP_IDS.indexOf(a) - GROUP_IDS.indexOf(b),
          );

      return {
        ...withDerived(
          { ...state.groups, [target]: nextGroup },
          groupOrder,
          target,
          state.editors,
        ),
      };
    }),

  /**
   * Move a tab between groups — the drop half of the drag.
   *
   * `from === to` is a reorder within one group and is handled by the same code
   * path, because a drag that lands two tabs to the left of where it started is
   * the same operation as one that lands in the other column.
   */
  moveTab: (path, from, to, index) =>
    set((state) => {
      if (!state.groups[from].openOrder.includes(path)) return state;

      const source = withoutTab(state.groups[from], path);
      const base = from === to ? source : state.groups[to];
      const without = base.openOrder.filter((p) => p !== path);
      const at = index === undefined ? without.length : Math.max(0, Math.min(index, without.length));
      const openOrder = [...without.slice(0, at), path, ...without.slice(at)];

      // A reorder inside one group must keep the cursor it was carrying;
      // `withoutTab` dropped it on the way out, so the ORIGINAL group's map is
      // the one to keep. A move across groups carries the view state with it.
      const viewStates =
        from === to
          ? state.groups[from].viewStates
          : { ...base.viewStates, [path]: state.groups[from].viewStates[path] };

      const groups = { ...state.groups };
      if (from !== to) groups[from] = source;
      groups[to] = { ...base, openOrder, activePath: path, viewStates };

      const groupOrder = state.groupOrder.includes(to)
        ? state.groupOrder
        : [...state.groupOrder, to].sort(
            (a, b) => GROUP_IDS.indexOf(a) - GROUP_IDS.indexOf(b),
          );

      const collapsed = collapseEmpty(groups, groupOrder, to);
      return {
        ...withDerived(groups, collapsed.groupOrder, collapsed.activeGroupId, state.editors),
      };
    }),

  setFileContent: (path, content, revision) =>
    set((state) => {
      const file = state.openFiles[path];
      if (!file) return state;
      return {
        openFiles: {
          ...state.openFiles,
          [path]: { ...file, content, revision, dirty: false },
        },
      };
    }),

  /**
   * Move the dirty baseline to the text we just sent, WITHOUT clearing dirty.
   *
   * A save has two moments — asking, and being told it happened — and they need
   * different fields. `dirty` stays true until `file:written` acknowledges the
   * write, so the dot is honest about what is on disk; `content` moves now, so
   * the editor's content-sync effect does not see the model disagreeing with
   * the store and helpfully revert the file to the version before the save.
   *
   * If the write FAILS (`file:error`), this baseline is optimistic and wrong —
   * the file stays marked dirty, which is the safe direction, but the dot will
   * not come back if the user then undoes their edit. Tracking writes in flight
   * would fix it and needs a request id the contract does not carry.
   */
  setBaselineContent: (path, content) =>
    set((state) => {
      const file = state.openFiles[path];
      if (!file || file.content === content) return state;
      return { openFiles: { ...state.openFiles, [path]: { ...file, content } } };
    }),

  setFileRevision: (path, revision) =>
    set((state) => {
      const file = state.openFiles[path];
      if (!file || file.revision === revision) return state;
      return {
        openFiles: { ...state.openFiles, [path]: { ...file, revision } },
      };
    }),

  /**
   * A REMOTE EDIT MOVES THE TEXT, NOT ONLY THE NUMBER — T081c, defect (iii).
   *
   * `file:changed` used to be answered with `setFileRevision` alone, and every
   * part of that was locally reasonable: the frame's edits go to the Monaco
   * model, the model is the thing on screen, so the store only needs to learn
   * what revision our next edit is based on. What it missed is that
   * `setFileRevision` returns a NEW `openFiles[path]` object — it must, or
   * nothing re-renders — whose `content` is now one revision behind the model.
   *
   * The editor's content-sync effect depends on `[activePath, file]`. A new
   * `file` object runs it; it finds `model.getValue() !== file.content`,
   * concludes the model is stale, and calls `model.setValue(file.content)`.
   * So the remote keystroke was applied to the model and then, in the same
   * tick, deleted from it — by the code whose entire job is to keep the two in
   * agreement. The hub was right, the wire was right, the editor applied the
   * edit, and the observer saw nothing.
   *
   * Applying the same edits to `content` here is what makes the two agree, and
   * agreement is what makes the sync effect's `getValue() === content` guard
   * bail instead of flush. It also keeps that effect doing its real job: a file
   * open in a tab you are not looking at has no model to push edits into, so
   * its content advances HERE and the effect legitimately writes it into the
   * model when you switch to the tab.
   *
   * `dirty` is deliberately untouched. A remote edit is not our unsaved work
   * and does not become it; a file we were already editing stays dirty, and
   * `content` — the baseline — moving underneath is the same optimism
   * `setBaselineContent` already documents.
   */
  applyRemoteEdits: (path, edits, revision) =>
    set((state) => {
      const file = state.openFiles[path];
      if (!file) return state;
      const content = applyTextEdits(file.content, edits);
      if (content === file.content && file.revision === revision) return state;
      return {
        openFiles: { ...state.openFiles, [path]: { ...file, content, revision } },
      };
    }),

  markFileDirty: (path, dirty) =>
    set((state) => {
      const file = state.openFiles[path];
      // The identity check is what keeps a keystroke in an already-dirty file
      // from replacing the object and re-rendering the tab bar 60 times a
      // second.
      if (!file || file.dirty === dirty) return state;
      return {
        openFiles: { ...state.openFiles, [path]: { ...file, dirty } },
      };
    }),

  setFileViewState: (groupId, path, viewState) =>
    set((state) => {
      const group = state.groups[groupId];
      if (!group.openOrder.includes(path)) return state;
      return {
        groups: {
          ...state.groups,
          [groupId]: {
            ...group,
            viewStates: { ...group.viewStates, [path]: viewState },
          },
        },
      };
    }),

  setFileLockedBy: (path, lockedBy) =>
    set((state) => {
      const file = state.openFiles[path];
      if (!file || file.lockedBy?.userId === lockedBy?.userId) return state;
      return {
        openFiles: { ...state.openFiles, [path]: { ...file, lockedBy } },
      };
    }),

  renameOpenFile: (from, to) =>
    set((state) => {
      const openFiles: Record<string, OpenFile> = {};
      for (const [path, file] of Object.entries(state.openFiles)) {
        const next = remapPath(path, from, to);
        openFiles[next] =
          next === path
            ? file
            : { ...file, path: next, language: detectLanguage(next) };
      }

      const groups = { ...state.groups };
      for (const id of GROUP_IDS) {
        const group = groups[id];
        const viewStates: Record<string, unknown> = {};
        for (const [path, viewState] of Object.entries(group.viewStates)) {
          viewStates[remapPath(path, from, to)] = viewState;
        }
        groups[id] = {
          ...group,
          openOrder: group.openOrder.map((p) => remapPath(p, from, to)),
          activePath: group.activePath ? remapPath(group.activePath, from, to) : null,
          viewStates,
        };
      }

      return {
        openFiles,
        ...withDerived(groups, state.groupOrder, state.activeGroupId, state.editors),
      };
    }),

  setCursorPosition: (cursorPosition) => set({ cursorPosition }),

  setEditorInstances: (monaco, editor, groupId) =>
    set((state) => ({
      monaco,
      ...withDerived(state.groups, state.groupOrder, state.activeGroupId, {
        ...state.editors,
        [groupId]: editor,
      }),
    })),

  // ── explorer ──────────────────────────────────────────────────────────────

  setFileTree: (treeRoot, fileTree, truncated = false) =>
    set({ treeRoot, fileTree, treeLoaded: true, treeTruncated: truncated }),

  /**
   * A file or directory appeared. PATCHED, not refetched.
   *
   * The explorer's old handler for this event was
   * `socket.emit(ClientEvents.FileTree, {})`. A generation writing forty files
   * asked for forty complete trees per connected browser, each one a capped
   * `docker exec` scan of the container's filesystem, and the tree lost its
   * expansion state on every one of them.
   */
  applyFileCreated: (path, type, size) =>
    set((state) => {
      if (!state.treeLoaded) return state;
      if (findNode(state.fileTree, path)) return state;
      const node: FileNode = {
        path,
        name: path.slice(path.lastIndexOf('/') + 1),
        type,
        ...(type === 'directory' ? { children: [] } : {}),
        ...(size === undefined ? {} : { size }),
      };
      return { fileTree: insertNode(state.fileTree, path, node) };
    }),

  applyFileDeleted: (path) =>
    set((state) => {
      if (!state.treeLoaded) return state;
      const fileTree = removeNode(state.fileTree, path);
      return fileTree === state.fileTree ? state : { fileTree };
    }),

  /** A rename is a remove and an insert of the REBASED subtree, not a relabel:
   *  every descendant's path changes with it, and the destination may be in a
   *  different directory entirely. */
  applyFileRenamed: (from, to) =>
    set((state) => {
      if (!state.treeLoaded) return state;
      const node = findNode(state.fileTree, from);
      if (!node) return state;
      const without = removeNode(state.fileTree, from);
      return { fileTree: insertNode(without, to, rebaseNode(node, from, to)) };
    }),

  // ── remote cursors ────────────────────────────────────────────────────────

  setRemoteCursor: (cursor) =>
    set((state) => ({
      cursors: {
        ...state.cursors,
        [cursor.connectionId]: {
          ...cursor,
          selection:
            cursor.selection ?? state.cursors[cursor.connectionId]?.selection ?? null,
        },
      },
    })),

  setRemoteSelection: (connectionId, selection) =>
    set((state) => {
      const cursor = state.cursors[connectionId];
      if (!cursor) return state;
      return { cursors: { ...state.cursors, [connectionId]: { ...cursor, selection } } };
    }),

  dropRemoteCursors: (userId) =>
    set((state) => ({
      cursors: Object.fromEntries(
        Object.entries(state.cursors).filter(([, c]) => c.userId !== userId),
      ),
    })),

  setAgentCursor: (p) => {
    clearTimeout(agentCursorTimers.get(p.runId));
    agentCursorTimers.delete(p.runId);
    if (!p.active || !p.path) {
      set((state) => {
        if (!state.agentCursors[p.runId]) return state;
        const { [p.runId]: _gone, ...rest } = state.agentCursors;
        return { agentCursors: rest };
      });
      return;
    }
    const cursor: AgentCursor = {
      runId: p.runId,
      startedBy: p.startedBy,
      path: p.path,
      activity: p.activity ?? 'read',
      line: p.line ?? null,
      find: p.find ?? null,
    };
    set((state) => ({ agentCursors: { ...state.agentCursors, [p.runId]: cursor } }));
    agentCursorTimers.set(
      p.runId,
      setTimeout(
        () => get().setAgentCursor({ runId: p.runId, startedBy: p.startedBy, active: false }),
        AGENT_CURSOR_SILENCE_MS,
      ),
    );
  },

  // ── terminals ─────────────────────────────────────────────────────────────

  ensureTerminal: (id, name) =>
    set((state) => {
      if (state.terminals[id]) return state;
      return {
        terminals: {
          ...state.terminals,
          [id]: {
            id,
            name: name ?? `Terminal ${state.terminalOrder.length + 1}`,
            lines: [],
            exitCode: null,
            cwd: '/workspace',
            cols: 80,
            rows: 24,
          },
        },
        terminalOrder: [...state.terminalOrder, id],
        activeTerminalId: state.activeTerminalId ?? id,
      };
    }),

  /**
   * THE HOT PATH. A build streams thousands of these, so it touches exactly one
   * key of one slice: `terminals`. `openFiles`, `locks`, `participants` and
   * `cursors` keep the object identity they had, which is why the editor panel
   * does not re-render — see the render-isolation test.
   *
   * Consecutive chunks on the same stream are COALESCED into the last line
   * rather than pushed as new entries; an earlier version did the same thing inside a
   * `setOutput` updater, and without it a `pnpm install` produces one React
   * element per write() syscall.
   *
   * The xterm view reads this list as an APPEND-ONLY byte stream (see
   * `terminal/xterm-view.tsx`): coalescing only ever extends the last entry, so
   * a writer that remembers "line i, byte j" can emit exactly the new bytes.
   */
  appendTerminalOutput: (id, stream, data, seq) =>
    set((state) => {
      const terminal = state.terminals[id];
      if (!terminal) return state;

      const last = terminal.lines[terminal.lines.length - 1];
      const nextSeq = seq ?? (last ? last.seq + 1 : 0);
      const lines =
        last && last.stream === stream
          ? [
              ...terminal.lines.slice(0, -1),
              { ...last, data: last.data + data, seq: nextSeq },
            ]
          : [...terminal.lines, { seq: nextSeq, stream, data, at: Date.now() }];

      return { terminals: { ...state.terminals, [id]: { ...terminal, lines } } };
    }),

  setTerminalExit: (id, exitCode) =>
    set((state) => {
      const terminal = state.terminals[id];
      if (!terminal) return state;
      return { terminals: { ...state.terminals, [id]: { ...terminal, exitCode } } };
    }),

  setTerminalCwd: (id, cwd) =>
    set((state) => {
      const terminal = state.terminals[id];
      if (!terminal || terminal.cwd === cwd) return state;
      return { terminals: { ...state.terminals, [id]: { ...terminal, cwd } } };
    }),

  /** The identity check is the debounce's teeth: a resize to the size we already
   *  reported produces no state change and therefore no `terminal:resize`. */
  setTerminalSize: (id, cols, rows) =>
    set((state) => {
      const terminal = state.terminals[id];
      if (!terminal || (terminal.cols === cols && terminal.rows === rows)) return state;
      return { terminals: { ...state.terminals, [id]: { ...terminal, cols, rows } } };
    }),

  renameTerminal: (id, name) =>
    set((state) => {
      const terminal = state.terminals[id];
      if (!terminal || terminal.name === name || !name.trim()) return state;
      return {
        terminals: { ...state.terminals, [id]: { ...terminal, name: name.trim() } },
      };
    }),

  removeTerminal: (id) =>
    set((state) => {
      if (!state.terminals[id]) return state;
      const terminals = { ...state.terminals };
      delete terminals[id];
      const index = state.terminalOrder.indexOf(id);
      const terminalOrder = state.terminalOrder.filter((t) => t !== id);
      const activeTerminalId =
        state.activeTerminalId === id
          ? (terminalOrder[index] ?? terminalOrder[index - 1] ?? null)
          : state.activeTerminalId;
      return { terminals, terminalOrder, activeTerminalId };
    }),

  clearTerminal: (id) =>
    set((state) => {
      const terminal = state.terminals[id];
      if (!terminal) return state;
      return {
        terminals: {
          ...state.terminals,
          [id]: { ...terminal, lines: [], exitCode: null },
        },
      };
    }),

  setActiveTerminal: (activeTerminalId) => set({ activeTerminalId }),

  // ── container / notepad ───────────────────────────────────────────────────

  setContainerState: (containerState, previewUrl) =>
    set((state) => ({
      containerState,
      previewUrl: previewUrl === undefined ? state.previewUrl : previewUrl,
    })),

  setNotepad: (notepadContent, notepadVersion) =>
    set((state) =>
      // A version we already hold or have moved past is a straggler, not an
      // update. The contract added `version` for exactly this.
      notepadVersion < state.notepadVersion
        ? state
        : { notepadContent, notepadVersion },
    ),

  reset: () => {
    void get();
    set({
      ...initialState,
      groups: { left: emptyGroup('left'), right: emptyGroup('right') },
      groupOrder: ['left'],
      editors: { left: null, right: null },
    });
  },
}));

// ─────────────────────────────────────────────────────────────────────────────
// Selectors
//
// Every one of these returns a value that is REFERENCE-STABLE across an
// unrelated update, so a component that subscribes with one does not re-render
// when a different slice changes. A selector that builds a new object or array
// per call defeats the whole arrangement — those live in the hooks, behind a
// `useMemo` keyed on the stable slice.
// ─────────────────────────────────────────────────────────────────────────────

export const selectConnection = (s: WorkspaceStore) => s.connection;
export const selectSocket = (s: WorkspaceStore) => s.socket;
export const selectSelf = (s: WorkspaceStore) => s.self;
export const selectParticipants = (s: WorkspaceStore) => s.participants;
export const selectLocks = (s: WorkspaceStore) => s.locks;
export const selectOpenFiles = (s: WorkspaceStore) => s.openFiles;
export const selectOpenOrder = (s: WorkspaceStore) => s.openOrder;
export const selectActivePath = (s: WorkspaceStore) => s.activePath;
export const selectGroupOrder = (s: WorkspaceStore) => s.groupOrder;
export const selectActiveGroupId = (s: WorkspaceStore) => s.activeGroupId;
export const selectCursorPosition = (s: WorkspaceStore) => s.cursorPosition;
export const selectContainerState = (s: WorkspaceStore) => s.containerState;
export const selectCursors = (s: WorkspaceStore) => s.cursors;
export const selectAgentCursors = (s: WorkspaceStore) => s.agentCursors;
export const selectMonaco = (s: WorkspaceStore) => s.monaco;
export const selectEditor = (s: WorkspaceStore) => s.editor;
export const selectProject = (s: WorkspaceStore) => s.project;
export const selectConnectionError = (s: WorkspaceStore) => s.connectionError;
export const selectFileTree = (s: WorkspaceStore) => s.fileTree;
export const selectTreeLoaded = (s: WorkspaceStore) => s.treeLoaded;

/**
 * Which group OWNS a path's wire traffic.
 *
 * The same file in two groups is ONE model, so Monaco's
 * `onDidChangeModelContent` fires on both editors for a single keystroke and
 * `executeEdits` applied by both would insert a remote edit twice. Exactly one
 * group has to speak for the file, and "the first group in layout order that
 * has it open" is a rule with no state of its own: it needs no registration, it
 * survives a focus change, and it is the same answer for both halves of the
 * question (who emits, and who applies).
 */
export function primaryGroupFor(s: WorkspaceStore, path: string): GroupId | null {
  for (const id of s.groupOrder) {
    if (s.groups[id].openOrder.includes(path)) return id;
  }
  return null;
}

/** The active file record, or undefined. Stable while that file is untouched. */
export const selectActiveFile = (s: WorkspaceStore) =>
  s.activePath ? s.openFiles[s.activePath] : undefined;

/** The active file's language — the value the status bar had no way to compute. */
export const selectActiveLanguage = (s: WorkspaceStore) =>
  s.activePath ? (s.openFiles[s.activePath]?.language ?? 'plaintext') : 'plaintext';
