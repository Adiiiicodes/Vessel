// Phase B4 — Advisory-locked resume state machine.
//
// Fixes the V1 deadlock bug (see docs/BUG-resume-lock-deadlock.md): the old
// path used a Redis lock with a 150 s TTL which could expire mid-operation
// while another worker thought the lock was free. The new path uses a
// Postgres advisory transaction lock keyed on `hashtext(projectId)` — the
// lock auto-releases on tx commit/rollback so there is no TTL window.
//
// State machine:
//   stopped|failed  → resuming  → running       (happy path)
//   stopped|failed  → resuming  → failed        (rollback path)
//   running (healthy)             — short-circuit, alreadyRunning=true
//   running (unhealthy)           — fall through to relaunch
//   resuming        — caller gets RESUME_IN_PROGRESS (202; poll)
//   destroyed       — CONTAINER_NOT_RESUMABLE (409)
//
// Out-of-lock work (warm-pool claim, provision, /health poll, snapshot
// restore, status flip) runs *after* the advisory lock is released so the
// build phase doesn't hold the lock through 120 s of health-poll wait. The
// `resuming` status column is the second guard — concurrent callers see it
// and bail with RESUME_IN_PROGRESS.

import { agentAnswered } from '../../utils/agent-auth.util.js';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import type { ContainerService } from './container.service.js';
import type { WarmContainerPool } from './container.service.js';
import type { SandboxPipelineService } from './pipeline.service.js';
import type { PoolEntry, ProjectContainerRow } from './sandbox.types.js';
import { summarizeTimeline, renderTimeline, type TimelineEntry } from './resume-timeline.js';
import { resumeTransition, type ResumeState } from './resume-fsm.js';
import { singlePort, PORT_WEB, type PreviewTarget } from '../preview/preview.types.js';

export interface ResumeResult {
  previewPort: number;
  backendPort: number;
  alreadyRunning: boolean;
}

export interface ResumeDeps {
  db: Pool;
  containerService: ContainerService;
  warmPool: WarmContainerPool;
  /**
   * When provided, resume restores /app from the project's vsl-ws-<id> VOLUME
   * (the same source the generation flow persists) and boots the preview —
   * instead of Anton's snapshotRestore. This keeps a resumed preview faithful
   * to the last generation's output.
   */
  pipeline?: SandboxPipelineService;
  /**
   * P3 — the preview target (`preview:target:{projectId}`) is Redis-backed with a
   * TTL and, until now, was written ONLY by the DAX callback route. So a target
   * lost to a pool recycle, a TTL expiry or a core-services redeploy was never
   * rebuilt: the proxy 503'd `not_registered` and Resume — which had just booted a
   * perfectly good dev server — did nothing about it. Resume re-registers when this
   * is wired; optional so the unit tests and the plain-process path stay simple.
   */
  previewRegistry?: {
    set(target: PreviewTarget): Promise<void>;
    get(projectId: string): Promise<PreviewTarget | null>;
  };
  log?: FastifyBaseLogger;
  healthTimeoutMs?: number;       // default 120_000
  shortHealthTimeoutMs?: number;  // default 2_000 (already-running probe)
}

// How long resume waits for the freshly-claimed warm container's Anton engine to
// report /health=ok. 120s was too tight on a loaded VPS (cold Anton boot + the
// docker network settling), causing READINESS_TIMEOUT (504) -> resume_failed and
// a "rebuild"/no-resume UX even though the persisted code was intact. Raised to
// 240s; override via RESUME_HEALTH_TIMEOUT_MS. (NOTE: if Anton is genuinely
// crashing rather than just slow, the timeout is not the cure — check the
// container's Anton logs.)
const DEFAULT_HEALTH_TIMEOUT_MS = Number(process.env.RESUME_HEALTH_TIMEOUT_MS) || 240_000;
const DEFAULT_SHORT_HEALTH_TIMEOUT_MS = 2_000;
const HEALTH_POLL_INITIAL_MS = 250;
const HEALTH_POLL_MAX_MS = 2_000;

