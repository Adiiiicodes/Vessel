/**
 * The agent turn stream, consumed — SSE over `fetch`, not `EventSource`.
 *
 * WHY NOT `EventSource`, WHICH EXISTS AND DOES THIS. Two reasons, and the first
 * one is fatal on its own:
 *
 *   1. IT CANNOT SEND `Authorization`. `EventSource` takes a URL and nothing
 *      else — no headers, no method, no body. Every route behind
 *      `api.vessel.localhost` is Bearer-gated by `route-guard.ts`
 *      (deny-by-default), so an `EventSource` on `/runs/:id/events` is a 401
 *      the browser reports as a bare `onerror` with no status attached. The
 *      alternatives are a token in the query string — which lands in every
 *      access log and every Referer — or a cookie the API does not read.
 *
 *   2. ITS CURSOR IS THE CROSS-TURN HAZARD, BY DESIGN. `EventSource` keeps its
 *      `Last-Event-ID` across reconnects for the life of one object, and
 *      `docs/specs/stream-contract.md` § 3 spells out what that costs here: the
 *      `id:` counter is PER TURN, so a turn-2 frame whose id is below a cursor
 *      the browser still holds from turn 1 fails the `> cursor` test on the
 *      replay endpoint and is silently dropped — `done` included, so the client
 *      hangs until the tail times out. The contract states the fix as a client
 *      obligation: *a client must reset its cursor when it starts a new turn.*
 *      Here that is structural rather than remembered — `recallCursor(runId)`
 *      answers 0 for any run it has not seen, so a cursor CANNOT be inherited
 *      by a different run.
 *
 * WHAT `close()` DOES NOT DO. It does not cancel the run. Closing a tab, or
 * navigating away, or unmounting the panel must leave the agent working: the
 * turn is server-side, its transcript is teed to the replay buffer, and the
 * next page load rejoins it from the stored cursor. `POST /runs/:id/cancel` is
 * sent by the Stop button and by nothing else in this application. There is
 * deliberately no `beforeunload` handler anywhere near this file.
 *
 * The decoder is separated from the transport because they fail differently and
 * are worth testing apart: framing is a pure string problem with an exact
 * specification, and reconnection is a policy over a network that will not
 * cooperate on demand.
 */

import type { StreamEngine } from '@vessel/contract';
import { STREAM_TERMINAL_EVENT } from '@vessel/contract';

// ─────────────────────────────────────────────────────────────────────────────
// Framing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One dispatched SSE frame.
 *
 * `id` is `null` rather than 0 when the frame carried no `id:` line, because 0
 * is a legal cursor meaning "from the beginning" and "absent" has to be
 * distinguishable from it. The contract says a live frame always carries one;
 * this stays defensive because a synthesised `done` from the replay endpoint's
 * fallback path is written by different code from the one that stamps ids.
 */
export interface DecodedFrame {
  id: number | null;
  event: string;
  /** `data:` parsed as JSON, or the raw string when it is not JSON. */
  data: unknown;
  /** The `data:` lines joined with `\n`, before parsing. */
  text: string;
}

/**
 * A push parser for `text/event-stream`.
 *
 * Fed arbitrary chunk boundaries — a network read splits wherever TCP felt like
 * it, routinely mid-frame and occasionally mid-UTF-8-sequence — and answers
 * with the frames that completed. Everything it has not finished stays in the
 * buffer.
 *
 * COMMENTS ARE DROPPED HERE AND NOWHERE ELSE. `: keepalive` arrives every 15
 * seconds (`STREAM_HEARTBEAT_INTERVAL_MS`) and carries no `id:`, so it can
 * neither be mistaken for data nor consume a sequence number the client is
 * using as a cursor. A parser that surfaced comments would make every consumer
 * filter them, and the one that forgot would count a heartbeat as progress.
 */
export class SseDecoder {
  private buffer = '';
  private dataLines: string[] = [];
  private eventName = '';
  private frameId: number | null = null;

