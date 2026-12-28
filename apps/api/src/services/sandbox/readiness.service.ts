// Container readiness — is the in-container agent answering?
//
// ONE surface: `checkReady(projectId)` returns a ReadinessSnapshot, cached in
// Redis under `sandbox:readiness:{projectId}` for 5s. That is a cache, not a
// source of truth: short enough that a polling frontend sees fresh state within
// a tick, long enough that an idle user does not hammer the container.
//
// The probe is `GET /config` on the agent — the same call the warm pool uses to
// decide a container is serviceable. It used to be the retired engine's
// `/health`, which the agent answers 403, so this reported "not ready" for every
// healthy container (known defect #2, fixed in T009).
//
// NOTE: "the agent is up" is not the same question as "my preview is serving".
// A `verifyPreviewServing` helper used to live here and answer the second, but
// it fetched `http://127.0.0.1:<previewPort>/` — the host-published-port model
// that ADR-0001 replaces. From inside the API container that address is the API
// itself, not the project. Re-introduce that check when the preview path dials
// container bridge IPs (T035-T037), not before.

import { agentAnswered } from '../../utils/agent-auth.util.js';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { ContainerService } from './container.service.js';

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


const CACHE_KEY = (projectId: string): string => `sandbox:readiness:${projectId}`;
const CACHE_TTL_S = 5;

export class ReadinessService {
  constructor(private readonly deps: ReadinessDeps) {}

  /**
   * One-shot probe with a short Redis cache. The cache lives only 5 s so a
   * polling client sees fresh state within one tick but doesn't hammer the container.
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
      return agentAnswered(res);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

