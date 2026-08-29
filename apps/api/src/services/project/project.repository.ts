// Project repository — all database access for the project domain.
//
// Uses pg Pool with parameterized queries. Row shapes are defined in
// types/project.types.ts; this layer only deals with internal `*_Row` types —
// DTO translation happens one layer up in project.service.ts.
//
// THE TABLES ARE `workspaces`, `threads`, `runs` AND `thread_messages` since
// migration 0007. `projects` and `project_messages` still exist as VIEWS, and
// nothing here reads them: a view can rename a column but it cannot supply
// `thread_messages.thread_id`, which is NOT NULL. `project_containers` is the
// exception that did not move — neither the table nor its `project_id` column is
// renamed — which is why the container methods at the bottom are untouched.
//
// The METHOD and ARGUMENT names still say `project`. That rename is 2,484
// occurrences across 209 files with zero runtime effect, and doing it in the
// same commit as a schema reshape would bury the twelve lines that matter in a
// three-thousand-line diff. It is deferred deliberately, not forgotten.

import type { Pool } from 'pg';
import type {
    ProjectRow,
    ProjectRowWithContainerStatus,
    ProjectMessageRow,
    ProjectContainerRow,
    ProjectStatus,
    ProjectEngine,
    ProjectPlatform,
    TerminationReason,
    StreamEvent,
    MessageRole,
    MessageAttachment,
} from './types/project.types.js';
import { toIsoOrNull } from './utils/project.util.js';
import { workspaceAccessPredicate } from '../team/membership.js';
import { DEFAULT_THREAD_CTE } from '../workspace/thread.repository.js';
import { runStatusFor } from '../workspace/run.repository.js';
import {
    hasReasoningMarkup,
    stripReasoningBlocks,
} from '../generation/utils/reasoning-strip.util.js';

export class ProjectsRepository {
    constructor(private readonly db: Pool) {}

    // ─── Projects: write ──────────────────────────────────────────────────────

    async createProject(args: {
        userId: string;
        title: string;
    }): Promise<ProjectRow> {
        // ONE STATEMENT, so a workspace can never exist without its first
        // thread. `thread_messages.thread_id` is NOT NULL, so a workspace with
        // no thread is a workspace whose chat cannot be written to — and two
        // separate INSERTs leave exactly that window open on any error between
        // them. The thread takes the workspace's own title and owner, which is
        // what 0007's backfill gave the 58 rows that predate this.
        const { rows } = await this.db.query<ProjectRow>(
            `WITH w AS (
                 INSERT INTO workspaces (user_id, title, status)
                 VALUES ($1, $2, 'generating')
                 RETURNING *
             ), t AS (
                 INSERT INTO threads (workspace_id, title, created_by)
                 SELECT w.id, w.title, w.user_id FROM w
             )
             SELECT * FROM w`,
            [args.userId, args.title],
        );
        const row = rows[0];
        if (!row) {
            throw new Error('createProject: INSERT ... RETURNING returned no row');
        }
        return row;
    }

    async setStarred(
        projectId: string,
        userId: string,
        isStarred: boolean,
    ): Promise<void> {
        await this.db.query(
            `UPDATE workspaces SET is_starred = $1
              WHERE id = $2 AND user_id = $3`,
            [isStarred, projectId, userId] as unknown[],
        );
    }

