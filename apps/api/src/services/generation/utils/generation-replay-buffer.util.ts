// Warm-path generation SSE replay buffer.
//
// The frontend hands off to /projects/[id] at `pipeline_start`, so the live
// agent feed AND the preview/code panels on the project page are driven entirely
// by the replay connection (GET /generate/plan/events/:projectId). That endpoint
// historically proxied to ANTON_URL — which is DEAD on the warm-container path
// (Anton/Dax/IC run per-container on bridge IPs, not at a static URL). So for
// every warm generation the project-page feed was empty, the preview only
// surfaced on a slow project-detail poll (the "3-4 min after the stream ended"
// report), and the file tree needed a manual reload.
//
// This buffers every wire byte of the live warm-path stream into a Redis Stream,
// keyed by project, so the replay endpoint can reconstruct AND tail the turn for
// the project page across PM2 cluster workers (state is in Redis, not memory).
//
// Best-effort by contract: buffering must NEVER break a live generation, so
// every Redis call here swallows its own error.
//
// SSE `id:` lines (Phase 5 / T6): each stored record already carries its own
// `id: <n>\n` prefix, stamped by the live writer from a per-turn counter local
// to the producing request (only one worker ever produces a given turn's live
// frames, so this needs no cross-worker coordination — unlike the Redis
// Stream's own auto-id, which is only used internally here to drive XREAD's
// tailing cursor). Replay filters on that embedded `n`, not the Redis id, so
// live ids and replay ids are the same numbers — see
// partial-sse-buffer.ts for the pattern this mirrors.

import type { Redis } from 'ioredis';
import type { GenerationEventSink } from './generation-event-store.js';

const keyFor = (projectId: string): string => `md:gen:replay:${projectId}`;
// P2-9: separate key (survives `begin()`'s stream delete) that carries the
// last SSE `id:` used, so a new turn's ids continue where the previous turn
// left off instead of restarting at 1 — see `currentSeq`/`commitSeq` below.
const seqKeyFor = (projectId: string): string => `md:gen:replay:seq:${projectId}`;

// The turn's true terminal — always emitted LAST by the stream handler's
// `finally` (after pipeline_complete / pipeline_error / pipeline_cancelled), so
// a replay tail stops here and never truncates a success before `done`.
const REPLAY_TERMINAL_EVENT = 'done';

type XReadReply = Array<[stream: string, entries: Array<[id: string, fields: string[]]>]> | null;

/** Parse the `id: <n>` prefix a live writer stamped onto a buffered record. */
function parseFrameId(record: string): number {
  const m = /^id: (\d+)\n/.exec(record);
  return m ? Number(m[1]) : 0;
}

