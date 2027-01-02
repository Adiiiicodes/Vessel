// The realtime socket contract.
//
// This is the single vocabulary the browser, the Go hub (apps/hub) and the
// TypeScript API all speak over the workspace WebSocket. It replaces the
// original design, where event NAMES were typed in the frontend with no payloads
// and the payloads were written inline at each `emit` site and never typed, and
// it fixes the drifts that arrangement produced. docs/specs/socket-contract.md carries the old→new name
// table and the framing rules.
//
// THREE THINGS CHANGED FROM THE ORIGINAL DESIGN, DELIBERATELY:
//
// 1. PROJECT → WORKSPACE. The original unit of collaboration was a `project` scoped
//    inside a `team`, and every room was the string `${teamId}-${projectId}`.
//    Vessel's unit is a workspace, and membership is resolved from the JWT at
//    handshake time, so the events carry a `workspaceId` and no `teamId`.
//
// 2. `exitCode`, EVERYWHERE. The old server emitted `code` on `command-result` and
//    `code` on `container-exec-result`, while the frontend's ExecutionResult
//    type read `run.code`; nothing named the field the same way twice and
//    nothing type-checked the difference. Every result-bearing event here uses
//    `exitCode: number`, and it is REQUIRED — an absent exit code renders as a
//    success in every UI that treats it as falsy.
//
// 3. THE NOTEPAD PAYLOAD IS AN OBJECT. `note-update` carried a bare `content`
//    string in each direction with no version and no workspace id, so two
//    people typing produced last-writer-wins with no way for a client to detect
//    that it had lost. It is now `{ workspaceId, content, version, updatedBy }`
//    — the version is what lets a client reject an update older than the one it
//    already applied, which is the whole reason the field exists.
//
// FRAMING. The original server ran Socket.io, which supplied the event name, the room
// fan-out and per-call ack callbacks for free. The new hub is Go with
// `coder/websocket` and speaks plain WebSocket JSON frames, so all three have to
// be in the message itself:
//
//     { "v": 1, "event": "workspace:join", "payload": { … }, "ts": 1756300000000 }
//
// One JSON object per WebSocket text frame, `v` first so a receiver can reject a
// version it does not implement before parsing anything else. There are no ack
// callbacks: every earlier Socket.io `callback(...)` became a named server
// event (`voice:participants`, `voice:mute`, `workspace:status`), because a raw
// WebSocket has no request/response correlation and inventing one for four call
// sites is worse than naming the four replies.

/**
 * Wire version. Bumped ONLY for a breaking change to a payload or a name.
 * A receiver that sees a `v` it does not implement must close the connection
 * rather than guess — see docs/specs/socket-contract.md § Versioning.
 */
export const CONTRACT_VERSION = 1;

// ─────────────────────────────────────────────────────────────────────────────
// Envelope
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The wire frame. Every WebSocket text frame in both directions is exactly one
 * of these, JSON-encoded.
 *
 * `ts` is epoch milliseconds stamped by the SENDER and is advisory: clocks are
 * not synchronised, so it may be used for display and ordering hints but never
 * for conflict resolution (that is what `version`/`revision` fields in the
 * payloads are for).
 */
export interface SocketMessage<T = unknown> {
  v: number;
  event: string;
  payload: T;
  ts?: number;
}

