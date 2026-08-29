// stream-map.ts — opencode's event stream, in the STREAM CONTRACT's vocabulary.
//
// `event-map.ts` is the other half of this pair and neither replaces the other.
// That one speaks the ENGINE's historical vocabulary — `agent_progress`,
// `tool_call` twice, `agent_error` — because the generation routes and the
// frontend that grew against them still do, and renaming those in place would
// be a wire break for a client nobody has migrated yet. This one speaks
// `packages/contract/src/events/stream.ts`, which is what the agent panel and
// every new surface are written against.
//
// THE THREE DIFFERENCES THAT MATTER, all of them named in the contract:
//
//  1. A START AND A RESULT ARE DIFFERENT EVENTS. opencode re-emits the same
//     `tool` part as its state advances, so the engine vocabulary sends a
//     second `tool_call` whose `state.status` happens to be `completed` and a
//     client can only tell the two apart by remembering the previous frame.
//     Here a finished call is a `tool_result`, with the duration and the error
//     the old shape had nowhere to put.
//
//  2. `callId` IS CARRIED. `part.callID` exists on every tool part and was
//     simply not forwarded, so a client had to pair a start with a result by
//     tool name and arrival order — which is correct exactly until two tools
//     run at once, which is the normal case for a model that batches reads.
//
//  3. REASONING IS ITS OWN EVENT. `thinking` rather than an `agent_progress`
//     with the text buried at `data.thinking`.
//
// WHAT THIS DELIBERATELY DOES NOT EMIT:
//
//  • `cost_update`. The contract says the figure is CUMULATIVE, and a
//    `step-finish` part carries one step. Only the driver holds the running
//    total (the spend watchdog IS that total, and it is the number the cap is
//    enforced against), so the driver emits it and this mapper stays pure.
//    Emitting a per-step figure under a cumulative name is the exact bug
//    `run-cost.ts` was written to fix.
//  • the terminals — `run_complete` / `run_error` / `run_cancelled` / `done`.
//    They carry a `runId` this module has never heard of, and the outcome is
//    a judgement about the whole turn rather than a translation of one event.
//  • `file.watcher.updated`. The engine map forwards it; this one does not, and
//    that is not an oversight. The watcher fires for every write anywhere under
//    the workspace, which during a live dev server means `.next/` churn — tens
//    of thousands of frames that are not the agent's edits, against a stream
//    whose durable log is capped at 5,000 events per run. `file.edited` and the
//    write tools' own completions are the agent's actual changes.
//
// Pure and total: no clock, no I/O, no state. An event it does not recognise
// yields `[]`, never a throw, because a turn that did real work must not fail
// on the shape of one frame.

import type { AstraEvent } from './types.js';
import { WRITE_TOOLS, extractPath } from './event-map.js';
import { buildFilePatch } from './file-patch.js';

/**
 * The contract's event names, spelled here rather than imported.
 *
 * `apps/api` does not depend on `@vessel/contract` — the API image is built by
 * esbuild from `apps/api` alone and taking the dependency would put a second
 * workspace package in that build for four string literals. The names are
 * pinned to the contract by `stream-map.test.ts`, which reads
 * `packages/contract/src/events/stream.ts` and asserts every name below appears
 * in it, so the copy cannot drift silently the way `file:writen` did in the
 * hub. Source of truth is the contract; this is a checked mirror.
 */
export const STREAM_THINKING = 'thinking';
export const STREAM_LOG = 'log';
export const STREAM_TOOL_CALL = 'tool_call';
export const STREAM_TOOL_RESULT = 'tool_result';
export const STREAM_FILE_WRITE = 'file_write';
export const STREAM_FILE_PATCH = 'file_patch';
export const STREAM_COST_UPDATE = 'cost_update';
export const STREAM_PLAN_READY = 'plan_ready';
export const STREAM_RUN_START = 'run_start';
export const STREAM_STATUS = 'status';
export const STREAM_RUN_COMPLETE = 'run_complete';
export const STREAM_RUN_ERROR = 'run_error';
export const STREAM_RUN_CANCELLED = 'run_cancelled';
export const STREAM_DONE = 'done';

/** Which lane produced the frame. `StreamEngine` in the contract. */
export const STREAM_ENGINE = 'astra';