/**
 * Where the proxy should dial to reach this workspace's dev server.
 *
 * THIS WAS `127.0.0.1`, AND THAT IS NOW THE API ITSELF. The old reasoning was
 * correct for the world it was written in: `previewPort` was a HOST port, so
 * `bridgeIp:previewPort` had nothing listening on it. ADR-0001 inverted that —
 * sandboxes publish nothing, `previewPort` is the CONTAINER-INTERNAL 3000, and
 * the API also listens on 3000. So a resumed workspace registered a target
 * pointing at the API's own port, a registered target WINS over the synthesized
 * one, and every preview after a resume was served by core-services' 404
 * handler over a dev server that was perfectly healthy.
 *
 * `getContainerEndpoints` is the one place that knows the difference: the
 * container's bridge IP normally, and genuinely 127.0.0.1 under the Docker
 * Desktop escape hatch where ports really are published. Falling back to
 * 127.0.0.1 keeps the old behaviour when it cannot answer.
 */
const PREVIEW_UPSTREAM_FALLBACK_HOST = '127.0.0.1';

export class ResumeService {
  private readonly healthTimeoutMs: number;
  private readonly shortHealthTimeoutMs: number;

  constructor(private readonly deps: ResumeDeps) {
    this.healthTimeoutMs = deps.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.shortHealthTimeoutMs = deps.shortHealthTimeoutMs ?? DEFAULT_SHORT_HEALTH_TIMEOUT_MS;
  }

  /**
   * Resume a project's container. Idempotent and concurrency-safe:
   * the Postgres advisory lock serializes the transition decision and
   * the `resuming` status column guards in-flight work after the lock
   * is released.
   */
  async resume(projectId: string): Promise<ResumeResult> {
    const startedAt = Date.now();
    this.timeline.set(projectId, []);
    try {
      return await this.resumeInner(projectId, startedAt);
    } finally {
      // On EVERY exit path, including the throws inside — otherwise the Map
      // leaks an entry per failed resume, and the next resume of that project
      // would summarise the dead one's steps alongside its own.
      this.closeTimeline(projectId, startedAt);
    }
  }

