// Durable generation event log (table: generation_events, migration 038).
//
// The Redis replay buffer is the LIVE reconstruction path, but it is not a
// record: `begin()` deletes it at the start of the next turn and it expires
// with the container TTL. project_messages.stream_events is durable but is
// written once at turn end and compacts the whole engine stream into 4 UI
// types. So neither could answer "show me what happened on run X".
//
// This store is teed off the SAME funnel that feeds the replay buffer
// (GenerationReplayBuffer.append), so every event the browser can see live is
// also persisted, and it stores the EXACT SSE wire bytes so the replay endpoint
// can serve a byte-identical stream from Postgres once Redis is gone.
//
// Two hard constraints, both load-bearing:
//   1. It must NEVER block or fail a live generation. `record()` is synchronous,
//      swallowing, and only enqueues; the DB write happens on a batched timer.
//   2. It must be bounded. A runaway agent loop can emit a very large number of
//      events, so writes stop after `maxEventsPerGeneration` per run and the
//      in-memory queue is capped independently (so a dead DB cannot grow the
//      heap without limit).

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

/** One buffered event awaiting its batched INSERT. */
interface PendingEvent {
  projectId: string;
  generationId: string | null;
  seq: number;
  eventName: string;
  payload: string;
  record: string;
}

export interface GenerationEventRow {
  seq: number;
  run_id: string | null;
  event_name: string;
  payload: unknown;
  record: string;
  created_at: Date;
}

/**
 * The narrow surface GenerationReplayBuffer depends on, so the buffer stays a
 * pure Redis class and can be unit-tested with a stub sink.
 */
export interface GenerationEventSink {
  beginGeneration(projectId: string, generationId: string | null): void;
  record(projectId: string, eventName: string, record: string): void;
}

/** Default cap on persisted events per generation. See migration 038. */
export const DEFAULT_MAX_EVENTS_PER_GENERATION = 5000;
/** Hard cap on unflushed rows held in memory (DB down / very bursty stream). */
const MAX_QUEUE_LENGTH = 2000;
const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_FLUSH_INTERVAL_MS = 500;
/** Guard against a single pathological event (a giant tool result) bloating a row. */
const MAX_RECORD_BYTES = 64 * 1024;
/**
 * The turn's true terminal — always emitted last by the stream handlers'
 * `finally` (after pipeline_complete / pipeline_error / pipeline_cancelled), so
 * it is the reliable signal that a run's bookkeeping can be released. Matches
 * REPLAY_TERMINAL_EVENT in generation-replay-buffer.util.ts.
 */
const TERMINAL_EVENT = 'done';

/** Parse the `id: <n>` prefix the live SSE writer stamps onto every record. */
function parseSeq(record: string): number {
  const m = /^id: (\d+)\n/.exec(record);
  return m ? Number(m[1]) : 0;
}

/**
 * Best-effort extraction of the `data:` field as JSON, for queryability only.
 * `record` remains the source of truth for replay.
 */
function parsePayload(record: string): string {
  const lines = record.split('\n');
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return '{}';
  const raw = dataLines.join('\n');
  try {
    const parsed: unknown = JSON.parse(raw);
    // A bare scalar is valid JSON but useless as a jsonb payload — wrap it so
    // the column shape stays predictable (always an object).
    if (parsed !== null && typeof parsed === 'object') return JSON.stringify(parsed);
    return JSON.stringify({ value: parsed });
  } catch {
    return JSON.stringify({ raw });
  }
}

export class GenerationEventStore implements GenerationEventSink {
  private queue: PendingEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  /** projectId → generationId for the run currently producing events. */
  private readonly activeGeneration = new Map<string, string | null>();
  /** projectId → events persisted for the active generation (cap accounting). */
  private readonly persistedCount = new Map<string, number>();
  /** projectIds already logged as capped, so the warning fires once per run. */
  private readonly cappedLogged = new Set<string>();
  private droppedForQueueFull = 0;

  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxEventsPerGeneration: number;

  constructor(
    private readonly db: Pool,
    private readonly log: FastifyBaseLogger,
    opts: {
      batchSize?: number;
      flushIntervalMs?: number;
      maxEventsPerGeneration?: number;
    } = {},
  ) {
    this.batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
    this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxEventsPerGeneration = opts.maxEventsPerGeneration ?? DEFAULT_MAX_EVENTS_PER_GENERATION;
  }

  /**
   * Start of a new turn: bind the generation id used for subsequent events and
   * reset this project's cap accounting. Called from
   * GenerationReplayBuffer.begin so the two stay in lockstep.
   */
  beginGeneration(projectId: string, generationId: string | null): void {
    this.activeGeneration.set(projectId, generationId);
    this.persistedCount.set(projectId, 0);
    this.cappedLogged.delete(projectId);
  }