    /**
     * A run ended: record it on `runs` AND on the workspace's cache of it.
     *
     * `runs` IS THE SOURCE OF TRUTH; `workspaces.status` /
     * `.termination_reason` are the copy 0007 kept because a compatibility view
     * can rename a column but cannot relocate one, and 0008 drops them. Both
     * writes are in ONE statement, so they cannot disagree — a workspace card
     * reading `ready` over a run row that says `failed` is a bug nobody would
     * think to look for.
     *
     * `runId` IS OPTIONAL, AND THE REASON IS NOT LAZINESS. Two of the callers
     * genuinely have no run: the janitor reconciles rows whose generation left
     * no trace at all, and `failUnbootableWorkspace` fires on a RESUME, where
     * nothing generated anything. Those write the cache alone, which is exactly
     * what every caller did before `runs` existed.
     *
     * When a run id IS given the run row is UPSERTED rather than updated,
     * because the pipeline does not yet open one on its way in — that is M5.
     * A terminal state silently discarded for want of an opening row would be
     * strictly worse than a row that only has an ending.
     */
    async updateOnTermination(
        projectId: string,
        update: {
            status: ProjectStatus;
            termination_reason: TerminationReason;
            artifact_url?: string;
        },
        runId?: string | null,
    ): Promise<void> {
        const setClauses = [
            'status = $2',
            'termination_reason = $3',
            'last_activity_at = NOW()',
        ];
        const params: unknown[] = [
            projectId,
            update.status,
            update.termination_reason,
        ];
        if (update.artifact_url !== undefined) {
            setClauses.push(`artifact_url = $${params.length + 1}`);
            params.push(update.artifact_url);
        }
        if (!runId) {
            await this.db.query(
                `UPDATE workspaces SET ${setClauses.join(', ')} WHERE id = $1`,
                params,
            );
            return;
        }
        const runParam = `$${params.length + 1}`;
        params.push(runId);
        const runStatusParam = `$${params.length + 1}`;
        params.push(runStatusFor(update.status, update.termination_reason));
        await this.db.query(
            `WITH ws AS (
                 UPDATE workspaces SET ${setClauses.join(', ')} WHERE id = $1
                 RETURNING id
             ),
             ${DEFAULT_THREAD_CTE}
             INSERT INTO runs (id, thread_id, workspace_id, status,
                               termination_reason, finished_at)
             SELECT ${runParam}::uuid, target_thread.id, $1::uuid,
                    ${runStatusParam}::text, $3::text,
                    CASE WHEN ${runStatusParam}::text IN ('queued','running')
                         THEN NULL ELSE NOW() END
               FROM target_thread, ws
             ON CONFLICT (id) DO UPDATE
                SET status             = EXCLUDED.status,
                    termination_reason = EXCLUDED.termination_reason,
                    finished_at        = EXCLUDED.finished_at`,
            params,
        );
    }

    /**
     * FIX-A4 — reverse a `workspace_not_bootable_generation_failed` latch when a
     * later probe proves the preview DID come up.
     *
     * That reason is written from exactly one place (pipeline.service.ts's
     * `failUnbootableWorkspace`) and asserts one thing: "no lane is serving".
     * A Metro cold-bundle that crossed its readiness budget and then bound its
     * port seconds later falsifies that assertion, and the row must stop saying
     * the generation produced nothing runnable — otherwise a working app is
     * permanently displayed as failed.
     *
     * Guarded IN SQL rather than by a read-then-write: the WHERE clause matches
     * only rows still carrying that specific latch, so a genuinely failed run
     * (`failed_pipeline`, `timed_out`, …) and an already-corrected row are both
     * untouched, with no race window between the check and the update.
     *
     * Returns whether a row was actually corrected.
     */
    async clearUnbootableTermination(projectId: string): Promise<boolean> {
        const res = await this.db.query(
            `UPDATE workspaces
                SET status = 'ready',
                    termination_reason = 'completed',
                    last_activity_at = NOW()
              WHERE id = $1
                AND termination_reason = 'workspace_not_bootable_generation_failed'`,
            [projectId] as unknown[],
        );
        const corrected = (res.rowCount ?? 0) > 0;
        if (corrected) {
            // `runs` is the source of truth, so a correction that stopped at the
            // cache would leave the two disagreeing about the same run. Guarded
            // by the SAME latch in the SAME way, so a genuinely failed run and
            // an already-corrected one are both untouched.
            await this.db.query(
                `UPDATE runs
                    SET status = 'succeeded',
                        termination_reason = 'completed',
                        finished_at = COALESCE(finished_at, NOW())
                  WHERE workspace_id = $1
                    AND termination_reason = 'workspace_not_bootable_generation_failed'`,
                [projectId] as unknown[],
            );
        }
        return corrected;
    }

    /** Record which engine generated this project (drives refine routing). */
    async setEngine(projectId: string, engine: ProjectEngine): Promise<void> {
        await this.db.query(
            `UPDATE workspaces SET engine = $2 WHERE id = $1`,
            [projectId, engine],
        );
    }

