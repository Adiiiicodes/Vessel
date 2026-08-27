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
 */

import { create } from 'zustand';

import type {
  ActorRef,
  FileLock,
  Presence,
  Selection,
  WorkspaceState,
} from '@vessel/contract';

import type { Monaco } from '@monaco-editor/react';
import type * as monacoNs from 'monaco-editor';

import { detectLanguage } from '@/lib/language';
import type { Socket } from '@/lib/socket';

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
   * Monaco's cursor + scroll state, saved when this tab loses focus and
   * restored when it regains it. `unknown` rather than
   * `monaco.editor.ICodeEditorViewState` so this module does not drag the whole
   * of monaco-editor into every consumer's type graph; the editor casts it back.
   */
  viewState: unknown | null;
  /**
   * Who else holds the lock on this path. Non-null ⇒ the editor shows this
   * file READ-ONLY with a banner naming the holder — it does not unmount.
   */
  lockedBy: ActorRef | null;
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

  // ── files ──
  openFiles: Record<string, OpenFile>;
  openOrder: string[];
  activePath: string | null;
  cursorPosition: CursorPosition;

  /**
   * The mounted Monaco namespace and editor.
   *
   * They live here for the same reason the socket does: the toolbar, the
   * settings sheet and the editor panel all need them, they are assigned
   * exactly once (in `onMount`) and never again, and the alternative is the
   * `editor`/`monaco` state-plus-ref pair the page kept in order to hand them
   * back down through four levels of props.
   */
  monaco: Monaco | null;
  editor: monacoNs.editor.IStandaloneCodeEditor | null;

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
  openFile(path: string, init?: Partial<OpenFile>): void;
  closeFile(path: string): void;
  setActivePath(path: string | null): void;
  setFileContent(path: string, content: string, revision: number): void;
  setBaselineContent(path: string, content: string): void;
  setFileRevision(path: string, revision: number): void;
  markFileDirty(path: string, dirty: boolean): void;
  setFileViewState(path: string, viewState: unknown): void;
  setFileLockedBy(path: string, lockedBy: ActorRef | null): void;
  renameOpenFile(from: string, to: string): void;
  setCursorPosition(position: CursorPosition): void;
  setEditorInstances(
    monaco: Monaco,
    editor: monacoNs.editor.IStandaloneCodeEditor,
  ): void;

  // ── actions: cursors ──
  setRemoteCursor(cursor: RemoteCursor): void;
  setRemoteSelection(connectionId: string, selection: Selection | null): void;
  dropRemoteCursors(userId: string): void;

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
  clearTerminal(id: string): void;
  setActiveTerminal(id: string): void;

  // ── actions: container / notepad ──
  setContainerState(state: WorkspaceState, previewUrl?: string | null): void;
  setNotepad(content: string, version: number): void;

  reset(): void;
}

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

  openFiles: {} as Record<string, OpenFile>,
  openOrder: [] as string[],
  activePath: null,
  cursorPosition: { line: 1, column: 1, selected: 0 } as CursorPosition,
  monaco: null as Monaco | null,
  editor: null as monacoNs.editor.IStandaloneCodeEditor | null,

  terminals: {} as Record<string, TerminalSession>,
  terminalOrder: [] as string[],
  activeTerminalId: null,

  containerState: 'unassigned' as WorkspaceState,
  previewUrl: null,

  notepadContent: '',
  notepadVersion: 0,
};

/** `a/b` is under `a`; `a/bc` is not. The source's check was `startsWith`. */
function isSameOrNested(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}

function remapPath(current: string, from: string, to: string): string {
  if (current === from) return to;
  if (current.startsWith(`${from}/`)) return `${to}${current.slice(from.length)}`;
  return current;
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

  openFile: (path, init) =>
    set((state) => {
      const existing = state.openFiles[path];
      const file: OpenFile = existing
        ? { ...existing, ...init }
        : {
            path,
            language: detectLanguage(path),
            content: '',
            dirty: false,
            revision: 0,
            viewState: null,
            lockedBy: null,
            ...init,
          };
      return {
        openFiles: { ...state.openFiles, [path]: file },
        openOrder: existing ? state.openOrder : [...state.openOrder, path],
        activePath: path,
      };
    }),

  closeFile: (path) =>
    set((state) => {
      if (!(path in state.openFiles)) return state;
      const openFiles = { ...state.openFiles };
      delete openFiles[path];
      const openOrder = state.openOrder.filter((p) => p !== path);

      // Closing the active tab focuses its NEIGHBOUR, not the first tab —
      // which is what every editor does and what the muscle memory expects.
      let activePath = state.activePath;
      if (activePath === path) {
        const index = state.openOrder.indexOf(path);
        activePath = openOrder[index] ?? openOrder[index - 1] ?? null;
      }
      return { openFiles, openOrder, activePath };
    }),

  setActivePath: (activePath) => set({ activePath }),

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

  setFileViewState: (path, viewState) =>
    set((state) => {
      const file = state.openFiles[path];
      if (!file) return state;
      return {
        openFiles: { ...state.openFiles, [path]: { ...file, viewState } },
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
      return {
        openFiles,
        openOrder: state.openOrder.map((p) => remapPath(p, from, to)),
        activePath: state.activePath
          ? remapPath(state.activePath, from, to)
          : null,
      };
    }),

  setCursorPosition: (cursorPosition) => set({ cursorPosition }),

  setEditorInstances: (monaco, editor) => set({ monaco, editor }),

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
   * rather than pushed as new entries; the source did the same thing inside a
   * `setOutput` updater, and without it a `pnpm install` produces one React
   * element per write() syscall.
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
    set({ ...initialState });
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
export const selectCursorPosition = (s: WorkspaceStore) => s.cursorPosition;
export const selectContainerState = (s: WorkspaceStore) => s.containerState;
export const selectCursors = (s: WorkspaceStore) => s.cursors;
export const selectMonaco = (s: WorkspaceStore) => s.monaco;
export const selectEditor = (s: WorkspaceStore) => s.editor;
export const selectProject = (s: WorkspaceStore) => s.project;
export const selectConnectionError = (s: WorkspaceStore) => s.connectionError;

/** The active file record, or undefined. Stable while that file is untouched. */
export const selectActiveFile = (s: WorkspaceStore) =>
  s.activePath ? s.openFiles[s.activePath] : undefined;

/** The active file's language — the value the status bar had no way to compute. */
export const selectActiveLanguage = (s: WorkspaceStore) =>
  s.activePath ? (s.openFiles[s.activePath]?.language ?? 'plaintext') : 'plaintext';
