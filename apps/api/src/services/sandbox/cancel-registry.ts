/**
 * The bridge between "a cancel was recorded" and "the run actually stops".
 *
 * ## What broke
 *
 * Web run-4 (gen eee44259): Stop was clicked at 03:06 UTC, `projects` flipped
 * to ready/aborted_by_user instantly — and opencode kept going for another 98
 * events and $0.50 until 03:20:55.
 *
 * The only live cancel input the pipeline has is the `AbortSignal` it is handed
 * by the route (`runAstraOverHttp` turns it into `client.abort(sessionId)` plus
 * an abort of the blocking prompt POST). That signal comes from an
 * `AbortController` held in a `Map` inside the **generation-routes closure**.
 * Three separate holes followed from that:
 *
 *  1. `POST /projects/:id/cancel` — the project-keyed Stop — lives in a
 *     different route file and cannot reach that map. It wrote the Redis
 *     markers and flipped the project status, and that was all. The engine
 *     never heard about it.
 *  2. Under PM2 cluster mode the cancel request can land on a **different
 *     worker** than the one driving the generation, at which point even the
 *     generation-keyed route's map is the wrong process's map.
 *  3. `engine:cancel:{projectId}`, the flag documented as the engine-readable
 *     cooperative cancel, has no reader anywhere — the in-container
 *     `react_agent` that polled it belongs to the retired Anton engine.
 *
 * ## What this does
 *
 * Registers the run's `AbortController` centrally (so every cancel route
 * reaches it through the pipeline service rather than through a closure) and,
 * because process-local memory is not enough in a clustered deployment, polls
 * the durable `gen:<id>:cancelled` marker that `cancelGeneration` already
 * writes. Whichever worker owns the run sees the marker within one poll period
 * and aborts its own controller.
 *
 * The marker is the same key `finalizeAfterGeneration` already treats as
 * authoritative, so there is no new source of truth here — only a reader for
 * one that had none.
 */

/** Minimal Redis surface — `get` is all the poll needs. */
export interface CancelMarkerReader {
  get(key: string): Promise<string | null>;
}

export interface CancelRegistryLog {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** The durable per-generation cancel marker, written by `cancelGeneration`. */
export function cancelMarkerKey(generationId: string): string {
  return `gen:${generationId}:cancelled`;
}

/**
 * How often a registered run re-reads its cancel marker.
 *
 * 3s is chosen against what it costs to be late rather than against Redis: a
 * generation turn bills continuously, so the poll period is the worst-case
 * extra spend a cross-worker Stop pays for. One `GET` per registered
 * generation per 3s is nothing next to that.
 */
export const CANCEL_POLL_INTERVAL_MS = 3_000;

interface Entry {
  controller: AbortController;
  projectId: string;
  timer: NodeJS.Timeout | null;
}

/**
 * Process-local registry of in-flight generations, with a durable-marker poll
 * so a cancel raised in another process still lands.
 */
export class GenerationCancelRegistry {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly redis: CancelMarkerReader,
    private readonly log: CancelRegistryLog,
    private readonly pollIntervalMs: number = CANCEL_POLL_INTERVAL_MS,
  ) {}

  /**
   * Track a run's abort controller for the life of the run.
   *
   * Idempotent per generationId: re-registering replaces the previous entry
   * (and its poll), which is what a retried/resumed stream wants.
   */
  register(generationId: string, projectId: string, controller: AbortController): void {
    this.release(generationId);
    const entry: Entry = { controller, projectId, timer: null };
    this.entries.set(generationId, entry);

    // Already cancelled before the run even registered — the marker outlives
    // the request that wrote it, so this is a real ordering, not a hypothetical.
    void this.pollOnce(generationId);

    const timer = setInterval(() => {
      void this.pollOnce(generationId);
    }, this.pollIntervalMs);
    // Never hold the event loop open for a poll.
    timer.unref?.();
    entry.timer = timer;
  }

  /** Stop tracking a finished run. Safe to call twice. */
  release(generationId: string): void {
    const entry = this.entries.get(generationId);
    if (!entry) return;
    if (entry.timer) clearInterval(entry.timer);
    this.entries.delete(generationId);
  }

  /**
   * Abort the in-process run for this generation, if this process owns it.
   *
   * Returns whether anything was signalled — the caller logs the difference,
   * because "no local controller" on the worker that owns the run means the
   * marker poll is the only thing left and the stop will be a poll period late
   * instead of immediate.
   */
  abortLocal(generationId: string): boolean {
    const entry = this.entries.get(generationId);
    if (!entry) return false;
    if (entry.controller.signal.aborted) return true;
    entry.controller.abort();
    this.log.info(
      { generationId, projectId: entry.projectId },
      'generation_cancel_signalled_in_process',
    );
    return true;
  }

  /** Is this generation registered in THIS process? Test/diagnostic use. */
  has(generationId: string): boolean {
    return this.entries.has(generationId);
  }

  /**
   * One marker read. Exposed so tests can drive the poll deterministically
   * instead of waiting on a timer.
   */
  async pollOnce(generationId: string): Promise<void> {
    const entry = this.entries.get(generationId);
    if (!entry) return;
    if (entry.controller.signal.aborted) {
      // Already stopping; the run's own teardown will release us.
      return;
    }
    let marked: string | null = null;
    try {
      marked = await this.redis.get(cancelMarkerKey(generationId));
    } catch (err) {
      // A Redis blip must not kill a healthy generation. The next tick retries.
      this.log.warn({ err, generationId }, 'cancel_marker_poll_failed');
      return;
    }
    if (!marked) return;
    this.log.info(
      { generationId, projectId: entry.projectId },
      'generation_cancel_observed_from_marker',
    );
    this.abortLocal(generationId);
  }

  /** Release everything — process shutdown. */
  clear(): void {
    for (const generationId of [...this.entries.keys()]) this.release(generationId);
  }
}
