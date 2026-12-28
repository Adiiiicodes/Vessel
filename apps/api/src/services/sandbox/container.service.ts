// Container service — manages Docker container lifecycle for sandbox previews.

import { agentAnswered } from '../../utils/agent-auth.util.js';
import Dockerode from 'dockerode';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import * as crypto from 'node:crypto';
import { AppError } from '@vessel/shared';
import type { AppConfig } from '../../config/index.js';
import type { ContainerState, ContainerStatus, BuildProgress, PoolEntry, ProjectContainerRow, ProjectContainerStatus } from './sandbox.types.js';
import { collectFilePaths } from '../../utils/archive.util.js';
import { ZIP_ENV_EXCLUDE_ARGS } from '../../utils/env-file.util.js';
import { chooseDevServer } from './dev-server.strategy.js';
import { WarmPoolRepository } from './warm-pool.repository.js';
import { PortAllocator } from './port-allocator.js';
import {
  ContainerLauncher,
  resolveSandboxContainer,
  CONTAINER_PREVIEW_PORT,
  MOBILE_DEV_SERVER_PORT,
} from './container-launcher.js';
import { DiagnosticBuffer } from './diagnostic-buffer.js';
import { VolumeService } from './volume.service.js';
import { clearPreviewReadiness } from './preview-readiness.js';
import { BACKEND_INTERNAL_PORT } from './backend-health.js';
import { portsFromContainerState } from '../preview/preview.types.js';
import { WORKSPACE_USER } from './pipeline.service.js';
import { boundedExec, type BoundedExecResult } from './bounded-exec.js';
import { ContainerRemovalPendingError, confirmContainerRemoval } from './confirm-container-removal.js';
import { shellCmd } from './exec-env.js';

/**
 * What `ps` shows for the in-container agent, as sandbox/base/agent-server.sh
 * execs it (`node <harness>/dist/main.js serve …`). `restartOpencode` finds the
 * process to kill by this. It went stale once: the harness swap changed the argv
 * from `bun … index.ts serve`, the old pattern matched nothing, and every resumed
 * workspace kept an agent holding its pre-hydrate (empty) session DB while the
 * restart reported healthy.
 */
export const AGENT_SERVE_ARGV_MARKER = 'dist/main.js serve';

/**
 * The oldest a `runs` row can be and still be a turn in flight (see
 * `hasLiveRun`). The turn watchdog kills a turn at its wall-clock cap —
 * 30 min by default, 45 min for a motion run (config/env/agent.ts) — and the
 * post-turn phase adds the 8 min preview-ensure budget plus its checks. Three
 * hours is three times that worst case, so a slow legitimate turn or a raised
 * cap is never read as dead, while a row orphaned by a crashed API stops
 * pinning its container the same afternoon. A constant, not derived from
 * config: partially-constructed services (tests, scripts) have no `agent`
 * config, and a guard that throws there would fail closed for everything.
 */
export const LIVE_RUN_MAX_AGE_MS = 3 * 60 * 60 * 1000;

// ── ContainerService ─────────────────────────────────────────────────────────

export class ContainerService {
  private readonly containerTtlSeconds: number;
  /**
   * KEPT DELIBERATELY, and currently unused for preview/backend ports.
   *
   * ADR-0001 removed the only two callers: nothing about a sandbox is
   * host-bound any more. The class and the `port_allocations` table are correct
   * and were expensive to get right (range scan, unique constraint, a bounded
   * self-heal for the desync between the table and its consumer). A genuinely
   * host-bound service later should use this rather than reinvent it.
   */
  readonly portAllocator: PortAllocator;
  readonly containerLauncher: ContainerLauncher;
  readonly diagnostics: DiagnosticBuffer;
  // Per-project workspace volume helper. Built from the same docker + log this
  // service already holds (VolumeService needs nothing else), so no constructor
  // signature change is required. Used by the idle reaper to dehydrate /app
  // into the project volume before the container is removed.
  readonly volumes: VolumeService;

  constructor(
    private readonly docker: Dockerode,
    private readonly redis: Redis,
    private readonly config: AppConfig,
    private readonly db?: Pool,
    private readonly log?: FastifyBaseLogger,
  ) {
    this.containerTtlSeconds = config.docker.containerTtlMinutes * 60 * 2;
    // Postgres-backed port allocator (B1). db is optional in unit tests; the
    // allocator will throw if anyone actually calls it without db wired up.
    this.portAllocator = new PortAllocator(
      db as Pool,
      docker,
      {
        preview: { min: config.docker.previewPortMin, max: config.docker.previewPortMax },
        backend: { min: config.docker.backendPortMin, max: config.docker.backendPortMax },
      },
      log,
    );
    // B2 — security-hardened launcher + Anton boot helper + ring buffer.
    this.containerLauncher = new ContainerLauncher(docker, config, log);
    this.diagnostics = new DiagnosticBuffer();
    this.volumes = new VolumeService(docker, log);
  }

  private containerKey(projectId: string): string {
    return `container:${projectId}`;
  }

  /**
   * D6 live-backend tier marker. The key's own Redis TTL *is* the tier expiry, so
   * the tier is self-reclaiming: there is no state to sweep and no way to leak an
   * unbounded one. Reads mirror hasActiveMobilePreview (`preview:target:{id}`).
   */
  private liveBackendKey(projectId: string): string {
    return `backend:live:${projectId}`;
  }

  private get liveBackendTtlSeconds(): number {
    return Math.max(60, this.config.docker.liveBackendTtlMinutes * 60);
  }

  /**
   * Arm (or renew) the LIVE BACKEND tier for a project — a partial generation left a
   * reachable `api-<projectId>` backend the user will develop against for days.
   *
   * Deliberately bounded (see LIVE_BACKEND_TTL_MINUTES): this holds a sandbox
   * container out of the 15-minute idle reaper, which is the most expensive thing
   * the platform can do. Best-effort; a Redis failure simply means the backend
   * reaps on the normal preview clock (fail CHEAP, never fail expensive).
   */
  async markLiveBackend(projectId: string): Promise<void> {
    const ttl = this.liveBackendTtlSeconds;
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    try {
      await this.redis.setex(
        this.liveBackendKey(projectId),
        ttl,
        JSON.stringify({ tier: 'live', expiresAt }),
      );
      // The api- lane resolves its upstream from `container:{id}`, whose TTL is a
      // fraction of the tier's — hold it for at least as long or the lane 503s
      // 'not_registered' over a container that is very much alive.
      await this.redis.expire(this.containerKey(projectId), ttl);
      this.log?.info({ projectId, expiresAt, ttlSeconds: ttl }, 'live_backend_tier_marked');
    } catch (err) {
      this.log?.warn({ err, projectId }, 'live_backend_tier_mark_failed');
    }
  }

  /** Tier expiry for a project, or null when it has no (unexpired) live backend. */
  async getLiveBackendExpiry(projectId: string): Promise<Date | null> {
    try {
      const raw = await this.redis.get(this.liveBackendKey(projectId));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { expiresAt?: string };
      if (!parsed.expiresAt) return null;
      const at = new Date(parsed.expiresAt);
      return Number.isFinite(at.getTime()) && at.getTime() > Date.now() ? at : null;
    } catch {
      // Fail OPEN to reaping: a Redis hiccup must never wedge a container forever.
      return null;
    }
  }

  /** True while a project's live-backend tier is armed and unexpired. */
  async hasLiveBackend(projectId: string): Promise<boolean> {
    return (await this.getLiveBackendExpiry(projectId)) !== null;
  }

  /**
   * TTL to write on `container:{projectId}`. Normally the fixed container TTL; for a
   * live-backend project, whichever is longer — the state cache must outlive the
   * tier, not the other way round.
   */
  private async stateTtlSeconds(projectId: string): Promise<number> {
    try {
      const remaining = await this.redis.ttl(this.liveBackendKey(projectId));
      return remaining > this.containerTtlSeconds ? remaining : this.containerTtlSeconds;
    } catch {
      return this.containerTtlSeconds;
    }
  }

  // ── Status funnel (TASK 1.6) ─────────────────────────────────────────────
  //
  // The single writer for project_containers status transitions. Replaces the
  // scattered ad-hoc UPDATEs so the typed columns (status, ports, timestamps —
  // the source of truth for routing/the proxy/the reaper) and the Redis
  // ContainerState cache (what the proxy's getState reads) move in lock-step and
  // can't desync. `expectStatus` makes a transition conditional on the row's
  // current status, so a crash-recovery reconcile that already moved the row
  // can't be clobbered, and a stale transition is rejected (returns false).
  //
  // NOT used for the in-advisory-lock `resuming` commit in ResumeService: that
  // write is transactional with pg_try_advisory_xact_lock on the SAME pg
  // connection and must stay there to keep the lock + the transition atomic.

  /** Map a project_containers status to the Redis ContainerState cache status. */
  private cacheStatusFor(status: ProjectContainerStatus): ContainerStatus {
    switch (status) {
      case 'running':
        return 'running';
      case 'stopped':
      case 'destroyed':
        return 'stopped';
      case 'failed':
        return 'failed';
      case 'resuming':
      case 'provisioning':
        return 'building';
    }
  }

  async transitionStatus(
    selector: { projectId: string } | { containerId: string },
    status: ProjectContainerStatus,
    ctx: {
      /** Apply only if the row's CURRENT status equals this (desync/zombie guard). */
      expectStatus?: ProjectContainerStatus;
      /** Port columns — null clears them; undefined leaves them unchanged. */
      previewPort?: number | null;
      backendPort?: number | null;
      /** Convenience: NULL both port columns (stop/destroy paths). */
      nullPorts?: boolean;
      touchLastActiveAt?: boolean;
      touchLastStartedAt?: boolean;
      touchLastStoppedAt?: boolean;
      /** Cache-only: container backing the row + preview URL (running transition). */
      containerId?: string;
      previewUrl?: string;
      startedAt?: number;
    } = {},
  ): Promise<boolean> {
    const sets: string[] = ['status = $2'];
    const params: unknown[] = [
      'projectId' in selector ? selector.projectId : selector.containerId,
      status,
    ];
    const add = (frag: string, val: unknown): void => {
      params.push(val);
      sets.push(frag.replace('$N', `$${params.length}`));
    };
    if (ctx.nullPorts) {
      sets.push('preview_port = NULL', 'backend_port = NULL');
    } else {
      if (ctx.previewPort !== undefined) add('preview_port = $N', ctx.previewPort);
      if (ctx.backendPort !== undefined) add('backend_port = $N', ctx.backendPort);
    }
    if (ctx.touchLastActiveAt) sets.push('last_active_at = NOW()');
    if (ctx.touchLastStartedAt) sets.push('last_started_at = NOW()');
    if (ctx.touchLastStoppedAt) sets.push('last_stopped_at = NOW()');

    const keyCol = 'projectId' in selector ? 'project_id' : 'container_id';
    let where = `${keyCol} = $1`;
    if (ctx.expectStatus) {
      params.push(ctx.expectStatus);
      where += ` AND status = $${params.length}`;
    }

    if (!this.db) return false;
    const res = await this.db.query<{ project_id: string }>(
      `UPDATE project_containers SET ${sets.join(', ')} WHERE ${where} RETURNING project_id`,
      params,
    );
    const updated = (res.rowCount ?? 0) > 0;
    if (!updated) {
      // expectStatus guard rejected the write (or no such row) — do NOT touch the
      // cache, so the two stores can't desync on a no-op transition.
      if (ctx.expectStatus) {
        this.log?.warn({ selector, status, expectStatus: ctx.expectStatus }, 'transition_status_guard_rejected');
      }
      return false;
    }

    // Roll the Redis cache forward best-effort so the proxy's getState matches
    // the typed columns. A malformed merge must never fail a good DB transition.
    const projectId = res.rows[0]?.project_id;
    if (projectId) {
      // A non-running cache status already stops the proxy serving (it gates on
      // status==='running' && port), so we don't need to clear the cache port on
      // stop/destroy — just set a positive port on the running transition.
      const patch: Partial<ContainerState> = { status: this.cacheStatusFor(status) };
      if (ctx.containerId) patch.containerId = ctx.containerId;
      if (status === 'running' && ctx.previewPort != null) patch.port = ctx.previewPort;
      if (ctx.previewUrl !== undefined) patch.previewUrl = ctx.previewUrl;
      if (ctx.startedAt !== undefined) patch.startedAt = ctx.startedAt;
      try {
        await this.setState(projectId, patch);
      } catch (err) {
        this.log?.warn({ err, projectId }, 'transition_status_cache_rollforward_failed');
      }
    }
    return updated;
  }

  // ── State management (legacy Redis-only path) ────────────────────────────

  async setState(projectId: string, state: Partial<ContainerState>): Promise<void> {
    const key = this.containerKey(projectId);
    const existing = await this.getState(projectId);
    const merged: ContainerState = {
      projectId,
      generationId: '',
      userId: '',
      status: 'queued',
      ...existing,
      ...state,
    };
    await this.redis.setex(key, await this.stateTtlSeconds(projectId), JSON.stringify(merged));
  }

  async getState(projectId: string): Promise<ContainerState | null> {
    const raw = await this.redis.get(this.containerKey(projectId));
    if (!raw) return null;
    // A corrupt/legacy cached value must not throw out of here: getState feeds
    // the preview/proxy/readiness paths (e.g. GET /sandbox/preview/:projectId),
    // and an unguarded JSON.parse would 500 those. Treat a bad value as "no
    // state" (callers already handle null → 404/not-ready) and log it.
    try {
      return JSON.parse(raw) as ContainerState;
    } catch (err) {
      this.log?.warn({ err, projectId }, 'container_state_parse_failed');
      return null;
    }
  }

  /**
   * Refresh the TTL on the container's Redis ContainerState cache
   * (`container:{projectId}`) WITHOUT a read-modify-write. The preview proxy's
   * WEB lane resolves its upstream from this key, but — unlike the DAX/Expo
   * registry, which self-refreshes on live proxy traffic — nothing kept this key
   * warm while a WEB preview was being actively viewed, so it silently expired on
   * its fixed TTL and the public subdomain then 503'd 'not_registered' over a
   * perfectly healthy container. Mirrors PreviewRegistry.touch. Best-effort:
   * `expire` is a no-op when the key is already gone.
   */
  async touch(projectId: string): Promise<void> {
    await this.redis.expire(this.containerKey(projectId), await this.stateTtlSeconds(projectId));
    // D6 keep-alive: real api-<id> traffic RENEWS the live-backend tier, so a backend
    // the user is actively developing against never lapses, while one nobody has
    // called for the whole TTL does. `expire` is a no-op once the key is gone, so an
    // expired tier is never silently resurrected.
    await this.redis
      .expire(this.liveBackendKey(projectId), this.liveBackendTtlSeconds)
      .catch(() => undefined);
  }

