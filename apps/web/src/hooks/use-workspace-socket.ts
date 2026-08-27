/**
 * The workspace connection, and the only place inbound frames are handled.
 *
 * This is the half of `app/project/[projectId]/page.tsx` that was
 * `registerSocketListeners` — 200 lines of `sock.on(…)` closing over
 * `setUsers`, `setFileLocks`, `setOutput` and six refs that existed to work
 * around the closures. The handlers here close over NOTHING: each one reaches
 * the store through `useWorkspaceStore.getState()`, which is always current, so
 * the whole set can be registered once for the life of the connection and
 * `[socket]` is honestly the only dependency.
 *
 * Everything it knows goes into the store. It returns nothing on purpose —
 * a hook that returned the state would re-render its caller on every frame,
 * which is the arrangement being dismantled.
 */

'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

import { toast } from 'sonner';

import {
  ClientEvents,
  ServerEvents,
  type CommandResultPayload,
  type FileChangedPayload,
  type FileContentPayload,
  type FileCreatedPayload,
  type FileDeletedPayload,
  type FileErrorPayload,
  type FileLockedPayload,
  type FileLocksPayload,
  type FileOpenedPayload,
  type FileClosedPayload,
  type FileRenamedPayload,
  type FileTreePayload,
  type FileUnlockedPayload,
  type FileWrittenPayload,
  type ErrorPayload,
  type NotepadUpdateBroadcastPayload,
  type PresenceJoinedPayload,
  type PresenceLeftPayload,
  type PresenceListPayload,
  type CursorUpdateBroadcastPayload,
  type SelectionUpdateBroadcastPayload,
  type TerminalCreatedPayload,
  type TerminalCwdPayload,
  type TerminalExitPayload,
  type TerminalOutputPayload,
  type WorkspaceErrorPayload,
  type WorkspaceJoinedPayload,
  type WorkspaceStatusPayload,
} from '@vessel/contract';

import { api, getToken } from '@/lib/api-client';
import { initEditorTheme } from '@/lib/init-editor-theme';
import {
  connectSocket,
  disconnectSocket,
  type IncomingEventName,
  type Socket,
} from '@/lib/socket';
import { useWorkspaceStore } from '@/stores/workspace';

/** The `GET /projects/:id` body. The API still calls a workspace a project. */
interface ProjectResponse {
  project: {
    projectId: string;
    name: string;
    teamId: string;
    type: string;
    container?: { status?: string; error?: string };
  };
}

const JOIN_TIMEOUT_MS = 15_000;
const MAX_JOIN_RETRIES = 3;
const RETRY_DELAY_MS = 2_000;

/** The terminal a `command:run` result belongs to when nothing named one. */
const DEFAULT_TERMINAL_ID = 'main';

/**
 * Wire every server event to a store action.
 *
 * Returned as pairs rather than registered here so the caller can detach
 * exactly what it attached: `off(event)` with no handler drops OTHER
 * components' listeners for the same event too, and FileTree, CodeEditor and
 * VoiceChat all listen to events in this list.
 */
type InboundHandler = (payload: never) => void;
type Registration = [IncomingEventName, InboundHandler];

/**
 * `on`/`off` are generic in the event name, and this list is deliberately NOT:
 * it holds one entry per event, each handler typed against its own contract
 * payload, so the compiler checks every handler against the frame it receives.
 * Registering the list back through the generic signature would ask TypeScript
 * to unify thirty payload types into one parameter, which it cannot do — hence
 * one cast, here, in the only place that needs it.
 */
type Registrar = (event: string, handler: InboundHandler) => void;