    /**
     * Read which engine currently owns this project. Used by the warm-container
     * run path to decide the output-dir layout: a project that already generated
     * one engine and now adds the other goes DUAL (web→/app/website,
     * mobile→/app/mobile-app). Returns null when the project row is missing.
     */
    async getEngine(projectId: string): Promise<ProjectEngine | null> {
        const { rows } = await this.db.query<{ engine: ProjectEngine }>(
            `SELECT engine FROM workspaces WHERE id = $1`,
            [projectId],
        );
        return rows[0]?.engine ?? null;
    }

    /**
     * Persist the durable Astra session pointer (+ platform) for resume (D7).
     *
     * TWO stores, on purpose:
     *  - `astra_sessions` — the PER-PLATFORM map. Each engine writes only its own
     *    key, so the two engines of a one-shot `target:'both'` run (which drive
     *    CONCURRENTLY against the same project row) cannot clobber each other.
     *    This is the authoritative per-engine pointer.
     *  - `astra_session_id` / `platform` — the PRIMARY surface pointer every
     *    pre-existing reader uses. For a dual run only the primary engine (web)
     *    writes it, which is why `opts.primary` exists: without it the mobile
     *    callback would flip `platform` to 'mobile' on a web+mobile project and a
     *    later resume would regenerate the wrong half.
     *
     * `opts.primary` defaults to TRUE ⇒ single-engine callers are unchanged.
     */
    async setAstraSession(
        projectId: string,
        astraSessionId: string,
        platform?: ProjectPlatform,
        opts?: { primary?: boolean },
    ): Promise<void> {
        const primary = opts?.primary !== false;
        if (platform) {
            // The map write is unconditional (it is per-key, so it never races);
            // the scalar columns move only for the primary engine.
            if (primary) {
                await this.db.query(
                    `UPDATE workspaces
                        SET astra_session_id = $2,
                            platform = $3,
                            astra_sessions = COALESCE(astra_sessions, '{}'::jsonb)
                                             || jsonb_build_object($3::text, $2::text)
                      WHERE id = $1`,
                    [projectId, astraSessionId, platform],
                );
            } else {
                await this.db.query(
                    `UPDATE workspaces
                        SET astra_sessions = COALESCE(astra_sessions, '{}'::jsonb)
                                             || jsonb_build_object($3::text, $2::text)
                      WHERE id = $1`,
                    [projectId, astraSessionId, platform],
                );
            }
            return;
        }
        // Platform unknown ⇒ nothing to key the map by; the scalar pointer only.
        await this.db.query(
            `UPDATE workspaces SET astra_session_id = $2 WHERE id = $1`,
            [projectId, astraSessionId],
        );
    }

    /**
     * Read the Astra session pointer + platform for the resume flow. Null when absent.
     *
     * `sessions` is the per-platform map (additive — pre-existing callers read
     * `astraSessionId`/`platform` exactly as before). A dual-project caller that
     * knows WHICH engine it is should prefer `sessions[platform]`.
     */
    async getAstraSession(
        projectId: string,
    ): Promise<{
        astraSessionId: string | null;
        platform: ProjectPlatform | null;
        sessions: Record<string, string>;
    } | null> {
        const { rows } = await this.db.query<{
            astra_session_id: string | null;
            platform: ProjectPlatform | null;
            astra_sessions: Record<string, string> | null;
        }>(
            `SELECT astra_session_id, platform, astra_sessions FROM workspaces WHERE id = $1`,
            [projectId],
        );
        const row = rows[0];
        if (!row) return null;
        return {
            astraSessionId: row.astra_session_id,
            platform: row.platform,
            sessions: row.astra_sessions ?? {},
        };
    }

    /**
     * The session id belonging to ONE platform of a (possibly dual) project.
     * Falls back to the scalar pointer when the map has no entry AND the scalar
     * belongs to the requested platform — i.e. rows written before migration 041.
     */
    async getAstraSessionFor(
        projectId: string,
        platform: ProjectPlatform,
    ): Promise<string | null> {
        const row = await this.getAstraSession(projectId);
        if (!row) return null;
        return (
            row.sessions[platform] ??
            (row.platform === platform ? row.astraSessionId : null)
        );
    }

