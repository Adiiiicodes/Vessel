// run-stream.util.ts — one turn's SSE frames, keyed by the RUN.
//
// WHY A SECOND KEY. `GenerationReplayBuffer` is project-keyed
// (`md:gen:replay:{projectId}`) and single-turn: `begin()` DELETES the stream so
// the next turn starts clean. That is exactly right for the model it was built
// for — one project, one generation at a time, a browser that hands off to the
// project page and reconnects to "the current turn". It is wrong for a chat
// thread in three separate ways, and all three are the same fact wearing
// different clothes: a workspace now has more than one turn.
//
//   1. TWO THREADS IN ONE WORKSPACE COLLIDE. Both would write into the same
//      Redis stream, interleaved, and the second one's `begin()` would delete
//      the first one's history mid-flight.
//   2. THE CURSOR HAZARD DISAPPEARS. `stream-contract.md` §3 documents it: the
//      id counter is per-turn, a browser's `EventSource` keeps its
//      `Last-Event-ID` across turns, so a turn-2 frame's id can be <= a cursor
//      held from turn 1 and every frame — including `done` — is silently
//      dropped. The server-side mitigation (seeding each turn's counter from a
//      sibling key) is a mitigation, and the contract says so: "the complete fix
//      is client-side". Keying by RUN closes it completely instead. Each run is
//      its own URL with its own stream and its own counter from 1, so a cursor
//      from another run cannot be applied to this one — there is nothing to
//      apply it to.
//   3. A RUN IS ADDRESSABLE. `GET /runs/:id/events` can be replayed weeks later
//      from the durable log without asking "which turn of this workspace was
//      that", which is a question `md:gen:replay:{projectId}` cannot answer.
//
// The buffer class itself is unchanged and takes the run id where it names a
// project — its key builder does not care what the string means. What needed
// adding is the DURABLE tee: `generation_events` has both `workspace_id` and
// `run_id` columns, and the store's `record()` resolves the run id from a
// per-project map that two concurrent runs of one workspace would race over.
// `recordFor` states both ids outright.

import type { FastifyBaseLogger } from 'fastify';
import { GenerationReplayBuffer } from './generation-replay-buffer.util.js';
import type { GenerationEventSink, GenerationEventStore } from './generation-event-store.js';

/**
 * Ties every frame of one run to its workspace AND its run, with no shared
 * mutable state to race over.
 *
 * `GenerationReplayBuffer` calls its sink as `record(key, event, record)` where
 * `key` is whatever it was keyed by — the run id, here — so this adapter drops
 * that argument and states the pair it was constructed with instead.
 */
export class RunScopedEventSink implements GenerationEventSink {
  constructor(
    private readonly store: Pick<GenerationEventStore, 'recordFor'>,
    private readonly workspaceId: string,
    private readonly runId: string,
  ) {}

  /** No-op: this sink is already bound to one run, which is what `begin` sets. */
  beginGeneration(): void {}

  record(_key: string, eventName: string, record: string): void {
    this.store.recordFor(this.workspaceId, this.runId, eventName, record);
  }
}

/** The terminal every run stream ends on. Mirrors the contract's `done`. */
export const RUN_STREAM_TERMINAL = 'done';

/**
 * The SSE writer for one run.
 *
 * There is no `reply` here on purpose, and it is the single most important
 * thing about this class. On the generation path the writer holds the HTTP
 * response and writes to the socket first, teeing to Redis second — so the
 * stream IS the run, and a closed tab is a run with nowhere to go. A turn
 * started by `POST /threads/:id/turns` has already answered its caller with
 * `202 {runId}` before the first frame exists; the frames go to the buffer, and
 * `GET /runs/:id/events` is a READER that replays and tails them.
 *
 * That separation is what makes "closing the SSE consumer must not cancel the
 * run" true by construction rather than by remembering not to wire it up: there
 * is no path from a reader's socket back to this writer at all.
 */
export class RunStreamWriter {
  private seqNo: number;
  private terminated = false;

