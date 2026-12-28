// What counts as a turn being ALIVE.
//
// The driver used to call `watchdog.progress()` for every event the stream
// delivered. That made the no-progress arm measure "is the socket carrying
// bytes", and a turn can carry bytes for half an hour while doing nothing:
//
//   • an engine stuck retrying a failing provider publishes a `session.status`
//     per attempt, forever;
//   • a re-delivered event (the stream reconnecting and replaying, a tool part
//     re-published when its output is pruned) is the same fact a second time;
//   • `/event` is process-wide, so an event carrying no session id belongs to
//     whichever driver happens to be listening.
//
// So progress is now only something the MODEL or a TOOL did, in THIS turn's
// session tree, that it had not already done:
//
//   1. a non-empty text/reasoning delta,
//   2. a text/reasoning snapshot whose content has not been seen before,
//   3. a tool call changing state (pending → running → completed | error),
//   4. a metered step (the driver calls `addStep`), an ask being answered.
//
// plus the one phase where silence is correct: the harness's verify gate. It
// runs `typecheck` and `build:verify` AFTER the model has stopped, as shell
// commands that are not tool parts, so a healthy three-minute `next build`
// looked exactly like a dead model and was killed as one. The gate announces
// itself (`astra.verify.started` / `.heartbeat` / `.finished`); while it runs
// it is tracked as an in-flight tool, which swaps the stall window for the
// tool ceiling — the right bound for "one long command".
//
// The same bookkeeping answers a second question for the driver: "have I
// already handled this exact thing?". `observe` returns true for a
// re-delivery, and the driver then neither meters nor relays it.

import { createHash } from 'node:crypto';

import { WRITE_TOOLS } from './event-map.js';
import type { SpendWatchdog } from './spend-watchdog.js';
import type { AstraEvent } from './types.js';

export const VERIFY_STARTED = 'astra.verify.started';
export const VERIFY_HEARTBEAT = 'astra.verify.heartbeat';
export const VERIFY_FINISHED = 'astra.verify.finished';

/** The gate's liveness events. None is a frame any map translates. */
export function isVerifyLivenessEvent(ev: AstraEvent): boolean {
  return ev.type === VERIFY_STARTED || ev.type === VERIFY_HEARTBEAT || ev.type === VERIFY_FINISHED;
}

/**
 * Tools that CHANGE the workspace, for the write-progress arm.
 *
 * A superset of `event-map.ts`'s `WRITE_TOOLS` (which decides the single-path
 * `file_write` frame) by the harness's multi-file writers. Kept equal to the
 * harness's own list — `WRITERS` in packages/astra/src/guard/verify.ts — and
 * pinned to it by packages/astra/test/vessel-driver.test.ts, because the
 * failure is silent and expensive: a build that edits only through `multiedit`
 * or `apply_patch` (what GPT models edit with) writes for ten minutes and is
 * then reaped by the no-write arm for having "written nothing".
 */
export const WRITE_PROGRESS_TOOLS: ReadonlySet<string> = new Set([
  ...WRITE_TOOLS,
  'apply_patch',
  'multiedit',
  'write_files',
]);

/** Tool-part statuses that mean "the harness is executing this now". */
const TOOL_IN_FLIGHT = new Set(['pending', 'running']);

/**
 * Distinct text snapshots remembered per turn. A model in a loop says the same
 * few things; a thousand is far past any loop and bounds a long turn's memory.
 */
const MAX_SEEN_TEXT = 1_000;

/**
 * Stable identity for one part across its re-emissions: the part's own `id`.
 *
 * NOT `callID` first. That is the PROVIDER's tool-call id, passed through by the
 * harness verbatim, and some upstreams number it per response (`tool_0_bash`,
 * `call_0`) — so the same id comes back on every step. Since a finished key
 * makes everything after it a re-delivery, step two's `bash` was dropped whole:
 * no frame on the panel, a four-minute build untracked and reaped as a stall,
 * its writes never counted. The part id is minted by the harness per part and
 * is the same on the live, the replayed and the reconciled copy.
 *
 * `callID`, then the tool name, are fallbacks for a leaner payload.
 */
export function partKey(part: Record<string, unknown>, sessionId: unknown): string {
  const id = part['id'] ?? part['callID'] ?? part['tool'] ?? 'tool';
  const sid = typeof sessionId === 'string' ? sessionId : '';
  return `${sid}:${String(id)}`;
}

function fingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

type Sink = Pick<SpendWatchdog, 'progress' | 'toolStarted' | 'toolFinished' | 'wrote'>;

export class TurnLiveness {
  /** part key → fingerprint of its last text. */
  private readonly partText = new Map<string, string>();
  private readonly seenText = new Set<string>();
  /** tool call key → last status seen. */
  private readonly toolStatus = new Map<string, string>();
  /** `session:path` → fingerprint of the last write's input. */
  private readonly lastWrite = new Map<string, string>();
  private readonly meteredSteps = new Set<string>();

  constructor(private readonly watchdog: Sink) {}

