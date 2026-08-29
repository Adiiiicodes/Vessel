// APK build repository — all DB access for the `apk_builds` table.
//
// Parameterized pg queries only (same style as ProjectsRepository). Callers map
// the returned rows to DTOs one layer up in ApkBuildService. Ownership is NOT
// enforced here for status/download reads — the service verifies project
// ownership against the `projects` table first, then reads by build/project id.

import type { Pool } from 'pg';
import { AppError } from '@vessel/shared';
import type { ApkBuildRow, ApkBuildStatus } from './apk-build.types.js';

/** Postgres unique-violation SQLSTATE (partial unique index on active builds). */
const PG_UNIQUE_VIOLATION = '23505';

/** Statuses that count as an in-flight build (for the per-project uniqueness + global cap). */
const ACTIVE_STATUSES: ApkBuildStatus[] = ['queued', 'building', 'uploading'];

export class ApkBuildRepository {
  constructor(private readonly db: Pool) {}

  /**
   * Insert a fresh `queued` build. The partial unique index
   * `idx_one_active_apk_build_per_project` makes a concurrent second start for
   * the same project fail with 23505 → surfaced as a 409 so double-clicks and
   * re-triggers can't spawn two live builds.
   */
  async createBuild(projectId: string, userId: string): Promise<ApkBuildRow> {
    try {
      const { rows } = await this.db.query<ApkBuildRow>(
        `INSERT INTO apk_builds (workspace_id, user_id, status)
         VALUES ($1, $2, 'queued')
         RETURNING *`,
        [projectId, userId],
      );
      const row = rows[0];
      if (!row) throw new Error('createBuild: INSERT ... RETURNING returned no row');
      return row;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === PG_UNIQUE_VIOLATION) {
        throw new AppError('A build is already in progress for this project', {
          code: 'APK_BUILD_ALREADY_ACTIVE',
          statusCode: 409,
        });
      }
      throw err;
    }
  }

  /** Count builds that are currently in-flight (global concurrency gate). */
  async countActive(): Promise<number> {
    const { rows } = await this.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM apk_builds WHERE status = ANY($1::text[])`,
      [ACTIVE_STATUSES],
    );
    return parseInt(rows[0]?.count ?? '0', 10);
  }

  /** Transition to `building` and stamp started_at. */
  async setBuilding(id: string): Promise<void> {
    await this.db.query(
      `UPDATE apk_builds SET status = 'building', started_at = NOW() WHERE id = $1`,
      [id],
    );
  }

  /** Record the builder container id (for log tail + cancel/cleanup). */
  async setContainerId(id: string, containerId: string): Promise<void> {
    await this.db.query(`UPDATE apk_builds SET container_id = $2 WHERE id = $1`, [id, containerId]);
  }

  /** Transition to `uploading` (apk built, being pushed to the object store). */
  async setUploading(id: string): Promise<void> {
    await this.db.query(`UPDATE apk_builds SET status = 'uploading' WHERE id = $1`, [id]);
  }

  /** Terminal success: record the object key + size and stamp finished_at. */
  async markReady(id: string, apkKey: string, sizeBytes: number): Promise<void> {
    await this.db.query(
      `UPDATE apk_builds
          SET status = 'ready', apk_key = $2, size_bytes = $3, error = NULL, finished_at = NOW()
        WHERE id = $1`,
      [id, apkKey, sizeBytes] as unknown[],
    );
  }

  /**
   * Terminal failure: record a (truncated) error and stamp finished_at. Guarded
   * so it never overwrites an already-`ready` row (a late cleanup error after a
   * successful upload must not flip the build to failed).
   */
  async markFailed(id: string, error: string): Promise<void> {
    await this.db.query(
      `UPDATE apk_builds
          SET status = 'failed', error = $2, finished_at = NOW()
        WHERE id = $1 AND status <> 'ready'`,
      [id, error.slice(0, 4000)],
    );
  }

  /** Latest build for a project (any status), newest first. */
  async getLatestForProject(projectId: string): Promise<ApkBuildRow | null> {
    const { rows } = await this.db.query<ApkBuildRow>(
      `SELECT * FROM apk_builds WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [projectId],
    );
    return rows[0] ?? null;
  }

  async getById(id: string): Promise<ApkBuildRow | null> {
    const { rows } = await this.db.query<ApkBuildRow>(
      `SELECT * FROM apk_builds WHERE id = $1`,
      [id],
    );
    return rows[0] ?? null;
  }

  /**
   * Builds left in an active state — used by the startup reconcile to fail
   * builds whose in-process runner died with the server (the fire-and-forget
   * runBuild never resumes across a restart).
   */
  async findActiveBuilds(): Promise<ApkBuildRow[]> {
    const { rows } = await this.db.query<ApkBuildRow>(
      `SELECT * FROM apk_builds WHERE status = ANY($1::text[])`,
      [ACTIVE_STATUSES],
    );
    return rows;
  }
}