  /**
   * Enqueue one event, naming BOTH ids outright.
   *
   * `record()` below resolves the run id from `activeGeneration`, a map keyed by
   * project — which is correct while a workspace can only have one turn in
   * flight, and races the moment it can have two. Two threads of one workspace
   * streaming at once would both read whichever `beginGeneration` ran last, and
   * every row of one run would be filed under the other. The rows are the
   * history a user reads back; mislabelling them is not a metric, it is the
   * wrong conversation.
   *
   * The per-run cap is accounted against the RUN here, for the same reason.
   */
  recordFor(workspaceId: string, runId: string, eventName: string, record: string): void {
    this.enqueue(workspaceId, runId, runId, eventName, record);
  }

  /**
   * Enqueue one event. Synchronous, non-throwing, no DB contact — a persistence
   * problem must never surface on the live stream.
   */
  record(projectId: string, eventName: string, record: string): void {
    this.enqueue(projectId, this.activeGeneration.get(projectId) ?? null, projectId, eventName, record);
  }

  /**
   * The shared body of both. `capKey` is what the per-run event cap and the
   * queue-full accounting are counted against — the project for the generation
   * path (one turn at a time, and the cap is about that turn), the run for the
   * thread path (many turns, and a cap shared between them would let a busy
   * thread silence a quiet one).
   */
  private enqueue(
    workspaceId: string,
    runId: string | null,
    capKey: string,
    eventName: string,
    record: string,
  ): void {
    const projectId = capKey;
    try {
      const count = this.persistedCount.get(projectId) ?? 0;
      if (count >= this.maxEventsPerGeneration) {
        if (!this.cappedLogged.has(projectId)) {
          this.cappedLogged.add(projectId);
          this.log.warn(
            { projectId, cap: this.maxEventsPerGeneration },
            'generation_events_cap_reached',
          );
        }
        return;
      }

      if (this.queue.length >= MAX_QUEUE_LENGTH) {
        // Shed rather than grow unbounded. Counted and logged on flush so this
        // is never a silent hole in the history.
        this.droppedForQueueFull += 1;
        return;
      }

      this.persistedCount.set(projectId, count + 1);
      const truncated =
        record.length > MAX_RECORD_BYTES ? `${record.slice(0, MAX_RECORD_BYTES)}\n\n` : record;

      this.queue.push({
        projectId: workspaceId,
        generationId: runId,
        seq: parseSeq(record),
        eventName,
        payload: parsePayload(truncated),
        record: truncated,
      });

      if (eventName === TERMINAL_EVENT) {
        // The turn is over. Flush immediately so the history endpoint is
        // complete the moment the stream ends (rather than up to
        // flushIntervalMs later), and release this project's per-run
        // bookkeeping — otherwise these maps accumulate one entry per project
        // for the lifetime of the process. Queued rows already carry their own
        // generationId, so dropping the binding now cannot mislabel them.
        this.activeGeneration.delete(projectId);
        this.persistedCount.delete(projectId);
        this.cappedLogged.delete(projectId);
        void this.flush();
        return;
      }

      if (this.queue.length >= this.batchSize) {
        void this.flush();
      } else if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.flush();
        }, this.flushIntervalMs);
        if (typeof this.timer.unref === 'function') this.timer.unref();
      }
    } catch {
      /* best-effort by contract */
    }
  }

  /**
   * Write the queued events. Safe to call concurrently — a second call while a
   * flush is in flight is a no-op (the in-flight one drains whatever is queued
   * by then, and the timer re-arms on the next record()).
   */
  async flush(): Promise<void> {
    if (this.flushing) return;
    if (this.queue.length === 0) return;
    this.flushing = true;

    const batch = this.queue.splice(0, this.batchSize);
    if (this.droppedForQueueFull > 0) {
      this.log.warn(
        { dropped: this.droppedForQueueFull },
        'generation_events_dropped_queue_full',
      );
      this.droppedForQueueFull = 0;
    }

    try {
      const values: unknown[] = [];
      const tuples: string[] = [];
      batch.forEach((e, i) => {
        const b = i * 6;
        tuples.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}::jsonb, $${b + 6})`);
        values.push(e.projectId, e.generationId, e.seq, e.eventName, e.payload, e.record);
      });

      await this.db.query(
        `INSERT INTO generation_events
           (workspace_id, run_id, seq, event_name, payload, record)
         VALUES ${tuples.join(', ')}`,
        values,
      );
    } catch (err) {
      // Drop the batch. Retrying forever would pile up behind a broken DB and
      // the live generation must not be affected either way.
      this.log.warn({ err, count: batch.length }, 'generation_events_flush_failed');
    } finally {
      this.flushing = false;
      // More arrived (or was left over) while we were writing.
      if (this.queue.length > 0 && !this.timer) {
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.flush();
        }, this.flushIntervalMs);
        if (typeof this.timer.unref === 'function') this.timer.unref();
      }
    }
  }

  /** The most recent generation id that produced events for this project. */
  async latestGenerationId(projectId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ run_id: string | null }>(
      `SELECT run_id
         FROM generation_events
        WHERE workspace_id = $1
        ORDER BY seq DESC
        LIMIT 1`,
      [projectId],
    );
    return rows[0]?.run_id ?? null;
  }

  /**
   * Records for the replay fallback: the LATEST run's events after `fromSeq`,
   * in stream order. Mirrors the Redis buffer's semantics (which only ever
   * holds the current turn), so a client cursor behaves identically either way.
   */
  async recordsForReplay(projectId: string, fromSeq: number): Promise<string[]> {
    const generationId = await this.latestGenerationId(projectId);
    const { rows } = generationId
      ? await this.db.query<{ record: string }>(
          `SELECT record
             FROM generation_events
            WHERE workspace_id = $1 AND run_id = $2 AND seq > $3
            ORDER BY seq ASC`,
          [projectId, generationId, fromSeq],
        )
      : await this.db.query<{ record: string }>(
          `SELECT record
             FROM generation_events
            WHERE workspace_id = $1 AND run_id IS NULL AND seq > $2
            ORDER BY seq ASC`,
          [projectId, fromSeq],
        );
    return rows.map((r) => r.record);
  }

  /**
   * The highest frame id persisted for a run, or null when it has none yet.
   *
   * Advisory, for a client deciding whether a run's stream is worth reopening.
   * It is deliberately NOT a cursor to resume from: a client that has lost its
   * frames must replay from the START (send no `Last-Event-ID`), because the
   * ones it is missing are the ones before this number, not after it.
   */
  async latestSeqForRun(runId: string): Promise<number | null> {
    const { rows } = await this.db.query<{ seq: number | null }>(
      `SELECT MAX(seq) AS seq FROM generation_events WHERE run_id = $1`,
      [runId],
    );
    const seq = rows[0]?.seq;
    return typeof seq === 'number' && Number.isFinite(seq) ? seq : null;
  }

  /**
   * Records for a RUN's replay fallback, after `fromSeq`, in stream order.
   *
   * The sibling below answers "the latest run of this workspace", which is the
   * only question the project page can ask. `GET /runs/:id/events` names the run
   * outright, so it needs no `latestGenerationId` hop — and must not take one:
   * a run that finished three turns ago is still perfectly replayable, and
   * resolving "latest" would hand back somebody else's turn.
   */
  async recordsForRun(runId: string, fromSeq: number): Promise<string[]> {
    const { rows } = await this.db.query<{ record: string }>(
      `SELECT record
         FROM generation_events
        WHERE run_id = $1 AND seq > $2
        ORDER BY seq ASC`,
      [runId, fromSeq],
    );
    return rows.map((r) => r.record);
  }

  /**
   * Full history for the project page. Defaults to the latest run; pass
   * `generationId` for an older one. `limit` bounds the response independently
   * of the storage cap.
   */
  async history(
    projectId: string,
    // `| undefined` is explicit for exactOptionalPropertyTypes — callers pass
    // straight through from optional query params.
    opts: { generationId?: string | undefined; limit?: number | undefined } = {},
  ): Promise<{ generationId: string | null; events: GenerationEventRow[]; truncated: boolean }> {
    const limit = Math.min(Math.max(opts.limit ?? 2000, 1), DEFAULT_MAX_EVENTS_PER_GENERATION);
    const generationId = opts.generationId ?? (await this.latestGenerationId(projectId));

    const { rows } = generationId
      ? await this.db.query<GenerationEventRow>(
          `SELECT seq, run_id, event_name, payload, record, created_at
             FROM generation_events
            WHERE workspace_id = $1 AND run_id = $2
            ORDER BY seq ASC
            LIMIT $3`,
          [projectId, generationId, limit + 1],
        )
      : await this.db.query<GenerationEventRow>(
          `SELECT seq, run_id, event_name, payload, record, created_at
             FROM generation_events
            WHERE workspace_id = $1
            ORDER BY seq ASC
            LIMIT $2`,
          [projectId, limit + 1],
        );

    const truncated = rows.length > limit;
    return { generationId, events: truncated ? rows.slice(0, limit) : rows, truncated };
  }

  /** Per-run summary for the project page's run switcher. */
  async generations(
    projectId: string,
  ): Promise<Array<{ generationId: string | null; eventCount: number; startedAt: Date; endedAt: Date }>> {
    const { rows } = await this.db.query<{
      run_id: string | null;
      event_count: string;
      started_at: Date;
      ended_at: Date;
    }>(
      `SELECT run_id,
              COUNT(*)      AS event_count,
              MIN(created_at) AS started_at,
              MAX(created_at) AS ended_at
         FROM generation_events
        WHERE workspace_id = $1
        GROUP BY run_id
        ORDER BY MIN(created_at) DESC`,
      [projectId],
    );
    return rows.map((r) => ({
      generationId: r.run_id,
      eventCount: Number(r.event_count),
      startedAt: r.started_at,
      endedAt: r.ended_at,
    }));
  }
}