    /**
     * Record what we now know about a platform's Astra session, so the NEXT turn
     * can decide whether continuing it is cheaper than starting cold
     * (`sandbox/session-reuse.ts`). Keyed per platform for the same reason
     * `astra_sessions` is: the two engines of a dual run write concurrently.
     *
     * Best-effort by contract — a failure here must never fail a generation; the
     * only consequence is that the next refinement starts cold, which is what it
     * did before this existed.
     */
    async setAstraSessionMeta(
        projectId: string,
        platform: ProjectPlatform,
        meta: { contextTokens: number; containerId?: string | undefined },
    ): Promise<void> {
        const value: Record<string, unknown> = {
            contextTokens: meta.contextTokens,
            updatedAt: new Date().toISOString(),
        };
        if (meta.containerId) value['containerId'] = meta.containerId;
        await this.db.query(
            `UPDATE workspaces
                SET astra_session_meta = COALESCE(astra_session_meta, '{}'::jsonb)
                                         || jsonb_build_object($2::text, $3::jsonb)
              WHERE id = $1`,
            [projectId, platform, JSON.stringify(value)],
        );
    }

    /** Session metadata for ONE platform. Null when nothing was ever recorded. */
    async getAstraSessionMeta(
        projectId: string,
        platform: ProjectPlatform,
    ): Promise<{ contextTokens?: number; containerId?: string; updatedAt?: string } | null> {
        const { rows } = await this.db.query<{
            astra_session_meta: Record<string, unknown> | null;
        }>(`SELECT astra_session_meta FROM workspaces WHERE id = $1`, [projectId]);
        const map = rows[0]?.astra_session_meta;
        if (!map || typeof map !== 'object') return null;
        const entry = map[platform];
        if (!entry || typeof entry !== 'object') return null;
        return entry as { contextTokens?: number; containerId?: string; updatedAt?: string };
    }

    async incrementRefinementCount(projectId: string): Promise<void> {
        await this.db.query(
            `UPDATE workspaces
                SET refinement_count = refinement_count + 1,
                    last_activity_at = NOW()
              WHERE id = $1`,
            [projectId],
        );
    }

    async updateTitleAndSummary(
        projectId: string,
        title: string,
        summary: string,
    ): Promise<void> {
        await this.db.query(
            `UPDATE workspaces SET title = $2, summary = $3 WHERE id = $1`,
            [projectId, title, summary],
        );
    }

    async updateArtifactUrl(
        projectId: string,
        artifactUrl: string,
    ): Promise<void> {
        await this.db.query(
            `UPDATE workspaces SET artifact_url = $2 WHERE id = $1`,
            [projectId, artifactUrl],
        );
    }

    async deleteProject(projectId: string, userId: string): Promise<boolean> {
        const { rowCount } = await this.db.query(
            `DELETE FROM workspaces WHERE id = $1 AND user_id = $2`,
            [projectId, userId],
        );
        return (rowCount ?? 0) > 0;
    }

    async renameProject(
        projectId: string,
        userId: string,
        title: string,
    ): Promise<void> {
        await this.db.query(
            `UPDATE workspaces SET title = $1 WHERE id = $2 AND user_id = $3`,
            [title, projectId, userId],
        );
    }

    // ─── Projects: read ───────────────────────────────────────────────────────

    /**
     * OWNERSHIP. `projects.user_id` and nothing else.
     *
     * This is the gate for every operation that MUTATES a project or spends
     * money on it — patch, delete, resume, stop — and for the Database tab.
     * T077 added team membership as a READ rule only (see
     * `findByIdForMember`); it deliberately did not widen this one. Team
     * membership is reversible; a deleted workspace and its volume are not.
     */
    async findByIdForUser(
        projectId: string,
        userId: string,
    ): Promise<ProjectRow | null> {
        const { rows } = await this.db.query<ProjectRow>(
            `SELECT * FROM workspaces WHERE id = $1 AND user_id = $2`,
            [projectId, userId],
        );
        return rows[0] ?? null;
    }

    /**
     * ACCESS — the owner, OR a member of the team this project is attached to.
     *
     * The read counterpart of `findByIdForUser`, used by getDetail/getStatus.
     * The predicate is imported, not rewritten, so the single-row gates, the
     * list query below and the heartbeat cannot drift apart — the failure that
     * would produce is a workspace a teammate can open but cannot see, or the
     * reverse. See services/team/membership.ts for the rule and its limits.
     *
     * A project with `team_id IS NULL` matches on the owner branch alone, so
     * this behaves exactly like `findByIdForUser` for every project that
     * predates teams and every one never attached to one.
     */
    async findByIdForMember(
        projectId: string,
        userId: string,
    ): Promise<ProjectRow | null> {
        const { rows } = await this.db.query<ProjectRow>(
            `SELECT p.* FROM workspaces p
              WHERE p.id = $2 AND ${workspaceAccessPredicate('p', '$1')}`,
            [userId, projectId],
        );
        return rows[0] ?? null;
    }