  /**
   * Record a warm-pool generation container as a RUNNING project container so
   * the inactivity reaper (stopInactiveContainers) can find and reap it.
   *
   * The warm-generation path tracks live preview state in Redis
   * (setState) only; without this `project_containers` row the container is
   * invisible to the reaper and would leak forever as a 'claimed' warm
   * container holding a preview. `last_active_at = NOW()` starts the idle
   * clock at generation finish. Idempotent per project; best-effort.
   */
  async recordRunningProjectContainer(args: {
    projectId: string;
    containerId: string;
    userId: string;
    previewPort: number;
    backendPort?: number | null;
    host?: string;
  }): Promise<void> {
    if (!this.db) return;
    try {
      await this.db.query(
        `INSERT INTO project_containers
           (project_id, container_id, preview_port, backend_port, host, username,
            status, user_id, last_started_at, last_active_at)
         VALUES ($1, $2, $3, $4, $5, 'agent', 'running', $6, NOW(), NOW())
         ON CONFLICT (project_id) DO UPDATE SET
           container_id   = EXCLUDED.container_id,
           preview_port   = EXCLUDED.preview_port,
           backend_port   = COALESCE(EXCLUDED.backend_port, project_containers.backend_port),
           host           = EXCLUDED.host,
           status         = 'running',
           user_id        = EXCLUDED.user_id,
           last_started_at = NOW(),
           last_active_at = NOW()`,
        [
          args.projectId,
          args.containerId,
          args.previewPort,
          args.backendPort ?? null,
          args.host ?? 'localhost',
          args.userId,
        ] as unknown[],
      );
    } catch (err) {
      this.log?.warn({ err, projectId: args.projectId }, 'record_running_project_container_failed');
    }
  }

  /**
   * Record a freshly-claimed warm-generation container as a PROVISIONING
   * project container, BEFORE the engine starts writing code.
   *
   * This is what lets the in-app Code panel (GET /sandbox/files/:projectId/*)
   * resolve the live container and list/read files *while generation is still
   * running*. Without this row, authorizeFileRequest() finds no
   * project_containers row and 404s ("No sandbox container exists for this
   * project yet") for the entire build — and forever after, if no live preview
   * boots (the old finalize path only wrote the row when previewUrl was set).
   *
   * Status is 'provisioning', NOT 'running', on purpose: the inactivity reaper,
   * the docker-state reconciler, and the process watchdog all filter on
   * status='running', so a long (10–30 min) generation can never be reaped
   * mid-build. finalizeGeneration flips this row to 'running' to start the idle
   * clock. backend_port is preserved by recordRunningProjectContainer's COALESCE
   * so the finalize flip can't null it out. Idempotent per project; best-effort
   * (a write failure only degrades the Code panel, never the generation).
   */
  async recordGeneratingProjectContainer(args: {
    projectId: string;
    containerId: string;
    userId: string;
    previewPort: number;
    backendPort?: number | null;
    host?: string;
  }): Promise<void> {
    if (!this.db) return;
    try {
      await this.db.query(
        `INSERT INTO project_containers
           (project_id, container_id, preview_port, backend_port, host, username,
            status, user_id, last_started_at, last_active_at)
         VALUES ($1, $2, $3, $4, $5, 'agent', 'provisioning', $6, NOW(), NOW())
         ON CONFLICT (project_id) DO UPDATE SET
           container_id   = EXCLUDED.container_id,
           preview_port   = EXCLUDED.preview_port,
           backend_port   = COALESCE(EXCLUDED.backend_port, project_containers.backend_port),
           host           = EXCLUDED.host,
           status         = 'provisioning',
           user_id        = EXCLUDED.user_id,
           last_started_at = NOW(),
           last_active_at = NOW()`,
        [
          args.projectId,
          args.containerId,
          args.previewPort,
          args.backendPort ?? null,
          args.host ?? 'localhost',
          args.userId,
        ] as unknown[],
      );
    } catch (err) {
      this.log?.warn(
        { err, projectId: args.projectId },
        'record_generating_project_container_failed',
      );
    }
  }

  // ── Port allocation moved to PortAllocator (B1) ──────────────────────────

  // ── provisionContainer (B2) ──────────────────────────────────────────────
  //
  // The new provisioning flow:
  //   1. UPSERT row into `project_containers` with status='provisioning'.
  //   (The retired engine bind/boot steps were removed in T009: the agent is
  //   started by the image entrypoint, not by the host.)
  //   4. Status flip to 'running' happens in the caller (B5's
  //      ReadinessService waits for Anton /health; then UPDATE row).
  //
  // No SSH credentials returned. Caller (workflow Activity in B10) uses
  // the returned bridgeIp to reach the agent.

  async provisionContainer(args: {
    projectId: string;
    userId: string;
    generationId: string;
    entry: PoolEntry;
    bridgeIp: string;
  }): Promise<{
    containerId: string;
    previewPort: number;
    backendPort: number;
    bridgeIp: string;
  }> {
    if (!this.db) throw new Error('ContainerService: db not initialized');
    const { projectId, userId, entry, bridgeIp } = args;

    // 1. UPSERT row. No ssh_port / encrypted_private_key (C3 dropped them).
    await this.db.query(
      `INSERT INTO project_containers
         (project_id, container_id, preview_port, backend_port, host, username,
          status, user_id, last_started_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'provisioning', $7, NOW())
       ON CONFLICT (project_id) DO UPDATE SET
         container_id    = EXCLUDED.container_id,
         preview_port    = EXCLUDED.preview_port,
         backend_port    = EXCLUDED.backend_port,
         host            = EXCLUDED.host,
         username        = EXCLUDED.username,
         status          = 'provisioning',
         user_id         = EXCLUDED.user_id,
         last_started_at = NOW(),
         last_active_at  = NOW()`,
      [
        projectId,
        entry.containerId,
        entry.previewPort,
        entry.backendPort,
        entry.host,
        'agent',
        userId,
      ] as unknown[],
    );

    // 2. Bind the project — writes /etc/microdolphin/project.json. Hard
    //    failure if exec exits non-zero.

    // 3. Spawn the Anton process (detached). Best-effort log capture into
    //    DiagnosticBuffer happens inside.

    this.log?.info(
      {
        op: 'provision.container',
        projectId,
        containerId: entry.containerId,
        previewPort: entry.previewPort,
      },
      'container_provisioned',
    );

    return {
      containerId: entry.containerId,
      previewPort: entry.previewPort,
      backendPort: entry.backendPort,
      bridgeIp,
    };
  }

  /**
   * Resolve a running project container's docker-network IP address. Used
   * to address the agent HTTP endpoint inside the
   * sandbox network. Returns null if the container row is missing or the
   * docker inspect call fails.
   */
  /**
   * P2 — does the daemon still have this container?
   *
   * After a core-services redeploy the row can still name a container that no
   * longer exists. Every downstream step then fails obscurely — the bridge-IP
   * lookup returns null (`bridge_ip_lookup_failed`), hydrate 409s against the dead
   * id — instead of falling back to a fresh warm container. Resume asks this
   * BEFORE it trusts the recorded id. Never throws: unknown ⇒ dead.
   */
  async isProjectContainerAlive(containerId: string): Promise<boolean> {
    try {
      const info = await (await resolveSandboxContainer(this.docker, containerId)).inspect();
      return info.State?.Running === true;
    } catch {
      return false;
    }
  }

  /**
   * P2 — forget a container the daemon no longer has.
   *
   * A recorded `container_id` that no longer exists poisons every subsequent
   * resume: the bridge-IP lookup returns null, hydrate is attempted against the
   * dead id and 409s, and the row is left mid-flight so the NEXT resume is
   * rejected 202 `RESUME_IN_PROGRESS` — the observed "stuck Provisioning for 30
   * minutes with five idle warm containers". Null the reference and park the row
   * at `failed`, which is a RESUMABLE state, so the next pass takes the
   * `begin_resume` branch and claims a fresh warm container.
   *
   * Guarded on the id so a concurrent provision that already rebound the row is
   * never clobbered. Idempotent; never throws.
   *
   * Returns whether the dead reference is actually gone. **The caller must not
   * re-enter the acquire path on `false`.** This used to return void while
   * writing `container_id = NULL` into a column that is `NOT NULL` in the
   * original schema (migration 006; only `preview_port`'s NOT NULL was ever
   * dropped, in 015). Every call therefore threw, the catch swallowed it, the
   * row kept naming the dead container, and the caller recursed into the same
   * branch — unbounded, until the stack blew. (known defect #1.)
   *
   * NULL is attempted first, because the baseline schema (T021) makes the column
   * nullable. The `''` sentinel is the fallback so the reference is cleared even
   * against a database still carrying the old constraint. Both values are falsy,
   * so every `if (!row.container_id)` downstream reads them identically.
   */
  async clearDeadContainerRef(projectId: string, deadContainerId: string): Promise<boolean> {
    if (!this.db) return false;
    for (const [via, value] of [
      ['null', null],
      ['sentinel', ''],
    ] as const) {
      try {
        const res = (await this.db.query(
          `UPDATE project_containers
              SET container_id = $3, preview_port = NULL, backend_port = NULL, status = 'failed'
            WHERE project_id = $1 AND container_id = $2`,
          [projectId, deadContainerId, value] as unknown[],
        )) as { rowCount?: number } | null;
        await this.setState(projectId, { status: 'failed' }).catch(() => undefined);
        // rowCount 0 means a concurrent provision already rebound the row. The
        // dead reference is gone either way, which is all the caller asked.
        this.log?.warn(
          { projectId, containerId: deadContainerId, via, rowCount: res?.rowCount ?? 0 },
          'resume_dead_container_ref_cleared',
        );
        return true;
      } catch (err) {
        this.log?.warn(
          { err, projectId, containerId: deadContainerId, via },
          'clear_dead_container_ref_failed',
        );
      }
    }
    return false;
  }

  async getProjectContainerBridgeIp(projectId: string): Promise<string | null> {
    const row = await this.getProjectContainerRow(projectId);
    if (!row?.container_id) return null;
    // LOCAL DEV: engines are reached over published loopback ports, not a bridge
    // IP — the addressing host is always 127.0.0.1.
    if (this.config.docker.publishHostPorts) return '127.0.0.1';
    try {
      return await this.readBridgeIp(row.container_id, this.config.docker.sandboxNetworkName);
    } catch (err) {
      this.log?.warn({ err, projectId }, 'bridge_ip_lookup_failed');
      return null;
    }
  }

  /** Look up bridge IP directly by container ID (for warm-pool claims). */
  async getProjectContainerBridgeIpByContainerId(
    containerId: string,
    sandboxNetworkName: string,
  ): Promise<string | null> {
    try {
      return await this.readBridgeIp(containerId, sandboxNetworkName);
    } catch (err) {
      this.log?.warn({ err, containerId }, 'bridge_ip_by_container_id_failed');
      return null;
    }
  }

  /**
   * Resolve the reachable host + per-engine ports for a warm container's
   * always-on services (Anton/Dax/IC).
   *
   * - PROD (bridge mode): Astra (opencode) listens on the container's BRIDGE
   *   IP at its fixed in-container port.
   * - LOCAL DEV (publishHostPorts): there is NO custom docker network; the
   *   service port is PUBLISHED to 127.0.0.1 on a docker-assigned host port
   *   (Docker Desktop can't route to bridge IPs). We read the live host-port
   *   mapping from `docker inspect`, tolerating brief IPAM/port-publish lag.
   *
   * Returns null when no usable endpoint surfaces (caller treats as fatal for
   * the HTTP hot path).
   */
  /**
   * The address THIS PROCESS reaches a container on: its bridge IP, or loopback
   * under the Docker Desktop escape hatch. Falls back to loopback when the
   * container cannot be inspected, so a probe fails honestly rather than
   * throwing inside a boot path.
   */
  private async reachableHost(containerId: string): Promise<string> {
    try {
      const ep = await this.getContainerEndpoints(containerId);
      return ep?.host ?? '127.0.0.1';
    } catch {
      return '127.0.0.1';
    }
  }

