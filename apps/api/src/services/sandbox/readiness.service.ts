// Phase B5 — Anton-readiness polling.
//
// Replaces the demolished Redis-pubsub readiness signal with a REST poll
// against Anton's /health endpoint (B3 contract §4.1). Two surfaces:
//
//   waitForReady(projectId, opts?)  — Promise<void>. Blocks until Anton
//                                     responds 200/ok or the deadline fires.
//   checkReady(projectId)           — Promise<ReadinessSnapshot>. One-shot
//                                     probe; result cached in Redis 5s.
//
// Cached snapshots use the Redis key `sandbox:readiness:{projectId}`. This
// IS a legitimate cache (not state-of-truth) so it isn't on the demolished
// key list. TTL is short enough that a frontend-poll loop sees fresh state
// within one cycle but doesn't hammer Anton when the user just sits idle.

import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import type { ContainerService } from './container.service.js';
import { appHealthPath, type FrameworkHint } from './dev-server.strategy.js';

export interface ReadinessSnapshot {
  ready: boolean;
  reason?: string;
  bridgeIp?: string;
}

/** Structured result of the framework-aware dev-server (preview) readiness probe. */
export interface PreviewServingReport {
  ready: boolean;
  /** Which gate decided the outcome: 'http' (GET /) or 'app-health' (framework path). */
  stage: 'http' | 'app-health';
  status?: number;
  detail?: string;
}

export interface ReadinessDeps {
  redis: Redis;
  /** Port the in-container agent listens on (defaults to 8000). */
  agentPort?: number;
  containerService: ContainerService;
  log?: FastifyBaseLogger | undefined;
}

export interface WaitForReadyOptions {
  timeoutMs?: number;
  initialIntervalMs?: number;
  maxIntervalMs?: number;
  backoffFactor?: number;
  /** Skip DB lookup and use these directly — required when project_containers row doesn't exist yet. */
  containerId?: string;
  bridgeIp?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_INITIAL_INTERVAL_MS = 250;
const DEFAULT_MAX_INTERVAL_MS = 2_000;
const DEFAULT_BACKOFF_FACTOR = 1.5;

const CACHE_KEY = (projectId: string): string => `sandbox:readiness:${projectId}`;
const CACHE_TTL_S = 5;

export class ReadinessService {
  constructor(private readonly deps: ReadinessDeps) {}

  /**
   * Block until Anton /health returns 200 with status='ok'. Exponential
   * backoff with a capped interval; throws READINESS_TIMEOUT on deadline.
   */
  async waitForReady(projectId: string, opts: WaitForReadyOptions = {}): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxIntervalMs = opts.maxIntervalMs ?? DEFAULT_MAX_INTERVAL_MS;
    const backoff = opts.backoffFactor ?? DEFAULT_BACKOFF_FACTOR;
    let interval = opts.initialIntervalMs ?? DEFAULT_INITIAL_INTERVAL_MS;

    const deadline = Date.now() + timeoutMs;
    let resolvedContainerId: string;
    let resolvedBridgeIp: string;
    if (opts.containerId && opts.bridgeIp) {
      resolvedContainerId = opts.containerId;
      resolvedBridgeIp = opts.bridgeIp;
    } else {
      const row = await this.deps.containerService.getProjectContainerRow(projectId);
      if (!row?.container_id) {
        throw new AppError('No container row to probe', {
          code: 'NO_CONTAINER',
          statusCode: 404,
        });
      }
      const ip = await this.deps.containerService.getProjectContainerBridgeIp(projectId);
      if (!ip) {
        throw new AppError('Bridge IP unresolved', {
          code: 'BRIDGE_IP_UNRESOLVED',
          statusCode: 500,
        });
      }
      resolvedContainerId = row.container_id;
      resolvedBridgeIp = ip;
    }
    void resolvedContainerId; // identity is carried by the bridge IP below

    while (Date.now() < deadline) {
      try {
        if (await this.probeAgent(resolvedBridgeIp)) return;
      } catch {
        // ignore — retry until deadline
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(interval, remaining));
      interval = Math.min(Math.floor(interval * backoff), maxIntervalMs);
    }
    throw new AppError(`agent did not become healthy within ${timeoutMs}ms`, {
      code: 'READINESS_TIMEOUT',
      statusCode: 504,
    });
  }

