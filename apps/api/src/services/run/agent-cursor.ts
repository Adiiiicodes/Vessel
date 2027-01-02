/**
 * THE AGENT'S CURSOR: where a running agent is working, for everybody in the room.
 *
 * A run's frames stream to whoever holds its run id, which in practice is the
 * one tab that started it. A teammate in the same workspace saw nothing until a
 * file changed under them. So the run's writer is wrapped here, and as the
 * agent reads, edits or writes a file, one `agent:cursor` frame is published on
 * the hub's room bus (`hub:room:<workspaceId>`, the channel every hub replica
 * already relays to every socket in the room). The hub needs no code for it.
 *
 * WHAT IT CAN SAY. `read` carries a start line. `edit` carries no line at all,
 * only the text it replaces, so the frame carries the first lines of that text
 * and the browser, which has the file, finds it. `file_write` covers the tools whose
 * arguments are not summarised onto `tool_call` (multiedit, write_files,
 * apply_patch): the path, no line.
 *
 * The run ending (any terminal frame) publishes `active: false`, once. A process
 * that dies before that leaves the caret to the browser's own silence timeout.
 *
 * Fire and forget, like every other frame: a Redis hiccup costs a caret, never
 * the turn.
 */

import {
  STREAM_DONE,
  STREAM_FILE_WRITE,
  STREAM_RUN_CANCELLED,
  STREAM_RUN_COMPLETE,
  STREAM_RUN_ERROR,
  STREAM_TOOL_CALL,
  toWorkspacePath,
} from '../controller/stream-map.js';
import type { TurnFrameWriter } from './thread-turn.types.js';

// A CHECKED MIRROR of the contract, for the reason `stream-map.ts` gives: the API
// image does not carry `@vessel/contract`. `agent-cursor.test.ts` reads the
// contract source and fails if any of these drift from it.
export const CONTRACT_VERSION = 1;
export const SERVER_AGENT_CURSOR = 'agent:cursor';
export interface AgentCursorPayload {
  runId: string;
  startedBy: string;
  active: boolean;
  path?: string;
  activity?: 'read' | 'edit' | 'write';
  line?: number;
  find?: string;
}

/** `origin` on the bus. Must never equal a hub replica's instance id, or that
 *  replica drops the message as its own echo. */
export const AGENT_CURSOR_ORIGIN = 'api:agent-cursor';

const TERMINALS = new Set([STREAM_RUN_COMPLETE, STREAM_RUN_ERROR, STREAM_RUN_CANCELLED, STREAM_DONE]);
const ACTIVITY: Record<string, AgentCursorPayload['activity']> = {
  read: 'read',
  edit: 'edit',
  write: 'write',
};
/** Enough of an `edit`'s old text to find it, and to find the RIGHT place: one
 *  line is often `}`, three rarely repeat. `tool_call` input is cut at 300. */
const MAX_FIND = 200;
const FIND_LINES = 3;

export interface AgentCursorDeps {
  redis: { publish(channel: string, message: string): Promise<unknown> };
  workspaceId: string;
  runId: string;
  userId: string;
  log: { warn(obj: object, msg: string): void };
}

/** The frame a browser gets, in the hub's envelope. */
export function agentCursorMessage(payload: AgentCursorPayload): string {
  return JSON.stringify({
    origin: AGENT_CURSOR_ORIGIN,
    frame: { v: CONTRACT_VERSION, event: SERVER_AGENT_CURSOR, payload, ts: Date.now() },
  });
}

/**
 * Where a frame puts the agent, or null when it says nothing about that.
 * Exported for the test; the wrapper is the only caller.
 */
export function cursorFrom(
  event: string,
  data: unknown,
): Pick<AgentCursorPayload, 'path' | 'activity' | 'line' | 'find'> | null {
  const d = (data ?? {}) as Record<string, unknown>;
  if (event === STREAM_FILE_WRITE) {
    return typeof d.path === 'string' && d.path ? { path: d.path, activity: 'write' } : null;
  }
  if (event !== STREAM_TOOL_CALL) return null;
  const activity = ACTIVITY[String(d.name)];
  const input = (d.input ?? {}) as Record<string, unknown>;
  if (!activity || typeof input.filePath !== 'string' || !input.filePath) return null;
  const path = toWorkspacePath(input.filePath);
  if (activity === 'read') {
    const offset = Number(input.offset);
    return { path, activity, line: Number.isInteger(offset) && offset > 0 ? offset : 1 };
  }
  if (activity === 'edit' && typeof input.oldString === 'string') {
    const lines = input.oldString.split('\n');
    const from = lines.findIndex((l) => l.trim() !== '');
    if (from >= 0) {
      const find = lines.slice(from, from + FIND_LINES).join('\n').slice(0, MAX_FIND);
      return { path, activity, find };
    }
  }
  return { path, activity };
}

export function withAgentCursor(writer: TurnFrameWriter, deps: AgentCursorDeps): TurnFrameWriter {
  const channel = `hub:room:${deps.workspaceId}`;
  let last = '';
  let ended = false;

  const publish = (payload: AgentCursorPayload): void => {
    deps.redis.publish(channel, agentCursorMessage(payload)).catch((err: unknown) => {
      deps.log.warn({ err, runId: deps.runId }, 'agent_cursor_publish_failed');
    });
  };

  return {
    write(event, data) {
      writer.write(event, data);
      if (ended) return;
      if (TERMINALS.has(event)) {
        ended = true;
        if (last) publish({ runId: deps.runId, startedBy: deps.userId, active: false });
        return;
      }
      const at = cursorFrom(event, data);
      if (!at) return;
      // A tool's `pending` and `running` frames, and the `file_write` after an
      // `edit` of the same file, are one move, not three.
      const key = `${at.path}|${at.line ?? ''}|${at.find ?? ''}`;
      if (key === last || (event === STREAM_FILE_WRITE && last.startsWith(`${at.path}|`))) return;
      last = key;
      publish({ runId: deps.runId, startedBy: deps.userId, active: true, ...at });
    },
  };
}