  async getContainerEndpoints(containerId: string): Promise<{
    host: string;
    ports: { agent: number };
  } | null> {
    if (!this.config.docker.publishHostPorts) {
      const bridgeIp = await this.readBridgeIp(
        containerId,
        this.config.docker.sandboxNetworkName,
      ).catch(() => null);
      if (!bridgeIp) return null;
      return { host: bridgeIp, ports: { agent: this.config.agent.opencodePort } };
    }
    // Publish mode — read the container's published host port for Astra.
    const pollMs = 100;
    const deadline = Date.now() + 2000;
    for (;;) {
      const info = await (await resolveSandboxContainer(this.docker, containerId)).inspect();
      const portMap = (info.NetworkSettings?.Ports ?? {}) as Record<
        string,
        Array<{ HostPort?: string }> | null
      >;
      const hostPort = (inContainerPort: number): number | null => {
        const binding = portMap[`${inContainerPort}/tcp`];
        const raw = binding && binding[0] ? binding[0].HostPort : undefined;
        const n = raw ? Number(raw) : NaN;
        return Number.isFinite(n) && n > 0 ? n : null;
      };
      const agentPort = hostPort(this.config.agent.opencodePort);
      if (agentPort) {
        return { host: '127.0.0.1', ports: { agent: agentPort } };
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /**
   * Inspect a container's sandbox-network IP, tolerating the brief start→IPAM lag
   * on Docker Desktop's VM-backed daemon (mirrors ContainerLauncher.resolveBridgeIp).
   * These callers address already-running containers, so the race is unlikely — the
   * short poll is defence-in-depth for symmetry. Returns null if no IP surfaces in
   * the budget; an empty-string IP is treated as "not ready yet". inspect() failures
   * propagate to the caller's catch (which logs + returns null).
   */
  private async readBridgeIp(
    containerId: string,
    sandboxNetworkName: string,
  ): Promise<string | null> {
    const pollMs = 100;
    const deadline = Date.now() + 1000;
    for (;;) {
      const info = await (await resolveSandboxContainer(this.docker, containerId)).inspect();
      const networks = info.NetworkSettings?.Networks ?? {};
      const ip =
        networks[sandboxNetworkName]?.IPAddress ||
        Object.values(networks).find((n) => n?.IPAddress)?.IPAddress ||
        '';
      if (ip) return ip;
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /**
   * Zombie detection (TASK 1.4). A project_containers row can say `running`
   * while the underlying container is unusable. Decide whether it's actually
   * recoverable, or a zombie that must be rebuilt from the warm pool instead of
   * served as already-running. Mirrors the demo's checkContainerIsRecoverable:
   *
   *   - inspect 404            → container_missing (gone)
   *   - Networks empty         → network_detached (daemon restart / net prune;
   *                              host port-forwards point nowhere)
   *   - image inspect 404      → image_missing (sandbox image pruned after a
   *                              deploy; running off in-memory layers, but
   *                              docker start/exec become unreliable)
   *
   * Defensive: only a 404 counts as "missing". Any other (transient) daemon
   * error is treated as recoverable so a hiccup doesn't needlessly rebuild.
   */
  async checkContainerRecoverable(
    containerId: string,
  ): Promise<{ recoverable: true } | { recoverable: false; reason: string }> {
    let info: Dockerode.ContainerInspectInfo;
    try {
      info = await (await resolveSandboxContainer(this.docker, containerId)).inspect();
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode === 404) {
        return { recoverable: false, reason: 'container_missing' };
      }
      return { recoverable: true }; // transient — let the next op surface it
    }
    const networks = info.NetworkSettings?.Networks ?? {};
    if (Object.keys(networks).length === 0) {
      return { recoverable: false, reason: 'network_detached' };
    }
    const imageRef = info.Image;
    if (imageRef) {
      try {
        await this.docker.getImage(imageRef).inspect();
      } catch (err) {
        if ((err as { statusCode?: number })?.statusCode === 404) {
          return { recoverable: false, reason: 'image_missing' };
        }
        // transient — treat as recoverable
      }
    }
    return { recoverable: true };
  }

  /**
   * Read the container's ACTUAL published host port for the preview (container
   * :3000), straight from docker inspect (TASK 1.5). Used to detect/reconcile
   * port drift on resume: a container restarted out-of-band (daemon restart,
   * `docker start`) can republish :3000 to a different host port, leaving the
   * DB/Redis preview_port pointing at a dead port. Returns null on any inspect
   * failure or if :3000 has no host binding.
   */
  async inspectPreviewHostPort(containerId: string): Promise<number | null> {
    return this.inspectHostPort(containerId, 3000);
  }

  /**
   * Read the container's ACTUAL published host port for the DUAL mobile dev server
   * (container :3001 — the Expo web build of a web+mobile project). Unlike
   * :3000/:5000, this binding is Docker-assigned rather than allocator-assigned, so
   * inspect is the ONLY source of truth for it. Returns null when the container
   * predates the binding (a warm container created before this shipped) — callers
   * treat that as "no mobile lane", which degrades to the existing single-preview
   * behaviour rather than failing the generation.
   */
  async inspectMobileHostPort(containerId: string): Promise<number | null> {
    return this.inspectHostPort(containerId, MOBILE_DEV_SERVER_PORT);
  }

  /**
   * Three-state container liveness, for callers whose decision must not rest on
   * a guess.
   *
   * The warm pool's own `isContainerAlive` collapses "the daemon did not answer"
   * into `false`, which is right there — a container it cannot see is one it must
   * not hand out — and WRONG for anything deciding whether a user's generation
   * failed. On 2026-08-03 generation 70db5940's container was recycled mid-run:
   * every route probe failed, the clean-build gate verified nothing, and the run
   * still reported `reason: completed` with no preview and $0.65 spent. Fixing
   * that means failing a run on PROOF the container is gone — and a docker hiccup
   * is not proof. Declaring someone's build failed because `/var/run/docker.sock`
   * blinked would be a worse bug than the one this exists to fix.
   *
   *   `alive`   — it exists and is running.
   *   `gone`    — Docker answered definitively: no such container (404), or it
   *               exists and is not running.
   *   `unknown` — anything else (daemon down, timeout, permission). Callers MUST
   *               treat this as "carry on exactly as before", never as failure.
   */
  async containerLiveness(containerId: string): Promise<'alive' | 'gone' | 'unknown'> {
    try {
      const info = await (await resolveSandboxContainer(this.docker, containerId)).inspect();
      return info.State?.Running === true ? 'alive' : 'gone';
    } catch (err) {
      // Dockerode puts the HTTP status on the error; 404 is the daemon stating
      // the container does not exist, which is the signal we want. The message
      // check is the fallback for the wrapped form this actually arrives in —
      // "(HTTP code 404) no such container - No such container: <id>".
      const status = (err as { statusCode?: number } | null)?.statusCode;
      if (status === 404) return 'gone';
      const message = err instanceof Error ? err.message : String(err);
      if (/no such container/i.test(message)) return 'gone';
      return 'unknown';
    }
  }

  /** Shared inspect → published-host-port read. Null on any failure / no binding. */
  private async inspectHostPort(
    containerId: string,
    inContainerPort: number,
  ): Promise<number | null> {
    try {
      const info = await (await resolveSandboxContainer(this.docker, containerId)).inspect();
      const portMap = (info.NetworkSettings?.Ports ?? {}) as Record<
        string,
        Array<{ HostPort?: string }> | null
      >;
      const binding = portMap[`${inContainerPort}/tcp`];
      const raw = binding && binding[0] ? binding[0].HostPort : undefined;
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  }

  // ── Expose internal references for pipeline service ──────────────────────

  /** Returns the raw Dockerode instance (used by pipeline to run exec commands). */
  getDockerRef(): Dockerode {
    return this.docker;
  }

  /** Fetch the project_containers row directly. */
  async getProjectContainerRow(projectId: string): Promise<ProjectContainerRow | null> {
    if (!this.db) return null;
    const result = await this.db.query<ProjectContainerRow>(
      `SELECT * FROM project_containers WHERE project_id = $1`,
      [projectId],
    );
    return result.rows[0] ?? null;
  }

  // ── Touch activity (called on every SSH tool use) ─────────────────────────

  async touchActivity(projectId: string): Promise<void> {
    if (!this.db) return;
    // Update Postgres last_active_at for inactivity cron
    await this.db.query(
      `UPDATE project_containers SET last_active_at = NOW() WHERE project_id = $1`,
      [projectId],
    );
  }

  /**
   * Throttled `last_active_at` bump for HIGH-FREQUENCY callers — the preview
   * proxy, which fires many requests per page load (and, for a mobile app, per
   * backend API call from the phone), and since T047 the workspace heartbeat,
   * which a client sends on a timer whether or not a preview is open.
   *
   * They deliberately share ONE gate per workspace rather than a gate each: two
   * sources of liveness feeding one clock is the intended behaviour, and a
   * per-caller gate would multiply the write budget by the number of callers. A Redis SET-NX gate collapses a burst to
   * ONE Postgres UPDATE per `windowSeconds` per project, shared across proxy
   * workers, so an actively-viewed preview OR an actively-called companion
   * backend keeps the inactivity reaper's clock fresh without a DB write per
   * request. This is what makes "live while the project is awake" hold: the
   * container only reaps after a genuine idle gap with no traffic. Best-effort —
   * a Redis hiccup just skips this tick rather than hammering Postgres.
   */
  async touchActivityThrottled(projectId: string, windowSeconds = 60): Promise<void> {
    try {
      const gate = await this.redis.set(`preview:activity:${projectId}`, '1', 'EX', windowSeconds, 'NX');
      if (gate !== 'OK') return;
    } catch {
      return;
    }
    await this.touchActivity(projectId).catch(() => undefined);
  }

  // ── Stop container due to inactivity ─────────────────────────────────────
  // Project-attached lifecycle: `docker stop`, and NOTHING else destructive.
  //
  // T046 made the stop non-destructive: the container stays, exited, and resume
  // starts that same one. Two things this comment used to promise are also gone
  // — there are no ports to release (ADR-0001: sandboxes publish nothing, so the
  // ports are fixed and container-internal) and no SSH to re-provision (dropped
  // in C3).

  /**
   * Run `fn` holding a per-project Postgres advisory lock, or report that
   * somebody else already holds it.
   *
   * The generalisation of `stopContainerForInactivity`'s lock below, extracted
   * so the OTHER per-project critical section — provisioning a generated app's
   * database and writing its `.env.local` — can use the same mechanism instead
   * of growing its own. `pg_try_advisory_xact_lock` releases at COMMIT, so there
   * is no TTL and no way to leak a lock by crashing.
   *
   * CONTENTION IS NOT FAILURE, and callers must not conflate the two. The return
   * shape says which happened: `{ ran: false }` means a concurrent worker is
   * doing the same work right now, so the honest answer about the outcome is
   * "unknown", not "failed". Reporting it as failed would be a new lie in the
   * exact place we just finished removing one.
   *
   * With no pool wired (unit tests, and any single-process context) the lock is
   * unavailable rather than contended, so `fn` runs unguarded — a missing pool
   * must never be a reason that provisioning silently does not happen.
   */
  async withProjectLock<T>(
    key: string,
    projectId: string,
    fn: () => Promise<T>,
  ): Promise<{ ran: true; value: T } | { ran: false }> {
    if (!this.db) return { ran: true, value: await fn() };
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ acquired: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext($1 || ':' || $2))::bool AS acquired`,
        [key, projectId],
      );
      if (!rows[0]?.acquired) {
        await client.query('COMMIT');
        return { ran: false };
      }
      // The lock is held for the whole of `fn` and dropped by this COMMIT.
      const value = await fn();
      await client.query('COMMIT');
      return { ran: true, value };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * night3/admin-db-precedence FIX 5 (2026-08-05) — serialize concurrent PM2
   * cluster workers on the SAME project.
   *
   * `stopInactiveContainers()` (the cron sweep) runs on every worker
   * independently, each querying `WHERE status = 'running' AND last_active_at <
   * ...` on its own clock. Two workers can both read the same row as 'running'
   * before either has written its transition, and both then call
   * `stopContainerForInactivity` for the SAME project — which used to call
   * `dehydrateWorkspace()` on the shared volume with no mutual exclusion at
   * all. `dehydrateWorkspace`'s helper script has no lock around its shared
   * `.staging`/`.old` paths (see `volume.service.ts`), so two concurrent
   * dehydrates race on those paths — observed live: two PM2 worker PIDs both
   * called `dehydrateWorkspace()` on the same volume within 6 seconds of each
   * other (`over-night-2/admin-verify/run-1/ROOT-CAUSE.md`, secondary finding).
   * No corruption was observed in that instance (both hit the same unchanged
   * content), but the lack of locking is a live data-integrity risk whenever
   * the volume genuinely changes between the two racing calls.
   *
   * Locked exactly like `reconcilePool`'s orphan-prune
   * (`pg_try_advisory_xact_lock`, see `pruneOrphansLocked` above) — but keyed
   * PER PROJECT rather than the single global `'warm-pool-refill'` key, so
   * unrelated projects are never serialized against each other; only two
   * workers racing the SAME project collide, and the loser is a clean no-op
   * (the winner's run covers the same ground).
   */
  async stopContainerForInactivity(projectId: string): Promise<void> {
    if (!this.db) throw new Error('ContainerService: db not initialized');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ acquired: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext('inactivity-stop:' || $1))::bool AS acquired`,
        [projectId],
      );
      if (rows[0]?.acquired) {
        await this.stopContainerForInactivityLocked(projectId);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** The real body of {@link stopContainerForInactivity}; runs only once the per-project lock is held. */
  private async stopContainerForInactivityLocked(projectId: string): Promise<void> {
    if (!this.db) throw new Error('ContainerService: db not initialized');

    const result = await this.db.query<ProjectContainerRow>(
      `SELECT * FROM project_containers WHERE project_id = $1`,
      [projectId],
    );
    const row = result.rows[0];
    if (!row || row.status !== 'running') return;
    if (await this.refusesStopForLiveRun(projectId, 'inactivity_stop')) return;

    const container = await resolveSandboxContainer(this.docker, row.container_id);
    try {
      await container.stop({ t: 10 }); // 10s graceful
    } catch (err) {
      // Tolerate "not running" / "no such container" — caller cares about the end state.
      const msg = String(err);
      if (!/not running|no such container/i.test(msg)) {
        this.log?.warn({ err, projectId, containerId: row.container_id }, 'inactivity_stop_docker_error');
      }
    }

    // Persist /app → project volume BEFORE removing the container, otherwise any
    // work done after the last generation's dehydrate is lost and resume would
    // restore a stale /app. dehydrateWorkspace THROWS on a persistence failure;
    // its staging+sentinel swap means the live volume is never left PARTIAL
    // (it's the last-good or the new-good, atomically) — but on failure it is
    // STALE. We must NOT silently mark such a container cleanly 'stopped': a
    // later resume would rehydrate the stale volume with no signal that the
    // latest in-container work was dropped. Retry once, then surface it
    // (error + metric) and route to a NON-clean stop below (TASK 1.8).
    // NO DEHYDRATE ON STOP (ADR-0002). `/app` IS the workspace volume, so the
    // work is already persisted — continuously, not at stop time. There is no
    // window in which stopping could lose anything.
    //
    // What this replaces mattered while /app was a container layer: a
    // whole-workspace copy, one retry, and — on exhaustion — marking the row
    // `failed` instead of `stopped` so a resume would treat the volume as stale.
    // Kept as long as it was needed, and no longer: it could turn a healthy stop
    // into a failure over a copy that is now a no-op.

    // STOP, DO NOT REMOVE (T046). The container is kept in its `exited` state so
    // resume can `docker start` it instead of rebuilding a workspace from a warm
    // container.
    //
    // The previous reasoning was sound as far as it went: /app is the volume, so
    // the container is disposable and a fresh one plus the same bind restores
    // the same files. What it missed is everything OUTSIDE /app. A resumed
    // workspace has to re-run the dev server's first compile, and on the T045
    // measurement that first compile was 122-169 s — while claim + stage +
    // deps + db together were under 4 s. Disposing of the container to save a
    // docker name traded a name for two minutes of the user's time.
    //
    // Removal is now the DELETE path's job alone (deleteProjectContainer), which
    // is the one place a workspace is genuinely finished with.

    // A clean stop, unconditionally: nothing can have been lost.
    await this.transitionStatus({ containerId: row.container_id }, 'stopped', {
      nullPorts: true,
      touchLastStoppedAt: true,
    });

    // The warm_containers row is still dropped. The container is kept, but it
    // belongs to THIS workspace now — the claim rebound it to the project volume
    // — so the pool must never count or hand it out again.
    await this.db
      .query(`DELETE FROM warm_containers WHERE container_id = $1`, [row.container_id] as unknown[])
      .catch((err: unknown) =>
        this.log?.warn({ err, containerId: row.container_id }, 'inactivity_warm_row_delete_failed'),
      );

    this.log?.info(
      { projectId, containerId: row.container_id },
      'container_stopped_for_inactivity',
    );
  }

  // ── Resume stopped container ──────────────────────────────────────────────
  // Removed: the SSH-era resumeContainer() tombstone. Resume is owned by
  // ResumeService.resume() (B4, advisory-locked) — ProjectsService.resume()
  // and the /projects/:id/resume + /sandbox/:projectId/resume routes call it
  // directly. Keeping a throwing stub here only re-introduced the generic-500
  // path it was meant to replace.

  // ── Helpers for resume / snapshot ────────────────────────────────────────

  /**
   * Does this workspace have a run that is queued or running?
   *
   * WHY EVERY AUTOMATIC STOP ASKS. "Idle" is `last_active_at`, which is bumped by
   * preview traffic and the client heartbeat — NOT by the agent working. A long
   * turn with the tab in the background looks idle to the reaper, and stopping
   * its container kills the turn mid-edit and the user's dev server with it.
   * (v2 asks the same question of its Redis generation lock; here the
   * `runs` table is the record of live work.)
   *
   * FAILS CLOSED. A check that cannot be answered counts as a live run: a
   * container left up one more tick costs a few minutes of compute, a wrong
   * "no" costs a user's turn.
   *
   * BOUNDED BY AGE, IN THE QUERY. Nothing closes a `runs` row whose process
   * died: an API restart, deploy or OOM kill mid-turn leaves it 'running' for
   * good (`RunsRepository.findInflight` has no scheduled caller). Unbounded,
   * that one row made the idle reaper, the stale-provisioning reaper AND every
   * explicit stop refuse for that workspace forever — one leaked container per
   * deploy that landed mid-turn, which not even the user could stop. So a row
   * older than any turn can legitimately be (`LIVE_RUN_MAX_AGE_MS`) is not live.
   */
  private async hasLiveRun(projectId: string): Promise<boolean> {
    try {
      if (!this.db) throw new Error('ContainerService: db not initialized');
      const { rows } = await this.db.query(
        `SELECT 1 FROM runs WHERE workspace_id = $1 AND status IN ('queued','running')
            AND started_at > NOW() - ($2::bigint * INTERVAL '1 millisecond') LIMIT 1`,
        [projectId, LIVE_RUN_MAX_AGE_MS] as unknown[],
      );
      return rows.length > 0;
    } catch (err) {
      this.log?.warn({ err, projectId }, 'live_run_check_failed_assuming_live');
      return true;
    }
  }

  /** True — and logged — when a stop/remove must be skipped because the workspace has live work. */
  private async refusesStopForLiveRun(projectId: string, op: string): Promise<boolean> {
    if (!(await this.hasLiveRun(projectId))) return false;
    this.log?.info({ projectId, op }, 'container_stop_refused_live_run');
    return true;
  }

  /** Fetch the project_containers row by projectId. Used by resume/snapshot. */
  private async fetchContainerRow(projectId: string): Promise<ProjectContainerRow | null> {
    if (!this.db) return null;
    const { rows } = await this.db.query<ProjectContainerRow>(
      `SELECT * FROM project_containers WHERE project_id = $1`,
      [projectId],
    );
    return rows[0] ?? null;
  }

  /** Acquire a Redis lock. Returns the token if acquired, null if held by another caller. */
  private async acquireLock(key: string, ttlMs: number): Promise<string | null> {
    const token = crypto.randomBytes(16).toString('hex');
    const result = await this.redis.set(key, token, 'PX', ttlMs, 'NX');
    return result === 'OK' ? token : null;
  }

  /** Release a Redis lock, but only if we still own it. */
  private async releaseLock(key: string, token: string): Promise<void> {
    // Lua script for atomic compare-and-delete. Avoids deleting another caller's
    // lock if ours has already expired.
    const lua = `
      if redis.call('get', KEYS[1]) == ARGV[1] then
        return redis.call('del', KEYS[1])
      else
        return 0
      end
    `;
    try {
      await this.redis.eval(lua, 1, key, token);
    } catch (err) {
      this.log?.warn({ err, key }, 'release_lock_failed');
    }
  }

  /**
   * (Re-)start the dev server inside an already-running container.
   *
   * Used by two paths:
   *   1. Cold resume (status=stopped → docker start → new ports → SSH provision
   *      → restartDevServer). The caller has already allocated previewPort.
   *   2. In-place recovery (status=running in DB but dev process actually
   *      died — OOM, exec exit, etc.). The caller reuses the existing
   *      previewPort and does NOT reallocate ports or re-provision SSH.
   *
   * Behaviour:
   *   • Picks the strategy via chooseDevServer (file-heuristic).
   *   • Execs the command in the container.
   *   • Waits up to 120s for previewPort to respond non-5xx.
   *   • Publishes readiness=ready on success, failed on probe timeout.
   *   • Throws on probe timeout so the cold-resume catch can release ports.
   */
  private async restartDevServer(
    containerId: string,
    previewPort: number,
    projectId: string,
  ): Promise<void> {
    const log = this.log?.child({ projectId, containerId });
    const fileList = await this.listContainerFiles(containerId);
    const packageJson = await this.readPackageJsonIfPresent(containerId);
    const strategy = chooseDevServer({ files: new Set(fileList), packageJson });

    log?.info(
      { strategy: strategy.label, expectedPort: strategy.expectedPort },
      'dev_server_strategy_chosen',
    );

    if (!strategy.command) {
      log?.warn({ files: fileList.slice(0, 20) }, 'dev_server_no_strategy_matched');
      // Best-effort probe in case something else is already listening.
      await this.waitForHealthy(await this.reachableHost(containerId), previewPort, 5_000).catch(
        () => undefined,
      );
      return;
    }

    await this.execInContainer(containerId, strategy.command);
    try {
      await this.waitForHealthy(await this.reachableHost(containerId), previewPort, 120_000);
    } catch (err) {
      const devLogTail = await this.tailDevLog(containerId);
      log?.warn({ err, devLogTail }, 'dev_server_health_check_failed');
      throw err;
    }
  }

  /**
   * Probe `http://{host}:{port}/` every 500ms until a non-5xx response or the
   * deadline. Throws AppError(RESUME_TIMEOUT) on timeout.
   *
   * `host` is the container's address on the sandbox network (ADR-0001). This
   * used to be hardcoded `127.0.0.1`, which was right only while the API was a
   * host process dialing a published port; from inside the API container that
   * address is the API itself, so the probe would have waited out its whole
   * deadline against the wrong thing.
   */
  private async waitForHealthy(host: string, port: number, maxWaitMs: number): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://${host}:${port}/`);
        if (res.status < 500) return;
      } catch {
        // not yet listening — retry
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new AppError(`Resumed container did not become healthy on port ${port} within ${maxWaitMs}ms`, {
      code: 'RESUME_TIMEOUT',
      statusCode: 504,
    });
  }

  /**
   * Run a shell command inside a container via `docker exec sh -c ...`.
   * Returns when the command exits. For backgrounded commands (`& nohup ...`)
   * this returns as soon as the shell backgrounds them, not when they finish.
   * Throws on non-zero exit code.
   */
  private async execInContainer(containerId: string, shellCommand: string): Promise<void> {
    const { exitCode } = await this.runExec(containerId, shellCommand);
    if (exitCode != null && exitCode !== 0) {
      throw new Error(`docker exec failed in ${containerId} (exit ${exitCode}): ${shellCommand}`);
    }
  }

  /**
   * The one place this service execs a shell command and waits for it.
   *
   * BOUNDED (bounded-exec.ts): each helper below used to await the stream's
   * `end` with nothing racing it, so a daemon that stopped answering or a
   * command that never exited held a resume or a clone forever.
   *
   * SCRUBBED by default (exec-env.ts): these helpers run the user's dev script,
   * clone and analyse an imported repo, and an exec inherits the container's
   * create-time env — provider key and agent password included. `scrub: false`
   * is for the platform's own command against the agent, and nothing else.
   */
  private runExec(
    containerId: string,
    shellCommand: string,
    opts: { user?: string | undefined; scrub?: boolean } = {},
  ): Promise<BoundedExecResult> {
    return boundedExec(() => resolveSandboxContainer(this.docker, containerId), {
      cmd: opts.scrub === false ? ['sh', '-c', shellCommand] : shellCmd(shellCommand),
      user: opts.user,
    });
  }

  /**
   * Like `execInContainer` but returns `true` if exit code is 0, `false`
   * otherwise. Never throws. Useful for probes like `test -f /app/package.json`.
   */
  private async execInContainerCheck(containerId: string, shellCommand: string): Promise<boolean> {
    try {
      return (await this.runExec(containerId, shellCommand)).exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Public, output-capturing exec for the ingestion subsystem (repo clone +
   * static analysis read /app via this). Returns stdout/stderr/exitCode so
   * callers can fail loudly. Does NOT log the command — callers may pass
   * secrets (e.g. a tokenized git clone URL).
   */
  public async execCapture(
    containerId: string,
    shellCommand: string,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return this.execInContainerWithOutput(containerId, shellCommand);
  }

  /**
   * `execCapture` as a SPECIFIC in-container user.
   *
   * The partial/convert repo clone runs through this as `astra` (uid 1100) —
   * see the FIX-P3b note at its call site. A root clone leaves the whole
   * workspace root-owned, and /app is mode 1777 with the STICKY bit while the
   * sandbox drops every capability (CapDrop: ALL, no CAP_CHOWN/CAP_FOWNER): the
   * uid-1100 engine then cannot edit the files it is supposed to extend, and the
   * single→dual restructure cannot rename entries it does not own. Cloning AS
   * the workspace owner is the only in-sandbox way to get that right, because
   * nothing inside the container can chown afterwards.
   */
  public async execCaptureAsUser(
    containerId: string,
    user: string,
    shellCommand: string,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return this.execInContainerWithOutput(containerId, shellCommand, user);
  }

  /**
   * Start a command DETACHED (like `docker exec -d`): the exec runs in the
   * container and we return immediately without attaching, so a long-running
   * dev server survives this call. A backgrounded command started through the
   * capturing exec dies when that exec's stream ends; Detach keeps it alive.
   * Used by the runtime introspector (B-M2-04/05) to boot a cloned repo's
   * dev server. Best-effort — never throws.
   */
  public async execDetached(containerId: string, shellCommand: string): Promise<void> {
    try {
      const container = await resolveSandboxContainer(this.docker, containerId);
      const exec = await container.exec({
        // Scrubbed: this boots a cloned repo's dev server — the user's code.
        Cmd: shellCmd(shellCommand),
        AttachStdout: false,
        AttachStderr: false,
      });
      await exec.start({ Detach: true, hijack: false, stdin: false });
    } catch (err) {
      this.log?.warn({ err, containerId }, 'exec_detached_failed');
    }
  }

  /**
   * Restart the in-container agent harness so it re-opens the on-disk session
   * DB. REQUIRED after a resume-hydrate: the warm container booted the harness
   * against an EMPTY /app, so it holds a fresh (empty) session DB open; the
   * hydrate then drops the project's real `/app/.astra-engine/astra.db` in
   * underneath the running process, which never re-reads it (`GET /session`
   * keeps returning `[]` → `resumeSessionId` 404s and the turn does no work).
   * Killing the harness makes the entrypoint supervisor relaunch it, and the
   * fresh process opens the hydrated (now astra-owned) DB so the resumed session
   * resolves. Only meaningful on the resume path — a fresh generation creates a
   * new session and needs no restart.
   *
   * The kill runs AS astra (uid 1100): the sandbox drops CAP_KILL (CapDrop:ALL,
   * only SETUID/SETGID added back), so root can't signal the astra-owned server,
   * but a same-uid kill needs no capability. Then poll `/config` until the
   * relaunched server answers (bounded). Best-effort — returns whether it came
   * back healthy so the caller can decide whether to proceed with the resume.
   */
  public async restartOpencode(containerId: string): Promise<boolean> {
    // Kill every harness `serve` process AS the workspace user so the supervisor
    // relaunches it. The pattern is AGENT_SERVE_ARGV_MARKER, pinned by a test to
    // agent-server.sh's exec line: a pattern that matches nothing is silent — no
    // kill, and the poll below passes at once against the process that never died.
    //
    // NOT SCRUBBED, on purpose (exec-env.ts). This is the one exec whose job is
    // the agent itself, and the agent needs its provider key and its server
    // password. Today the exec only kills and the supervisor relaunches with
    // its own env — but the day this line starts the harness directly, an
    // `unset` in front of it boots an agent that 401s every model call and
    // refuses the API's own password. It runs no tenant code: a fixed `ps | kill`.
    await this.execAsUser(
      containerId,
      WORKSPACE_USER,
      `for p in $(ps -eo pid,args 2>/dev/null | grep '${AGENT_SERVE_ARGV_MARKER}' | grep -v grep | awk '{print $1}'); do kill "$p" 2>/dev/null; done; true`,
      { scrub: false },
    ).catch((err: unknown) => {
      this.log?.warn({ err, containerId }, 'restart_opencode_kill_failed');
    });
    // The supervisor sleeps 2s after the exit before relaunching, and the harness's
    // boot (+ WAL checkpoint of the restored DB) takes a few seconds — give it a
    // beat before the first probe, then poll /config until it answers.
    await new Promise((r) => setTimeout(r, 1500));
    // 90s, not 30s.
    //
    // The 30s fuse is why this method ended up called from nowhere: under load a
    // cold harness boot plus the WAL checkpoint of a freshly-restored DB routinely
    // takes longer than that, the poll reported failure, and the whole mechanism
    // was removed as "unreliable" — when it had actually worked and just been
    // asked too early. The supervisor relaunches unconditionally, so waiting
    // longer is free: the only thing a short fuse buys is a false negative.
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const ep = await this.getContainerEndpoints(containerId).catch(() => null);
      if (ep?.ports.agent && (await this.probeAstraConfig(ep.host, ep.ports.agent))) {
        this.log?.info({ containerId }, 'restart_opencode_healthy');
        return true;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    this.log?.warn({ containerId }, 'restart_opencode_health_timeout');
    return false;
  }

  /** GET /config probe for the in-container agent, sent without credentials: a 401 is still the agent answering. */
  private async probeAstraConfig(host: string, port: number): Promise<boolean> {
    try {
      const res = await fetch(`http://${host}:${port}/config`, {
        signal: AbortSignal.timeout(3000),
      });
      return agentAnswered(res);
    } catch {
      return false;
    }
  }

  /** Like `execInContainer` but runs the command as a specific container user, and does not throw on a non-zero exit. */
  private async execAsUser(
    containerId: string,
    user: string,
    shellCommand: string,
    opts: { scrub?: boolean } = {},
  ): Promise<void> {
    await this.runExec(containerId, shellCommand, { user, ...opts });
  }

  /**
   * Empty /app so a user repo can be cloned into it (partial/convert clone).
   *
   * ONE sweep, as the workspace owner (T042). It used to be two — once as root,
   * once as the agent — because /app was root-owned mode 1777 while the agent
   * created `/app/.opencode` as itself. Under `CapDrop: ALL` root has no
   * CAP_DAC_OVERRIDE, so a root `rm -rf /app/.opencode` failed, /app stayed
   * non-empty, and `git clone … /app` aborted with "destination path already
   * exists and is not empty". The second pass existed purely so that between
   * them every ownership mix was removable.
   *
   * There is one owner now, so one pass clears everything. The directory entry
   * itself is kept (mindepth 1) so its mode and ownership persist.
   */
  public async resetAppDir(containerId: string): Promise<void> {
    const sweep = 'find /app -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null; true';
    await this.execAsUser(containerId, WORKSPACE_USER, sweep).catch((err: unknown) => {
      this.log?.warn({ err, containerId }, 'reset_app_dir_sweep_failed');
    });
  }

  /**
   * Like `execInContainer` but captures stdout/stderr. Used by the
   * dev-server strategy to read the project layout and package.json
   * before deciding what to run.
   */
  private async execInContainerWithOutput(
    containerId: string,
    shellCommand: string,
    user?: string,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const r = await this.runExec(containerId, shellCommand, { user });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode ?? -1 };
  }

  /**
   * List relative paths inside /app, excluding heavy/uninteresting dirs.
   * Capped at 500 entries — enough for the dev-server strategy to identify
   * project shape without dragging a giant node_modules tree.
   */
  private async listContainerFiles(containerId: string): Promise<string[]> {
    const r = await this.execInContainerWithOutput(
      containerId,
      `find /app -type f \
          -not -path '*/node_modules/*' \
          -not -path '*/.next/*' \
          -not -path '*/dist/*' \
          -not -path '*/.git/*' \
          -printf '%P\\n' 2>/dev/null | head -500`,
    );
    return r.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  }

  /**
   * Read and parse /app/package.json if it exists. Returns null on
   * missing file or parse error — both mean "no npm strategy applies".
   */
  private async readPackageJsonIfPresent(
    containerId: string,
  ): Promise<{ scripts?: Record<string, string> } | null> {
    const r = await this.execInContainerWithOutput(
      containerId,
      'cat /app/package.json 2>/dev/null || true',
    );
    if (!r.stdout.trim()) return null;
    try {
      return JSON.parse(r.stdout) as { scripts?: Record<string, string> };
    } catch {
      return null;
    }
  }

  /**
   * Tail the dev-server log so failure events can carry a useful reason.
   * Hard-capped at 2000 chars; the readiness publisher also truncates.
   */
  private async tailDevLog(containerId: string): Promise<string> {
    try {
      const r = await this.execInContainerWithOutput(
        containerId,
        'tail -n 50 /app/.dev.log 2>/dev/null || true',
      );
      return r.stdout.slice(-2000);
    } catch {
      return '';
    }
  }

  /**
   * Zip /app inside the running container (excluding .git and node_modules),
   * stream the zip out via getArchive, and return the raw zip buffer. The
   * caller is responsible for uploading and recording the artifact URL —
   * keeps ContainerService decoupled from ProjectsRepository.
   */
  async snapshotArtifact(projectId: string): Promise<Buffer> {
    if (!this.db) throw new Error('ContainerService: db not initialized');
    const row = await this.fetchContainerRow(projectId);
    if (!row) {
      throw new AppError('No container for project', {
        code: 'CONTAINER_NOT_FOUND',
        statusCode: 404,
      });
    }
    return this.extractWorkspace(row.container_id);
  }

  /**
   * Zip /app inside the given container (excluding .git + node_modules), stream
   * the zip out, and return the raw zip buffer. Works for both the single-engine
   * layout (/app) and the combined web+mobile layout (/app/website +
   * /app/mobile-app) since it archives the whole /app tree. The caller uploads
   * the buffer and records the artifact — keeps ContainerService decoupled from
   * storage + ProjectsRepository.
   */
  async extractWorkspace(containerId: string): Promise<Buffer> {
    const container = await resolveSandboxContainer(this.docker, containerId);

    // Write the artifact under /var/tmp, NOT /tmp. ROOT CAUSE of the historical
    // "extract_upload_failed … Could not find the file … in container" 404s: the
    // sandbox image mounts /tmp as a **tmpfs** (HostConfig.Tmpfs), and Docker's
    // `getArchive` (the container archive endpoint) reads the layered/overlay
    // filesystem — it CANNOT see files inside a tmpfs mount. So a zip in /tmp is
    // visible to in-container `exec` (which is why the stat-poll below passed) but
    // invisible to getArchive → a CONSISTENT 404 the retry loop could never beat.
    // /var/tmp lives on the overlay (getArchive-readable) and is world-writable.
    // The random suffix still isolates concurrent/retried finalizes from each
    // other's artifact.
    const zipPath = `/var/tmp/project.${crypto.randomBytes(8).toString('hex')}.zip`;

    // 1. zip /app inside the container, excluding .git, node_modules and the
    // staged .figma design context (internal-only — never a user artifact)
    const exec = await container.exec({
      Cmd: [
        'sh', '-c',
        // Exclude volatile build/cache dirs in addition to .git/node_modules/.figma.
        // `next dev` is already running by the time finalize zips /app, so it is
        // actively writing .next/* (and .turbo/*, *.log). zip walking those hits
        // files that vanish mid-read and exits 18 ("could not open a specified
        // file to read") — which aborted the whole artifact upload. These dirs
        // are regenerated build output, never part of the user's source artifact.
        // `sync` after zip flushes the file to disk so getArchive (below) doesn't
        // race a not-yet-durable artifact; ZRC preserves zip's real exit code.
        // Also drop Astra internals so the user's downloaded app is clean source
        // only: the session DB (.astra-engine; .opencode in workspaces from the
        // previous harness), the dehydrate scratch snapshot, the
        // harness steering prompt (AGENTS.md) + template marker, the dev-server
        // supervisor files, and the TS build cache.
        //
        // ZIP_ENV_EXCLUDE_ARGS drops every framework-loaded dotenv file. This zip
        // feeds BOTH the user's download and the retroactive GitHub push, and
        // core-services writes real credentials into /app/.env.local (Neon DSN,
        // AUTH_SECRET), /app/.env and /app/server/.env at preview-boot time — all
        // of which were previously shipped verbatim. `.env.example` and the other
        // documentation variants are deliberately kept. See env-file.util.ts.
        `cd /app && zip -r ${zipPath} . --exclude ".git/*" --exclude "node_modules/*" --exclude ".figma/*" --exclude ".source/*" --exclude ".next/*" --exclude ".next-verify/*" --exclude ".expo/*" --exclude ".turbo/*" --exclude ".cache/*" --exclude "*.log" --exclude ".opencode/*" --exclude ".astra-engine/*" --exclude ".astra/*" --exclude "__astra_dehydrate_snap__/*" --exclude "AGENTS.md" --exclude ".vessel-template" --exclude ".vessel-layout.json" --exclude ".dev-server.*" --exclude "tsconfig.tsbuildinfo" ${ZIP_ENV_EXCLUDE_ARGS} 2>&1; ZRC=$?; sync; exit $ZRC`,
      ],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });
    // Drain the multiplexed stream. The exec attaches stdout+stderr (zip lists
    // every file it adds to 2>&1), so the frames MUST be consumed — otherwise
    // the pipe buffer fills, the in-container `zip` blocks on write, the stream
    // never emits 'end', and this await hangs until the overall generation
    // timeout fires (which skips the dehydrate, so the project volume is never
    // written). We don't
    // need the output; demux to throwaway sinks purely to keep bytes flowing. A
    // timeout backstop guarantees we never block the finalize activity forever.
    const drainSink = (): NodeJS.WritableStream =>
      ({ write: () => true }) as unknown as NodeJS.WritableStream;
    const modem = container.modem as {
      demuxStream: (
        s: NodeJS.ReadableStream,
        o: NodeJS.WritableStream,
        e: NodeJS.WritableStream,
      ) => void;
    };
    modem.demuxStream(stream, drainSink(), drainSink());
    await new Promise<void>((resolve, reject) => {
      // 5 min (was 2): zipping a large /app (many app files + the heal-installed
      // deps) right after a long generation legitimately exceeded 2 min and
      // tripped this backstop, failing the artifact upload. 5 min stays well
      // under the engine activity's 30-min startToClose while giving a real app
      // room to drain.
      const timer = setTimeout(() => reject(new Error(`zip stream drain timed out in container ${containerId}`)), 300_000);
      const done = (): void => { clearTimeout(timer); resolve(); };
      stream.on('end', done);
      stream.on('close', done);
      stream.on('error', (err: Error) => { clearTimeout(timer); reject(err); });
    });
    const info = await exec.inspect();
    if (info.ExitCode !== 0) {
      throw new Error(`zip command failed in container ${containerId} (exit ${info.ExitCode ?? 'unknown'})`);
    }

    // 1b. Confirm the zip artifact actually exists and is non-empty before
    // getArchive. The drain above can resolve on socket-close before the file
    // is durable on disk; without this poll a missing artifact surfaces as a
    // misleading getArchive 404. Poll a bounded ~5s for a non-empty file.
    const statOk = await this.execInContainerCheck(
      containerId,
      `sh -c 'for i in $(seq 1 20); do [ -s "${zipPath}" ] && exit 0; sleep 0.25; done; exit 1'`,
    );
    if (!statOk) {
      throw new Error(`zip produced no artifact at ${zipPath} in container ${containerId}`);
    }

    // 2. download the zip via tar archive (same trick as pipeline.service).
    // getArchive can transiently 404 ("no such container"/file) when the in-
    // container `zip` reports done on socket-close but the file isn't yet visible
    // to the daemon's archive path (flush/durability race). Retry a few times —
    // the file poll above confirmed it exists, so a 404 here is timing, not loss.
    let tarStream: NodeJS.ReadableStream | undefined;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        tarStream = await container.getArchive({ path: zipPath });
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/404|no such|not found/i.test(msg) || attempt === 5) throw err;
        await new Promise<void>((r) => setTimeout(r, 500));
      }
    }
    if (!tarStream) throw new Error(`getArchive returned no stream for ${zipPath}`);
    const chunks: Uint8Array[] = [];
    await new Promise<void>((resolve, reject) => {
      tarStream.on('data', (c: Uint8Array) => chunks.push(c));
      tarStream.on('end', resolve);
      tarStream.on('error', reject);
    });
    const tarBuf = Buffer.concat(chunks);
    // POSIX tar: file size at offset 124, 12-byte null-padded octal; content begins at byte 512
    const sizeOctal = tarBuf.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim();
    const size = parseInt(sizeOctal, 8);
    const zipBuffer = tarBuf.subarray(512, 512 + size);

    // 3. best-effort cleanup of the zip inside the container
    try {
      const cleanup = await container.exec({
        Cmd: ['sh', '-c', `rm -f ${zipPath}`],
        AttachStdout: false,
        AttachStderr: false,
      });
      const cleanupStream = await cleanup.start({ hijack: true, stdin: false });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 15_000); // never block finalize on cleanup
        const done = (): void => { clearTimeout(timer); resolve(); };
        cleanupStream.on('end', done);
        cleanupStream.on('close', done);
        cleanupStream.on('error', done);
      });
    } catch {
      // Cleanup failure is non-fatal — /tmp is ephemeral inside the container.
    }

    return zipBuffer;
  }