  /** The real body of {@link resume}; wrapped there for timing. */
  private async resumeInner(projectId: string, startedAt: number): Promise<ResumeResult> {
    const decision = await this.acquireAndTransition(projectId);
    if (decision.kind === 'already_running') {
      return {
        previewPort: decision.row.preview_port!,
        backendPort: decision.row.backend_port ?? 0,
        alreadyRunning: true,
      };
    }

    // We hold the right (status='resuming' on a previously stopped row).
    // Run the out-of-lock provisioning + restore. Roll back on any failure.
    const userId = decision.row.user_id ?? '';
    let claimed: PoolEntry | null = null;
    try {
      // RESTART THIS WORKSPACE'S OWN CONTAINER FIRST (T046).
      //
      // Since T046 the idle path stops a container instead of removing it, so
      // the usual case here is that it is still present and merely exited.
      // Starting it back up keeps everything outside /app — most importantly the
      // dev server's compiled output — which is the difference between a wake
      // and a rebuild.
      //
      // Falling back to a warm claim is still correct and still exercised: a
      // container removed by hand, pruned, or destroyed by a delete returns null
      // here, and the workspace rebuilds from its volume exactly as before.
      claimed = await this.step(projectId, 'restart_container', () =>
        this.deps.containerService.restartProjectContainer(projectId),
      );
      if (!claimed) {
        claimed = await this.step(projectId, 'claim_warm_container', () =>
          this.deps.warmPool.claimContainer(projectId),
        );
      }

      // Provision binds the project + spawns the engine inside the container.
      const entry = claimed;
      const provisioned = await this.step(projectId, 'provision_container', () =>
        this.deps.containerService.provisionContainer({
          projectId,
          userId,
          generationId: `resume-${Date.now()}`,
          entry,
          bridgeIp: entry.host,
        }),
      );

      // Bridge IP is resolved post-provision so the docker network has settled.
      const bridgeIp = await this.deps.containerService.getProjectContainerBridgeIp(projectId);
      if (!bridgeIp) {
        throw new AppError('Bridge IP unresolved post-provision', {
          code: 'BRIDGE_IP_UNRESOLVED',
          statusCode: 500,
        });
      }

      // The CODING AGENT's readiness is NOT on the preview's critical path.
      //
      // This used to `await` opencode's /config (budget 240s) BEFORE restoring the
      // workspace, so every resume paid the engine's boot before the first file was
      // even written back — and a slow/crashed opencode failed the whole resume
      // (READINESS_TIMEOUT → 'failed'), leaving the user with no preview for code
      // that was perfectly intact. Nothing in the restore-and-boot path talks to
      // opencode: hydrate is a docker-level volume copy and the dev server is
      // next/vite/expo. So probe it in the BACKGROUND (for the log + so a genuinely
      // dead engine is visible) and get on with the preview. A refine turn has its
      // own gate — project.routes.ts awaits waitForEngineServices before driving one
      // — so correctness is unchanged; only the ordering is.
      void this.waitForHealthy(
        provisioned.containerId,
        bridgeIp,
        this.healthTimeoutMs,
      )
        .then(() => {
          this.deps.log?.info({ projectId }, 'resume_engine_ready');
          return true;
        })
        .catch((err: unknown) => {
          this.deps.log?.warn({ err, projectId }, 'resume_engine_not_ready_preview_unaffected');
          return false;
        });

      // Restore the project's code. Prefer the VOLUME path (vsl-ws-<id>) so a
      // resumed preview matches exactly what the last generation persisted; the
      // pipeline also boots the dev server + records the running row. Fall back
      // to Anton's snapshotRestore only when no pipeline is wired.
      let previewUrl: string | null = null;
      if (this.deps.pipeline) {
        previewUrl = await this.deps.pipeline.hydrateAndBootPreview(
          provisioned.containerId,
          projectId,
          userId,
          provisioned.previewPort,
          provisioned.backendPort || undefined,
        );
      } else {
        // No workspace-boot service wired. The previous fallback called the retired
        // engine's snapshotRestore endpoint, which no longer exists anywhere — so
        // this is a wiring error, not a recoverable state. Fail loudly instead of
        // pretending a resume succeeded with an unrestored workspace.
        throw new AppError('resume requires a workspace boot service; none is wired', {
          code: 'RESUME_NOT_CONFIGURED',
          statusCode: 500,
        });
      }

      // Final status flip to 'running' through the status funnel (TASK 1.6),
      // which updates the typed columns AND rolls the Redis ContainerState cache
      // forward in lock-step. The proxy's getState gates on status==='running'
      // AND a `port`; the funnel writes both, so a "successful" resume can't flip
      // Postgres while leaving the proxy 503-ing on stale/missing cache state.
      await this.deps.containerService.transitionStatus({ projectId }, 'running', {
        touchLastActiveAt: true,
        containerId: provisioned.containerId,
        previewPort: provisioned.previewPort,
        previewUrl: previewUrl ?? '',
        startedAt: Date.now(),
      });

      // P3 — rebuild the preview target. The registry entry is a TTL'd Redis key
      // that a pool recycle / redeploy / expiry silently drops, and nothing else on
      // the resume path rewrites it — which is why a freshly-resumed project still
      // answered 503 `not_registered`. Best-effort: the code is already restored and
      // the dev server is already up, so a Redis hiccup must not fail the resume.
      // (`transitionStatus` above already rolled the container-state cache forward,
      // so this path only needs the registry half of the routing.)
      await this.registerPreviewTarget(projectId, bridgeIp, provisioned);

      this.deps.log?.info(
        {
          op: 'resume.done',
          projectId,
          previewPort: provisioned.previewPort,
          durationMs: Date.now() - startedAt,
        },
        'resume_complete',
      );

      return {
        previewPort: provisioned.previewPort,
        backendPort: provisioned.backendPort,
        alreadyRunning: false,
      };
    } catch (err) {
      this.deps.log?.error({ err, projectId }, 'resume_failed_rolling_back');
      await this.rollback(projectId, claimed, err);
      throw err;
    }
  }