function buildHandlers(): Registration[] {
  const store = () => useWorkspaceStore.getState();

  const handlers: Registration[] = [
    [
      ServerEvents.WorkspaceJoined,
      (data: WorkspaceJoinedPayload) => {
        const s = store();
        s.setIdentity(data.you, data.connectionId);
        s.setParticipants(data.presence);
        s.setLocks(data.locks);
        s.setNotepad(
          data.notepad.content || '# Project Notes\n\nAdd your notes here...',
          data.notepad.version,
        );
        s.setContainerState(data.state);
        s.setConnection('connected');
      },
    ],

    // ── presence ──
    [
      ServerEvents.PresenceList,
      (data: PresenceListPayload) => store().setParticipants(data.presence),
    ],
    [
      ServerEvents.PresenceJoined,
      (data: PresenceJoinedPayload) => {
        store().addParticipant(data.presence);
        toast.info(`${data.presence.username} joined the workspace`);
      },
    ],
    [
      ServerEvents.PresenceLeft,
      (data: PresenceLeftPayload) => {
        const s = store();
        // `presence:left` carries no username, so the name has to come out of
        // the roster BEFORE the entry is dropped. In the page this needed a ref
        // (`usersRef`) because the handler was registered once; here the roster
        // is simply read at call time.
        const leaving = s.participants.find((p) => p.userId === data.userId);
        s.removeParticipant(data.userId, data.connectionId);
        s.dropRemoteCursors(data.userId);
        toast.info(`${leaving?.username ?? 'A collaborator'} left the workspace`);
      },
    ],

    // ── cursors ──
    [
      ServerEvents.CursorUpdate,
      (data: CursorUpdateBroadcastPayload) =>
        store().setRemoteCursor({
          connectionId: data.connectionId,
          userId: data.userId,
          username: data.username,
          path: data.path,
          line: data.position.line,
          column: data.position.column,
          selection: null,
        }),
    ],
    [
      ServerEvents.SelectionUpdate,
      (data: SelectionUpdateBroadcastPayload) =>
        store().setRemoteSelection(data.connectionId, data.selection),
    ],

    // ── locks ──
    [
      ServerEvents.FileLocks,
      (data: FileLocksPayload) => store().setLocks(data.locks),
    ],
    [
      ServerEvents.FileOpened,
      (data: FileOpenedPayload) => store().upsertLock(data.lock),
    ],
    [
      ServerEvents.FileClosed,
      (data: FileClosedPayload) => {
        const s = store();
        s.releaseLock(data.path);
        // A file we were holding open read-only just became ours to edit.
        if (s.openFiles[data.path]?.lockedBy) {
          s.setFileLockedBy(data.path, null);
          toast.info(`${data.path} is available — reopen it to take the lock.`);
        }
      },
    ],
    [
      ServerEvents.FileUnlocked,
      (data: FileUnlockedPayload) => {
        const s = store();
        s.releaseLock(data.path);
        if (s.openFiles[data.path]?.lockedBy) s.setFileLockedBy(data.path, null);
      },
    ],
    [
      // Sent ONLY to the connection that asked for a file someone else holds.
      // The tab opens anyway, read-only, with a banner — the source replaced
      // the whole editor with a full-screen overlay instead, which unmounted
      // Monaco and re-registered all 60 themes when it was dismissed.
      ServerEvents.FileLocked,
      (data: FileLockedPayload) => {
        const s = store();
        s.openFile(data.path, { lockedBy: data.lockedBy });
        s.setFileLockedBy(data.path, data.lockedBy);
      },
    ],

    // ── file contents ──
    [
      ServerEvents.FileContent,
      (data: FileContentPayload) =>
        store().setFileContent(data.path, data.content, data.revision),
    ],
    [
      ServerEvents.FileChanged,
      (data: FileChangedPayload) => store().setFileRevision(data.path, data.revision),
    ],
    [
      // The save acknowledgement. This is what clears the dirty dot — not the
      // keystroke that triggered the save, which is the difference between
      // "I asked" and "it is on disk".
      ServerEvents.FileWritten,
      (data: FileWrittenPayload) => {
        const s = store();
        s.setFileRevision(data.path, data.revision);
        s.markFileDirty(data.path, false);
        // `file:written` is a BROADCAST — everyone in the workspace gets it.
        // Only the person who pressed Ctrl+S wants to be told about it.
        if (data.writtenBy.userId === s.self?.userId) {
          toast.success(`Saved ${data.path.split('/').pop() ?? data.path}`);
        }
      },
    ],
    // ── the file tree ──
    //
    // THE TREE IS PATCHED, NOT REFETCHED. The explorer used to own these three
    // handlers and each one answered with `socket.emit('file:tree', {})` — a
    // full re-listing of the container's filesystem, per event, for every
    // connected client, behind a capped `docker exec` scan. Forty files written
    // by a generation cost every open browser forty complete tree walks, and
    // the tree lost every expanded folder on each one because it was replaced
    // wholesale. The whole tree is asked for ONCE, on join.
    [
      ServerEvents.FileTree,
      (data: FileTreePayload) =>
        store().setFileTree(data.root, data.nodes, data.truncated),
    ],
    [
      ServerEvents.FileCreated,
      (data: FileCreatedPayload) => {
        const s = store();
        s.applyFileCreated(data.path, data.type, data.size);
        // Only for somebody ELSE's file. The old handler toasted for everyone
        // including the actor, so a generation writing forty files produced
        // forty toasts on the machine that asked for them; the file appearing
        // in the tree is the feedback for your own create.
        if (data.createdBy.userId !== s.self?.userId) {
          toast.info(
            `${data.createdBy.username} added ${data.path.split('/').pop() ?? data.path}`,
          );
        }
      },
    ],
    [
      ServerEvents.FileDeleted,
      (data: FileDeletedPayload) => {
        const s = store();
        s.applyFileDeleted(data.path);
        s.dropLocksUnder(data.path);
        for (const path of s.openOrder) {
          if (path === data.path || path.startsWith(`${data.path}/`)) {
            s.closeFile(path);
          }
        }
      },
    ],
    [
      ServerEvents.FileRenamed,
      (data: FileRenamedPayload) => {
        const s = store();
        s.applyFileRenamed(data.from, data.to);
        s.renameLocks(data.from, data.to);
        s.renameOpenFile(data.from, data.to);
      },
    ],
    [
      ServerEvents.FileError,
      (data: FileErrorPayload) =>
        toast.error(`${data.operation}: ${data.message}`),
    ],

    // ── terminals ──
    [
      ServerEvents.TerminalCreated,
      (data: TerminalCreatedPayload) => {
        const s = store();
        s.ensureTerminal(data.terminalId);
        s.setTerminalCwd(data.terminalId, data.cwd);
      },
    ],
    [
      ServerEvents.TerminalOutput,
      (data: TerminalOutputPayload) => {
        const s = store();
        s.ensureTerminal(data.terminalId);
        s.appendTerminalOutput(data.terminalId, data.stream, data.data, data.seq);
      },
    ],
    [
      ServerEvents.TerminalExit,
      (data: TerminalExitPayload) => {
        const s = store();
        s.ensureTerminal(data.terminalId);
        s.setTerminalExit(data.terminalId, data.exitCode);
      },
    ],
    [
      ServerEvents.TerminalCwd,
      (data: TerminalCwdPayload) => store().setTerminalCwd(data.terminalId, data.cwd),
    ],
    [
      ServerEvents.CommandResult,
      (data: CommandResultPayload) => {
        // `command:run` names a command, not a terminal, so its output lands in
        // whichever terminal is in front. `exitCode` is required by the
        // contract — the drift that made every command report success was
        // reading `code` off this frame.
        const s = store();
        const id = s.activeTerminalId ?? DEFAULT_TERMINAL_ID;
        s.ensureTerminal(id);
        if (data.stdout) s.appendTerminalOutput(id, 'stdout', data.stdout);
        if (data.stderr) s.appendTerminalOutput(id, 'stderr', data.stderr);
        s.setTerminalExit(id, data.exitCode);
      },
    ],

    // ── lifecycle ──
    [
      ServerEvents.WorkspaceStatus,
      (data: WorkspaceStatusPayload) =>
        store().setContainerState(data.state, data.previewUrl),
    ],
    [
      ServerEvents.WorkspaceError,
      (data: WorkspaceErrorPayload) => toast.error(`Workspace error: ${data.message}`),
    ],
    [
      ServerEvents.NotepadUpdate,
      (data: NotepadUpdateBroadcastPayload) =>
        store().setNotepad(data.content, data.version),
    ],
  ];

  return handlers;
}