  /**
   * The server's requested reconnect delay, if it ever sends `retry:`. Nothing
   * in this deployment emits one; it is honoured because it is one line and
   * because a server that starts asking is asking for a reason.
   */
  retryMs: number | null = null;

  push(chunk: string): DecodedFrame[] {
    this.buffer += chunk;
    const frames: DecodedFrame[] = [];

    // Split on LF and strip a trailing CR, which covers both LF and CRLF
    // framing. A lone-CR line terminator is legal SSE and is emitted by nothing
    // in this system; treating it as data is the safe way to be wrong.
    for (;;) {
      const brk = this.buffer.indexOf('\n');
      if (brk === -1) break;
      let line = this.buffer.slice(0, brk);
      this.buffer = this.buffer.slice(brk + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const frame = this.line(line);
      if (frame) frames.push(frame);
    }

    return frames;
  }

  private line(line: string): DecodedFrame | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null; // the heartbeat, and any other comment

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    // One optional space after the colon belongs to the framing, not the value.
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    switch (field) {
      case 'data':
        this.dataLines.push(value);
        break;
      case 'event':
        this.eventName = value;
        break;
      case 'id': {
        const parsed = Number(value);
        // "Absent or non-numeric is treated as 0" is the SERVER's rule for the
        // header; on the way in, a non-numeric id is simply not a cursor.
        this.frameId = Number.isFinite(parsed) && value.trim() !== '' ? parsed : null;
        break;
      }
      case 'retry': {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0) this.retryMs = parsed;
        break;
      }
      default:
        break; // unknown field: ignored, per the spec
    }
    return null;
  }

  /**
   * The blank line. A frame with no `data:` dispatches nothing — that is the
   * spec, and it is also what makes a bare `id:`-only heartbeat harmless if one
   * ever appears.
   */
  private dispatch(): DecodedFrame | null {
    if (this.dataLines.length === 0) {
      this.eventName = '';
      this.frameId = null;
      return null;
    }

    const text = this.dataLines.join('\n');
    const frame: DecodedFrame = {
      id: this.frameId,
      event: this.eventName || 'message',
      data: parseData(text),
      text,
    };

    this.dataLines = [];
    this.eventName = '';
    this.frameId = null;
    return frame;
  }
}

