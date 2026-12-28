/**
 * Promise-chain mutex. The process-wide `appendLock` serialises message/part appends across sessions
 * (02 section 11.19): SQLite calls are synchronous, but the loop does read-last, await, write sequences
 * that interleave without it.
 */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  /** Run `fn` after every previously queued `run` finished; failures do not poison the queue. */
  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(() => fn());
    this.tail = result.catch(() => undefined);
    return result;
  }
}