  /**
   * Permanently destroy the container (and optionally the image). Best-effort:
   * tolerates "no such container/image" so callers can use this on already-
   * removed containers without retrying. Does NOT touch the DB row — that is
   * the caller's responsibility (the DB row may already have been deleted by
   * the projects ON DELETE CASCADE).
   */
  async destroyProjectContainer(args: { containerId: string; imageId: string | null }): Promise<void> {
    try {
      await (await resolveSandboxContainer(this.docker, args.containerId)).remove({ force: true });
    } catch (err) {
      if (!/no such container/i.test(String(err))) throw err;
    }
    if (args.imageId) {
      try {
        await this.docker.getImage(args.imageId).remove({ force: true });
      } catch (err) {
        if (!/no such image/i.test(String(err))) throw err;
      }
    }
  }

  /**
   * Stop a running project container without destroying it. Idempotent:
   * returns silently if there is no row or the container is not running.
   * Releases Redis port allocations and NULLs out the port columns so the
   * resume path will allocate fresh ports.
   */
  async stopProjectContainer(projectId: string): Promise<void> {
    if (!this.db) throw new Error('ContainerService: db not initialized');
    const row = await this.fetchContainerRow(projectId);
    if (!row || row.status !== 'running') return; // idempotent
    // A stop is not a cancel. Whoever wants the turn dead cancels the run
    // (`deleteProjectContainer` is that path's teardown and is not guarded);
    // callers read the status back, so a refusal reports `running`, truthfully.
    if (await this.refusesStopForLiveRun(projectId, 'stop')) return;

    try {
      await (await resolveSandboxContainer(this.docker, row.container_id)).stop({ t: 10 });
    } catch (err) {
      if (!/not running|no such container/i.test(String(err))) throw err;
    }

    await this.transitionStatus({ containerId: row.container_id }, 'stopped', {
      nullPorts: true,
      touchLastStoppedAt: true,
    });


    this.log?.info({ projectId, containerId: row.container_id }, 'project_container_stopped');
  }