function parseData(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The contract says one line of JSON. A frame that is not is still a frame,
    // and handing the raw text to the consumer beats throwing away the whole
    // connection over one malformed payload.
    return text;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The cursor, keyed by run
// ─────────────────────────────────────────────────────────────────────────────

/**
 * WHY `sessionStorage` AND NOT THE STORE. The cursor's whole job is to survive
 * a page reload — that is the feature. A zustand store is gone the moment the
 * tab navigates. `localStorage` would be wrong in the other direction: two tabs
 * open on the same workspace are two independent readers of one run, and a
 * shared cursor would have each of them skip the frames the other consumed.
 * `sessionStorage` is per tab, which is exactly the scope of one reader.
 */
const CURSOR_KEY = 'vessel:agent:run-cursor';

/**
 * `meta` is opaque to the transport. The store puts the thread and the intent
 * in it so that a reload can rebuild the panel — reopen the right stream, under
 * the right thread, with the right intent on the composer — WITHOUT waiting for
 * `GET /threads/:id` to answer, and without depending on the shape of an answer
 * that is being designed next door. It is the tab's own memory of "a turn is in
 * flight here", which is a different fact from anything the server holds.
 */
export interface RunCursor {
  runId: string;
  lastEventId: number;
  meta?: Record<string, string>;
}

function readStored(): RunCursor | null {
  try {
    const raw = sessionStorage.getItem(CURSOR_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as RunCursor;
    return typeof parsed?.runId === 'string' && typeof parsed?.lastEventId === 'number'
      ? parsed
      : null;
  } catch {
    // Private mode, a quota error, a half-written value: no cursor is a
    // correct answer, and it costs a replay from 0 rather than a broken panel.
    return null;
  }
}

function write(cursor: RunCursor): void {
  try {
    sessionStorage.setItem(CURSOR_KEY, JSON.stringify(cursor));
  } catch {
    /* see readStored */
  }
}

/** Advance the cursor, keeping whatever `meta` the run already carried. */
export function rememberCursor(runId: string, lastEventId: number): void {
  const previous = readStored();
  write({
    runId,
    lastEventId,
    ...(previous && previous.runId === runId && previous.meta
      ? { meta: previous.meta }
      : {}),
  });
}

/**
 * Record that a run has started here, with whatever the panel needs to find its
 * way back to it. Starting a DIFFERENT run resets the cursor to 0 — which is
 * the cross-turn hazard's fix, applied at the moment the turn begins rather
 * than remembered later.
 */
export function noteRun(runId: string, meta: Record<string, string>): void {
  const previous = readStored();
  write({
    runId,
    lastEventId: previous && previous.runId === runId ? previous.lastEventId : 0,
    meta,
  });
}

/** The run this tab was watching when it was last alive, if any. */
export function recallRun(): RunCursor | null {
  return readStored();
}

/**
 * The cursor to resume THIS run from — and 0 for any other, which is the
 * client-side half of the cross-turn hazard's fix. One key holding a
 * `{runId, lastEventId}` pair rather than a map: only one run per tab is ever
 * live, and a map is a thing that grows without anything deleting from it.
 */
export function recallCursor(runId: string): number {
  const stored = readStored();
  return stored && stored.runId === runId ? stored.lastEventId : 0;
}

export function forgetCursor(): void {
  try {
    sessionStorage.removeItem(CURSOR_KEY);
  } catch {
    /* see readStored */
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The transport
// ─────────────────────────────────────────────────────────────────────────────

export type StreamStatus =
  /** Not started. */
  | 'idle'
  /** A request is in flight and no bytes have arrived. */
  | 'connecting'
  /** Frames are arriving. */
  | 'open'
  /** The connection ended before `done`; waiting out the backoff. */
  | 'reconnecting'
  /** `done` arrived. Terminal, and the only status that means the turn is over. */
  | 'done'
  /** Out of attempts, or refused in a way retrying cannot fix. Terminal. */
  | 'error'
  /** `close()` was called. Terminal, and NOT a cancellation of the run. */
  | 'closed';

export interface StreamStatusDetail {
  /** Consecutive failures since the last frame. 0 while things are working. */
  failures: number;
  lastEventId: number;
  /** Set on `'error'`, and on `'reconnecting'` when the drop had a reason. */
  error?: string;
}

/** What a chunked body looks like to this module. */
interface ChunkReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | string }>;
  cancel?(): unknown;
}

export interface RunStreamOptions {
  /** The run this stream belongs to. It is also the cursor's key. */
  runId: string;
  /** Absolute URL of `GET /runs/:id/events`. */
  url: string;
  /** Read at every connection attempt, not once: a reconnect after an hour
   *  needs the token the refresh produced, not the one that expired. */
  token?: () => string | null | undefined;
  onFrame(frame: DecodedFrame): void;
  onStatus?(status: StreamStatus, detail: StreamStatusDetail): void;
  /**
   * Called on 401 before the attempt is counted as a failure. Return true when
   * a new token is available and the attempt is worth repeating immediately.
   * Wired to `refreshSession()` by the store; injected rather than imported so
   * this module has no opinion about how a session is kept alive.
   */
  onUnauthorized?(): Promise<boolean>;
  /** Where to resume. Defaults to the cursor remembered for THIS run. */
  lastEventId?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  backoff?: Partial<BackoffPolicy>;
  /** Consecutive failures tolerated before giving up. */
  maxFailures?: number;
  /** False in tests, so a run of the suite is not a run of the clock. */
  jitter?: boolean;
}

export interface BackoffPolicy {
  baseMs: number;
  factor: number;
  maxMs: number;
}

/**
 * 500 ms doubling to a 10 s ceiling.
 *
 * The ceiling is under the 15 s heartbeat on purpose: a stream that is alive
 * proves it every fifteen seconds, so a client that waits longer than that
 * between attempts is asleep for a whole proof. Eight consecutive failures is
 * a little over half a minute of trying, which is long enough to ride out a
 * container resume's network blip and short enough that a genuinely dead
 * endpoint tells the user rather than spinning forever.
 */
export const DEFAULT_BACKOFF: BackoffPolicy = { baseMs: 500, factor: 2, maxMs: 10_000 };
export const DEFAULT_MAX_FAILURES = 8;

export function backoffDelay(
  failures: number,
  policy: BackoffPolicy = DEFAULT_BACKOFF,
  jitter = true,
): number {
  const raw = policy.baseMs * policy.factor ** Math.max(0, failures - 1);
  const capped = Math.min(policy.maxMs, raw);
  // ±20%, so a hub restart does not bring every open tab back in the same
  // millisecond. Off in tests, where a deterministic number is the point.
  return jitter ? Math.round(capped * (0.8 + Math.random() * 0.4)) : capped;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One run's stream, reconnecting until `done`.
 *
 * Not an `EventTarget` and not a promise: the caller wants a callback per frame
 * and a way to stop listening, and every other shape of this ends up wrapping
 * those two anyway.
 */
export class RunStream {
  readonly runId: string;

  private readonly options: RunStreamOptions;
  private readonly policy: BackoffPolicy;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchImpl: typeof fetch;

  private cursor: number;
  private failures = 0;
  private closed = false;
  private finished = false;
  private started = false;
  private controller: AbortController | null = null;
  private reader: ChunkReader | null = null;
  private status: StreamStatus = 'idle';

  constructor(options: RunStreamOptions) {
    this.options = options;
    this.runId = options.runId;
    this.policy = { ...DEFAULT_BACKOFF, ...(options.backoff ?? {}) };
    this.sleep = options.sleep ?? defaultSleep;
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input as RequestInfo, init));
    // THE CURSOR RESET LIVES HERE. An explicit `lastEventId` wins; otherwise the
    // remembered one, which is 0 unless it belongs to this exact run.
    this.cursor = options.lastEventId ?? recallCursor(options.runId);
  }

  get lastEventId(): number {
    return this.cursor;
  }

  get state(): StreamStatus {
    return this.status;
  }

  /** Idempotent: a second call is a no-op rather than a second connection. */
  start(): this {
    if (this.started) return this;
    this.started = true;
    void this.loop();
    return this;
  }

  /**
   * Stop listening. THE RUN KEEPS RUNNING — see the header. The stored cursor
   * is left alone precisely so the next page load can pick this up.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort();
    if (!this.finished) this.emit('closed');
  }

  private abort(): void {
    try {
      this.controller?.abort();
    } catch {
      /* an already-aborted controller throws on some engines */
    }
    this.controller = null;
    try {
      this.reader?.cancel?.();
    } catch {
      /* the body is gone; nothing to release */
    }
    this.reader = null;
  }

  private emit(status: StreamStatus, error?: string): void {
    this.status = status;
    this.options.onStatus?.(status, {
      failures: this.failures,
      lastEventId: this.cursor,
      ...(error ? { error } : {}),
    });
  }

  private async loop(): Promise<void> {
    while (!this.closed && !this.finished) {
      let reason: string | undefined;
      try {
        const outcome = await this.connect();
        if (outcome === 'done' || outcome === 'closed') return;
        if (outcome === 'retry-now') continue; // a refreshed token: no backoff
        reason = outcome;
      } catch (error) {
        if (this.closed) return;
        reason = error instanceof Error ? error.message : String(error);
      }

      if (this.closed || this.finished) return;

      this.failures += 1;
      if (this.failures > (this.options.maxFailures ?? DEFAULT_MAX_FAILURES)) {
        this.emit('error', reason ?? 'the stream could not be reopened');
        return;
      }

      this.emit('reconnecting', reason);
      await this.sleep(backoffDelay(this.failures, this.policy, this.options.jitter ?? true));
    }
  }

  /**
   * One connection. Answers `'done'` when the turn ended, `'closed'` when the
   * caller stopped us, `'retry-now'` to skip the backoff, or a string reason
   * for a drop worth retrying.
   */
  private async connect(): Promise<'done' | 'closed' | 'retry-now' | string> {
    this.controller = new AbortController();
    this.emit(this.failures === 0 ? 'connecting' : 'reconnecting');

    const token = this.options.token?.();
    const headers: Record<string, string> = { accept: 'text/event-stream' };
    if (token) headers.authorization = `Bearer ${token}`;
    // ONLY when there is something to resume from. Sending `Last-Event-ID: 0`
    // is equivalent per the contract, and omitting it keeps a first connection's
    // request identical to what a naive client would send — which is what the
    // API's own tests are written against.
    if (this.cursor > 0) headers['last-event-id'] = String(this.cursor);

    const response = await this.fetchImpl(this.options.url, {
      method: 'GET',
      headers,
      credentials: 'include',
      signal: this.controller.signal,
      // A stream must not be served from a cache, and a proxy that ignores
      // `Cache-Control: no-cache` on the way back still honours this on the way
      // out.
      cache: 'no-store',
    });

    if (this.closed) return 'closed';

    if (response.status === 401 && this.options.onUnauthorized) {
      const refreshed = await this.options.onUnauthorized();
      if (this.closed) return 'closed';
      if (refreshed) return 'retry-now';
    }

    if (response.status === 404) {
      // The replay endpoint's "no buffer and no durable rows" answer. There is
      // nothing to reconnect to, now or later.
      this.finished = true;
      this.emit('error', 'this run has no event history');
      return 'done';
    }

    if (!response.ok) return `HTTP ${response.status}`;

    const body = response.body as unknown as { getReader?: () => ChunkReader } | null;
    if (!body?.getReader) return 'the response carried no body';

    this.reader = body.getReader();
    const decoder = new SseDecoder();
    const bytes = typeof TextDecoder === 'undefined' ? null : new TextDecoder();

    for (;;) {
      const { done, value } = await this.reader.read();
      if (this.closed) return 'closed';
      if (done) break;
      if (value === undefined) continue;

      const text =
        typeof value === 'string' ? value : (bytes?.decode(value, { stream: true }) ?? '');
      for (const frame of decoder.push(text)) {
        if (this.deliver(frame)) return 'done';
        if (this.closed) return 'closed';
      }
    }

    // The body ended. Without `done` that is a drop, however tidy it looked:
    // the contract writes `done` from the handler's `finally` on every path, so
    // its absence means the connection died rather than the turn.
    return 'the connection ended before the turn did';
  }

  /** Returns true when this frame ends the turn. */
  private deliver(frame: DecodedFrame): boolean {
    // A frame is progress, whatever it says: the backoff is about a connection
    // that will not carry data, not about the number of times we have connected.
    this.failures = 0;
    if (this.status !== 'open') this.emit('open');

    if (frame.id !== null && frame.id > this.cursor) {
      this.cursor = frame.id;
      rememberCursor(this.runId, this.cursor);
    }

    this.options.onFrame(frame);

    if (frame.event === STREAM_TERMINAL_EVENT) {
      this.finished = true;
      this.abort();
      // The run is over, so the cursor has nothing left to resume. Clearing it
      // means a reload after the turn shows the persisted transcript rather
      // than reopening a stream that can only answer with its own `done`.
      forgetCursor();
      this.emit('done');
      return true;
    }
    return false;
  }
}

export function openRunStream(options: RunStreamOptions): RunStream {
  return new RunStream(options).start();
}

/**
 * The engine label a frame claims, for the rows that show one. Frames that
 * carry no engine (`question_*`, `preview_ready`, `done`) answer null rather
 * than a guess.
 */
export function frameEngine(data: unknown): StreamEngine | null {
  if (typeof data !== 'object' || data === null) return null;
  const engine = (data as { engine?: unknown }).engine;
  return engine === 'astra' || engine === 'web' || engine === 'mobile' || engine === 'backend'
    ? engine
    : null;
}
