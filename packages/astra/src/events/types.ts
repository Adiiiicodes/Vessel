// Typed union of every event the host consumes (01 section 2.2, 02 section 1.5). Waves W3/W4 publish these.
// Rule (01 section 2.1.4): the host scopes on top-level `properties.sessionID` only, so every session-scoped
// event carries it at the top level; `file.edited` and `server.*` have none and are always delivered.
import type { AssistantError, MessageInfo, Part, SessionInfo, SessionStatus, Todo } from '../store/model.js';

/**
 * Live code view (flag `sse.toolInputDeltas`): the decoded text of a file while the model streams its `write`, `edit`,
 * `multiedit` or `write_files` call. One entry = one file in the call. Order per entry: `start` (path known; text received
 * earlier follows as a delta), `delta`*, `end`, or `abort` when the call is cut. `seq` is strictly increasing per session.
 * A delta rebuilds the field as `field.slice(0, offset) + text`, so a repeated frame cannot corrupt it.
 */
export interface FileWritingProps {
  sessionID: string;
  callID: string;
  tool: 'write' | 'edit' | 'multiedit' | 'write_files';
  index: number;
  phase: 'start' | 'delta' | 'end' | 'abort';
  seq: number;
  path?: string;
  op?: 'write' | 'edit';
  field?: 'content' | 'oldString' | 'newString';
  offset?: number;
  text?: string;
  /** abort only: `too_large` (entry over its cap) or `cut` (the call ended before the entry closed) */
  reason?: 'too_large' | 'cut';
}

/** Events delivered live only: never kept in the `sse.replayEvents` ring and never given an SSE `id:` line (the client's resume point stays a real event). */
export const EPHEMERAL_EVENTS: ReadonlySet<string> = new Set(['astra.file.writing']);

export interface EventProperties {
  'session.created': { sessionID: string; info: SessionInfo };
  'session.updated': { sessionID: string; info: SessionInfo };
  'session.deleted': { sessionID: string; info: SessionInfo };
  'session.status': { sessionID: string; status: SessionStatus };
  /** Deprecated duplicate of status idle; still published after every `session.status` idle. */
  'session.idle': { sessionID: string };
  /** `sessionID` is optional in the harness; the host then treats the event as its own. */
  'session.error': { sessionID?: string; error?: AssistantError };
  /** Always empty in Astra (snapshots dropped). */
  'session.diff': { sessionID: string; diff: unknown[] };
  'session.compacted': { sessionID: string };
  'message.updated': { sessionID: string; info: MessageInfo };
  'message.removed': { sessionID: string; messageID: string };
  'message.part.updated': { sessionID: string; part: Part; time: number };
  'message.part.delta': { sessionID: string; messageID: string; partID: string; field: string; delta: string };
  'message.part.removed': { sessionID: string; messageID: string; partID: string };
  'permission.asked': {
    id: string;
    sessionID: string;
    permission: string;
    patterns: string[];
    metadata: Record<string, unknown>;
    always: string[];
    tool?: { messageID: string; callID: string };
  };
  'permission.replied': { sessionID: string; requestID: string; reply: 'once' | 'always' | 'reject' };
  'question.asked': { id: string; sessionID: string; questions: unknown[]; tool?: { messageID: string; callID: string } };
  'question.replied': { sessionID: string; requestID: string; answers: unknown[] };
  'question.rejected': { sessionID: string; requestID: string };
  'todo.updated': { sessionID: string; todos: Todo[] };
  'file.edited': { file: string };
  /** vessel: a terminal's process ended (src/pty) */
  'pty.exited': { id: string; exitCode: number };
  'file.watcher.updated': { file: string; event: 'add' | 'change' | 'unlink' };
  'astra.file.writing': FileWritingProps;
  'server.connected': Record<string, never>;
  'server.heartbeat': Record<string, never>;
  'server.instance.disposed': { directory: string };
}

export type EventType = keyof EventProperties;

/** What subscribers receive. `location` is only used for SSE filtering and is never serialised. */
export interface BusEvent<T extends EventType = EventType> {
  id: string;
  type: T;
  properties: EventProperties[T];
  location?: { directory: string };
}

/** The payload written to `GET /event` as `data: <json>`. */
export interface WireEvent {
  id: string;
  type: string;
  properties: unknown;
}

export function toWire(event: { id: string; type: string; properties: unknown }): WireEvent {
  return { id: event.id, type: event.type, properties: event.properties };
}