  /**
   * Start a workspace's OWN container back up, if it is still there (T046).
   *
   * Returns a PoolEntry so the resume path can treat a restart and a fresh warm
   * claim identically from here on — same provisionContainer, same boot, same
   * status funnel. Returns null when there is nothing to restart, which is the
   * signal to fall back to claiming a warm container:
   *
   *   - no row, or no container id on it
   *   - the container is gone (404) — removed by hand, pruned, or by a delete
   *   - the container is somehow already running (the caller's own
   *     'already_running' check owns that case; restarting would be wrong)
   *
   * A failure to START, on the other hand, is NOT swallowed into a null. Falling
   * back would silently hand the user a fresh container while their old one sits
   * there in an unknown state, holding the workspace volume it was bound to.
   */
  async restartProjectContainer(projectId: string): Promise<PoolEntry | null> {
    const row = await this.fetchContainerRow(projectId);
    if (!row?.container_id) return null;

    let container;
    let info;
    try {
      container = await resolveSandboxContainer(this.docker, row.container_id);
      info = await container.inspect();
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode === 404) {
        this.log?.info(
          { projectId, containerId: row.container_id },
          'restart_container_gone_falling_back_to_warm',
        );
        return null;
      }
      throw err;
    }

    if (info.State?.Running === true) return null;

