import { resolve } from 'node:path';
import type { ResolvedConfig } from '../config/index.js';
import type { EventBus } from '../events/index.js';
import type { SessionStatus } from '../store/index.js';

/** Normalise a directory exactly once, everywhere: query `directory`, else `x-astra-directory`, else cwd. */
export function resolveDirectory(raw?: string | undefined): string {
  return resolve(raw && raw.length > 0 ? raw : process.cwd());
}

/**
 * A permission ask that is parked until `POST /permission/:id/reply`. The permission engine (W2/W3) adds
 * entries here when it asks and removes them when settled; it may attach whatever it needs to settle the ask.
 */
export interface PendingPermission {
  id: string;
  sessionID: string;
  [key: string]: unknown;
}

export interface PendingQuestion {
  id: string;
  sessionID: string;
  [key: string]: unknown;
}

type Disposer = () => void | Promise<void>;

/**
 * Per-directory state, created lazily from `?directory=` (or the stored directory of a session).
 * Status map, pending asks and anything registered through `state()` die with the instance on dispose.
 */
export class Instance {
  /** Only non-idle sessions are present: "missing == idle" (01 section 2.6). */
  readonly status = new Map<string, SessionStatus>();
  readonly pendingPermissions = new Map<string, PendingPermission>();
  readonly pendingQuestions = new Map<string, PendingQuestion>();
  /**
   * `dispose.scoped`: this instance's config as of a global config change that did not dispose it. The runtime state
   * was built from the old config, so `GET /config` keeps reporting it (and a host `ping` re-registers and disposes
   * just this directory) instead of claiming a model the instance cannot serve. Gone with the instance.
   */
  pinnedConfig?: ResolvedConfig;

  private readonly disposers: Disposer[] = [];
  private readonly slots = new Map<string | symbol, unknown>();

  constructor(
    readonly directory: string,
    private readonly bus: EventBus,
  ) {}

  /**
   * Publish `session.status`, then for idle also the deprecated `session.idle`, then drop the key
   * (publish-before-update order of the old harness).
   */
  setStatus(sessionID: string, status: SessionStatus): void {
    this.bus.publish(this.directory, 'session.status', { sessionID, status });
    if (status.type === 'idle') {
      this.bus.publish(this.directory, 'session.idle', { sessionID });
      this.status.delete(sessionID);
      return;
    }
    this.status.set(sessionID, status);
  }

  getStatus(sessionID: string): SessionStatus {
    return this.status.get(sessionID) ?? { type: 'idle' };
  }

  /** Lazily created per-instance state (read-dedupe caches, runner tables, ...). Dropped on dispose. */
  state<T>(key: string | symbol, init: () => T): T {
    if (!this.slots.has(key)) this.slots.set(key, init());
    return this.slots.get(key) as T;
  }

  /** Register cleanup run on dispose (reject pending asks, cancel runners, ...). Runs in registration order. */
  onDispose(fn: Disposer): void {
    this.disposers.push(fn);
  }

  /** Run disposers (errors are swallowed so one failure cannot block shutdown), then clear all state. */
  async runDisposers(): Promise<void> {
    for (const fn of this.disposers.splice(0)) {
      try {
        await fn();
      } catch {
        // keep disposing
      }
    }
    this.status.clear();
    this.pendingPermissions.clear();
    this.pendingQuestions.clear();
    this.slots.clear();
  }
}

export interface InstanceRegistryOptions {
  bus: EventBus;
  /** Called after the instance's own disposers, to cancel runners owned by the session runtime. */
  onDispose?: (instance: Instance) => void | Promise<void>;
}

export class InstanceRegistry {
  private readonly instances = new Map<string, Instance>();

  constructor(private readonly options: InstanceRegistryOptions) {}

  /** Get or create the instance for an (already resolved) directory. */
  get(directory: string): Instance {
    let instance = this.instances.get(directory);
    if (!instance) {
      instance = new Instance(directory, this.options.bus);
      this.instances.set(directory, instance);
    }
    return instance;
  }

  list(): Instance[] {
    return [...this.instances.values()];
  }

  /**
   * Dispose one instance: disposers, runtime cancellation, then `server.instance.disposed` (which ends that
   * directory's `/event` streams), then forget it. A later request recreates it empty.
   */
  async dispose(directory: string): Promise<void> {
    const instance = this.instances.get(directory);
    if (!instance) return;
    this.instances.delete(directory);
    await instance.runDisposers();
    try {
      await this.options.onDispose?.(instance);
    } catch {
      // runtime failure must not keep streams open
    }
    this.options.bus.publish(directory, 'server.instance.disposed', { directory });
  }

  /** `POST /global/dispose`: every instance, ending every `/event` stream. */
  async disposeAll(): Promise<void> {
    await Promise.all(this.list().map((instance) => this.dispose(instance.directory)));
  }
}
