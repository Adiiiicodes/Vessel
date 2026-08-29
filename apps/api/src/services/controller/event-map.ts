// event-map.ts — Astra (opencode) SSE events → the browser SSE vocabulary the
// frontend already renders (Anton's vocabulary; see SEAMS.md §B).
//
// The route's `forwardEngineEvent(name, data)` forwards names VERBATIM to the
// browser, so this map is the single place Astra's event names become the ones
// the UI knows (`agent_progress`, `tool_call`, `file_write`, `cost_update`, …).
// This mirrors the existing DAX_EVENT_MAP shim (engine-http.client.ts) that made
// Dax's native events look like Anton's.
//
// Astra's event vocabulary was captured empirically in Phase 0 (PHASE0-FINDINGS.md §6):
//   message.part.updated { part: { type: reasoning|text|tool|step-finish|patch, ... } }
//   message.part.delta   { field, delta, ... }
//   session.status       { status: { type: busy|idle } }
//   session.idle | session.error | session.diff
//   file.edited          { file|path }
//
// Each returned event's `data` is a JSON STRING (forwardEngineEvent takes a string).

import type { AstraEvent } from './types.js';

export interface MappedEvent {
  eventName: string;
  data: string;
}

/**
 * opencode tools that CHANGE the workspace.
 *
 * ONE definition, deliberately. This set decides three separate things that
 * have to agree or the product contradicts itself: whether the browser gets a
 * `file_write` (below), whether the no-write watchdog counts the turn as having
 * made progress (`session.ts`), and whether the stream contract emits a
 * `file_write` beside its `tool_result` (`stream-map.ts`). It used to be
 * spelled out in each of those places, with a comment in two of them saying it
 * must not drift from the others — which is the shape of a constant that is
 * about to drift.
 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'patch']);

const ENGINE = 'astra';

function j(value: unknown): string {
  return JSON.stringify(value);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/**
 * Extract a plausible file path from a tool part or file event.
 *
 * Exported for the same reason `WRITE_TOOLS` is: the contract stream
 * (`stream-map.ts`) has to name the same file this map does, and two copies of
 * a four-key fallback chain is two places for a tool that says `filePath` to
 * start being reported as a write with no path.
 */
export function extractPath(obj: Record<string, unknown>): string | undefined {
  return (
    str(obj['path']) ??
    str(obj['file']) ??
    str(obj['filePath']) ??
    str(obj['filename']) ??
    undefined
  );
}

/**
 * Pull a human-readable message out of an opencode `session.error` payload.
 *
 * The shape is not stable across opencode versions and has been observed as all
 * of `{error: 'Aborted'}`, `{error: {message}}`, `{error: {name, data:{message}}}`
 * and a bare `{message}` — so every one of them is probed rather than assuming
 * the current one. Falling back to the error's NAME (e.g. `ProviderAuthError`)
 * beats the frontend's "Unknown error", and an empty string is only ever
 * returned when the payload genuinely carries no text at all.
 */
export function extractErrorMessage(p: Record<string, unknown>): string {
  const error = p['error'];
  if (typeof error === 'string') return error;

  const bag = (typeof error === 'object' && error !== null ? error : p) as Record<string, unknown>;
  const data = (bag['data'] ?? {}) as Record<string, unknown>;
  // The shape a real OpenRouter failure actually arrived in, measured on the VPS
  // 2026-08-15: `{ error: { error: { code: 504, message: 'error code: 524' } } }`.
  // The first version of this function missed it and returned '' — i.e. the
  // frontend still said "Unknown error" for the one case it was written to fix.
  const inner = (bag['error'] ?? {}) as Record<string, unknown>;

  return (
    str(bag['message']) ??
    str(data['message']) ??
    str(inner['message']) ??
    str(bag['name']) ??
    str(inner['name']) ??
    str(p['message']) ??
    ''
  ).trim();
}

/**
 * Is this "the turn was cancelled", rather than "the turn failed"?
 *
 * Deliberately a small, exact-ish list rather than a substring sweep: an
 * over-eager match here would swallow a REAL provider error whose text happens
 * to contain the word "abort", and a silently-swallowed failure is far worse
 * than a spurious error row. Matched case-insensitively on the whole trimmed
 * message so `Aborted` and `AbortError` both count and
 * "aborted after 3 retries: 502 from openrouter" does not.
 */
export function isAbortMessage(message: string): boolean {
  const m = message.trim().toLowerCase();
  return (
    m === 'aborted' ||
    m === 'abort' ||
    m === 'aborterror' ||
    m === 'cancelled' ||
    m === 'canceled' ||
    m === 'the operation was aborted' ||
    m === 'request aborted'
  );
}