  /**
   * Time one resume phase and log it as `{op:'resume.step', step, durationMs}`.
   *
   * Resume was a chain of phases that logged only a terminal `resume_complete`
   * with no durations, so "resume is slow" could never be attributed to a phase
   * from the logs alone. With this, one grep over a VPS log is the breakdown
   * (the preview-side phases log the matching `preview.step` — see
   * pipeline.service timedStep). Re-throws after logging so a failing phase is
   * still timed.
   */
  private async step<T>(projectId: string, step: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    let ok = true;
    try {
      return await fn();
    } catch (err) {
      ok = false;
      throw err;
    } finally {
      const durationMs = Date.now() - startedAt;
      this.deps.log?.info(
        { op: 'resume.step', projectId, step, ok, durationMs },
        'resume_step',
      );
      this.timeline.get(projectId)?.push({ step, durationMs, ok });
    }
  }

  /**
   * Open step collectors for the OUTER half of a resume, keyed by projectId.
   *
   * The inner half (hydrate, deps, dev-server boot) is collected separately by
   * PipelineService and summarised there. Both halves matter to the symptom this
   * exists to diagnose — a resume that lists code in ~2s and then makes the user
   * wait for a preview — and neither alone would say whether the time goes on
   * claiming a container or on booting the app.
   */
  private readonly timeline = new Map<string, TimelineEntry[]>();

  /**
   * Log the one line that answers "which part of the resume was slow?".
   *
   * Never throws: a measurement must not be able to fail a resume that worked.
   */
  private closeTimeline(projectId: string, startedAt: number): void {
    try {
      const entries = this.timeline.get(projectId) ?? [];
      this.timeline.delete(projectId);
      const summary = summarizeTimeline(entries, Date.now() - startedAt);
      this.deps.log?.info(
        {
          op: 'resume.timeline.outer',
          projectId,
          totalMs: summary.totalMs,
          measuredMs: summary.measuredMs,
          unaccountedMs: summary.unaccountedMs,
          slowest: summary.slowest?.step ?? null,
          slowestMs: summary.slowest?.ms ?? 0,
          steps: summary.slices,
        },
        renderTimeline(summary),
      );
    } catch {
      /* measurement must never break a resume */
    }
  }

  // ── State machine: acquire advisory lock, decide, transition ──────────────
  //
  // Returns one of:
  //   { kind: 'already_running', row }        — short-circuit, lock released
  //   { kind: 'resume_in_progress' }          — never returned (throws)
  //   { kind: 'not_resumable' }               — never returned (throws)
  //   { kind: 'transition_committed', row }   — caller must do out-of-lock work