    async listForUser(args: {
        userId: string;
        limit?: number;
        cursor?: string;           // ISO last_activity_at
        starred?: boolean;
        statuses?: ProjectStatus[];
        containerStatuses?: string[];
    }): Promise<{ items: ProjectRowWithContainerStatus[]; nextCursor: string | null }> {
        const limit = args.limit ?? 20;
        // T077 — ACCESS, not ownership: the caller's own projects plus any
        // reachable through a team they belong to. Same predicate the
        // single-row gates use, so a list can never advertise a project the
        // detail route would then 404, or hide one it would serve.
        const conds: string[] = [workspaceAccessPredicate('p', '$1')];
        const params: unknown[] = [args.userId];
        let p = 2;

        if (args.cursor) {
            conds.push(`p.last_activity_at < $${p++}`);
            params.push(args.cursor);
        }
        if (args.starred) {
            conds.push(`p.is_starred = true`);
        }
        if (args.statuses?.length) {
            conds.push(`p.status = ANY($${p++}::text[])`);
            params.push(args.statuses);
        }

        // project_containers.project_id is a PRIMARY KEY (one row max per
        // project — see migration 006), so this LEFT JOIN can't fan out rows.
        // Always joined (not just for the containerStatuses filter) so every
        // card can report containerStatus in one query, no N+1 (BACKEND.md
        // entry 11).
        const joinClause = 'LEFT JOIN project_containers pc ON pc.project_id = p.id';
        if (args.containerStatuses?.length) {
            conds.push(`pc.status = ANY($${p++}::text[])`);
            params.push(args.containerStatuses);
        }

        params.push(limit + 1); // fetch one extra to detect more pages

        const { rows } = await this.db.query<ProjectRowWithContainerStatus>(
            `SELECT p.*, pc.status AS container_status
               FROM workspaces p
               ${joinClause}
              WHERE ${conds.join(' AND ')}
              ORDER BY p.last_activity_at DESC
              LIMIT $${p}`,
            params,
        );

        const hasMore = rows.length > limit;
        const items = hasMore ? rows.slice(0, limit) : rows;
        const last = items[items.length - 1];
        // This runs BEFORE the service's protective per-row try/catch, so an
        // unguarded last.last_activity_at.toISOString() on a half-written /
        // schema-drifted row (null / Invalid Date) would throw here and 500 the
        // whole GET /projects page. Route through toIsoOrNull: a missing/invalid
        // cursor value degrades to null (no further pages advertised) rather than
        // crashing the list — every fetched item is still returned.
        const nextCursor = hasMore && last
            ? toIsoOrNull(last.last_activity_at)
            : null;
        return { items, nextCursor };
    }

    async findStuckGenerating(thresholdMs: number): Promise<ProjectRow[]> {
        const { rows } = await this.db.query<ProjectRow>(
            `SELECT * FROM workspaces
              WHERE status = 'generating'
                AND created_at < NOW() - ($1::text || ' milliseconds')::interval`,
            [String(thresholdMs)],
        );
        return rows;
    }

    // ─── Messages ─────────────────────────────────────────────────────────────