    const started = Date.now();
    await container.start();
    const bridgeIp = await this.readBridgeIp(
      row.container_id,
      this.config.docker.sandboxNetworkName,
    );
    if (!bridgeIp) {
      throw new Error(`restarted container ${row.container_id} has no bridge IP`);
    }
    this.log?.info(
      { projectId, containerId: row.container_id, bridgeIp, durationMs: Date.now() - started },
      'project_container_restarted',
    );
    return {
      containerId: row.container_id,
      previewPort: CONTAINER_PREVIEW_PORT,
      backendPort: BACKEND_INTERNAL_PORT,
      imageId: info.Image ?? this.config.docker.warmPoolImage,
      host: bridgeIp,
    };
  }

  // ── Delete project container ──────────────────────────────────────────────

  /**
   * Stop + remove a project's container, whatever status its row is in.
   *
   * `removeVolume` is OFF by default and that default is deliberate. This method
   * is the teardown on the CANCEL paths too (`run/cancel.ts`,
   * `POST /generations/:id/cancel`), which remove a mid-clone container and must
   * leave `/app` — the user's code, which IS the `vsl-ws-<id>` volume (ADR-0002)
   * — exactly where it is. Only a caller that is deleting the WORKSPACE, not
   * just the container, passes `{ removeVolume: true }`.
   *
   * The volume goes AFTER the container is removed, never before: Docker refuses
   * to delete a volume a container still references, so the other order fails
   * every time and fails silently (removeProjectVolume never throws).
   */
  async deleteProjectContainer(
    projectId: string,
    opts: { removeVolume?: boolean } = {},
  ): Promise<void> {
    if (!this.db) throw new Error('ContainerService: db not initialized');

    const result = await this.db.query<ProjectContainerRow>(
      `SELECT * FROM project_containers WHERE project_id = $1`,
      [projectId],
    );
    const row = result.rows[0];

    if (row) {
      const container = await resolveSandboxContainer(this.docker, row.container_id);
      await container.stop().catch(() => undefined);
      await container.remove({ force: true }).catch(() => undefined);

      // Release port allocations in Redis (project deleted — ports are free again).
      // Ports may be NULL on a row that was previously stopped.

      await this.transitionStatus({ projectId }, 'destroyed');

      this.log?.info({ projectId }, 'project_container_deleted');
    }

    // No row is NOT a reason to skip this. The row and the volume are removed by
    // different systems and can already have diverged — a reconcile that dropped
    // the row, a delete retried after a half-failure — and the volume is the half
    // that survives on disk forever if nobody claims it. `removeProjectVolume`
    // swallows its own failures (a 404 `no such volume`, or a volume some other
    // container still holds) and logs them, so a workspace delete never fails
    // because of the volume.
    if (opts.removeVolume) {
      await this.volumes.removeProjectVolume(projectId);
    }
  }

  // ── State reconciliation ──────────────────────────────────────────────────
  // Sync Postgres with actual Docker state. Catches containers killed externally
  // (manual docker stop, OOM kill, deploy script, etc.) that never went through
  // the normal stopContainerForInactivity / deleteProjectContainer paths.

  async reconcileContainerStates(): Promise<void> {
    if (!this.db) return;

    const result = await this.db.query<ProjectContainerRow>(
      `SELECT * FROM project_containers WHERE status = 'running'`,
    );

    for (const row of result.rows) {
      let isRunning = false;
      try {
        const info = await (await resolveSandboxContainer(this.docker, row.container_id)).inspect();
        isRunning = info.State?.Running === true;
      } catch (err) {
        // Mirror checkContainerRecoverable's defensive split (~533-543): only
        // a 404 means the container is genuinely gone. Any other exception
        // (dockerd restart, ECONNRESET, socket hiccup) is transient — treating
        // it as "gone" nulls the ports and flips a live row to 'stopped',
        // pulling the port out from under a working preview. Skip this row
        // and let the next 60s sweep re-check with a (hopefully) healthy
        // daemon instead of tearing down live state on a hiccup.
        if ((err as { statusCode?: number })?.statusCode === 404) {
          isRunning = false;
        } else {
          this.log?.warn(
            { err, projectId: row.project_id, containerId: row.container_id },
            'container_reconcile_inspect_transient_skipped',
          );
          continue;
        }
      }

      // A container that's gone (docker rm / OOM / crash) is the obvious case.
      // But one that's still "Running" in Docker can be a zombie — its network
      // was detached (daemon restart / net prune) or its image was pruned — so a
      // row that says running points at something the proxy can never reach.
      // Reconcile both: a stuck "running" zombie is as bad as a dead container.
      let reason: string | null = null;
      if (!isRunning) {
        reason = 'container_gone';
      } else {
        const z = await this.checkContainerRecoverable(row.container_id);
        if (!z.recoverable) reason = z.reason;
      }

      if (reason) {
        // Mirror stopContainerForInactivity: NULL the ports on the row AND
        // release the port_allocations, otherwise the ports leak and a stale
        // non-NULL preview_port collides with the resume UPSERT (unique
        // violation) when the resume path re-allocates a fresh port.
        await this.transitionStatus({ projectId: row.project_id }, 'stopped', {
          nullPorts: true,
          touchLastStoppedAt: true,
        });
        this.log?.warn(
          { projectId: row.project_id, containerId: row.container_id, reason },
          'container_state_reconciled_to_stopped',
        );
      }
    }
  }

  // ── Inactivity cron ───────────────────────────────────────────────────────

  async stopInactiveContainers(): Promise<void> {
    if (!this.db) return;

    const inactivityMinutes = this.config.docker.inactivityStopMinutes;
    const result = await this.db.query<ProjectContainerRow>(
      `SELECT * FROM project_containers
       WHERE status = 'running'
         AND last_active_at < NOW() - INTERVAL '1 minute' * $1`,
      [inactivityMinutes],
    );

    for (const row of result.rows) {
      // Keep MOBILE (Expo) preview containers alive while their preview is live.
      // A tunnel/LAN mobile preview is driven phone↔Metro directly, never through
      // core-services, so last_active_at is never bumped and this idle reaper
      // would kill a preview the user is still scanning/using (the "container got
      // removed after sometime" symptom). The registry target
      // (preview:target:{projectId}, TTL = PREVIEW_TARGET_TTL_S) is the liveness
      // signal — skip reaping while a mobile target is registered. WEB previews
      // are unaffected: their proxy traffic keeps last_active_at fresh, so they
      // never reach this branch with a live target and reap on the normal clock.
      if (await this.hasActiveMobilePreview(row.project_id)) {
        this.log?.info({ projectId: row.project_id }, 'inactivity_skip_active_mobile_preview');
        continue;
      }
      // D6 — a LIVE BACKEND is a longer-lived tier, not a preview. The user's own
      // frontend is being developed against `api-<projectId>` over days, and a 15
      // minute gap between requests is normal, so this reaper must not treat it as
      // idle. The skip is bounded by the tier's own expiry (and renewed by real
      // traffic), so once the budget lapses the container reaps on the next tick —
      // the "reclaim promptly after" half of the requirement.
      const backendExpiresAt = await this.getLiveBackendExpiry(row.project_id);
      if (backendExpiresAt) {
        this.log?.info(
          { projectId: row.project_id, backendExpiresAt: backendExpiresAt.toISOString() },
          'inactivity_skip_live_backend',
        );
        continue;
      }
      await this.stopContainerForInactivity(row.project_id).catch((err: unknown) => {
        this.log?.error({ err, projectId: row.project_id }, 'inactivity_stop_failed');
      });
    }
  }

  /**
   * Reap containers stranded in 'provisioning'. A project_containers row is
   * inserted 'provisioning' when a generation claims a container; only
   * finalizeGeneration flips it to 'running'. A gen that throws, is cancelled, or
   * hits the internal duration timeout returns WITHOUT finalizing, so its row
   * stays 'provisioning' — invisible to the running-only reconcile/inactivity
   * reapers above — and its (often still-alive) container plus BOTH allocated
   * ports leak, eventually exhausting the preview/backend port range over a long
   * session.
   *
   * Only rows OLDER than the worst-case legitimate gen wall-clock are reaped: the
   * main opencode turn + the functionality-audit turn are each bounded to ~30 min
   * by the spend/no-progress/wall-clock watchdog, plus prepare/finalize/preview —
   * so 90 minutes is safely beyond any in-flight generation (whose row is
   * 'provisioning' for its entire run), which is therefore NEVER touched.
   */
  async reapStaleProvisioningContainers(): Promise<void> {
    if (!this.db) return;
    const STALE_PROVISIONING_MINUTES = 90;
    const result = await this.db.query<ProjectContainerRow>(
      `SELECT * FROM project_containers
       WHERE status = 'provisioning'
         AND last_active_at < NOW() - INTERVAL '1 minute' * $1`,
      [STALE_PROVISIONING_MINUTES],
    );
    for (const row of result.rows) {
      // The 90-minute age test assumes one generation per row. A workspace that
      // has been open that long with a thread turn in flight is not stranded.
      if (await this.refusesStopForLiveRun(row.project_id, 'stale_provisioning_reap')) continue;
      try {
        // The orphaned container may still be running — force stop+remove it.
        try {
          const container = await resolveSandboxContainer(this.docker, row.container_id);
          await container.remove({ force: true });
        } catch (err) {
          if (!/no such container/i.test(String(err))) {
            this.log?.warn(
              { err, projectId: row.project_id, containerId: row.container_id },
              'stale_provisioning_remove_error',
            );
          }
        }
        // Mirror reconcileContainerStates' cleanup: flip to 'stopped', NULL the
        // row's ports, and release BOTH port_allocations so they don't leak.
        await this.transitionStatus({ projectId: row.project_id }, 'stopped', {
          nullPorts: true,
          touchLastStoppedAt: true,
        });
        this.log?.warn(
          {
            projectId: row.project_id,
            containerId: row.container_id,
            staleMinutes: STALE_PROVISIONING_MINUTES,
          },
          'stale_provisioning_container_reaped',
        );
      } catch (err) {
        this.log?.error({ err, projectId: row.project_id }, 'stale_provisioning_reap_failed');
      }
    }
  }

  /**
   * WOULD THE PREVIEW PROXY SERVE THIS WORKSPACE RIGHT NOW?
   *
   * Asked of the two sources `PreviewProxyServer.resolveTarget` consults, in its
   * order: a registered `preview:target:{projectId}` wins, and on a miss the
   * container-state cache is synthesized into lanes by the SAME function the
   * proxy uses. Nothing here re-derives the rule.
   *
   * This exists because the two things a client can already ask — the
   * `project_containers` row and the readiness probe — both answer a different
   * question, and both answer YES a few seconds before the proxy will serve. The
   * pane then mounts a cross-origin iframe over `{"error":"Preview not
   * available","reason":"not_registered"}`, whose body it cannot read, and sits
   * there: T111 watched that JSON for eight minutes with a healthy dev server
   * behind it.
   *
   * Any read failure answers "not registered". A Redis hiccup must not report a
   * lane as live — the caller's whole use for this is deciding whether to frame
   * it, and the safe direction is to keep waiting.
   */
  async previewLanes(
    projectId: string,
  ): Promise<{ registered: boolean; source: 'registry' | 'container' | null; lanes: string[] }> {
    const none = (): { registered: false; source: null; lanes: string[] } => ({
      registered: false,
      source: null,
      lanes: [],
    });
    try {
      const raw = await this.redis.get(`preview:target:${projectId}`);
      if (raw) {
        const target = JSON.parse(raw) as { ports?: { name?: unknown }[] };
        const lanes = (target.ports ?? [])
          .map((p) => p.name)
          .filter((n): n is string => typeof n === 'string' && n.length > 0);
        if (lanes.length > 0) return { registered: true, source: 'registry', lanes };
      }
    } catch (err) {
      this.log?.warn({ err, projectId }, 'preview_lane_registry_read_failed');
      return none();
    }

    try {
      const lanes = portsFromContainerState(await this.getState(projectId)).map((p) => p.name);
      if (lanes.length > 0) return { registered: true, source: 'container', lanes };
    } catch (err) {
      this.log?.warn({ err, projectId }, 'preview_lane_state_read_failed');
    }
    return none();
  }

  /**
   * True when a MOBILE (Expo) preview target is currently registered for this
   * project. Reads the PreviewRegistry's Redis key directly (no extra wiring) and
   * gates on an `expo*` strategy so only mobile previews are kept alive; web
   * targets reap on the normal idle clock. Any read/parse failure → false (fail
   * open to reaping, never wedge a container forever on a Redis hiccup).
   */
  private async hasActiveMobilePreview(projectId: string): Promise<boolean> {
    try {
      const raw = await this.redis.get(`preview:target:${projectId}`);
      if (!raw) return false;
      const target = JSON.parse(raw) as { strategy?: string };
      return typeof target.strategy === 'string' && target.strategy.startsWith('expo');
    } catch {
      return false;
    }
  }

  // ── Process watchdog (logging-only) ───────────────────────────────────────
  // Runs every 60s. For each running managed container, calls top() and warns
  // if any of OUR exact prefixes (timeout --signal=KILL 60 find/head/stat)
  // has ETIME > 90s — meaning the 60s backstop should have killed it but didn't.
  // No kill behavior in v1; pure telemetry to confirm the design holds.

  private watchdogTimer: NodeJS.Timeout | null = null;

  startProcessWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      void this.runProcessWatchdog().catch((err: unknown) =>
        this.log?.warn({ err }, 'files_watchdog_error'),
      );
    }, 60_000);
  }

  stopProcessWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private async runProcessWatchdog(): Promise<void> {
    if (!this.db) return;
    const result = await this.db.query<ProjectContainerRow>(
      `SELECT * FROM project_containers WHERE status = 'running'`,
    );
    for (const row of result.rows) {
      try {
        const topRaw = await (await resolveSandboxContainer(this.docker, row.container_id)).top() as {
          Titles?: string[];
          Processes?: string[][];
        };
        const titles: string[] = topRaw.Titles ?? [];
        const cmdIdx = titles.indexOf('CMD');
        const timeIdx = titles.indexOf('TIME');
        if (cmdIdx < 0 || timeIdx < 0) continue;
        for (const proc of (topRaw.Processes ?? [])) {
          const cmd = proc[cmdIdx] ?? '';
          const elapsed = proc[timeIdx] ?? '';
          if (
            (cmd.startsWith('timeout --signal=KILL 60 find ') ||
             cmd.startsWith('timeout --signal=KILL 60 head ') ||
             cmd.startsWith('timeout --signal=KILL 60 stat ')) &&
            parseElapsedSeconds(elapsed) > 90
          ) {
            this.log?.warn(
              { projectId: row.project_id, containerId: row.container_id, cmd, elapsed },
              'files_watchdog_overlong_process',
            );
          }
        }
      } catch (err) {
        this.log?.debug({ err, projectId: row.project_id }, 'files_watchdog_top_failed');
      }
    }
  }

  // ── Image build (legacy — for non-warm-pool flows) ────────────────────────

  async buildImage(
    projectId: string,
    contextDir: string,
    onProgress: (progress: BuildProgress) => void,
  ): Promise<string> {
    const tag = `runner-${projectId}:latest`;
    const src = await collectFilePaths(contextDir);

    const stream = await this.docker.buildImage(
      { context: contextDir, src },
      { t: tag },
    );

    return new Promise<string>((resolve, reject) => {
      this.docker.modem.followProgress(
        stream,
        (err: Error | null, _output: unknown[]) => {
          if (err) {
            onProgress({ type: 'error', message: err.message, timestamp: Date.now() });
            reject(err);
          } else {
            resolve(tag);
          }
        },
        (event: { stream?: string; error?: string; status?: string }) => {
          const message = event.stream ?? event.status ?? event.error ?? '';
          if (message.trim()) {
            onProgress({ type: 'build', message: message.trim(), timestamp: Date.now() });
          }
          if (event.error) {
            reject(new Error(event.error));
          }
        },
      );
    });
  }

  // ── Container run (legacy) ────────────────────────────────────────────────

  async runContainer(
    projectId: string,
    imageId: string,
    port: number,
    onLog: (progress: BuildProgress) => void,
  ): Promise<string> {
    const container = await this.docker.createContainer({
      Image: imageId,
      ExposedPorts: { '3000/tcp': {} },
      HostConfig: {
        NetworkMode: 'runner-isolated',
        PortBindings: {
          '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }],
        },
        Memory: this.config.docker.memoryLimit,
        CpuQuota: this.config.docker.cpuQuota,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
      },
      Labels: {
        'vessel.runner': 'true',
        'vessel.projectId': projectId,
      },
    });

    await container.start();

    // Stream logs non-blocking
    container
      .logs({ follow: true, stdout: true, stderr: true })
      .then((logStream) => {
        logStream.on('data', (chunk: Buffer) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as unknown as ArrayBuffer);
          let offset = 0;
          while (offset < buf.length) {
            if (buf.length < offset + 8) break;
            const size = buf.readUInt32BE(offset + 4);
            const text = buf.subarray(offset + 8, offset + 8 + size).toString('utf8');
            if (text.trim()) {
              onLog({ type: 'log', message: text.trim(), timestamp: Date.now() });
            }
            offset += 8 + size;
          }
        });
        logStream.on('error', (streamErr: Error) => {
          onLog({ type: 'error', message: `Log stream error: ${streamErr.message}`, timestamp: Date.now() });
        });
      })
      .catch((streamSetupErr: unknown) => {
        const msg = streamSetupErr instanceof Error ? streamSetupErr.message : String(streamSetupErr);
        onLog({ type: 'error', message: `Failed to attach log stream: ${msg}`, timestamp: Date.now() });
      });

    return container.id;
  }

  // ── Stop container (legacy — full remove) ────────────────────────────────

  async stopContainer(projectId: string): Promise<void> {
    const state = await this.getState(projectId);
    if (!state) return;

    if (state.status === 'stopped' || state.status === 'expired') return;

    // A stopped container must stop claiming its preview is ready. Leaving the
    // key to expire on its own TTL is worse than never writing it: it points the
    // user at a preview that is definitely gone.
    await clearPreviewReadiness(this.redis, projectId);

    if (state.containerId) {
      try {
        const container = await resolveSandboxContainer(this.docker, state.containerId);
        await container.stop().catch(() => undefined);
        await container.remove({ force: true }).catch(() => undefined);
      } catch {
        // best-effort
      }
    }

    if (state.imageId) {
      try {
        const image = this.docker.getImage(state.imageId);
        await image.remove({ force: true }).catch(() => undefined);
      } catch {
        // best-effort
      }
    }

    if (state.port) {
      await this.portAllocator.release(state.port);
    }
    if (state.backendPort) {
      await this.portAllocator.release(state.backendPort);
    }

    await this.setState(projectId, { status: 'stopped', stoppedAt: Date.now() });
  }

  // ── Log streaming ────────────────────────────────────────────────────────

  async *streamLogs(projectId: string): AsyncGenerator<BuildProgress> {
    const state = await this.getState(projectId);
    if (!state?.containerId) {
      yield { type: 'error', message: 'Container not found', timestamp: Date.now() };
      return;
    }

    const container = await resolveSandboxContainer(this.docker, state.containerId);

    // Stream the container's PID-1 (tini → entrypoint.sh) stdout/stderr — i.e. the
    // supervisor + agent services (Anton, Dax, IC). This is the "what the agent is
    // doing" feed. The dev server is intentionally NOT here: it's redirected to
    // /app/.dev.log via `nohup ... > /app/.dev.log 2>&1 &`, so it never reaches the
    // Docker log stream. Follow from the last 100 lines so the WS drains recent
    // history on connect, then tails new output.
    const logStream = await container.logs({
      follow: true,
      stdout: true,
      stderr: true,
      tail: 100,
    });

    let remainder = '';

    try {
      for await (const chunk of logStream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as unknown as ArrayBuffer);
        let offset = 0;
        while (offset < buf.length) {
          if (buf.length < offset + 8) break;
          const size = buf.readUInt32BE(offset + 4);
          const payload = buf.subarray(offset + 8, offset + 8 + size).toString('utf8');
          offset += 8 + size;

          // Accumulate across frames to handle log lines split across Docker frames.
          const text = remainder + payload;
          const lines = text.split('\n');
          remainder = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed) {
              yield { type: 'log', message: trimmed, timestamp: Date.now() };
            }
          }
        }
      }
      // Flush any final incomplete line when the stream ends.
      if (remainder.trim()) {
        yield { type: 'log', message: remainder.trim(), timestamp: Date.now() };
      }
    } finally {
      try {
        (logStream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
      } catch {
        // best-effort cleanup of the exec stream
      }
    }
  }

  // ── Cleanup expired containers (legacy) ──────────────────────────────────

  async cleanupExpiredContainers(): Promise<void> {
    const containers = await this.docker.listContainers({
      all: true,
      filters: JSON.stringify({ label: ['vessel.runner=true'] }),
    });

    const ttlMs = this.config.docker.containerTtlMinutes * 60 * 1000;
    const now = Date.now();

    const chunkSize = 5;
    for (let i = 0; i < containers.length; i += chunkSize) {
      const chunk = containers.slice(i, i + chunkSize);
      await Promise.allSettled(
        chunk.map(async (info) => {
          const projectId = info.Labels?.['vessel.projectId'];
          if (!projectId) return;

          const state = await this.getState(projectId);
          if (!state?.startedAt) return;

          if (now - state.startedAt > ttlMs) {
            await this.stopContainer(projectId);
          }
        }),
      );
    }
  }
}

