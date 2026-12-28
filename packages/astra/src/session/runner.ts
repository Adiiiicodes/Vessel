// One runner per session (old `effect/runner.ts` + `session/run-state.ts`): a prompt that finds the runner busy JOINS
// the active run and gets the same answer; `cancel` aborts the run, lets it unwind, and answers every joiner with the
// last assistant message (the old `onInterrupt`). `onIdle` publishes the idle status when the run ends.

export interface RunnerHooks<T> {
  onIdle(): void;
  onInterrupt(): Promise<T>;
}

interface Run<T> {
  controller: AbortController;
  done: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
  settled: Promise<void>;
  cancelled: boolean;
}

/** How long `cancel` waits for the aborted run to unwind (halt + cleanup) before answering anyway. */
export const CANCEL_GRACE_MS = 3000;

export class Runner<T> {
  private run: Run<T> | undefined;

  constructor(private readonly hooks: RunnerHooks<T>) {}

  get busy(): boolean {
    return this.run !== undefined;
  }

  /** Start `work` when idle, else join the active run. */
  ensureRunning(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.run) return this.run.done;
    const controller = new AbortController();
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const run: Run<T> = { controller, done, resolve, reject, settled: Promise.resolve(), cancelled: false };
    this.run = run;
    const finish = (): void => {
      if (this.run !== run) return;
      this.run = undefined;
      this.hooks.onIdle();
    };
    run.settled = (async () => {
      try {
        const value = await work(controller.signal);
        if (run.cancelled) return;
        finish();
        resolve(value);
      } catch (error) {
        if (run.cancelled) return;
        finish();
        reject(error);
      }
    })();
    return done;
  }

  /** No-op when idle (the caller then just publishes idle). */
  async cancel(): Promise<boolean> {
    const run = this.run;
    if (!run) return false;
    this.run = undefined;
    run.cancelled = true;
    run.controller.abort();
    await Promise.race([run.settled, new Promise<void>((resolve) => setTimeout(resolve, CANCEL_GRACE_MS).unref())]);
    try {
      run.resolve(await this.hooks.onInterrupt());
    } catch (error) {
      run.reject(error);
    }
    // `idleIfCurrent`: a prompt may already have started a new run on this runner while the old one unwound
    if (!this.run) this.hooks.onIdle();
    return true;
  }
}
