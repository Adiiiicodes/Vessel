import type { EventBus } from '../events/index.js';
import type { AstraEnv, ConfigStore } from '../config/index.js';
import type { Features } from '../phase2/features.js';
import type { Store } from '../store/index.js';
import type { InstanceRegistry } from './instance.js';
import type { SessionRuntime } from './runtime.js';

/** Everything a route (and the session runtime) can reach. Built once per server by `buildServer`. */
export interface ServerContext {
  bus: EventBus;
  env: AstraEnv;
  config: ConfigStore;
  instances: InstanceRegistry;
  runtime: SessionRuntime;
  /** The SQLite store, opened on first use (a fresh boot answers `/config` and `/global/health` without it). */
  store(): Store;
  /** Server-level Phase 2 flags (`sse.replayEvents`, `dispose.scoped`), read once at boot from `ASTRA_FEATURES` and `experimental.astra`. */
  features: Features;
  /** Heartbeat period for `GET /event`; 10 s like the old harness unless a test shortens it. */
  heartbeatMs: number;
}