  /**
   * `startSeq` CONTINUES an existing run's id space instead of starting at 1.
   *
   * The counter is in-process, which is the whole reason a run has exactly one
   * writer: two of them would both stamp `id: 1` and a client's `Last-Event-ID`
   * would address two different frames. Undo and redo (T099) are the one case
   * where a second writer is legitimate, because the turn is OVER — its driver
   * is gone, nothing else is stamping ids, and the alternative is a change to
   * the workspace that leaves no trace on the run that caused it. They read the
   * run's last id first and hand it in here, so the appended frames continue the
   * sequence rather than colliding with it.
   */
  constructor(
    private readonly buffer: GenerationReplayBuffer,
    private readonly runId: string,
    private readonly log: FastifyBaseLogger,
    startSeq = 0,
  ) {
    this.seqNo = Number.isFinite(startSeq) && startSeq > 0 ? Math.floor(startSeq) : 0;
  }

  /** The last id stamped. The client's `Last-Event-ID` cursor space. */
  get seq(): number {
    return this.seqNo;
  }

  /**
   * Stamp and publish one frame.
   *
   * Fire-and-forget by contract: `append` swallows its own Redis errors, and
   * awaiting it here would put a Redis round trip in front of every model
   * token. A buffering hiccup must cost history, never the turn.
   */
  write(event: string, data: unknown): void {
    // AFTER `done`, NOTHING. The replay reader stops at the terminal, so a
    // frame written past it is invisible to every client and merely inflates
    // the durable log — but worse, a SECOND `done` would end a reader that had
    // rejoined mid-run. One terminal, once.
    if (this.terminated) return;
    if (event === RUN_STREAM_TERMINAL) this.terminated = true;

    this.seqNo += 1;
    let payload: string;
    try {
      payload = JSON.stringify(data ?? {});
    } catch (err) {
      // A payload that will not serialise is a bug in whoever built it, not a
      // reason to lose the turn's stream. Say so and keep the frame.
      this.log.warn({ err, event, runId: this.runId }, 'run_stream_frame_unserialisable');
      payload = '{}';
    }
    const record = `id: ${this.seqNo}\nevent: ${event}\ndata: ${payload}\n\n`;
    void this.buffer.append(this.runId, event, record);
  }
}

/**
 * Build the buffer + writer a run streams through.
 *
 * `begin` is still called even though a run id is used exactly once: it is what
 * clears a key left behind by a run whose id was somehow reused, and it costs
 * one `DEL` against a key that is almost always absent.
 */
export async function openRunStream(input: {
  redis: ConstructorParameters<typeof GenerationReplayBuffer>[0];
  store: Pick<GenerationEventStore, 'recordFor'>;
  ttlSeconds: number;
  workspaceId: string;
  runId: string;
  log: FastifyBaseLogger;
}): Promise<{ buffer: GenerationReplayBuffer; writer: RunStreamWriter }> {
  const buffer = new GenerationReplayBuffer(
    input.redis,
    input.ttlSeconds,
    new RunScopedEventSink(input.store, input.workspaceId, input.runId),
  );
  await buffer.begin(input.runId, input.runId);
  return { buffer, writer: new RunStreamWriter(buffer, input.runId, input.log) };
}

/**
 * A writer that APPENDS to a run whose turn has already finished.
 *
 * Unlike {@link openRunStream} it does NOT call `begin`, and that is the entire
 * difference: `begin` DELETES the key, which is right when opening a run and
 * would erase the history of one that already has some.
 *
 * > [!note] A client that already consumed this run's `done` will not see these
 * > frames, because it has stopped reconnecting — which is correct behaviour on
 * > its part and why `POST /runs/:id/undo` answers with the whole result in its
 * > HTTP response rather than relying on the stream. What the stream gives is
 * > the DURABLE record (`generation_events` gets the same rows) and a second tab
 * > replaying the run from a cursor, which is the case the frames exist for.
 */
export function openRunStreamAppender(input: {
  redis: ConstructorParameters<typeof GenerationReplayBuffer>[0];
  store: Pick<GenerationEventStore, 'recordFor'>;
  ttlSeconds: number;
  workspaceId: string;
  runId: string;
  log: FastifyBaseLogger;
  startSeq: number;
}): RunStreamWriter {
  const buffer = new GenerationReplayBuffer(
    input.redis,
    input.ttlSeconds,
    new RunScopedEventSink(input.store, input.workspaceId, input.runId),
  );
  return new RunStreamWriter(buffer, input.runId, input.log, input.startSeq);
}

/** A reader's buffer for a run — no sink, because a reader records nothing. */
export function openRunStreamReader(
  redis: ConstructorParameters<typeof GenerationReplayBuffer>[0],
  ttlSeconds: number,
): GenerationReplayBuffer {
  return new GenerationReplayBuffer(redis, ttlSeconds);
}
