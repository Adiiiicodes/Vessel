// Projects janitor — sweeps `projects` rows stuck in `generating` for longer
// than STUCK_THRESHOLD_MS and marks them `failed` / `failed_pipeline` — unless
// container/generation evidence says the row should NOT be reaped (see below).
//
// Per spec section 12.4: every termination path is supposed to route through
// onStreamEnd, but crashes / process kills can leave a project pinned at
// `generating` forever. The janitor is the safety net of last resort — it
// only flips status + termination_reason on the projects row; it does NOT
// retroactively bill, snapshot, or insert a message (no signal exists for any
// of those at this point).
//
// Wired from the scheduler plugin to tick every 5 minutes.
//
// Container state IS now consulted, via two OPTIONAL constructor deps
// (`redis` + `getContainerState`; both backward-compatible — omit either and
// this sweeper falls back to the original container-blind behavior):
//   1. An active generation binding (`project:<id>:active_gen`) means a
//      generation is genuinely still in flight — engine-level timeouts own
//      its termination, not this 60-minute sweep. Reaping now would fail a
//      still-running run.
//   2. A cached container state of 'running' + a live port means the app is
//      up and serving right now — only the terminal status write was lost
//      (crash/kill). Force-failing it would produce the exact
//      "project failed / container serving" split this fixes, so it's
//      reconciled to `ready_with_warnings` instead.
// This sweeper still performs NO container cleanup itself — the existing
// ContainerService.cleanup paths handle abandoned containers independently.

import type { FastifyBaseLogger } from 'fastify';
import type { ProjectsRepository } from '../project.repository.js';

// 60 minutes. Last-resort backstop for generations whose termination path never
// ran (crash / process kill). The happy path now flips status via onStreamEnd the
// moment the stream ends, so this only catches truly-stuck rows. It MUST exceed
// the real max generation time (heavy Figma runs take ~30-35 min) or it reaps
// still-running successful generations mid-flight. Override via env (minutes).
const STUCK_THRESHOLD_MS =
    (Number(process.env.PROJECTS_JANITOR_STUCK_MIN) || 60) * 60 * 1000;

/**
 * Minimal redis surface the janitor needs — just enough to read the
 * project's active-generation binding. Optional / backward-compatible.
 */
export interface JanitorRedisLike {
    get(key: string): Promise<string | null>;
}

/**
 * Cached container-state lookup — mirrors the shape OnStreamEnd's
 * `getContainerState` dep consumes (wired from the same sandbox container
 * service Redis-cache getState). Optional / backward-compatible.
 */
export type JanitorContainerStateLookup = (
    projectId: string,
) => Promise<{ status?: string; port?: number } | null>;

export class ProjectsJanitor {
    constructor(
        private readonly repo: ProjectsRepository,
        private readonly log: FastifyBaseLogger,
        private readonly redis?: JanitorRedisLike,
        private readonly getContainerState?: JanitorContainerStateLookup,
    ) {}

    async runOnce(): Promise<void> {
        let stuck;
        try {
            stuck = await this.repo.findStuckGenerating(STUCK_THRESHOLD_MS);
        } catch (err) {
            this.log.error({ err }, 'projects_janitor_query_failed');
            return;
        }

        if (stuck.length === 0) {
            return;
        }

        this.log.info(
            { count: stuck.length, thresholdMs: STUCK_THRESHOLD_MS },
            'projects_janitor_marking_stuck_failed',
        );

        for (const project of stuck) {
            const childLog = this.log.child({
                projectId: project.id,
                userId: project.user_id,
            });
            try {
                // 1. A generation may genuinely still be in flight — the
                //    engine-level timeout owns its termination, not this
                //    sweeper. Reaping now would fail a still-running run.
                if (this.redis) {
                    const activeGen = await this.redis
                        .get(`project:${project.id}:active_gen`)
                        .catch((err: unknown) => {
                            childLog.warn({ err }, 'projects_janitor_active_gen_check_failed');
                            return null;
                        });
                    if (activeGen) {
                        childLog.info('projects_janitor_skipped_active_generation');
                        continue;
                    }
                }

                // 2. The app may be up and serving right now — only the
                //    terminal status write was lost (crash/kill). Reconcile
                //    to ready_with_warnings instead of force-failing a
                //    working app out from under its own container.
                if (this.getContainerState) {
                    const state = await this.getContainerState(project.id).catch((err: unknown) => {
                        childLog.warn({ err }, 'projects_janitor_container_state_check_failed');
                        return null;
                    });
                    if (state?.status === 'running' && state.port) {
                        await this.repo.updateOnTermination(project.id, {
                            status: 'ready_with_warnings',
                            termination_reason: 'failed_pipeline',
                        });
                        childLog.info('projects_janitor_reconciled_to_ready_with_warnings');
                        continue;
                    }
                }

                // 3. No signal that anything is still alive — original
                //    container-blind behavior.
                await this.repo.updateOnTermination(project.id, {
                    status: 'failed',
                    termination_reason: 'failed_pipeline',
                });
                childLog.info('projects_janitor_marked_failed');
            } catch (err) {
                childLog.error({ err }, 'projects_janitor_update_failed');
            }
        }
    }
}