// Parse `ps`-style ETIME formats: SS, MM:SS, HH:MM:SS, or DD-HH:MM:SS.
function parseElapsedSeconds(input: string): number {
  const s = input.trim();
  if (s.length === 0) return 0;
  let days = 0, rest = s;
  const dashIdx = rest.indexOf('-');
  if (dashIdx >= 0) {
    days = Number(rest.slice(0, dashIdx)) || 0;
    rest = rest.slice(dashIdx + 1);
  }
  const parts = rest.split(':').map((p) => Number(p) || 0);
  if (parts.length === 1) return days * 86400 + parts[0]!;
  if (parts.length === 2) return days * 86400 + parts[0]! * 60 + parts[1]!;
  if (parts.length === 3) return days * 86400 + parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  return 0;
}

// Engine-health gate for newly built warm containers — see waitForEnginesHealthy.
const WARM_ENGINE_HEALTH_TIMEOUT_MS = 90_000;
const WARM_ENGINE_HEALTH_POLL_MS = 1_000;

// ── WarmContainerPool ─────────────────────────────────────────────────────────

/**
 * Postgres-backed warm container pool (B1).
 *
 * Public API: `initialize()`, `claimContainer()`, `release(containerId)`,
 * `destroy()`. Internal: `reconcilePool()` (advisory-locked refill) and
 * `buildWarmContainer()` (port-allocate → docker create → markAvailable).
 *
 * State of truth lives in the `warm_containers` table (mig 019) and
 * `port_allocations` (atomic INSERT ON CONFLICT). Redis is no longer
 * used by the pool — the dependency is kept on the constructor only for
 * compatibility with downstream callers expecting a Redis client.
 */
interface BuildReservation {
  containerId: string;
  previewPort: number;
  backendPort: number;
}

export class WarmContainerPool {
  private readonly targetSize: number;
  private readonly safetyIntervalMs: number;
  private readonly imageId: string;
  private readonly poolHost: string;
  private refillTimer: NodeJS.Timeout | null = null;
  private readonly repo: WarmPoolRepository;
  private readonly portAllocator: PortAllocator;
  private readonly db: Pool;

  constructor(
    private readonly docker: Dockerode,
    _redis: Redis,
    private readonly config: AppConfig,
    private readonly containerService: ContainerService,
    private readonly log: FastifyBaseLogger,
    db: Pool,
  ) {
    this.targetSize = config.docker.warmPoolTargetSize;
    this.safetyIntervalMs = config.docker.poolSafetyCheckIntervalS * 1000;
    this.imageId = config.docker.warmPoolImage;
    this.poolHost = config.docker.previewHost;
    this.db = db;
    this.repo = new WarmPoolRepository(db, log);
    this.portAllocator = containerService.portAllocator;
  }

  async initialize(): Promise<void> {
    this.log.info({ targetSize: this.targetSize }, 'warm_pool_initializing');
    // Do NOT block server startup on filling the whole pool. reconcilePool()
    // builds `targetSize` containers SEQUENTIALLY (docker create + a per-container
    // engine health gate up to 90s each), so a cold boot / pm2 restart otherwise
    // took minutes BEFORE app.listen() ran and PM2 got its `ready` signal — the
    // "containers take 4-5 min after a deploy" symptom, during which the whole
    // service was unresponsive. Arm the safety-interval timer immediately and run
    // the first fill in the BACKGROUND; the server is up in seconds and
    // claimContainer() cold-starts a container on demand (COLD_START_FALLBACK,
    // default on) for any generation/resume that lands before the pool catches up.
    this.refillTimer = setInterval(() => {
      void this.reconcilePool().catch((e: unknown) =>
        this.log.warn(e, 'pool_refill_error'),
      );
    }, this.safetyIntervalMs);
    void this.reconcilePool()
      .then(() => this.log.info('warm_pool_initialized'))
      .catch((e: unknown) => this.log.warn(e, 'warm_pool_initial_fill_error'));
  }

  /**
   * Atomic claim. Returns a PoolEntry whose container is already running on
   * the host and bound to its two ports. If the pool is empty and cold-start
   * fallback is enabled, synchronously builds a new container (slower path).
   */
  /**
   * Replace a warm container with an identical one that has the workspace's
   * volume bound at `/app`.
   *
   * Returns the container id to use. When the volume cannot be prepared, or
   * Docker refuses the removal outright, the warm container is STILL RUNNING and
   * its id is returned: a workspace without its volume is degraded (work lives
   * in the writable layer until a dehydrate, as before ADR-0002), but a claim
   * that throws is a generation that never starts. Logged at error level so the
   * degradation is visible.
   *
   * THROWS once the warm container can no longer be trusted to exist: its
   * removal is still in progress or stalled, the remove killed it before
   * failing, or it was removed and the replacement did not launch. Returning the
   * old id there handed the workspace a dying container — every exec then failed
   * with "no such container", or ran for a moment without the volume and lost
   * the writes. `claimContainer` takes the throw as "claim another".
   */
  private async rebindToWorkspace(warmContainerId: string, projectId: string): Promise<string> {
    let removalAttempted = false;
    try {
      const volume = await this.containerService.volumes.ensureProjectVolume(projectId);
      const warm = await resolveSandboxContainer(this.docker, warmContainerId);
      // CONFIRMED, not best-effort. The replacement is launched under the SAME
      // `vessel.container_id` label, and `resolveSandboxContainer` takes the
      // first match for it: a swallowed failure or a removal still in progress
      // left two containers with one label, and later execs could land in the
      // one without the workspace volume (audit 2026-12-28). A removal that
      // cannot be confirmed throws into the catch below, which never launches
      // a twin.
      removalAttempted = true;
      await confirmContainerRemoval(warm, warmContainerId);
      const launched = await this.containerService.containerLauncher.launch({
        projectId,
        containerId: warmContainerId,
        imageId: this.imageId,
        previewPort: CONTAINER_PREVIEW_PORT,
        backendPort: BACKEND_INTERNAL_PORT,
        workspaceVolume: volume,
      });
      this.log.info(
        { projectId, containerId: warmContainerId, volume },
        'warm_container_rebound_to_workspace_volume',
      );
      return launched.containerId;
    } catch (err) {
      // A pending removal is a container that is about to vanish even while it
      // still inspects as running.
      const usable =
        !(err instanceof ContainerRemovalPendingError) &&
        (!removalAttempted || (await this.isContainerAlive(warmContainerId)));
      if (!usable) {
        this.log.error({ err, projectId, containerId: warmContainerId }, 'warm_container_rebind_failed_container_lost');
        throw err;
      }
      this.log.error(
        { err, projectId, containerId: warmContainerId },
        'warm_container_rebind_failed_running_without_volume',
      );
      return warmContainerId;
    }
  }

  /**
   * Claim a warm container FOR a workspace, and hand back one whose `/app` is
   * that workspace's volume (ADR-0002).
   *
   * The recreate is not incidental — it is the point. A warm container is built
   * before anyone knows which workspace will take it, so it cannot have been
   * created with the right volume; and a volume cannot be attached to a running
   * container. So the claim destroys the warm container and creates a
   * replacement with the bind in place.
   *
   * MEASURED at ~1.0s on the build host: ~224ms to create and start, ~800ms to
   * remove the container being replaced. Against a 30s wake budget that buys the
   * property that matters — the workspace's files are on a volume for every
   * second the container exists, so a crash mid-run costs nothing.
   *
   * `projectId` is required for exactly that reason. Making it optional would
   * let a caller silently get the old behaviour back.
   */
  async claimContainer(projectId: string): Promise<PoolEntry> {
    // Claim, skipping ORPHANED rows — DB says 'available' but the container is
    // gone from Docker. This happens after the app (or Docker) restarts and the
    // warm containers are removed while their warm_containers rows survive.
    // Handing out a dead container id makes the engine's `docker exec` fail and
    // the generation never writes to /app — the exact "pipeline started, /app
    // empty" symptom. Validate before returning; bounded so an all-orphaned pool
    // can't spin.
    for (let attempt = 0; attempt < this.targetSize + 2; attempt++) {
      const row = await this.repo.claim();
      if (!row) break;
      if (!(await this.isContainerAlive(row.container_id))) {
        this.log.warn({ containerId: row.container_id }, 'warm_pool_claimed_orphan_pruned');
        await this.pruneOrphan(row.container_id);
        continue;
      }
      // Schedule async refill — fire-and-forget; safety net catches misses.
      void this.reconcilePool().catch(() => undefined);
      let bound: string;
      try {
        bound = await this.rebindToWorkspace(row.container_id, projectId);
      } catch {
        // The warm container was lost to the rebind (logged there). Drop its
        // row and take the next one; an empty pool falls through to cold start.
        await this.pruneOrphan(row.container_id);
        continue;
      }
      return {
        containerId: bound,
        // Fixed container-internal ports (ADR-0001) — warm_containers no longer
        // stores them, because every container would store the same two numbers.
        previewPort: CONTAINER_PREVIEW_PORT,
        backendPort: BACKEND_INTERNAL_PORT,
        imageId: row.image_id,
        host: row.host,
      };
    }
    if (!this.config.docker.coldStartFallback) {
      throw new AppError('Warm pool exhausted and cold-start disabled', {
        code: 'WARM_POOL_EXHAUSTED',
        statusCode: 503,
      });
    }
    this.log.warn('warm_pool_exhausted_cold_starting');
    // Train #28 — sweep dead 'claimed'/'building'/'reaping' orphans BEFORE
    // building. Without this, a stale row from a previous deploy can still
    // squat on a port whose port_allocations entry was already freed
    // elsewhere, and the build below dies on the warm_containers unique
    // constraint (belt-and-braces retry follows in
    // allocatePortsAndInsertBuilding, but avoiding the collision is cheaper).
    await this.pruneOrphansLocked().catch((e: unknown) =>
      this.log.warn({ err: e }, 'warm_pool_cold_start_prune_failed'),
    );
    return this.buildWarmContainer({ markClaimed: true });
  }

  /** True only when the container exists in Docker AND is running. */
  private async isContainerAlive(containerId: string): Promise<boolean> {
    try {
      const info = await (await resolveSandboxContainer(this.docker, containerId)).inspect();
      return info.State?.Running === true;
    } catch {
      return false; // no such container / daemon error → treat as dead
    }
  }

  /** Drop a dead warm-pool row + free its ports. Idempotent, never throws. */
  private async pruneOrphan(containerId: string): Promise<void> {
    await this.repo.deleteRow(containerId).catch(() => undefined);
    await this.portAllocator.releaseByOwner(containerId).catch(() => undefined);
    this.log.info({ containerId }, 'warm_row_orphan_reaped');
  }