/**
 * Connect to `workspaceId`, join it, and keep the store fed until unmount.
 *
 * Also does the pre-flight `GET /projects/:id`: the container's status decides
 * whether there is anything to connect TO, and opening a socket to an errored
 * workspace only produces a spinner that never resolves.
 */
export function useWorkspaceSocket(workspaceId: string): void {
  const router = useRouter();

  useEffect(() => {
    initEditorTheme();

    const token = getToken();
    if (!token) {
      router.replace('/');
      return;
    }

    let mounted = true;
    let retries = 0;
    let joinTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let socket: Socket | null = null;
    let handlers: Registration[] = [];

    const store = () => useWorkspaceStore.getState();

    const detach = () => {
      if (!socket) return;
      const off = socket.off as unknown as Registrar;
      for (const [event, handler] of handlers) off.call(socket, event, handler);
      handlers = [];
    };

    const connect = async (isRetry = false) => {
      if (!mounted) return;
      store().setConnection(isRetry ? 'reconnecting' : 'connecting');

      try {
        const { project } = await api.get<ProjectResponse>(`/projects/${workspaceId}`);
        if (!mounted) return;

        store().setProject({
          projectId: project.projectId,
          name: project.name,
          teamId: project.teamId,
          type: project.type,
        });

        // No container ⇒ nothing to edit or run. The dashboard already refuses
        // to open an errored project; this covers a shared link straight to the
        // workspace URL.
        if (project.container?.status === 'error') {
          const message =
            project.container.error ||
            'Container setup failed. Please recreate the project.';
          store().setConnection('error', message);
          toast.error(message);
          router.replace('/dashboard');
          return;
        }

        const sock = connectSocket(token);
        socket = sock;
        store().setSocket(sock);

        handlers = buildHandlers();
        const on = sock.on as unknown as Registrar;
        for (const [event, handler] of handlers) on.call(sock, event, handler);

        // Lifecycle handlers are local to this hook — they are not contract
        // events and nothing else listens for them.
        const onConnect = () => {
          // A reconnect has to re-join: the hub's room membership died with the
          // old socket, and every lock with it.
          if (store().connectionId) {
            sock.emit(ClientEvents.WorkspaceJoin, { workspaceId });
          }
        };
        const onDisconnect = () => {
          if (mounted) store().setConnection('reconnecting');
        };
        const onConnectError = (err: { message: string }) => {
          if (!mounted) return;
          store().setConnection('error', err.message);
          toast.error(`Socket error: ${err.message || 'failed to connect'}`);
        };
        const onError = (err: ErrorPayload) => {
          if (joinTimer) clearTimeout(joinTimer);
          toast.error(err.message);
        };

        sock.on('connect', onConnect);
        sock.on('disconnect', onDisconnect);
        sock.on('connect_error', onConnectError);
        sock.on(ServerEvents.Error, onError);
        handlers.push(
          ['connect', onConnect as InboundHandler],
          ['disconnect', onDisconnect as InboundHandler],
          ['connect_error', onConnectError as InboundHandler],
          [ServerEvents.Error, onError as InboundHandler],
        );

        sock.emit(ClientEvents.WorkspaceJoin, { workspaceId });

        // Fail fast rather than spin forever on a hub that accepted the upgrade
        // and then said nothing.
        joinTimer = setTimeout(() => {
          if (!mounted) return;
          if (retries < MAX_JOIN_RETRIES) {
            retries += 1;
            detach();
            disconnectSocket();
            socket = null;
            retryTimer = setTimeout(() => void connect(true), RETRY_DELAY_MS);
          } else {
            store().setConnection(
              'error',
              'Timed out joining the workspace. Refresh to retry.',
            );
            toast.error('Timed out joining the workspace. Refresh to retry.');
          }
        }, JOIN_TIMEOUT_MS);

        // `workspace:joined` is the only frame that means "we are in". Clearing
        // the timer is its job, and it is registered AFTER the timer so there
        // is no window in which a fast join is timed out anyway.
        const stopTimer = () => {
          if (joinTimer) {
            clearTimeout(joinTimer);
            joinTimer = null;
          }
        };
        sock.on(ServerEvents.WorkspaceJoined, stopTimer);
        handlers.push([ServerEvents.WorkspaceJoined, stopTimer as InboundHandler]);
      } catch (err) {
        if (!mounted) return;
        console.error('Failed to initialise workspace:', err);
        if (retries < MAX_JOIN_RETRIES) {
          retries += 1;
          toast.error(`Connection failed. Retrying… (${retries}/${MAX_JOIN_RETRIES})`);
          retryTimer = setTimeout(() => void connect(true), RETRY_DELAY_MS);
        } else {
          store().setConnection('error', 'Failed to load the workspace.');
          toast.error('Failed to load the workspace after several attempts');
        }
      }
    };

    store().reset();
    store().setWorkspaceId(workspaceId);
    void connect();

    return () => {
      mounted = false;
      if (joinTimer) clearTimeout(joinTimer);
      if (retryTimer) clearTimeout(retryTimer);

      // Release every lock this connection holds before dropping the socket —
      // the hub does it on disconnect too, but a clean close is instant and a
      // dropped socket is a heartbeat timeout.
      const { openOrder } = store();
      if (socket) {
        for (const path of openOrder) socket.emit(ClientEvents.FileClose, { path });
      }
      detach();
      disconnectSocket();
      store().reset();
    };
  }, [workspaceId, router]);
}