/** A `SocketMessage` narrowed to one known event name and its payload. */
export interface WorkspaceEnvelope<E extends string, P> {
  v: typeof CONTRACT_VERSION;
  event: E;
  payload: P;
  ts?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared value types
// ─────────────────────────────────────────────────────────────────────────────

/** Who did something. `username` is display-only; `userId` is identity. */
export interface ActorRef {
  userId: string;
  username: string;
}

/**
 * One connected participant. `connectionId` is the hub's per-socket id — the
 * replacement for Socket.io's `socket.id`, which voice signalling addressed
 * peers by. A user with two tabs open is two entries with one `userId`.
 */
export interface Presence {
  userId: string;
  username: string;
  connectionId: string;
  joinedAt: number;
}

/** 1-based line, 1-based column — Monaco's convention, which the editor uses. */
export interface Position {
  line: number;
  column: number;
}

export interface Selection {
  start: Position;
  end: Position;
}

/**
 * A single text replacement. `revision` on the containing event is what orders
 * these; an earlier version broadcast whole file contents on every keystroke plus
 * an untyped `diff` field that nothing ever read.
 */
export interface TextEdit {
  start: Position;
  end: Position;
  text: string;
}

export type FileNodeType = 'file' | 'directory';

export type FileEncoding = 'utf8' | 'base64';

export interface FileNode {
  path: string;
  name: string;
  type: FileNodeType;
  size?: number;
  children?: FileNode[];
}

/** An exclusive editing lock on one path, held by one connection. */
export interface FileLock {
  path: string;
  lockedBy: ActorRef;
  connectionId: string;
  acquiredAt: number;
}

export type FileOperation =
  | 'tree'
  | 'read'
  | 'search'
  | 'write'
  | 'create'
  | 'rename'
  | 'delete'
  | 'lock'
  | 'unlock';

/** Why a participant is no longer in the workspace. */
export type LeaveReason = 'left' | 'disconnected' | 'switched-workspace' | 'evicted';

export interface NotepadState {
  content: string;
  version: number;
  updatedBy: string;
}

export interface VoiceParticipant {
  connectionId: string;
  userId: string;
  username: string;
  isMuted: boolean;
}

/**
 * A WebRTC ICE candidate, relayed verbatim. The hub never inspects it — the
 * fields are the browser's `RTCIceCandidateInit`.
 */
export interface IceCandidate {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

/**
 * One ICE server, in the shape `new RTCPeerConnection({ iceServers })` takes.
 *
 * SERVED BY THE HUB, not hardcoded in the client, and that is the whole point.
 * STUN alone cannot connect two peers behind symmetric NAT — most corporate
 * networks, much of mobile carrier NAT — and the fix is a TURN relay, whose
 * credentials cannot live in a frontend bundle. An earlier version hardcoded three
 * public STUN servers in the browser and had no answer for the case where they
 * are not enough.
 */
export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/**
 * Workspace lifecycle. `hibernated` was once `paused` (container kept, stopped)
 * and `stopped` is a real teardown; they were the same event with a different
 * string in an earlier version, which is why the UI could not tell a resumable
 * workspace from a cold one.
 */
export type WorkspaceState =
  | 'starting'
  | 'running'
  | 'hibernating'
  | 'hibernated'
  | 'stopping'
  | 'stopped'
  | 'unassigned'
  | 'error';

// ─────────────────────────────────────────────────────────────────────────────
// Client → Server event names
// ─────────────────────────────────────────────────────────────────────────────

export const ClientEvents = {
  // Session & presence
  WorkspaceJoin: 'workspace:join',
  WorkspaceLeave: 'workspace:leave',
  PresenceList: 'presence:list',

  // Collaboration
  CursorUpdate: 'cursor:update',
  SelectionUpdate: 'selection:update',
  TypingUpdate: 'typing:update',

  // File locking
  FileOpen: 'file:open',
  FileClose: 'file:close',
  FileLock: 'file:lock',
  FileUnlock: 'file:unlock',

  // File tree & contents
  FileTree: 'file:tree',
  FileRead: 'file:read',
  FileWrite: 'file:write',
  FileChange: 'file:change',
  FileCreate: 'file:create',
  FileRename: 'file:rename',
  FileDelete: 'file:delete',
  FileSearch: 'file:search',

  // Terminal
  TerminalCreate: 'terminal:create',
  TerminalInput: 'terminal:input',
  TerminalResize: 'terminal:resize',
  TerminalKill: 'terminal:kill',

  // One-shot command
  CommandRun: 'command:run',

  // Shared notes
  NotepadUpdate: 'notepad:update',

  // Voice signalling
  VoiceJoin: 'voice:join',
  VoiceLeave: 'voice:leave',
  VoiceOffer: 'voice:offer',
  VoiceAnswer: 'voice:answer',
  VoiceIce: 'voice:ice',
  VoiceMute: 'voice:mute',
  VoiceParticipants: 'voice:participants',

  // Workspace lifecycle
  WorkspaceStop: 'workspace:stop',
  WorkspaceResume: 'workspace:resume',
  WorkspaceStatus: 'workspace:status',

  // Assistant
  AssistRequest: 'assist:request',
  AssistCancel: 'assist:cancel',

  // Source control (T109)
  VcsStatus: 'vcs:status',
  VcsDiff: 'vcs:diff',
  VcsStage: 'vcs:stage',
  VcsUnstage: 'vcs:unstage',
  VcsCommit: 'vcs:commit',
  VcsBranches: 'vcs:branches',
  VcsCheckout: 'vcs:checkout',
  VcsPush: 'vcs:push',
} as const;

export type ClientEventName = (typeof ClientEvents)[keyof typeof ClientEvents];

// ─────────────────────────────────────────────────────────────────────────────
// Server → Client event names
// ─────────────────────────────────────────────────────────────────────────────

export const ServerEvents = {
  // Session & presence
  WorkspaceJoined: 'workspace:joined',
  WorkspaceLeft: 'workspace:left',
  PresenceList: 'presence:list',
  PresenceJoined: 'presence:joined',
  PresenceLeft: 'presence:left',

  // Collaboration
  CursorUpdate: 'cursor:update',
  SelectionUpdate: 'selection:update',
  TypingUpdate: 'typing:update',
  /** Where the coding agent is working. Published by the API, relayed by the hub. */
  AgentCursor: 'agent:cursor',

  // File locking
  FileOpened: 'file:opened',
  FileClosed: 'file:closed',
  FileLocked: 'file:locked',
  FileUnlocked: 'file:unlocked',
  FileLocks: 'file:locks',

  // File tree & contents
  FileTree: 'file:tree',
  FileContent: 'file:content',
  FileCreated: 'file:created',
  FileWritten: 'file:written',
  FileRenamed: 'file:renamed',
  FileDeleted: 'file:deleted',
  FileChanged: 'file:changed',
  FileError: 'file:error',
  FileSearchResults: 'file:search:results',

  // Terminal
  TerminalCreated: 'terminal:created',
  TerminalOutput: 'terminal:output',
  TerminalExit: 'terminal:exit',
  TerminalCwd: 'terminal:cwd',

  // One-shot command
  CommandResult: 'command:result',

  // Shared notes
  NotepadUpdate: 'notepad:update',

  // Voice signalling
  VoiceJoined: 'voice:joined',
  VoiceLeft: 'voice:left',
  VoiceOffer: 'voice:offer',
  VoiceAnswer: 'voice:answer',
  VoiceIce: 'voice:ice',
  VoiceMute: 'voice:mute',
  VoiceParticipants: 'voice:participants',

  // Workspace lifecycle
  WorkspaceStatus: 'workspace:status',
  WorkspaceError: 'workspace:error',

  // Assistant
  AssistChunk: 'assist:chunk',
  AssistDone: 'assist:done',
  AssistError: 'assist:error',

  // Source control (T109)
  VcsStatus: 'vcs:status',
  VcsDiff: 'vcs:diff',
  VcsBranches: 'vcs:branches',
  VcsCommitted: 'vcs:committed',
  VcsPushed: 'vcs:pushed',
  VcsChanged: 'vcs:changed',
  VcsError: 'vcs:error',

  // Generic
  Error: 'error',
} as const;

export type ServerEventName = (typeof ServerEvents)[keyof typeof ServerEvents];

// ─────────────────────────────────────────────────────────────────────────────
// Client → Server payloads
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Join a workspace room. No credential here: the JWT is presented at the
 * WebSocket handshake and membership is resolved from it. An earlier version took a
 * `{ teamId, projectId }` pair and re-queried Mongo for membership on every
 * event, which is the check the hub does once, at connect.
 */
export interface WorkspaceJoinPayload {
  workspaceId: string;
}

/** Leave without closing the socket. Releases every lock this connection holds. */
export interface WorkspaceLeavePayload {
  workspaceId: string;
}

/** Ask for the current roster. Answered with `presence:list`. */
export interface PresenceListRequestPayload {
  workspaceId: string;
}

export interface CursorUpdateRequestPayload {
  path: string;
  position: Position;
}

/** `selection: null` clears this user's highlight without moving the caret. */
export interface SelectionUpdateRequestPayload {
  path: string;
  selection: Selection | null;
}

export interface TypingUpdateRequestPayload {
  path: string;
  isTyping: boolean;
}

/** Open a file for editing. Implies a lock request; answered with
 *  `file:opened` on success or `file:locked` when someone else holds it. */
export interface FileOpenPayload {
  path: string;
}

export interface FileClosePayload {
  path: string;
}

/** Explicit lock, without opening. There was no such event before — a lock could only
 *  be acquired as a side effect of `open-file` or `file-edit`. */
export interface FileLockPayload {
  path: string;
}

export interface FileUnlockPayload {
  path: string;
}

/** `path` omitted ⇒ the workspace root. `depth` omitted ⇒ the whole tree. */
export interface FileTreeRequestPayload {
  path?: string;
  depth?: number;
}

export interface FileReadPayload {
  path: string;
  /**
   * Check the disk before answering from the hub's buffer. Sent after the agent
   * reports changing a file that is open, so the reply is the agent's bytes.
   * A buffer whose file was rewritten outside the editor adopts the new bytes
   * and the room gets `file:written`.
   */
  fresh?: boolean;
}

/** Full-content save. `encoding` omitted ⇒ `utf8`. */
export interface FileWritePayload {
  path: string;
  content: string;
  encoding?: FileEncoding;
}

/**
 * An incremental edit to an open file. `revision` is the revision the client
 * had when it produced these edits; the server rejects an edit whose revision
 * is behind the file's current one with `file:error`.
 */
export interface FileChangePayload {
  path: string;
  revision: number;
  edits: TextEdit[];
}

export interface FileCreatePayload {
  path: string;
  type: FileNodeType;
  content?: string;
}

export interface FileRenamePayload {
  from: string;
  to: string;
}

/** `recursive` is required to delete a non-empty directory. */
export interface FileDeletePayload {
  path: string;
  recursive?: boolean;
}

/**
 * Open a pty. `terminalId` is chosen by the CLIENT so it can route output
 * before the server has answered — an earlier version had one implicit terminal per
 * socket and no id at all, which is why a second terminal tab was impossible.
 */
export interface TerminalCreatePayload {
  terminalId: string;
  cols: number;
  rows: number;
  cwd?: string;
  shell?: string;
  /**
   * Display name for the terminal, e.g. the tab label. Optional: `terminalId`
   * identifies a terminal and this names it, and a client with four open needs
   * something other than a uuid to put on a tab.
   */
  name?: string;
  /**
   * When true, ANY member of the workspace may send `terminal:input` to this
   * terminal. Default false: the room always SEES the output, and only the
   * connection that created it may type into it. Resize and kill remain the
   * creator's alone either way — both are destructive to every observer.
   */
  shared?: boolean;
}

export interface TerminalInputPayload {
  terminalId: string;
  data: string;
}

/** No earlier equivalent: commands were exec'd without a tty, so a resize
 *  had nothing to resize and every full-screen program rendered at 80x24. */
export interface TerminalResizePayload {
  terminalId: string;
  cols: number;
  rows: number;
}

/** `signal` omitted ⇒ `SIGINT` (the Ctrl+C the earlier `terminal-kill` sent). */
export interface TerminalKillPayload {
  terminalId: string;
  signal?: string;
}

/**
 * Run one command to completion and report its exit code. This is the
 * non-interactive path — formerly `container-exec` — kept separate from
 * the pty because its result is a value, not a stream.
 */
export interface CommandRunPayload {
  commandId: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

/**
 * Shared-notes update. THE DRIFT FIX: an object, not a bare string.
 * `version` is the version this update is BASED ON plus one; a server that
 * already holds a version >= this one rejects the write with `file:error`
 * rather than silently overwriting.
 */
export interface NotepadUpdatePayload {
  workspaceId: string;
  content: string;
  version: number;
  updatedBy: string;
}

export interface VoiceJoinPayload {
  workspaceId: string;
}

export interface VoiceLeavePayload {
  workspaceId: string;
}

/** WebRTC offer for one peer. `sdp` is the raw session description. */
export interface VoiceOfferPayload {
  targetConnectionId: string;
  sdp: string;
}

export interface VoiceAnswerPayload {
  targetConnectionId: string;
  sdp: string;
}

export interface VoiceIcePayload {
  targetConnectionId: string;
  candidate: IceCandidate;
}

/** Absolute, not a toggle: the earlier `voice-mute-toggle` carried the new
 *  state anyway, and a true toggle desynchronises on a dropped frame. */
export interface VoiceMutePayload {
  isMuted: boolean;
}

export interface VoiceParticipantsRequestPayload {
  workspaceId: string;
}

/** `hibernate` omitted ⇒ true (pause, keep the container). Mirrors the earlier
 *  `stop-container { pause }`, whose default was also pause. */
export interface WorkspaceStopPayload {
  workspaceId: string;
  hibernate?: boolean;
}

export interface WorkspaceResumePayload {
  workspaceId: string;
}

export interface WorkspaceStatusRequestPayload {
  workspaceId: string;
}

/**
 * Which assistant flow a request is. These were three AI socket events
 * — `ai-suggest`, `ai-explain`, `ai-debug-error` — collapsed into one event
 * with a discriminant, because they differ only in the prompt the server
 * builds. Three events meant three payload shapes, three result events, and no
 * shared way to correlate or cancel any of them.
 */
export type AssistKind = 'complete' | 'explain' | 'diagnose';

/** How much explanation `explain` should produce. */
export type ExplainLevel = 'brief' | 'detailed' | 'withExamples';

/**
 * Ask the assistant about the file being edited.
 *
 * NO `workspaceId`: the hub uses the room the connection is in, exactly as
 * `presence:list` does. A client-supplied id would let a member of workspace A
 * spend workspace B's model budget, and the API would authorise it whenever
 * they were a member of both.
 *
 * `content` is the WHOLE file, not a window. The cursor window is cut server
 * side, next to the prompt it feeds and the scrubber that redacts it — which
 * is the only place those three can be kept in step.
 *
 * `cursor` is 1-based, Monaco's convention, and the COLUMN matters: the marker
 * the model sees is spliced at it, so a completion triggered mid-line describes
 * the editing position the user is actually in. Required in practice for
 * `complete`; the other two default to 1:1.
 */
export interface AssistRequestPayload {
  requestId: string;
  kind: AssistKind;
  file: { path: string; language: string };
  content: string;
  cursor: { line: number; col: number };
  /** explain / diagnose: what the user highlighted. */
  selection?: string;
  /** diagnose: REQUIRED. The error being asked about. */
  errorText?: string;
  /** Must be one of the models the deployment configures; anything else is refused. */
  model?: string;
  /** explain only. */
  level?: ExplainLevel;
}

/**
 * Stop a request that is still streaming.
 *
 * A stale id is a no-op, not an error: a `done` in flight crossing a cancel is
 * normal. Sending a NEW request of the same `kind` cancels the previous one
 * implicitly, which is what a completion firing on keystrokes relies on.
 */
export interface AssistCancelPayload {
  requestId: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Server → Client payloads
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The join acknowledgement, and the client's whole initial state: who else is
 * here, what is locked, and the current notepad. An earlier version needed four events
 * for this (`joined-project`, `active-locks`, `container-status`, plus the
 * notes riding on `joined-project`) and they could arrive in any order.
 */
export interface WorkspaceJoinedPayload {
  workspaceId: string;
  connectionId: string;
  you: ActorRef;
  presence: Presence[];
  locks: FileLock[];
  notepad: NotepadState;
  state: WorkspaceState;
}

export interface WorkspaceLeftPayload {
  workspaceId: string;
  reason: LeaveReason;
}

export interface PresenceListPayload {
  workspaceId: string;
  presence: Presence[];
}

export interface PresenceJoinedPayload {
  workspaceId: string;
  presence: Presence;
}

export interface PresenceLeftPayload {
  workspaceId: string;
  userId: string;
  connectionId: string;
  reason: LeaveReason;
}

export interface CursorUpdateBroadcastPayload {
  userId: string;
  username: string;
  connectionId: string;
  path: string;
  position: Position;
}

/**
 * Where a running agent is reading or editing, for everybody in the room.
 *
 * The API publishes it straight onto the hub's room bus as the run's tool calls
 * happen, so it reaches every member whether or not the person who started the
 * run still has a tab open. `active: false` is the run ending: drop the caret.
 */
export interface AgentCursorPayload {
  runId: string;
  /** The user who started the run. */
  startedBy: string;
  active: boolean;
  /** Workspace-relative path. Absent when `active` is false. */
  path?: string;
  activity?: 'read' | 'edit' | 'write';
  /** 1-based line, when the tool said where (a `read` with an offset). */
  line?: number;
  /** Text to find in the file when it did not (the first line an `edit` replaces). */
  find?: string;
}

export interface SelectionUpdateBroadcastPayload {
  userId: string;
  username: string;
  connectionId: string;
  path: string;
  selection: Selection | null;
}

export interface TypingUpdateBroadcastPayload {
  userId: string;
  username: string;
  connectionId: string;
  path: string;
  isTyping: boolean;
}

export interface FileOpenedPayload {
  path: string;
  lock: FileLock;
}

export interface FileClosedPayload {
  path: string;
  userId: string;
  connectionId: string;
}

/**
 * The locked-notice: sent ONLY to the connection that asked for a file someone
 * else holds. `message` is pre-rendered for display; `lockedBy` is what a
 * client should key off.
 */
export interface FileLockedPayload {
  path: string;
  lockedBy: ActorRef;
  acquiredAt: number;
  message: string;
}

export interface FileUnlockedPayload {
  path: string;
  userId: string;
  connectionId: string;
}

/** The full lock table, broadcast whenever it is rebuilt (join, reconnect). */
export interface FileLocksPayload {
  workspaceId: string;
  locks: FileLock[];
}

export interface FileTreePayload {
  root: string;
  nodes: FileNode[];
  /**
   * The listing hit a cap and is INCOMPLETE — the entry cap (5000) or the depth
   * cap, or the in-container scan was killed by its own timeout. Optional, so
   * this is a minor change under §6; present because the alternative is a file
   * explorer that quietly stops showing files and gives a client no way to know.
   */
  truncated?: boolean;
}

/**
 * A project-wide text search (T091). Served by ripgrep inside the workspace
 * container — through the agent's `GET /find` when the request is one that
 * endpoint can express, and through `docker exec rg` otherwise.
 */
export interface FileSearchPayload {
  /** What to look for. Empty is refused rather than answered with everything. */
  query: string;
  /** Restrict to files matching this glob, e.g. `*.ts` or `src/**`. */
  includeGlob?: string;
  /** Skip files matching this glob. The workspace's own exclusions (node_modules,
   *  .git, dist, …) are applied by the server regardless and cannot be turned off. */
  excludeGlob?: string;
  /** Default false: a search box is case-insensitive until you say otherwise. */
  caseSensitive?: boolean;
  /** Treat `query` as a regular expression. Default false — a user typing
   *  `foo.bar()` means those characters, which is what every editor's find
   *  widget assumes. */
  regex?: boolean;
  /** Cap the reply. Clamped to the server's own cap of 500. */
  maxResults?: number;
}

/** One match. `line` and `column` are 1-based, and `column` counts CHARACTERS. */
export interface FileSearchMatch {
  /** Workspace-relative, never absolute — it is what `file:read` accepts. */
  path: string;
  line: number;
  column: number;
  /** The whole matched line, truncated from the end at 400 characters. */
  preview: string;
}

export interface FileSearchResultsPayload {
  /** Echoed back, so a client that debounces can drop a stale reply. */
  query: string;
  results: FileSearchMatch[];
  /** The answer hit the cap and there were more. */
  truncated: boolean;
  durationMs: number;
}

export interface FileContentPayload {
  path: string;
  content: string;
  encoding: FileEncoding;
  size: number;
  mimeType: string;
  revision: number;
}

export interface FileCreatedPayload {
  path: string;
  type: FileNodeType;
  size: number;
  createdBy: ActorRef;
}

export interface FileWrittenPayload {
  path: string;
  size: number;
  revision: number;
  writtenBy: ActorRef;
}

export interface FileRenamedPayload {
  from: string;
  to: string;
  renamedBy: ActorRef;
}

export interface FileDeletedPayload {
  path: string;
  type: FileNodeType;
  deletedBy: ActorRef;
}

/**
 * An edit made by someone else. `revision` is the file's revision AFTER these
 * edits, so a client applies them iff `revision === local + 1` and otherwise
 * re-reads the file.
 */
export interface FileChangedPayload {
  path: string;
  revision: number;
  edits: TextEdit[];
  userId: string;
  connectionId: string;
}

/** `path` is null for operations that name no single path (e.g. `tree`). */
export interface FileErrorPayload {
  operation: FileOperation;
  path: string | null;
  code: string;
  message: string;
}

export interface TerminalCreatedPayload {
  terminalId: string;
  cwd: string;
  cols: number;
  rows: number;
  /** Echoed from `terminal:create`. */
  name?: string;
  /** Echoed from `terminal:create`, so a client knows whether its input box is
   *  enabled for a terminal somebody else opened. */
  shared?: boolean;
}

/**
 * A chunk of pty output. `seq` is per-terminal and monotonic so a client can
 * detect a gap; an earlier version emitted raw chunks with no ordering information at
 * all, and interleaved them from two code paths.
 */
export interface TerminalOutputPayload {
  terminalId: string;
  stream: 'stdout' | 'stderr';
  data: string;
  seq: number;
}

/** The pty is gone. `signal` is set instead of a meaningful exitCode when the
 *  process was killed; `exitCode` is -1 in that case, never absent. */
export interface TerminalExitPayload {
  terminalId: string;
  exitCode: number;
  signal: string | null;
}

export interface TerminalCwdPayload {
  terminalId: string;
  cwd: string;
}

/**
 * The result of `command:run`. THE DRIFT FIX: `exitCode`, required, on the one
 * event that reports it — `command-result` said `code`, `container-exec-result`
 * said `code`, and the frontend's ExecutionResult read `run.code`.
 */
export interface CommandResultPayload {
  commandId: string;
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  cwd: string;
  durationMs: number;
}

/** Same shape in both directions, so a client can echo what it applied. */
export interface NotepadUpdateBroadcastPayload {
  workspaceId: string;
  content: string;
  version: number;
  updatedBy: string;
}

export interface VoiceJoinedPayload {
  workspaceId: string;
  participant: VoiceParticipant;
}

export interface VoiceLeftPayload {
  workspaceId: string;
  connectionId: string;
  userId: string;
}

export interface VoiceOfferBroadcastPayload {
  fromConnectionId: string;
  fromUserId: string;
  fromUsername: string;
  sdp: string;
}

export interface VoiceAnswerBroadcastPayload {
  fromConnectionId: string;
  fromUserId: string;
  fromUsername: string;
  sdp: string;
}

export interface VoiceIceBroadcastPayload {
  fromConnectionId: string;
  candidate: IceCandidate;
}

export interface VoiceMuteBroadcastPayload {
  connectionId: string;
  userId: string;
  isMuted: boolean;
}

/**
 * Replaces the earlier `voice-get-participants` ack callback.
 *
 * `iceServers` is OPTIONAL — a minor change under §6 of socket-contract.md, and
 * one a client that ignores it is unaffected by (§1 rule 3). It rides on this
 * event rather than one of its own because this is already the frame a client
 * waits for before it constructs an RTCPeerConnection, so the configuration
 * arrives exactly when it is needed and a roster re-request refreshes it.
 */
export interface VoiceParticipantsPayload {
  workspaceId: string;
  participants: VoiceParticipant[];
  iceServers?: IceServer[];
}

export interface WorkspaceStatusPayload {
  workspaceId: string;
  state: WorkspaceState;
  previewUrl: string | null;
  updatedAt: number;
  /**
   * Who caused it, when somebody did. The same frame is produced by a person
   * pressing stop, by the resume the hub starts when somebody opens a
   * hibernated workspace, and by the poll that watches a container settle;
   * without this a client cannot say "Alex hibernated this workspace" and
   * cannot tell whether the spinner it should show is its own. Absent means
   * nobody asked — the hub observed the change.
   */
  actedBy?: ActorRef;
}

export interface WorkspaceErrorPayload {
  workspaceId: string;
  code: string;
  message: string;
  /**
   * The client event that caused it, and whether sending it again could ever
   * work — the two fields §2 adds to the generic `error` and this one was
   * missing. A client with a stop and a resume in flight cannot otherwise tell
   * which refused, or tell "you are not a member" from "the workspace service
   * did not answer".
   */
  event?: string;
  retryable?: boolean;
}

/** One delta of the assistant's answer. Many per request, in order. */
export interface AssistChunkPayload {
  requestId: string;
  text: string;
}

/** The provider's own billed usage, as written to the ledger. */
export interface AssistUsage {
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

/**
 * The assistant finished. `model` is what actually answered, which is not
 * always what was asked for, and `usage` is the row this call wrote to
 * `llm_call_events` — the accounting an earlier version had none of.
 */
export interface AssistDonePayload {
  requestId: string;
  usage: AssistUsage;
  model: string;
}

/**
 * The assistant failed, or was cancelled.
 *
 * EXACTLY ONE terminal frame per request — this or `assist:done`, never both
 * and never neither — so a client can free the request's state without a
 * timeout. `code` is the provider-level union the API already uses (`timeout`,
 * `rate_limited`, `upstream_error`, …) plus the hub's own `cancelled`,
 * `not_found`, `invalid_payload`, `provider_not_configured`,
 * `model_not_allowed`, `unavailable` and `internal`.
 */
export interface AssistErrorPayload {
  requestId: string;
  code: string;
  message: string;
}

/**
 * The catch-all failure. `event` names the client event that caused it when
 * there was one. `retryable` is the field an earlier version never had: every failure
 * arrived as `{ message: string }` and a client could not tell "join a
 * workspace first" from "you are not a member".
 */
export interface ErrorPayload {
  code: string;
  message: string;
  event?: string;
  retryable: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Source control (T109)
//
// SERVED BY `git` INSIDE THE WORKSPACE CONTAINER, not by the agent. The
// workspace agent has a `/vcs` group, and it is deliberately not used: its
// `FileStatus` schema is `{file, additions, deletions, status}` with no index
// field at all, and its diff is `git diff HEAD` — the index and the worktree
// merged. Relaying to it would answer a SPLIT question with a MERGED answer.
// apps/hub/internal/vcs/vcs.go carries the full argument.
//
// THE PUSH IS THE ONE EVENT THE HUB DOES NOT PERFORM. It forwards to the API,
// which owns the GitHub token layer and runs the pre-push secret scan; the hub
// holds no credential and relays the result. See `VcsErrorPayload.findings`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What happened to one path.
 *
 * `untracked` is its own state rather than an `added` with a flag, because git
 * treats an untracked file as absent from the index entirely — a UI that grouped
 * it with a staged addition would offer "unstage" for a file that was never
 * staged. `conflicted` is likewise neither staged nor unstaged: it has to be
 * resolved before either verb means anything.
 */
export type VcsFileState =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'untracked'
  | 'conflicted';

/** One changed path. */
export interface VcsChange {
  /** Workspace-relative, never absolute — the spelling `file:read` accepts. */
  path: string;
  state: VcsFileState;
  /** Where a rename or a copy came from. Absent otherwise. */
  from?: string;
}

/** Which `vcs:*` operation a frame is about. */
export type VcsOperation =
  | 'status'
  | 'diff'
  | 'stage'
  | 'unstage'
  | 'commit'
  | 'branches'
  | 'checkout'
  | 'push';

// ── Client → server ──────────────────────────────────────────────────────────

/** Ask for the working tree. Answered with `vcs:status`, to the asker only. */
export interface VcsStatusRequestPayload {
  workspaceId: string;
}

/**
 * One path's patch. `staged: true` asks the INDEX (`git diff --cached`) and the
 * default asks the WORKING TREE (`git diff`); a file can have both at once and
 * the two are different diffs, which is why this is a flag and not a mode.
 */
export interface VcsDiffRequestPayload {
  workspaceId: string;
  path: string;
  staged?: boolean;
}

/** Add paths to the index. An explicit list — there is no "stage everything"
 *  event, because the client already knows every path it is showing. */
export interface VcsStagePayload {
  workspaceId: string;
  paths: string[];
}

export interface VcsUnstagePayload {
  workspaceId: string;
  paths: string[];
}

/**
 * Commit the index.
 *
 * NO AUTHOR FIELD, deliberately. The server attributes the commit to the
 * CONNECTED USER — their handle and the email on their profile — and falls back
 * to `vessel <agent@vessel.local>` when the profile carries no address. A client
 * that could name the author could name somebody else.
 */
export interface VcsCommitPayload {
  workspaceId: string;
  message: string;
}

export interface VcsBranchesRequestPayload {
  workspaceId: string;
}

/** Switch branches. `create: true` is `git switch -c`. */
export interface VcsCheckoutPayload {
  workspaceId: string;
  branch: string;
  create?: boolean;
}

/** Push. Both fields default server-side to the branch's own upstream. */
export interface VcsPushRequestPayload {
  workspaceId: string;
  remote?: string;
  branch?: string;
}

// ── Server → client ──────────────────────────────────────────────────────────

/**
 * The working tree, split the way git splits it.
 *
 * THREE LISTS, NOT ONE WITH A FLAG. A path can be in `staged` AND in `unstaged`
 * at once — stage a file, edit it again, and the index and the worktree disagree
 * about it. A single list with a boolean cannot describe that, and a client
 * built on one shows the second edit as if it were already staged.
 */
export interface VcsStatusPayload {
  workspaceId: string;
  /** False when `/app` is not a git repository. The other fields are then empty
   *  rather than absent, and this is a state to render, not an error. */
  repository: boolean;
  /** The current branch, or null on a detached HEAD. */
  branch: string | null;
  /** `origin/main`, or null when the branch tracks nothing. */
  upstream: string | null;
  /** Commits this branch has that its upstream does not. 0 with no upstream. */
  ahead: number;
  behind: number;
  /** True before the first commit — git calls it `(initial)`. */
  unborn: boolean;
  staged: VcsChange[];
  unstaged: VcsChange[];
  untracked: VcsChange[];
  /** A list hit the server's cap and there were more. */
  truncated: boolean;
  durationMs: number;
}

export interface VcsDiffPayload {
  workspaceId: string;
  path: string;
  staged: boolean;
  /** A unified diff, git's own output. Empty means no change on this side. */
  diff: string;
  /** True when git reported the file as binary; `diff` is then its one-liner. */
  binary: boolean;
  /** The patch hit the server's size cap and was cut. */
  truncated: boolean;
}

/** One local branch. Remote-tracking refs are NOT listed: nobody can commit to
 *  one, and offering it would detach the HEAD of whoever picked it. */
export interface VcsBranch {
  name: string;
  current: boolean;
  upstream: string | null;
}

export interface VcsBranchesPayload {
  workspaceId: string;
  branches: VcsBranch[];
  /** The branch HEAD is on, or null on a detached HEAD. */
  current: string | null;
}

/** Broadcast to the whole room after a commit, because the sha and the subject
 *  are what a collaborator needs and four peers each running `git log` for one
 *  fact the server already holds is four container executions. */
export interface VcsCommittedPayload {
  workspaceId: string;
  sha: string;
  subject: string;
  /** `Name <email>`, as git recorded it. */
  author: string;
  /** `profile` when it came from the committer's account, `default` when it did
   *  not — so a reader can tell an attributed commit from a fallback one. */
  authorSource: 'profile' | 'default';
  filesChanged: number;
  by: ActorRef;
}

/** One thing the API's pre-push scan found. `preview` is REDACTED and never
 *  carries the matched value — a scan whose report is itself a leak is worse
 *  than no scan. */
export interface VcsSecretFinding {
  path: string;
  line: number;
  /** The rule that fired, e.g. `private_key`, `github_token`, `env_assignment`. */
  rule: string;
  preview: string;
}

export interface VcsPushedPayload {
  workspaceId: string;
  remote: string;
  branch: string;
  /** The ref that moved on the remote, e.g. `refs/heads/main`. */
  remoteRef: string;
  sha: string;
  forced: boolean;
  /** How many changed files the pre-push scan read. Reported so a push that
   *  scanned nothing is visible rather than reassuring. */
  scanned: number;
  by: ActorRef;
}

/**
 * Something changed the repository. Broadcast after every mutation, to the
 * WHOLE room including the actor.
 *
 * Including the actor is the opposite of `file:changed`, which excludes its
 * sender because an echo would apply the same keystroke twice. This frame
 * carries no state to apply — only "ask again" — so excluding the actor would
 * give a client two refresh paths and let the rarer one rot.
 */
export interface VcsChangedPayload {
  workspaceId: string;
  operation: VcsOperation;
  by: ActorRef;
}

/**
 * A refusal, to the requester alone.
 *
 * Its own event rather than `file:error`: a source-control refusal is not a
 * filesystem one, its `operation` vocabulary is different, and `SECRET_DETECTED`
 * carries a findings list that `file:error`'s shape has nowhere to put. And a
 * refusal names files and line numbers in somebody's working tree — broadcasting
 * it would tell the room what a colleague nearly pushed.
 */
export interface VcsErrorPayload {
  operation: VcsOperation;
  /** Stable, e.g. `not_a_repository`, `nothing_staged`, `invalid_branch`,
   *  `SECRET_DETECTED`, `GITHUB_NOT_CONFIGURED`. */
  code: string;
  message: string;
  /** Present ONLY on `SECRET_DETECTED`. A clean scan produces `vcs:pushed`. */
  findings?: VcsSecretFinding[];
  retryable: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Name → payload maps
// ─────────────────────────────────────────────────────────────────────────────

export type ClientPayloads = {
  'workspace:join': WorkspaceJoinPayload;
  'workspace:leave': WorkspaceLeavePayload;
  'presence:list': PresenceListRequestPayload;
  'cursor:update': CursorUpdateRequestPayload;
  'selection:update': SelectionUpdateRequestPayload;
  'typing:update': TypingUpdateRequestPayload;
  'file:open': FileOpenPayload;
  'file:close': FileClosePayload;
  'file:lock': FileLockPayload;
  'file:unlock': FileUnlockPayload;
  'file:tree': FileTreeRequestPayload;
  'file:read': FileReadPayload;
  'file:write': FileWritePayload;
  'file:change': FileChangePayload;
  'file:create': FileCreatePayload;
  'file:rename': FileRenamePayload;
  'file:delete': FileDeletePayload;
  'file:search': FileSearchPayload;
  'terminal:create': TerminalCreatePayload;
  'terminal:input': TerminalInputPayload;
  'terminal:resize': TerminalResizePayload;
  'terminal:kill': TerminalKillPayload;
  'command:run': CommandRunPayload;
  'notepad:update': NotepadUpdatePayload;
  'voice:join': VoiceJoinPayload;
  'voice:leave': VoiceLeavePayload;
  'voice:offer': VoiceOfferPayload;
  'voice:answer': VoiceAnswerPayload;
  'voice:ice': VoiceIcePayload;
  'voice:mute': VoiceMutePayload;
  'voice:participants': VoiceParticipantsRequestPayload;
  'workspace:stop': WorkspaceStopPayload;
  'workspace:resume': WorkspaceResumePayload;
  'workspace:status': WorkspaceStatusRequestPayload;
  'assist:request': AssistRequestPayload;
  'assist:cancel': AssistCancelPayload;
  'vcs:status': VcsStatusRequestPayload;
  'vcs:diff': VcsDiffRequestPayload;
  'vcs:stage': VcsStagePayload;
  'vcs:unstage': VcsUnstagePayload;
  'vcs:commit': VcsCommitPayload;
  'vcs:branches': VcsBranchesRequestPayload;
  'vcs:checkout': VcsCheckoutPayload;
  'vcs:push': VcsPushRequestPayload;
};

export type ServerPayloads = {
  'workspace:joined': WorkspaceJoinedPayload;
  'workspace:left': WorkspaceLeftPayload;
  'presence:list': PresenceListPayload;
  'presence:joined': PresenceJoinedPayload;
  'presence:left': PresenceLeftPayload;
  'cursor:update': CursorUpdateBroadcastPayload;
  'selection:update': SelectionUpdateBroadcastPayload;
  'typing:update': TypingUpdateBroadcastPayload;
  'agent:cursor': AgentCursorPayload;
  'file:opened': FileOpenedPayload;
  'file:closed': FileClosedPayload;
  'file:locked': FileLockedPayload;
  'file:unlocked': FileUnlockedPayload;
  'file:locks': FileLocksPayload;
  'file:tree': FileTreePayload;
  'file:content': FileContentPayload;
  'file:created': FileCreatedPayload;
  'file:written': FileWrittenPayload;
  'file:renamed': FileRenamedPayload;
  'file:deleted': FileDeletedPayload;
  'file:changed': FileChangedPayload;
  'file:error': FileErrorPayload;
  'file:search:results': FileSearchResultsPayload;
  'terminal:created': TerminalCreatedPayload;
  'terminal:output': TerminalOutputPayload;
  'terminal:exit': TerminalExitPayload;
  'terminal:cwd': TerminalCwdPayload;
  'command:result': CommandResultPayload;
  'notepad:update': NotepadUpdateBroadcastPayload;
  'voice:joined': VoiceJoinedPayload;
  'voice:left': VoiceLeftPayload;
  'voice:offer': VoiceOfferBroadcastPayload;
  'voice:answer': VoiceAnswerBroadcastPayload;
  'voice:ice': VoiceIceBroadcastPayload;
  'voice:mute': VoiceMuteBroadcastPayload;
  'voice:participants': VoiceParticipantsPayload;
  'workspace:status': WorkspaceStatusPayload;
  'workspace:error': WorkspaceErrorPayload;
  'assist:chunk': AssistChunkPayload;
  'assist:done': AssistDonePayload;
  'assist:error': AssistErrorPayload;
  'vcs:status': VcsStatusPayload;
  'vcs:diff': VcsDiffPayload;
  'vcs:branches': VcsBranchesPayload;
  'vcs:committed': VcsCommittedPayload;
  'vcs:pushed': VcsPushedPayload;
  'vcs:changed': VcsChangedPayload;
  'vcs:error': VcsErrorPayload;
  error: ErrorPayload;
};

/** Fully-typed frames — the discriminated unions a handler switches on. */
export type ClientEnvelope = {
  [E in ClientEventName]: WorkspaceEnvelope<E, ClientPayloads[E]>;
}[ClientEventName];

export type ServerEnvelope = {
  [E in ServerEventName]: WorkspaceEnvelope<E, ServerPayloads[E]>;
}[ServerEventName];

// ─────────────────────────────────────────────────────────────────────────────
// Compile-time coverage guards
//
// A payload map is only a contract if it covers exactly the event list. These
// fail the build if a name is added to one and not the other — which is the
// single most likely way this file rots, and exactly what went wrong in the
// source (message.ts listed names the backend had stopped emitting).
// ─────────────────────────────────────────────────────────────────────────────

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

const _clientPayloadsCoverEveryClientEvent: Exact<ClientEventName, keyof ClientPayloads> = true;
const _serverPayloadsCoverEveryServerEvent: Exact<ServerEventName, keyof ServerPayloads> = true;

void _clientPayloadsCoverEveryClientEvent;
void _serverPayloadsCoverEveryServerEvent;