  /**
   * Train #28 — run the orphan sweep (the same one `reconcilePool` runs) under
   * the shared advisory lock, WITHOUT the reserve+launch half of a full
   * reconcile. `claimContainer`'s cold-start fallback (`buildWarmContainer`,
   * taken when the pool is fully exhausted) used to allocate+insert with no
   * sweep at all — the successful-claim path fires `reconcilePool` (which
   * sweeps first) afterwards, but total exhaustion skipped straight to
   * building. That gap is what let a stale 'claimed' orphan (its port already
   * freed elsewhere) survive long enough for `PortAllocator` to re-hand its
   * port and `insertBuilding` to collide with it (the live incident).
   *
   * Locked (not a bare loop over `pruneOrphanedRows`) so this can't race
   * `reconcilePool`'s own prune — see that method's docstring on why the
   * prune specifically must be serialized across PM2 workers. Best-effort: if
   * another worker already holds the lock, this is a no-op — that worker's
   * sweep covers the same ground.
   */
  private async pruneOrphansLocked(): Promise<void> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ acquired: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext('warm-pool-refill'))::bool AS acquired`,
      );
      if (rows[0]?.acquired) {
        await this.pruneOrphanedRows();
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Register a building warm container.
   *
   * There is nothing to allocate. ADR-0001: sandboxes publish no host ports, so
   * a container serves its dev server on :3000 and its backend on :5000 inside
   * its OWN network namespace — the same numbers in every container, unrelated
   * to each other, reachable by bridge IP.
   *
   * What this replaces is worth remembering. It used to `allocate('preview')`
   * and `allocate('backend')` against a shared 8100-8200 host range, which
   * capped the platform at ~100 concurrent workspaces, and carried a bounded
   * retry to self-heal a 23505 when `warm_containers` and `port_allocations`
   * disagreed about who held a port. All of it existed to manage scarcity that
   * publishing itself manufactured.
   */
  private async insertBuildingWarmContainer(containerId: string): Promise<{
    previewPort: number;
    backendPort: number;
  }> {
    await this.repo.insertBuilding({
      containerId,
      imageId: this.imageId,
      host: this.poolHost,
    });
    return { previewPort: CONTAINER_PREVIEW_PORT, backendPort: BACKEND_INTERNAL_PORT };
  }

  /**
   * Remove warm_containers rows whose Docker container no longer exists, so the
   * available-count below reflects reality, the deficit rebuilds the pool with
   * LIVE containers, and — critically — a dead row stops squatting on its
   * preview_port/backend_port.
   *
   * A leftover 'claimed' (or 'building'/'reaping') orphan keeps its preview_port
   * in warm_containers even after its port_allocations entry has been released,
   * so the allocator re-hands the same port to the next build and insertBuilding
   * dies on the `warm_containers_preview_port_key` unique violation — wedging
   * refill permanently. Pruning only 'available' rows (the old behaviour) left
   * exactly that gap.
   *
   * 'available'/'claimed'/'reaping' orphans are pruned unconditionally: a row in
   * any of those states only reaches that state after its container was
   * successfully launched, so a missing container means it really is gone.
   * 'building' rows are pruned only once older than the build timeout — a fresh
   * 'building' row is legitimately container-less for the gap between
   * insertBuilding and the Docker launch completing, and a concurrent reconcile
   * must not delete an in-flight build.
   */
  private async pruneOrphanedRows(): Promise<void> {
    const buildGraceMs = this.config.docker.buildTimeoutSeconds * 1000;
    const { rows } = await this.db.query<{ container_id: string; status: string; created_at: Date }>(
      `SELECT container_id, status, created_at FROM warm_containers`,
    );
    for (const r of rows) {
      if (r.status === 'building') {
        const ageMs = Date.now() - new Date(r.created_at).getTime();
        if (ageMs < buildGraceMs) continue; // in-flight build — leave it alone
      }
      if (!(await this.isContainerAlive(r.container_id))) {
        this.log.warn(
          { containerId: r.container_id, status: r.status },
          'warm_pool_pruned_orphan',
        );
        await this.pruneOrphan(r.container_id);
      }
    }
  }

  /** Return a previously-claimed container to the pool. Used on early abort. */
  async release(containerId: string): Promise<void> {
    const ok = await this.repo.release(containerId);
    if (!ok) {
      this.log.warn({ containerId }, 'warm_pool_release_unexpected_state');
    }
  }

  destroy(): void {
    if (this.refillTimer) {
      clearInterval(this.refillTimer);
      this.refillTimer = null;
    }
  }

  /**
   * Postgres advisory-lock-guarded pool reconcile (prune + refill). Only ONE PM2
   * worker reconciles at a time (the others see the lock taken and bail). The
   * advisory xact lock auto-releases at commit/rollback — no TTL deadlocks.
   *
   * Both the orphan prune AND the deficit snapshot run UNDER the lock. The prune
   * used to run unlocked, so all 5 cluster workers raced to delete the same
   * orphan rows (439 `warm_pool_pruned_orphan` in one prod hour, the same row
   * deleted by 4 pids within 1ms) — and a transient `isContainerAlive` miss
   * could prune a container another worker had just claimed, releasing its ports
   * out from under an in-flight generation/resume. Serializing the prune removes
   * that whole class of contention.
   */
  private async reconcilePool(): Promise<void> {
    const client = await this.db.connect();
    let deficit = 0;
    const reservations: BuildReservation[] = [];
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ acquired: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext('warm-pool-refill'))::bool AS acquired`,
      );
      if (!rows[0]?.acquired) {
        await client.query('COMMIT');
        this.log.debug('warm_pool_reconcile_lock_skipped');
        return;
      }

      // Self-heal INSIDE the lock: drop rows for containers that vanished
      // (app/Docker restart removed them but left the rows) so the
      // available-count below is real and the deficit rebuilds with LIVE
      // containers — without other workers racing on the same rows.
      await this.pruneOrphanedRows().catch((e: unknown) =>
        this.log.warn({ err: e }, 'warm_pool_prune_failed'),
      );

      // Count BOTH available AND in-flight 'building' rows toward the target, so
      // a reconcile firing while builds are mid-flight (after every claim + the
      // 30s safety tick) doesn't recompute deficit=target on top of the in-flight
      // builds and run away past the target. Converges to exactly targetSize
      // (2 in dev, 5+ and traffic-scaling in prod).
      const present = await this.repo.countAvailableOrBuilding();
      deficit = this.targetSize - present;

      // Reserve the deficit slots — allocate ports + INSERT 'building' rows —
      // WHILE STILL HOLDING THE LOCK. The slow docker launch happens later,
      // outside the lock, against these pre-inserted rows.
      //
      // This is the fix for the runaway over-build (9 containers for a target of
      // 5). Previously the deficit was computed, the lock released, and only THEN
      // did buildWarmContainer insert its 'building' row. So a second PM2 worker
      // could grab the freed lock before any 'building' row existed, see
      // present=0 again, recompute deficit=target, and build a whole extra batch
      // on top of the first worker's in-flight builds. Inserting the reservations
      // under the lock means the next worker's countAvailableOrBuilding sees them
      // immediately and the deficit converges to exactly targetSize.
      const limit = deficit > 0 ? Math.min(deficit, this.config.docker.maxConcurrentRefills) : 0;
      for (let i = 0; i < limit; i++) {
        reservations.push(await this.reserveSlot());
      }
      await client.query('COMMIT'); // release the advisory lock; reservations are now durable
      if (deficit > 0) {
        this.log.info(
          { present, deficit, reserved: reservations.length, targetSize: this.targetSize },
          'warm_pool_refilling',
        );
      }
    } finally {
      client.release();
    }

    // Launch OUTSIDE the lock + after releasing the connection — slow docker
    // launches must not hold a pg transaction (or a pool connection) open.
    // BOUNDED-PARALLEL: each launch is dominated by the per-container engine
    // health gate (up to 90s of /config polling), so launching one-at-a-time made
    // a full refill take the SUM of all launches (minutes). Run a small number
    // concurrently — the wall-clock drops to roughly one launch — while the low
    // cap keeps the Docker daemon from being hammered by a burst of `create`s.
    const LAUNCH_CONCURRENCY = Math.min(4, reservations.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const reservation = reservations[next++]; // sync read+incr — no race (single-threaded)
        if (!reservation) return;
        try {
          await this.launchReserved(reservation);
        } catch (err) {
          // Log and move on rather than aborting the whole batch: the
          // safety-interval reconcile re-computes and retries any deficit.
          this.log.error({ err }, 'warm_container_build_failed');
        }
      }
    };
    await Promise.all(
      Array.from({ length: LAUNCH_CONCURRENCY }, () => worker()),
    );
  }

  /**
   * Reserve one warm-pool slot under the refill lock: allocate the two ports and
   * INSERT a 'building' row. Fast (no docker), so it's safe to run inside the
   * advisory-lock transaction. The matching slow launch is launchReserved().
   */
  private async reserveSlot(): Promise<BuildReservation> {
    const containerId = crypto.randomUUID();
    try {
      const { previewPort, backendPort } = await this.insertBuildingWarmContainer(containerId);
      return { containerId, previewPort, backendPort };
    } catch (err) {
      await this.portAllocator.releaseByOwner(containerId).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Launch the docker container for a previously-reserved 'building' row, gate on
   * engine health, then mark it available. Runs OUTSIDE the refill lock. On any
   * failure all intermediate state (docker container, DB row, ports) is rolled
   * back so a failed build never leaks a squatting row/port.
   */
  private async launchReserved(reservation: BuildReservation): Promise<void> {
    const { containerId, previewPort, backendPort } = reservation;
    let dockerContainerId: string | null = null;
    try {
      const launched = await this.containerService.containerLauncher.launch({
        containerId,
        imageId: this.imageId,
        previewPort,
        backendPort,
      });
      dockerContainerId = launched.containerId;

      const healthWaitStart = Date.now();
      const healthy = await this.waitForEnginesHealthy(launched.containerId);
      this.log.info(
        { containerId, bridgeIp: launched.bridgeIp, healthy, waitedMs: Date.now() - healthWaitStart },
        healthy ? 'warm_engine_health_ready' : 'warm_engine_health_gate_timeout',
      );
      await this.repo.markAvailable(containerId);
    } catch (err) {
      this.log.error({ err, containerId }, 'warm_container_build_failed');
      await this.repo.markReaping(containerId).catch(() => undefined);
      if (dockerContainerId) {
        await this.docker.getContainer(dockerContainerId).remove({ force: true }).catch(() => undefined);
      }
      await this.repo.deleteRow(containerId).catch(() => undefined);
      await this.portAllocator.releaseByOwner(containerId).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Allocate two ports → INSERT building row → security-hardened launch via
   * ContainerLauncher → mark available (or claimed, for cold-start fast-path).
   * On any failure, all intermediate state is rolled back.
   */
  private async buildWarmContainer(opts: { markClaimed: boolean }): Promise<PoolEntry> {
    const containerId = crypto.randomUUID();
    let previewPort: number | null = null;
    let backendPort: number | null = null;
    let dockerContainerId: string | null = null;
    try {
      const ports = await this.insertBuildingWarmContainer(containerId);
      previewPort = ports.previewPort;
      backendPort = ports.backendPort;

      // B2 — security-hardened launch (gVisor + cap-drop + seccomp/apparmor
      // + Squid egress). Profile flags can be opted out at config level for
      // dev environments without those layers installed.
      const launched = await this.containerService.containerLauncher.launch({
        containerId,
        imageId: this.imageId,
        previewPort,
        backendPort,
      });
      dockerContainerId = launched.containerId;

      if (opts.markClaimed) {
        // Cold-start fast path: caller takes ownership immediately.
        await this.db.query(
          `UPDATE warm_containers SET status = 'claimed' WHERE container_id = $1`,
          [containerId],
        );
      } else {
        // Gate availability on engine health so a claim gets a container whose
        // Anton + IC already answer /health — moving the ~15-25s engine-boot
        // wait OFF the user's claim critical path (it used to be paid at claim
        // time via the pipeline's waitForEngineServices). Bounded; on timeout we
        // mark it available anyway so the pool NEVER starves (never worse than
        // the old behaviour). The markClaimed (cold-start) path skips this: it's
        // already on the user's path and the generation's own
        // waitForEngineServices covers readiness there.
        const healthWaitStart = Date.now();
        const healthy = await this.waitForEnginesHealthy(launched.containerId);
        this.log.info(
          { containerId, bridgeIp: launched.bridgeIp, healthy, waitedMs: Date.now() - healthWaitStart },
          healthy ? 'warm_engine_health_ready' : 'warm_engine_health_gate_timeout',
        );
        await this.repo.markAvailable(containerId);
      }

      return { containerId, previewPort, backendPort, imageId: this.imageId, host: this.poolHost };
    } catch (err) {
      this.log.error({ err, containerId }, 'warm_container_build_failed');
      // Attempt cleanup so we don't leak ports / DB rows / Docker resources.
      await this.repo.markReaping(containerId).catch(() => undefined);
      if (dockerContainerId) {
        await this.docker
          .getContainer(dockerContainerId)
          .remove({ force: true })
          .catch(() => undefined);
      }
      await this.repo.deleteRow(containerId).catch(() => undefined);
      if (previewPort !== null) {
        await this.portAllocator.release(previewPort).catch(() => undefined);
      }
      if (backendPort !== null) {
        await this.portAllocator.release(backendPort).catch(() => undefined);
      }
      throw err;
    }
  }

  /**
   * Probe an in-container engine's /health over the bridge network.
   * Unauthenticated GET; any non-2xx / network error / timeout → not ready.
   */
  private async probeEngineHealth(bridgeIp: string, port: number): Promise<boolean> {
    try {
      // THE TIMEOUT IS LOAD BEARING — do not remove it to "wait properly".
      //
      // The agent's HTTP port starts listening about a second in, but a request
      // that arrives before it can serve is neither answered nor refused: it is
      // ACCEPTED AND HELD. Measured at ~303.7 s, three times, to the same tenth
      // of a second — a fixed timeout somewhere below us. Meanwhile a request
      // issued a few seconds later is answered in 527 ms by that same process.
      //
      // So abort-and-retry is what makes this gate work: each attempt is cheap,
      // and one of them lands after the agent is ready. A single unbounded
      // request against a container that has just started hangs for five
      // minutes instead. Measured boot to first 200 with this loop: ~6.6 s.
      const res = await fetch(`http://${bridgeIp}:${port}/config`, {
        signal: AbortSignal.timeout(3000),
      });
      return agentAnswered(res);
    } catch {
      return false;
    }
  }

  /**
   * Wait until the in-container Astra (opencode) service answers `GET
   * /config`, so a warm container is only marked 'available' once it can
   * actually serve a generation. Bounded by WARM_ENGINE_HEALTH_TIMEOUT_MS;
   * returns false on timeout (the caller marks it available anyway, so the
   * pool never starves).
   */
  // Takes the dockerode container id (NOT the bridge IP) and resolves the reachable
  // endpoint via getContainerEndpoints — so on Docker Desktop / Windows (local dev,
  // publishHostPorts) it probes 127.0.0.1:<publishedPort> instead of the bridge IP,
  // which the host cannot route to (that was the warm_engine_health_gate_timeout).
  private async waitForEnginesHealthy(dockerContainerId: string): Promise<boolean> {
    const deadline = Date.now() + WARM_ENGINE_HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const ep = await this.containerService.getContainerEndpoints(dockerContainerId).catch(() => null);
      if (ep && ep.ports.agent && (await this.probeEngineHealth(ep.host, ep.ports.agent))) return true;
      await new Promise((r) => setTimeout(r, WARM_ENGINE_HEALTH_POLL_MS));
    }
    return false;
  }
}