/** One translated frame, ready for the SSE writer to stamp with an id. */
export interface StreamFrame {
  event: string;
  data: Record<string, unknown>;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** The in-container worktree every path on this lane is reported relative to. */
export const DEFAULT_WORKSPACE_ROOT = '/app';

/**
 * A path as the WORKSPACE sees it, not as the container does.
 *
 * opencode reports absolute in-container paths (`/app/app/layout.tsx`) because
 * that is what it opened. Every other surface a client pairs this with is
 * workspace-relative — the file API, the editor's tab ids, and the agent's own
 * session diff, which returns `app/layout.tsx` — so a panel receiving the
 * container form had to strip `/app/` itself and the two halves of an undo
 * disagreed about what a file was called. One form on this lane, chosen to be
 * the one everything else already uses.
 *
 * A path outside the worktree is returned UNCHANGED and still absolute, which
 * is the honest answer: it is not a file in this workspace, and making it look
 * like one would point an editor at something that does not exist.
 */
export function toWorkspacePath(path: string, root: string = DEFAULT_WORKSPACE_ROOT): string {
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/**
 * How much of a tool's arguments the stream carries.
 *
 * THE `write` TOOL'S INPUT IS THE WHOLE FILE. Forwarding it verbatim would put
 * a copy of every generated file on the event stream, into the Redis replay
 * buffer and into `generation_events` — where a single row is truncated at 64KB
 * anyway, so the large ones would arrive corrupted rather than large. The panel
 * needs to say WHICH file is being written, not what is in it; the file itself
 * is one `GET` away through the workspace file API.
 *
 * Eight keys, 300 characters each, strings and finite numbers and booleans
 * only. Enough for `filePath`, a `bash` command line, a `grep` pattern — the
 * things a user reads to know what the agent is doing.
 */
export const MAX_TOOL_INPUT_KEYS = 8;
export const MAX_TOOL_INPUT_VALUE_CHARS = 300;

export function summariseToolInput(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const out: Record<string, unknown> = {};
  let kept = 0;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (kept >= MAX_TOOL_INPUT_KEYS) break;
    if (typeof value === 'string') {
      out[key] =
        value.length > MAX_TOOL_INPUT_VALUE_CHARS
          ? `${value.slice(0, MAX_TOOL_INPUT_VALUE_CHARS)}…`
          : value;
      kept += 1;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
      kept += 1;
    }
    // Objects and arrays are dropped rather than walked: the one that matters
    // is `attachments`, and nothing renders it.
  }
  return kept > 0 ? out : undefined;
}

/**
 * Stable identity for one tool call across its `pending → running → completed`
 * re-emissions.
 *
 * `callID` is present on every `ToolPart` in the schema; the part `id` and the
 * tool name are fallbacks for an older or leaner payload, and they degrade in
 * the safe direction — two concurrent calls to the same tool would share an id,
 * which pairs a result with the wrong start, where having NO id (the engine
 * vocabulary's position) fails to pair anything at all.
 */
export function toolCallId(part: Record<string, unknown>): string {
  return (
    str(part['callID']) ?? str(part['id']) ?? str(part['tool']) ?? 'tool'
  );
}

/** `state.time.end - state.time.start`, when opencode reported both. */
function toolDurationMs(state: Record<string, unknown>): number | undefined {
  const time = (state['time'] ?? {}) as Record<string, unknown>;
  const start = num(time['start']);
  const end = num(time['end']);
  if (start === undefined || end === undefined) return undefined;
  const ms = end - start;
  return ms >= 0 ? ms : undefined;
}

/**
 * A tool part → its contract frames.
 *
 * A completed WRITE yields up to three: the `tool_result` that closes the call,
 * the `file_write` that tells a code panel to refresh, and — new in T099 — the
 * `file_patch` carrying what actually changed. They are separate events because
 * they answer different questions: one is about the agent's step, one is about
 * which file in the workspace moved, and one is about the content of the move.
 *
 * `file_write` DID NOT CHANGE SHAPE, and that is load-bearing rather than
 * conservative. The agent panel consumes it today, its author's task is running
 * concurrently with this one, and a field added to a payload two clients parse
 * is a coordination problem where a new event beside it is not. A client that
 * never learns `file_patch` exists sees exactly the stream it saw before.
 */
function toolFrames(part: Record<string, unknown>, root: string): StreamFrame[] {
  const name = str(part['tool']) ?? 'tool';
  const callId = toolCallId(part);
  const state = (part['state'] ?? {}) as Record<string, unknown>;
  const status = str(state['status']) ?? 'running';

  if (status === 'pending' || status === 'running') {
    const input = summariseToolInput(state['input']);
    return [
      {
        event: STREAM_TOOL_CALL,
        data: {
          engine: STREAM_ENGINE,
          callId,
          name,
          status,
          ...(input ? { input } : {}),
        },
      },
    ];
  }

  // Anything not pending/running is terminal for this call. `completed` and
  // `error` are the two the schema defines; an unknown status is reported as
  // an error rather than dropped, because a call that stopped being in flight
  // and is not a success is exactly what a user needs to see.
  const isError = status !== 'completed';
  const durationMs = toolDurationMs(state);
  const error = isError ? (str(state['error']) ?? status) : undefined;
  const frames: StreamFrame[] = [
    {
      event: STREAM_TOOL_RESULT,
      data: {
        engine: STREAM_ENGINE,
        callId,
        name,
        status: isError ? 'error' : 'completed',
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(error !== undefined ? { error } : {}),
      },
    },
  ];

  if (!isError && WRITE_TOOLS.has(name)) {
    const input = (state['input'] ?? {}) as Record<string, unknown>;
    const raw = extractPath(input) ?? extractPath(state) ?? extractPath(part);
    const path = raw ? toWorkspacePath(raw, root) : undefined;
    if (path) {
      frames.push({
        event: STREAM_FILE_WRITE,
        data: { engine: STREAM_ENGINE, path },
      });
      // The patch is built from the SAME arguments, so it costs no I/O and
      // cannot disagree with the `file_write` beside it. Null for a tool whose
      // arguments do not describe a change we can reconstruct (a `patch` call
      // applies edits against content we never saw) — that file still gets its
      // `file_write`, because a missing patch must not cost a refresh.
      const patch = buildFilePatch(name, input, path);
      if (patch) {
        frames.push({
          event: STREAM_FILE_PATCH,
          data: { engine: STREAM_ENGINE, ...patch, callId, source: 'tool' },
        });
      }
    }
  }
  return frames;
}

/**
 * Map one opencode event to zero-or-more contract frames.
 *
 * Zero is the common answer and not a failure: most of the stream is lifecycle
 * (`session.created`, `message.updated`, `session.status`) that the contract
 * expresses through the driver's own terminals, plus `message.part.delta`,
 * which is the same text the `message.part.updated` snapshot already carries.
 */
export function mapAgentEventToStream(
  ev: AstraEvent,
  root: string = DEFAULT_WORKSPACE_ROOT,
): StreamFrame[] {
  const p = ev.properties;
  switch (ev.type) {
    case 'message.part.updated': {
      const part = (p['part'] ?? {}) as Record<string, unknown>;
      switch (str(part['type'])) {
        case 'reasoning': {
          const text = str(part['text']) ?? '';
          if (!text) return [];
          return [{ event: STREAM_THINKING, data: { engine: STREAM_ENGINE, text } }];
        }
        case 'text': {
          const text = str(part['text']) ?? '';
          if (!text) return [];
          return [{ event: STREAM_LOG, data: { engine: STREAM_ENGINE, text } }];
        }
        case 'tool':
          return toolFrames(part, root);
        case 'patch': {
          // A patch part names every file it touched. The write tools cover the
          // ordinary edit path; this covers the one that applies several at once.
          const files = part['files'];
          if (!Array.isArray(files)) return [];
          const frames: StreamFrame[] = [];
          for (const f of files) {
            const path = str(f);
            if (path) {
              frames.push({
                event: STREAM_FILE_WRITE,
                data: { engine: STREAM_ENGINE, path: toWorkspacePath(path, root) },
              });
            }
          }
          return frames;
        }
        default:
          // `step-finish` lands here on purpose — see the header note on why
          // `cost_update` is the driver's to emit.
          return [];
      }
    }
    case 'file.edited': {
      const path = extractPath(p);
      if (!path) return [];
      return [
        {
          event: STREAM_FILE_WRITE,
          data: { engine: STREAM_ENGINE, path: toWorkspacePath(path, root) },
        },
      ];
    }
    default:
      return [];
  }
}