export class GenerationReplayBuffer {
  /**
   * `sink` (optional) is the DURABLE tee — see generation-event-store.ts. It is
   * wired here rather than at the call sites because `append` below is the
   * single funnel every SSE frame already passes through, so one hook makes
   * both the initial-generation and refine paths persist with no changes to
   * their stream loops. Omit it and this class behaves exactly as before
   * (Redis-only), which is what the unit tests do.
   */
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
    private readonly sink?: GenerationEventSink,
  ) {}

  /** Drop any stale events from a PRIOR generation of this project. Call once at
   *  the start of a new generation, before the first event is emitted.
   *  `generationId` tags the durable rows for this turn — it does NOT affect the
   *  Redis buffer, which is always project-scoped and single-turn. */
  async begin(projectId: string, generationId?: string): Promise<void> {
    this.sink?.beginGeneration(projectId, generationId ?? null);
    try {
      await this.redis.del(keyFor(projectId));
    } catch {
      /* best-effort */
    }
  }

  /** Append one SSE record — the EXACT wire bytes (e.g. `id: 3\nevent: x\ndata: {…}\n\n`,
   *  already carrying its live `id:` line) so replay is byte-identical to the
   *  live stream. `event` is stored alongside for terminal detection. Never
   *  throws. */
  async append(projectId: string, event: string, record: string): Promise<void> {
    // Durable tee first: it only enqueues (never awaits the DB), and doing it
    // before the Redis call means a Redis outage doesn't also lose the history.
    this.sink?.record(projectId, event, record);

    const key = keyFor(projectId);
    try {
      await this.redis.xadd(key, '*', 'event', event, 'record', record);
      await this.redis.expire(key, this.ttlSeconds);
    } catch {
      /* best-effort: a buffering hiccup must not affect the live generation */
    }
  }

  /** True if a buffer exists for this project (a recent or in-flight gen). */
  async exists(projectId: string): Promise<boolean> {
    try {
      return (await this.redis.exists(keyFor(projectId))) === 1;
    } catch {
      return false;
    }
  }

  /**
   * P2-9 — Last-Event-ID cross-turn empty replay: the browser's EventSource
   * keeps its Last-Event-ID cursor across reconnects for the SAME long-lived
   * connection, which in practice spans MULTIPLE turns (user messages) of a
   * project. `begin()` resets the live SSE `id:` counter to 1 for each new
   * turn (a fresh request closure), so a turn-2 id can be <= the cursor the
   * browser already holds from turn 1 — every turn-2 frame then fails the
   * `parseFrameId(record) > fromId` test in `replay()` below and gets
   * silently dropped, including the terminal `done` (so a reconnect mid-turn-2
   * sees nothing and just hangs until the tail's own timeout).
   *
   * Fix: persist the last id USED (not the stream data, which `begin()` still
   * clears) in a sibling key, and have the route seed its next turn's counter
   * from it (`currentSeq` at turn start, `commitSeq` at turn end) instead of
   * restarting at 0. This can't fully close the gap without a FE change (the
   * true fix is the client resetting its cursor on a new turn), but it means
   * the server never hands out an id the browser could mistake for "already
   * seen" — residual: if the seq key's TTL lapses during a very long idle
   * gap, the next turn starts back at 1 (equivalent to today).
   */
  async currentSeq(projectId: string): Promise<number> {
    try {
      const v = await this.redis.get(seqKeyFor(projectId));
      const n = v ? Number(v) : 0;
      return Number.isFinite(n) ? n : 0;
    } catch {
      return 0;
    }
  }

  /** Persist the last SSE id used this turn so the NEXT turn continues from it. */
  async commitSeq(projectId: string, seq: number): Promise<void> {
    try {
      await this.redis.set(seqKeyFor(projectId), String(seq), 'EX', this.ttlSeconds);
    } catch {
      /* best-effort */
    }
  }

  /**
   * Reconstruct then TAIL a generation's events: read the whole backlog, then
   * block for new entries until a terminal event is seen or `signal` aborts.
   * `fromId` is the client's Last-Event-ID cursor (0 = full replay, the
   * back-compat default) — records whose embedded id is <= `fromId` are
   * skipped (but still scanned for the terminal event, so a reconnect whose
   * cursor is already past `done` still ends the tail instead of hanging).
   * Uses a DEDICATED connection because a blocking XREAD monopolizes it (using
   * the shared client would stall every other Redis op on this worker).
   * `onRecord` returns false to stop early (client disconnected). Never throws.
   */
  async replay(
    projectId: string,
    fromId: number,
    onRecord: (event: string, record: string) => boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const key = keyFor(projectId);
    const conn = this.redis.duplicate();
    // Always read the Redis Stream from its start — `lastId` here is only the
    // internal XREAD tailing cursor (Redis's own auto-id), unrelated to the
    // client-facing `fromId` cursor used to filter below.
    let lastId = '0';
    let finished = false;
    try {
      while (!signal.aborted && !finished) {
        let res: XReadReply = null;
        try {
          res = (await conn.xread('COUNT', 200, 'BLOCK', 15000, 'STREAMS', key, lastId)) as XReadReply;
        } catch {
          break; // connection dropped / disconnected on client close
        }
        if (!res) continue; // 15s timeout with nothing new → loop, re-checking abort
        for (const entry of res) {
          const entries = entry[1];
          for (const [id, fields] of entries) {
            lastId = id;
            const obj = fieldsToObject(fields);
            const event = obj.event ?? 'message';
            const record = obj.record ?? '';
            if (parseFrameId(record) > fromId) {
              if (!onRecord(event, record)) {
                finished = true;
                break;
              }
            }
            if (event === REPLAY_TERMINAL_EVENT) {
              finished = true;
              break;
            }
          }
          if (finished) break;
        }
      }
    } finally {
      try {
        conn.disconnect();
      } catch {
        /* ignore */
      }
    }
  }
}

function fieldsToObject(fields: string[]): Record<string, string> {
  const obj: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const k = fields[i];
    const v = fields[i + 1];
    if (k !== undefined && v !== undefined) obj[k] = v;
  }
  return obj;
}