  /**
   * Feed one event. `sessionId` is the event's own (undefined when it carries
   * none); `inTurn` is whether that session is the driven one or a descendant.
   *
   * Returns true when the event RE-DELIVERS something already handled — a
   * finished tool call, a metered step, an identical text snapshot of the same
   * part. The caller must drop it: metering it again double-bills, relaying it
   * again doubles the panel's text.
   */
  observe(ev: AstraEvent, sessionId: string | undefined, inTurn: boolean): boolean {
    const p = ev.properties;
    // METERED-ONCE, ABOVE THE `inTurn` GATE. The driver meters a step-finish
    // from any session its client delivered, whether or not it has learned yet
    // that the session is a descendant (a child's buffered events can be
    // flushed ahead of the announcement that explains them). A step metered
    // while "not in turn" and never remembered was metered AGAIN when a gap
    // reconcile re-read it — the same call billed twice, against the spend cap.
    if (ev.type === 'message.part.updated') {
      const part = (p['part'] ?? {}) as Record<string, unknown>;
      // An id-less step (an older payload) still meters, once per delivery,
      // rather than every call of the turn collapsing into the first.
      if (part['type'] === 'step-finish' && typeof part['id'] === 'string') {
        const key = partKey(part, sessionId);
        if (this.meteredSteps.has(key)) return true;
        this.meteredSteps.add(key);
        return false;
      }
    }
    if (!inTurn) return false;

    if (isVerifyLivenessEvent(ev) || ev.type === 'astra.verify') {
      // Stricter than `inTurn`: an event with no session id reaches every
      // driver on the server, and another turn's build must not hold this
      // turn's stall arm open.
      if (sessionId === undefined) return false;
      const key = `verify:${sessionId}`;
      if (ev.type === VERIFY_STARTED) this.watchdog.toolStarted(key);
      else if (ev.type === VERIFY_HEARTBEAT) this.watchdog.progress();
      // `.finished`, and the round's verdict as a belt: a gate whose `.finished`
      // was lost must not leave the turn on the tool ceiling for the rest of it.
      else this.watchdog.toolFinished(key);
      return false;
    }

    if (ev.type === 'message.part.delta') {
      const delta = p['delta'];
      if (typeof delta === 'string' && delta.length > 0) this.watchdog.progress();
      return false;
    }

    if (ev.type !== 'message.part.updated') return false;
    const part = (p['part'] ?? {}) as Record<string, unknown>;
    const key = partKey(part, sessionId);
    // Without an id the key is only the tool name, and two different calls
    // would look like one re-delivered — so nothing is deduped on it.
    const stable = typeof part['callID'] === 'string' || typeof part['id'] === 'string';

    if (part['type'] === 'text' || part['type'] === 'reasoning') {
      const text = part['text'];
      if (typeof text !== 'string' || text.length === 0) return false;
      const print = fingerprint(`${String(part['type'])}:${text}`);
      if (stable && this.partText.get(key) === print) return true;
      this.partText.set(key, print);
      // Seen ANYWHERE this turn, not just on this part: a model repeating the
      // same sentence in a fresh message each time is a loop, not progress.
      if (!this.seenText.has(print)) {
        if (this.seenText.size >= MAX_SEEN_TEXT) {
          this.seenText.delete(this.seenText.values().next().value as string);
        }
        this.seenText.add(print);
        this.watchdog.progress();
      }
      return false;
    }

    if (part['type'] === 'tool') {
      const state = (part['state'] ?? {}) as Record<string, unknown>;
      const status = typeof state['status'] === 'string' ? state['status'] : 'running';
      const prev = stable ? this.toolStatus.get(key) : undefined;
      // A finished call cannot start again. Anything further for it is a
      // replay, or the harness re-publishing the part when it prunes its
      // output — and counting that renewed both clocks for work done long ago.
      if (prev !== undefined && !TOOL_IN_FLIGHT.has(prev)) return true;
      // Same in-flight state again (a running bash streaming its output):
      // worth relaying, not a transition.
      if (prev === status) return false;
      if (stable) this.toolStatus.set(key, status);
      if (TOOL_IN_FLIGHT.has(status)) {
        this.watchdog.toolStarted(key);
        return false;
      }
      this.watchdog.toolFinished(key); // completed | error | anything terminal
      // WRITE progress — what separates a repair loop from a reading loop. A
      // write whose input is byte-identical to the last one for the same file
      // changed nothing, and a loop re-writing the same content is exactly the
      // loop this arm exists to end.
      if (status === 'completed' && WRITE_PROGRESS_TOOLS.has(String(part['tool'] ?? ''))) {
        const input = state['input'];
        if (!input || typeof input !== 'object') {
          this.watchdog.wrote();
          return false;
        }
        const rec = input as Record<string, unknown>;
        const path = rec['filePath'] ?? rec['path'];
        const writeKey = `${sessionId ?? ''}:${typeof path === 'string' ? path : String(part['tool'])}`;
        const print = fingerprint(JSON.stringify(input));
        if (this.lastWrite.get(writeKey) !== print) {
          this.lastWrite.set(writeKey, print);
          this.watchdog.wrote();
        }
      }
      return false;
    }

    return false;
  }
}