  private async acquireAndTransition(
    projectId: string,
    /**
     * Re-entry depth. Two branches below re-enter this method after mutating the
     * row; both assume the mutation took. When it does not — a dead reference
     * that cannot be cleared, or a status write that fails — the next pass lands
     * in the identical branch and recurses forever. One retry is enough for the
     * legitimate case; anything beyond it is a stuck row, and a typed error is
     * far better than a blown stack. (known defect #1.)
     */
    depth = 0,
  ): Promise<
    | { kind: 'already_running'; row: ProjectContainerRow }
    | { kind: 'transition_committed'; row: ProjectContainerRow }
  > {
    const client = await this.deps.db.connect();
    try {
      await client.query('BEGIN');

      const lockResult = await client.query<{ acquired: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext($1))::bool AS acquired`,
        [projectId],
      );
      const acquired = lockResult.rows[0]?.acquired ?? false;
      if (!acquired) {
        await client.query('ROLLBACK');
        // Re-check status outside the lock; if another worker has transitioned
        // to resuming or running, tell the caller to poll.
        const fresh = await this.fetchRow(projectId);
        if (fresh?.status === 'resuming' || fresh?.status === 'running') {
          throw new AppError('Container is already being resumed', {
            code: 'RESUME_IN_PROGRESS',
            statusCode: 202,
          });
        }
        throw new AppError('Could not acquire resume lock', {
          code: 'RESUME_LOCK_BUSY',
          statusCode: 503,
        });
      }

      const rowResult = await client.query<ProjectContainerRow>(
        `SELECT * FROM project_containers WHERE project_id = $1 FOR UPDATE`,
        [projectId],
      );
      const row = rowResult.rows[0];

      // Decide the transition through the explicit FSM (resume-fsm.ts) instead
      // of an ad-hoc if-ladder. The status column maps 1:1 to a ResumeState
      // (`absent` = no row); every status models `resume_requested`, so the
      // table is total and this preserves the prior behavior exactly.
      const state: ResumeState = row ? row.status : 'absent';
      const decided = resumeTransition(state, 'resume_requested', {
        hasPreviewPort: row?.preview_port != null,
      });

      switch (decided.action.kind) {
        case 'reject_not_resumable': {
          await client.query('ROLLBACK');
          throw new AppError('No resumable container for this project', {
            code: 'CONTAINER_NOT_RESUMABLE',
            statusCode: 409,
          });
        }
        case 'reject_in_progress': {
          // `provisioning` means an in-flight generation legitimately owns this
          // row (prepareGeneration writes it before the engine starts). Resuming
          // it would claim a second warm container and orphan the live one — so
          // it, like `resuming`, tells the caller to poll (202).
          await client.query('ROLLBACK');
          throw new AppError('Container is already being resumed', {
            code: 'RESUME_IN_PROGRESS',
            statusCode: 202,
          });
        }
        case 'probe_running': {
          // running + preview_port: commit, then short-probe the in-container
          // opencode's /config so a stale-running row doesn't poison the path.
          // (Previously probed Anton's /health — which opencode 403s post-Anton-
          // eradication — so a HEALTHY running container was always judged
          // unhealthy and needlessly relaunched from the warm pool, surfacing as a
          // spurious "provisioning" on every resume/reload.)
          await client.query('COMMIT');
          // P2 — DEAD-CONTAINER FAST PATH. After a core-services redeploy the row
          // still names a container the daemon no longer has. Probing it can only
          // fail (bridge_ip_lookup_failed), and every step after that fails more
          // obscurely: hydrate 409s against the dead id and the row is left
          // mid-flight, so the NEXT resume is rejected 202 and the project sits in
          // "Provisioning" while the warm pool sits idle. Ask the daemon FIRST and,
          // when the container is gone, forget it and fall through to a clean
          // `begin_resume` that claims a fresh warm container.
          if (!(await this.deps.containerService.isProjectContainerAlive(row!.container_id))) {
            this.deps.log?.warn(
              { projectId, containerId: row!.container_id },
              'resume_recorded_container_gone_claiming_fresh',
            );
            const cleared = await this.deps.containerService.clearDeadContainerRef(
              projectId,
              row!.container_id,
            );
            if (!cleared || depth >= 1) {
              this.deps.log?.error(
                { projectId, containerId: row!.container_id, cleared, depth },
                'resume_dead_container_ref_stuck',
              );
              throw new AppError(
                'The recorded container no longer exists and its reference could not be cleared',
                { code: 'DEAD_CONTAINER_REF_STUCK', statusCode: 500 },
              );
            }
            return this.acquireAndTransition(projectId, depth + 1);
          }
          let healthy = false;
          const bridgeIp = await this.deps.containerService.getProjectContainerBridgeIp(projectId);
          if (bridgeIp) {
            healthy = await this.probeAstraHealthy(row!.container_id, bridgeIp);
          }
          // Zombie guard: even a row whose opencode answers /config can be backed by
          // an unusable container (image pruned → still running off in-memory
          // layers, network detached, or gone). Don't serve such a container as
          // already-running — fall through to relaunch from the warm pool. Only
          // check when healthy; an unhealthy row already relaunches.
          let recoverable = true;
          if (healthy) {
            const z = await this.deps.containerService.checkContainerRecoverable(row!.container_id);
            recoverable = z.recoverable;
            if (!recoverable) {
              this.deps.log?.warn(
                { projectId, containerId: row!.container_id, reason: (z as { reason: string }).reason },
                'resume_zombie_detected',
              );
            }
          }
          const probed = resumeTransition(
            'running',
            healthy && recoverable ? 'running_probe_healthy' : 'running_probe_unhealthy',
          );
          if (probed.action.kind === 'serve_already_running') {
            // Port reconciliation (TASK 1.5): adopt the container's REAL
            // published :3000 host port. A container restarted out-of-band can
            // republish to a new host port, leaving preview_port stale so the
            // proxy targets a dead port. Reconcile DB + Redis state to the live
            // binding before serving, so the preview resolves correctly.
            const actualPort = await this.deps.containerService.inspectPreviewHostPort(
              row!.container_id,
            );
            if (actualPort && actualPort !== row!.preview_port) {
              this.deps.log?.warn(
                { projectId, recorded: row!.preview_port, actual: actualPort },
                'resume_preview_port_drift_reconciled',
              );
              await this.deps.db.query(
                `UPDATE project_containers SET preview_port = $2 WHERE project_id = $1`,
                [projectId, actualPort] as unknown[],
              );
              try {
                await this.deps.containerService.setState(projectId, {
                  status: 'running',
                  containerId: row!.container_id,
                  port: actualPort,
                });
              } catch (stateErr) {
                this.deps.log?.warn({ err: stateErr, projectId }, 'resume_reconcile_set_state_failed');
              }
              row!.preview_port = actualPort;
            }
            // P3 (already-running) — REPUBLISH the preview routing before serving.
            //
            // This is the path the reported `not_registered` actually hit: the user
            // reloads a project whose row still says running, we short-circuit, and
            // NOTHING rewrites either of the two TTL'd Redis keys the proxy resolves
            // through — `container:{id}` (web lane) or `preview:target:{id}` (registry
            // lane). Whichever expired stays expired, so the proxy keeps 503-ing over a
            // container that is up and healthy, forever. The cold path never had this
            // problem (its status funnel rewrites the cache), which is why registering
            // only there fixed nothing for the common case.
            await this.refreshPreviewRouting(projectId, row!.container_id, row!.preview_port);
            return { kind: 'already_running', row: row! };
          }
          // mark_failed_then_retry: row says running but the agent isn't healthy.
          // Mark failed (through the funnel) so the relaunch branch takes over
          // via a fresh lock.
          await this.deps.containerService.transitionStatus({ projectId }, 'failed');
          if (depth >= 1) {
            // The row still probes unhealthy after a mark-failed that should have
            // routed it to `begin_resume`. Same shape as the dead-ref loop above.
            this.deps.log?.error(
              { projectId, containerId: row!.container_id, depth },
              'resume_mark_failed_retry_stuck',
            );
            throw new AppError('Container is unhealthy and could not be marked failed', {
              code: 'RESUME_RETRY_STUCK',
              statusCode: 500,
            });
          }
          return this.acquireAndTransition(projectId, depth + 1);
        }
        case 'begin_resume': {
          // status ∈ {stopped, failed, running-without-port}. Transition to
          // resuming and commit. Touch last_active_at too: the inactivity reaper
          // filters on (status='running' AND last_active_at < now-Nmin), and
          // provision/finalize bump it again — but stamping it here closes the
          // window where a row briefly carries a stale last_active_at while we
          // provision, so a reaper tick mid-resume can never select a container
          // we're actively bringing up.
          await client.query(
            `UPDATE project_containers SET status = 'resuming', last_started_at = NOW(), last_active_at = NOW() WHERE project_id = $1`,
            [projectId],
          );
          const fresh = { ...row!, status: 'resuming' as const };
          await client.query('COMMIT');
          return { kind: 'transition_committed', row: fresh };
        }
        default: {
          // Defensive: the table is total for resume_requested, so this is
          // unreachable. Treat anything unmodelled as not resumable.
          await client.query('ROLLBACK');
          throw new AppError('No resumable container for this project', {
            code: 'CONTAINER_NOT_RESUMABLE',
            statusCode: 409,
          });
        }
      }
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  // ── Out-of-lock health poll ────────────────────────────────────────────────
  // B5's ReadinessService promotes this to a public helper; B4 keeps it
  // inline so it can ship before B5.

  private async waitForHealthy(containerId: string, bridgeIp: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let interval = HEALTH_POLL_INITIAL_MS;
    while (Date.now() < deadline) {
      try {
        // Astra: probe opencode's /config on the REACHABLE endpoint (127.0.0.1:<published>
        // in local dev, the bridge IP in prod) — the warm container serves it once ready.
        // This replaced Anton's /health, which no longer exists post-eradication, so every
        // resume used to time out ("Anton did not become healthy") and fail.
        const ep = await this.deps.containerService.getContainerEndpoints(containerId).catch(() => null);
        const host = ep?.host ?? bridgeIp;
        const port = ep?.ports.agent;
        if (port) {
          const res = await fetch(`http://${host}:${port}/config`, { signal: AbortSignal.timeout(3000) });
          if (agentAnswered(res)) return;
        }
      } catch {
        // ignore; retry until deadline
      }
      await new Promise((r) => setTimeout(r, interval));
      interval = Math.min(Math.floor(interval * 1.5), HEALTH_POLL_MAX_MS);
    }
    throw new AppError(`opencode did not become healthy within ${timeoutMs}ms`, {
      code: 'READINESS_TIMEOUT',
      statusCode: 504,
    });
  }

  /**
   * Short one-shot opencode /config probe over the REACHABLE endpoint — the
   * already-running fast-path health check. Replaces the dead Anton /health
   * probe (which opencode 403s), so a genuinely-healthy running container is
   * served as already-running instead of being needlessly re-provisioned.
   */
  private async probeAstraHealthy(containerId: string, bridgeIp: string): Promise<boolean> {
    try {
      const ep = await this.deps.containerService.getContainerEndpoints(containerId).catch(() => null);
      const host = ep?.host ?? bridgeIp;
      const port = ep?.ports.agent;
      if (!port) return false;
      const res = await fetch(`http://${host}:${port}/config`, {
        signal: AbortSignal.timeout(this.shortHealthTimeoutMs),
      });
      return agentAnswered(res);
    } catch {
      return false;
    }
  }

  /**
   * Republish BOTH halves of a resumed project's preview routing.
   *
   * The proxy resolves a preview through two TTL'd Redis keys — the registry entry
   * (`preview:target:{id}`) first, then the container-state cache (`container:{id}`)
   * it synthesizes a web target from. Either can be dropped by a pool recycle, an
   * expiry or a core-services redeploy, and when both are gone the proxy answers 503
   * `not_registered` over a perfectly healthy dev server.
   *
   * Every step is best-effort: by the time this runs the container is up, the code is
   * in place and the row is correct, so a Redis hiccup must never fail the resume.
   */
  private async refreshPreviewRouting(
    projectId: string,
    containerId: string,
    previewPort: number | null,
  ): Promise<void> {
    if (!previewPort) return;
    // The web lane's source of truth. Written unconditionally (not only on port
    // drift): rewriting it with the port we just verified is what RESTORES an
    // expired key, and it refreshes the TTL either way.
    try {
      await this.deps.containerService.setState(projectId, {
        status: 'running',
        containerId,
        port: previewPort,
      });
    } catch (err) {
      this.deps.log?.warn({ err, projectId }, 'resume_preview_state_refresh_failed');
    }
    await this.registerPreviewTarget(projectId, await this.previewUpstreamHost(containerId), {
      previewPort,
    });
  }

  /** The reachable address for this container, per the ADR-0001 note above. */
  private async previewUpstreamHost(containerId: string): Promise<string> {
    try {
      const ep = await this.deps.containerService.getContainerEndpoints(containerId);
      return ep?.host ?? PREVIEW_UPSTREAM_FALLBACK_HOST;
    } catch {
      return PREVIEW_UPSTREAM_FALLBACK_HOST;
    }
  }

  /**
   * P3 — (re)publish `preview:target:{projectId}` for a just-resumed project.
   *
   * Registration used to happen ONLY in the DAX callback route, so a resumed project
   * whose dev server was healthy still served 503s forever once the key lapsed.
   * Never throws: the workspace is restored and the server is up either way.
   */
  private async registerPreviewTarget(
    projectId: string,
    upstreamHost: string,
    provisioned: { previewPort: number; backendPort?: number },
  ): Promise<void> {
    const registry = this.deps.previewRegistry;
    if (!registry || !provisioned.previewPort) return;
    try {
      // Carry an EXISTING registration's client-facing metadata over (strategy, the
      // exp:// deep link, the advertised base URL). Strategy in particular is load
      // bearing on both sides: the inactivity reaper keeps a project alive while its
      // target strategy is `expo*`, and the proxy gates + keeps alive everything that
      // is NOT — so inventing a strategy for a live mobile preview, or leaving one off
      // a web preview, silently changes which container gets reaped.
      // `Promise.resolve` tolerates a registry whose get() is a plain stub.
      const existing = await Promise.resolve(registry.get(projectId)).catch(() => null);
      const target: PreviewTarget = {
        ...(existing ?? {}),
        projectId,
        // Always rewritten: after a resume the container has a NEW bridge IP and
        // the dev server named here is the only one that exists, so anything the
        // old entry carried is stale.
        containerIp: upstreamHost,
        ports: singlePort(PORT_WEB, provisioned.previewPort),
        strategy: existing?.strategy ?? 'web',
        status: 'ready',
        updatedAt: Date.now(),
      };
      await registry.set(target);
      this.deps.log?.info(
        { projectId, upstreamHost, previewPort: provisioned.previewPort, strategy: target.strategy },
        'resume_preview_target_registered',
      );
    } catch (err) {
      this.deps.log?.warn({ err, projectId }, 'resume_preview_target_register_failed');
    }
  }

  // ── Rollback ─────────────────────────────────────────────────────────────

  private async rollback(
    projectId: string,
    claimed: PoolEntry | null,
    cause: unknown,
  ): Promise<void> {
    try {
      await this.deps.containerService.transitionStatus({ projectId }, 'failed');
      this.deps.log?.warn(
        { projectId, cause: String((cause as { message?: string })?.message ?? cause).slice(0, 500) },
        'resume_marked_failed',
      );
    } catch (dbErr) {
      this.deps.log?.warn({ err: dbErr, projectId }, 'rollback_status_update_failed');
      // The funnel write is the ONLY thing that moves the row out of
      // 'resuming'/'provisioning'. If it fails the row stays in-flight and the FSM
      // rejects every later resume with 202 RESUME_IN_PROGRESS until the 90-minute
      // stale-provisioning reaper runs — a half-hour dead end for the user. Fall
      // back to a direct write so the row is always left resumable.
      try {
        await this.deps.db.query(
          `UPDATE project_containers SET status = 'failed'
            WHERE project_id = $1 AND status IN ('resuming', 'provisioning')`,
          [projectId] as unknown[],
        );
        this.deps.log?.warn({ projectId }, 'rollback_status_forced_failed');
      } catch (forceErr) {
        this.deps.log?.error({ err: forceErr, projectId }, 'rollback_status_force_failed');
      }
    }
    if (claimed) {
      // Return the warm container to the pool if it's still healthy enough.
      // If it isn't, the next claim() will discover it and mark it reaping.
      try {
        await this.deps.warmPool.release(claimed.containerId);
      } catch (relErr) {
        this.deps.log?.warn({ err: relErr, projectId, containerId: claimed.containerId }, 'rollback_warm_release_failed');
      }
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private async fetchRow(projectId: string): Promise<ProjectContainerRow | null> {
    const result = await this.deps.db.query<ProjectContainerRow>(
      `SELECT * FROM project_containers WHERE project_id = $1`,
      [projectId],
    );
    return result.rows[0] ?? null;
  }
}