    /**
     * Insert one chat message.
     *
     * MODEL SCRATCHPAD IS STRIPPED HERE, for `assistant` / `system` rows, because
     * this INSERT is the only way text becomes a `thread_messages` row — so it is
     * the one place a guarantee can be made that no reasoning block is ever
     * persisted. Run 2d464e3b shipped a user-facing message that opened with a
     * verbatim "<think> Okay, I've got this! … </think>"; the producing call site
     * has since been fixed too (post-generation-summary.util.ts), but a NEW
     * assistant-message producer must not be able to reintroduce the bug just by
     * forgetting to sanitise. See reasoning-strip.util.ts for the tag shapes.
     *
     * `user` rows are passed through untouched: that content is the human's own
     * words, and rewriting what somebody typed is never this layer's business.
     *
     * A MESSAGE THAT NAMES A RUN OPENS IT. `thread_messages.run_id` has a
     * foreign key, and the write order is backwards from what that implies: the
     * user's message is inserted with a freshly minted run id at the START of a
     * turn, while nothing creates a `runs` row until `updateOnTermination` at
     * the END of it. Without the `ensured_run` CTE below, the first statement of
     * every generation and every refinement fails the FK. `ON CONFLICT DO
     * NOTHING` is what makes the assistant message — written after the run has
     * already been closed — leave the terminal row alone. The referential
     * integrity check fires after the whole statement, so the child sees the
     * parent the same statement inserted.
     */
    async insertMessage(args: {
        projectId: string;
        role: MessageRole;
        content: string;
        streamEvents: StreamEvent[];
        generationId: string | null;
    }): Promise<ProjectMessageRow> {
        const content =
            args.role === 'user' || !hasReasoningMarkup(args.content)
                ? args.content
                : (stripReasoningBlocks(args.content) || args.content);
        const { rows } = await this.db.query<ProjectMessageRow>(
            `WITH ${DEFAULT_THREAD_CTE},
             ensured_run AS (
                 INSERT INTO runs (id, thread_id, workspace_id, status)
                 SELECT $5::uuid, target_thread.id, $1::uuid, 'running'
                   FROM target_thread
                  WHERE $5::uuid IS NOT NULL
                 ON CONFLICT (id) DO NOTHING
             ),
             touched AS (
                 UPDATE threads SET last_message_at = NOW()
                  WHERE id = (SELECT id FROM target_thread)
             )
             INSERT INTO thread_messages
               (thread_id, workspace_id, role, content, stream_events, run_id)
             SELECT target_thread.id, $1, $2, $3, $4::jsonb, $5
               FROM target_thread
             RETURNING *`,
            [
                args.projectId,
                args.role,
                content,
                JSON.stringify(args.streamEvents),
                args.generationId,
            ],
        );
        const row = rows[0];
        if (!row) {
            throw new Error('insertMessage: INSERT ... RETURNING returned no row');
        }
        return row;
    }

    /**
     * Attach image references to the user message of a generation.
     *
     * Separate from `insertMessage` because of ordering: the message is written
     * early on purpose (so the chat has the prompt even if the pipeline dies
     * before emitting anything), while attachment ids are resolved and
     * ownership-checked later, after the in-flight registration. Rather than
     * move either — each is where it is for a reason — the row is completed once
     * the references are known.
     *
     * Scoped to role='user' so an assistant row sharing the generation id can
     * never pick these up. Returns the number of rows updated; 0 simply means
     * the message insert failed earlier (already logged) and is not an error
     * worth failing a generation over.
     */
    async attachMessageAttachments(args: {
        generationId: string;
        attachments: MessageAttachment[];
    }): Promise<number> {
        if (args.attachments.length === 0) return 0;
        const { rowCount } = await this.db.query(
            `UPDATE thread_messages
                SET attachments = $2::jsonb
              WHERE run_id = $1 AND role = 'user'`,
            [args.generationId, JSON.stringify(args.attachments)],
        );
        return rowCount ?? 0;
    }

    async findMessages(projectId: string): Promise<ProjectMessageRow[]> {
        const { rows } = await this.db.query<ProjectMessageRow>(
            `SELECT * FROM thread_messages
              WHERE workspace_id = $1
              ORDER BY created_at ASC`,
            [projectId],
        );
        return rows;
    }

    // ─── Containers ───────────────────────────────────────────────────────────

    async findContainerByProject(
        projectId: string,
    ): Promise<ProjectContainerRow | null> {
        const { rows } = await this.db.query<ProjectContainerRow>(
            `SELECT * FROM project_containers
              WHERE project_id = $1 AND status != 'destroyed'
              ORDER BY created_at DESC LIMIT 1`,
            [projectId],
        );
        return rows[0] ?? null;
    }

    async containerExistsForProject(projectId: string): Promise<boolean> {
        const { rows } = await this.db.query<{ exists: boolean }>(
            `SELECT EXISTS (
                SELECT 1 FROM project_containers
                 WHERE project_id = $1
                   AND status IN ('running','stopped','provisioning')
             ) AS exists`,
            [projectId],
        );
        return rows[0]?.exists ?? false;
    }
}