/**
 * Map one Astra event to zero-or-more browser events. Returns [] for events the
 * UI does not render (boot noise, deltas we don't stream individually, terminal
 * lifecycle which the route re-emits authoritatively).
 */
export function mapAstraEvent(ev: AstraEvent): MappedEvent[] {
  const p = ev.properties;
  switch (ev.type) {
    case 'message.part.updated': {
      const part = (p['part'] ?? {}) as Record<string, unknown>;
      const partType = str(part['type']);
      switch (partType) {
        case 'reasoning': {
          // The "thinking" feed.
          const text = str(part['text']) ?? '';
          return [{ eventName: 'agent_progress', data: j({ engine: ENGINE, data: { thinking: text } }) }];
        }
        case 'text': {
          const text = str(part['text']) ?? '';
          if (!text) return [];
          return [{ eventName: 'log', data: j({ engine: ENGINE, text }) }];
        }
        case 'tool': {
          const tool = str(part['tool']) ?? 'tool';
          const state = (part['state'] ?? {}) as Record<string, unknown>;
          const status = str(state['status']) ?? 'running';
          const events: MappedEvent[] = [
            { eventName: 'tool_call', data: j({ engine: ENGINE, data: { name: tool, status } }) },
          ];
          // A completed write/edit is a file change → refresh the code panel off
          // the STRUCTURED tool path (not the old /Wrote \d+ bytes/ regex).
          if (status === 'completed' && WRITE_TOOLS.has(tool)) {
            const input = (state['input'] ?? {}) as Record<string, unknown>;
            const path = extractPath(input) ?? extractPath(state) ?? extractPath(part);
            if (path) {
              events.push({ eventName: 'file_write', data: j({ engine: ENGINE, data: { path } }) });
            }
          }
          return events;
        }
        case 'step-finish': {
          const tokens = part['tokens'];
          const cost = typeof part['cost'] === 'number' ? part['cost'] : undefined;
          return [{ eventName: 'cost_update', data: j({ engine: ENGINE, data: { tokens, cost } }) }];
        }
        default:
          return [];
      }
    }
    case 'file.edited':
    case 'file.watcher.updated': {
      const path = extractPath(p);
      if (!path) return [];
      return [{ eventName: 'file_write', data: j({ engine: ENGINE, data: { path } }) }];
    }
    // MEASURED, twice, on the VPS: this arm put a red "Unknown error" row in the
    // UI of runs that then went on to FINISH, and the user could not tell a real
    // failure from an expected one.
    //
    // Two separate defects, both fixed here:
    //
    //  1. THE MESSAGE NEVER ARRIVED. The frontend reads `data.message`
    //     (streamEventUtils.ts) and falls back to the literal string "Unknown
    //     error". This forwarded the opencode payload unflattened, so
    //     `data.message` was ALWAYS undefined and the row ALWAYS said "Unknown
    //     error" — for every cause, including ones we know the text of.
    //  2. AN ABORT IS NOT AN ERROR. When a watchdog or a user Stop cancels a
    //     turn, opencode emits session.error with `Aborted` (generation
    //     996d1090's whole log contains exactly one ERROR line and that is it).
    //     Rendering that as an agent failure is wrong twice over: the run may
    //     still complete, and the *reason* it was cancelled is reported
    //     separately and accurately by the pipeline.
    //
    // `agent_error` is also in the route's ERROR_EVENTS set (sse-persist.util),
    // so a swallowed abort here is not merely cosmetic — it is what decides
    // whether a completed generation is persisted as having errored.
    case 'session.error': {
      const message = extractErrorMessage(p);
      if (isAbortMessage(message)) return [];
      return [
        {
          eventName: 'agent_error',
          // `message` is hoisted to the top level because that is where the
          // frontend looks; `data` keeps the raw payload for the logs.
          data: j({ engine: ENGINE, message, data: p }),
        },
      ];
    }
    // Terminal + boot noise: the driver detects idle and the route emits the
    // authoritative pipeline_complete/done, so we don't forward these.
    case 'session.status':
    case 'session.idle':
    case 'session.updated':
    case 'session.diff':
    case 'message.updated':
    case 'message.part.delta':
    default:
      return [];
  }
}

/** A flattened one-line log string for onChunk (mirrors the engine driver). */
export function flattenForLog(ev: AstraEvent): string | null {
  const mapped = mapAstraEvent(ev);
  if (mapped.length === 0) return null;
  return mapped.map((m) => `[${ENGINE}] ${m.eventName} ${m.data}`).join('\n') + '\n';
}
