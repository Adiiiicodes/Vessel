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
  type AgentCursorPayload,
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
import { useAgentStore } from '@/stores/agent';
import { useWorkspaceStore } from '@/stores/workspace';

/**
 * The `GET /workspaces/:id` body. The route moved in T096; the FIELD names in
 * it have not — `projectId`, `ProjectDetailResponse` — because renaming 2,484
 * identifiers with no runtime effect is a separate task from moving a URL.
 *
 * IT IS THE PROJECT ROW, FLAT. This interface used to declare
 * `{ project: { projectId, name, teamId, type } }` — the shape of an earlier
 * version of this frontend — and the API answers with
 * `{ id, title, status, engine, platform, container:{…}, messages:[…] }` at the
 * top level (`ProjectDetailSchema`, apps/api/…/project.dto.ts). So
 * `const { project } = …` bound `undefined`, `project.projectId` threw a
 * TypeError inside the try, and the catch retried three times before settling on
 * "Failed to load the workspace." — a page that could never open against the
 * real API, and the reason T083–T089 all had to stub this one route.
 *
 * There is deliberately no `teamId` here: the API does not expose one on either
 * the detail or the list response. It is carried as '' rather than invented,
 * and `ProjectMeta.teamId` is only ever written, never read.
 */
interface ProjectDetailResponse {
  id: string;
  title: string;
  status: string;
  /** 'web' | 'mobile' | 'both' | null — which generation engine owns it. */
  engine?: string | null;
  /** Supersedes `engine` post-cutover; the more reliable signal of the two. */
  platform?: string | null;
  container?: {
    status?: string | null;
    previewUrl?: string | null;
    port?: number | null;
  } | null;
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

/** The hub's code for "this workspace has no running container yet". */
const NOT_RUNNING = 'workspace_not_running';
const BOOT_POLL_MS = 3000;
/** Ten minutes: a warm-pool miss can take several. */
const BOOT_POLL_MAX = 200;

function buildHandlers(onNotRunning: () => void): Registration[] {
  const store = () => useWorkspaceStore.getState();

  const handlers: Registration[] = [
    [
      ServerEvents.WorkspaceJoined,
      (data: WorkspaceJoinedPayload) => {
        const s = store();
        s.setIdentity(data.you, data.connectionId);
        s.setParticipants(data.presence);
        s.setLocks(data.locks);
        s.setNotepad(data.notepad.content ?? '', data.notepad.version);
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
          toast.info(`${data.path} is available. Reopen it to take the lock.`);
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
      // The tab opens anyway, read-only, with a banner — an earlier version replaced
      // the whole editor with a full-screen overlay instead, which unmounted
      // Monaco and re-registered all 60 themes when it was dismissed.
      ServerEvents.FileLocked,
      (data: FileLockedPayload) => {
        const s = store();
        s.openFile(data.path, { lockedBy: data.lockedBy });
        s.setFileLockedBy(data.path, data.lockedBy);
      },
    ],

    [
      // Where an agent is working, published by the API for the whole room.
      ServerEvents.AgentCursor,
      (data: AgentCursorPayload) => store().setAgentCursor(data),
    ],
    // ── file contents ──
    [
      ServerEvents.FileContent,
      (data: FileContentPayload) =>
        store().setFileContent(data.path, data.content, data.revision),
    ],
    [
      // Somebody else's KEYSTROKE. `setFileRevision` was here, and recording
      // the revision without the text is what made the editor's content-sync
      // effect flush the edit straight back out — see `applyRemoteEdits`.
      ServerEvents.FileChanged,
      (data: FileChangedPayload) =>
        store().applyRemoteEdits(data.path, data.edits, data.revision),
    ],
    [
      // The save acknowledgement. This is what clears the dirty dot — not the
      // keystroke that triggered the save, which is the difference between
      // "I asked" and "it is on disk".
      ServerEvents.FileWritten,
      (data: FileWrittenPayload) => {
        const s = store();
        // `file:written` is a BROADCAST — everyone in the workspace gets it.
        // Only the person who pressed Ctrl+S wants to be told about it.
        if (data.writtenBy.userId === s.self?.userId) {
          s.setFileRevision(data.path, data.revision);
          s.markFileDirty(data.path, false);
          toast.success(`Saved ${data.path.split('/').pop() ?? data.path}`);
          return;
        }
        // SOMEBODY ELSE'S WRITE: the revision and the clean flag come with the
        // bytes (`file:content`), not before them. Taking the revision early let
        // the editor stamp keystrokes on the OLD text with the NEW revision.
        // And an editor with unsaved text keeps it: the banner offers a reload.
        const open = s.openFiles[data.path];
        if (open?.dirty) {
          useAgentStore.getState().markStale(data.path, '');
          return;
        }

        // SOMEBODY ELSE SAVED A FILE WE HAVE OPEN — T081.
        //
        // The frame carries a size and a revision and NO CONTENT, so a client
        // that recorded the revision and stopped there went on showing text
        // that no longer existed on disk. Two browsers found it: the file in the
        // container changed, both were told, and the observer's editor did not
        // move — and could not be made to, because reopening the tab is a no-op
        // for a file that is already open (`useFileLocks.openFile` returns
        // early), so there was no gesture that fetched it.
        //
        // Asking for the bytes is what closes it. `file:read` needs no lock, and
        // the cost is one read per SAVE per observer — bounded by how often
        // people press Ctrl+S, not by how fast they type.
        //
        // This is not live collaborative editing and is not a substitute for it
        // — `file:change` is answered `not_implemented` by the hub, so a
        // KEYSTROKE still reaches nobody. It is save-granularity sync, which is
        // what this deployment can actually do today.
        if (open) {
          s.socket?.emit(ClientEvents.FileRead, { path: data.path });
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
      (data: FileErrorPayload) => {
        // A brand-new workspace can be joined before its container is claimed.
        // That is a wait, not an error: fetch the tree once it is ready.
        if (data.code === NOT_RUNNING && data.operation === 'tree') {
          onNotRunning();
          return;
        }
        toast.error(`${data.operation}: ${data.message}`);
      },
    ],

    // ── terminals ──
    [
      ServerEvents.TerminalCreated,
      (data: TerminalCreatedPayload) => {
        const s = store();
        s.ensureTerminal(data.terminalId);
        s.setTerminalCwd(data.terminalId, data.cwd);

        // THE PTY EXISTS ONLY NOW, and the first `terminal:resize` was almost
        // certainly sent before it did. The panel asks for a terminal at 80x24
        // because nothing has been laid out yet; xterm mounts, fits to the real
        // box and sends the true size within a few milliseconds; the hub is
        // still inside an agent call or a `docker exec` and answers that resize
        // `not_found`. Nothing retried, so the emulator drew 163 columns for
        // the rest of the session while the process inside the container
        // believed it had 80 — measured, in a browser, by `terminal.spec.ts`.
        //
        // This frame is the hub telling us both that the pty is there and what
        // size it made it, which is the only moment the two can be compared.
        // Emitted directly rather than through `resizeTerminal`, which
        // short-circuits on a size the store already holds — the exact state
        // being repaired here.
        const local = s.terminals[data.terminalId];
        if (local && (local.cols !== data.cols || local.rows !== data.rows)) {
          s.socket?.emit(ClientEvents.TerminalResize, {
            terminalId: data.terminalId,
            cols: local.cols,
            rows: local.rows,
          });
        }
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
      (data: WorkspaceStatusPayload) => {
        const s = store();
        const before = s.containerState;
        s.setContainerState(data.state, data.previewUrl);

        // THE WORKSPACE CAN WAKE UP UNDERNEATH THIS PAGE — T081.
        //
        // Joining a workspace whose container the reaper has stopped makes the
        // hub RESUME it (T073) and answer everything else in the meantime with
        // `workspace_not_running`. The `file:tree` this hook emits on join is
        // one of those: the explorer gets `file:error`, and then nothing ever
        // asks again, because T089 deliberately removed the refetch-per-event
        // that used to re-walk the container's filesystem for every broadcast.
        // The result was an explorer stuck on "Loading files…" over a workspace
        // that was, by then, perfectly awake.
        //
        // A transition INTO `running` is the one moment where asking again
        // cannot become a storm: it happens once per wake, and a workspace that
        // was already running when we joined never takes this branch (the state
        // arrives on `workspace:joined` before any status frame).
        if (data.state === 'running' && before !== 'running') {
          s.socket?.emit(ClientEvents.FileTree, {});
        }
      },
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
 * Also does the pre-flight `GET /workspaces/:id`: the container's status decides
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
    let bootTimer: ReturnType<typeof setTimeout> | null = null;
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
        const detail = await api.get<ProjectDetailResponse>(`/workspaces/${workspaceId}`);
        if (!mounted) return;

        store().setProject({
          projectId: detail.id,
          name: detail.title,
          // Not on the wire. See the note on ProjectDetailResponse.
          teamId: '',
          type: detail.platform ?? detail.engine ?? 'web',
        });

        // No container ⇒ nothing to edit or run. The dashboard already refuses
        // to open an errored project; this covers a shared link straight to the
        // workspace URL.
        if (detail.container?.status === 'error') {
          const message =
            'Container setup failed. Please recreate the project.';
          store().setConnection('error', message);
          toast.error(message);
          router.replace('/dashboard');
          return;
        }

        const sock = connectSocket(token);
        socket = sock;
        store().setSocket(sock);

        // The container may not exist yet on a fresh workspace. Ask the API
        // until the project is ready, then redo what the hub refused. Only
        // the tree and never-created terminals are retried; one wait at a time.
        // ponytail: fixed-interval poll, capped; a hub-pushed status frame for
        // API-side provisioning would replace it.
        // The cap is shared by every wait, and the first check is a tick away,
        // so a workspace the API calls ready but the hub does not (a reaped
        // container the hub is resuming) cannot spin.
        let waitingForBoot = false;
        let bootChecks = 0;
        const onNotRunning = () => {
          if (waitingForBoot) return;
          waitingForBoot = true;
          const check = async () => {
            if (!mounted || bootChecks++ >= BOOT_POLL_MAX) return;
            try {
              const { status } = await api.get<{ status: string }>(
                `/workspaces/${workspaceId}/status`,
              );
              if (!mounted) return;
              if (status === 'failed') return;
              if (status === 'ready' || status === 'ready_with_warnings') {
                waitingForBoot = false;
                const s = store();
                if (!s.treeLoaded) sock.emit(ClientEvents.FileTree, {});
                for (const id of s.terminalOrder) {
                  const t = s.terminals[id];
                  if (t && t.lines.length === 0) {
                    sock.emit(ClientEvents.TerminalCreate, {
                      terminalId: id,
                      cols: t.cols,
                      rows: t.rows,
                      name: t.name,
                    });
                  }
                }
                return;
              }
            } catch {
              // A failed status read is another tick, not a reason to stop.
            }
            bootTimer = setTimeout(() => void check(), BOOT_POLL_MS);
          };
          bootTimer = setTimeout(() => void check(), BOOT_POLL_MS);
        };

        handlers = buildHandlers(onNotRunning);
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
          // One toast, updated in place: each reconnect attempt fails again.
          toast.error(`Socket error: ${err.message || 'failed to connect'}`, {
            id: 'socket-error',
          });
        };
        const onError = (err: ErrorPayload) => {
          if (joinTimer) clearTimeout(joinTimer);
          if (err.code === NOT_RUNNING) {
            onNotRunning();
            return;
          }
          // xterm reports its size as it mounts, which can beat terminal:create
          // to the hub on a booting workspace. A resize of a terminal that does
          // not exist yet is moot: the create carries the size.
          if (err.code === 'not_found' && err.event === 'terminal:resize') return;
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
          toast.error(`The connection failed. Retrying… (${retries}/${MAX_JOIN_RETRIES})`);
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
      if (bootTimer) clearTimeout(bootTimer);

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