  /**
   * One-shot probe with a short Redis cache. The cache lives only 5 s so a
   * polling client sees fresh state within one tick but doesn't hammer Anton.
   * Returns `{ ready: false, reason: 'stopped' }` without probing if the row
   * is in a non-running state (frontend uses this to decide whether to
   * trigger a resume).
   */
  async checkReady(projectId: string): Promise<ReadinessSnapshot> {
    const cached = await this.deps.redis.get(CACHE_KEY(projectId)).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached) as ReadinessSnapshot;
      } catch {
        // fall through and re-probe
      }
    }

    const row = await this.deps.containerService.getProjectContainerRow(projectId);
    if (!row) {
      const snap: ReadinessSnapshot = { ready: false, reason: 'no_container' };
      await this.cacheSnapshot(projectId, snap);
      return snap;
    }
    if (row.status === 'stopped' || row.status === 'failed' || row.status === 'destroyed') {
      const snap: ReadinessSnapshot = { ready: false, reason: row.status };
      await this.cacheSnapshot(projectId, snap);
      return snap;
    }

    const bridgeIp = await this.deps.containerService.getProjectContainerBridgeIp(projectId);
    if (!bridgeIp) {
      const snap: ReadinessSnapshot = { ready: false, reason: 'bridge_ip_unresolved' };
      await this.cacheSnapshot(projectId, snap);
      return snap;
    }

    // Probe the agent's own config endpoint — the same call the warm pool uses to
    // decide a container is serviceable. The retired engine's /health path is gone;
    // the agent answers 403 on it, so the previous probe reported "not ready" for
    // every healthy container.
    try {
      const ok = await this.probeAgent(bridgeIp);
      const snap: ReadinessSnapshot = ok
        ? { ready: true, bridgeIp }
        : { ready: false, reason: 'agent_not_serving' };
      await this.cacheSnapshot(projectId, snap);
      return snap;
    } catch (err) {
      const snap: ReadinessSnapshot = {
        ready: false,
        reason: (err as { message?: string })?.message ?? 'health_probe_failed',
      };
      await this.cacheSnapshot(projectId, snap);
      return snap;
    }
  }

  /**
   * Framework-aware, one-shot check that the generated app's dev server is
   * actually serving the preview on `previewPort` (a host-published loopback
   * port). Two gates, mirroring the demo's readiness-verifier:
   *   1. GET / must return <500 (the server is listening and the route compiled).
   *   2. For Next.js / Vite, the framework health path (e.g. /_next/static) must
   *      also return <500 — only served once the compiler is up — so we don't
   *      flip "ready" on a still-compiling shell.
   * `none`/static/react frameworks have no second gate; gate 1 is authoritative.
   */
  async verifyPreviewServing(
    previewPort: number,
    framework: FrameworkHint,
    timeoutMs = 8_000,
  ): Promise<PreviewServingReport> {
    let httpStatus: number;
    try {
      const res = await fetch(`http://127.0.0.1:${previewPort}/`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      httpStatus = res.status;
    } catch (err) {
      return { ready: false, stage: 'http', detail: (err as { message?: string })?.message ?? 'fetch_failed' };
    }
    if (httpStatus >= 500) {
      return { ready: false, stage: 'http', status: httpStatus, detail: `GET / returned ${httpStatus}` };
    }

    const healthPath = appHealthPath(framework);
    if (healthPath === null) {
      return { ready: true, stage: 'http', status: httpStatus };
    }

    try {
      const res = await fetch(`http://127.0.0.1:${previewPort}${healthPath}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 500) {
        return {
          ready: false,
          stage: 'app-health',
          status: res.status,
          detail: `[${framework}] ${healthPath} returned ${res.status}`,
        };
      }
      return { ready: true, stage: 'app-health', status: res.status };
    } catch (err) {
      return {
        ready: false,
        stage: 'app-health',
        detail: (err as { message?: string })?.message ?? 'health_probe_failed',
      };
    }
  }

  /** Force-invalidate the cached readiness snapshot (post-resume). */
  async invalidate(projectId: string): Promise<void> {
    await this.deps.redis.del(CACHE_KEY(projectId)).catch(() => undefined);
  }

  private async cacheSnapshot(projectId: string, snap: ReadinessSnapshot): Promise<void> {
    try {
      await this.deps.redis.setex(CACHE_KEY(projectId), CACHE_TTL_S, JSON.stringify(snap));
    } catch (err) {
      this.deps.log?.warn({ err, projectId }, 'readiness_cache_write_failed');
    }
  }
  /**
   * One-shot liveness probe against the in-container agent's config endpoint.
   * Returns false rather than throwing on a non-2xx so a boot-in-progress
   * container is "not ready", not "errored".
   */
  private async probeAgent(bridgeIp: string, timeoutMs = 3000): Promise<boolean> {
    const port = this.deps.agentPort ?? 8000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`http://${bridgeIp}:${port}/config`, { signal: ctrl.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
