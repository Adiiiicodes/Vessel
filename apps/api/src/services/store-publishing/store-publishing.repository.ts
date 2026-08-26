// Store publishing repository — all DB access for the four store_* tables.
//
// Parameterized pg queries only, mirroring ApkBuildRepository. Ownership is NOT
// enforced here: the service verifies the project/connection belongs to the caller
// against `projects` first, then reads by id. Keeping authorization in one place
// (the service) rather than smearing `AND user_id = $n` through every query is the
// same choice apk-build.repository.ts made.

import type { Pool } from 'pg';
import { AppError } from '@vessel/shared';
import {
  ACTIVE_SUBMISSION_STATUSES,
  type AuditReport,
  type StoreAppRow,
  type StoreConnectionRow,
  type StoreListingRow,
  type StorePlatform,
  type StoreSetupState,
  type StoreSubmissionRow,
  type StoreSubmissionStatus,
  type StoreTrack,
} from './store-publishing.types.js';

/** Postgres unique-violation SQLSTATE (partial unique index on active submissions). */
const PG_UNIQUE_VIOLATION = '23505';

export class StorePublishingRepository {
  constructor(private readonly db: Pool) {}

  // ─── Connections ───────────────────────────────────────────────────────────

  /**
   * Insert or replace the caller's credential for a platform. Upsert (rather than
   * insert-or-fail) is intentional: re-uploading a rotated service-account key is
   * a normal, expected action, not an error.
   */
  async upsertConnection(params: {
    userId: string;
    platform: StorePlatform;
    credentialsEncrypted: string;
    accountEmail: string | null;
    accountType: 'personal' | 'organization' | null;
    accountCreatedAt: Date | null;
  }): Promise<StoreConnectionRow> {
    const { rows } = await this.db.query<StoreConnectionRow>(
      `INSERT INTO store_connections
         (user_id, platform, credentials_encrypted, account_email, account_type,
          account_created_at, status, last_error, last_verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', NULL, NOW())
       ON CONFLICT (user_id, platform) DO UPDATE
         SET credentials_encrypted = EXCLUDED.credentials_encrypted,
             account_email         = EXCLUDED.account_email,
             account_type          = COALESCE(EXCLUDED.account_type, store_connections.account_type),
             account_created_at    = COALESCE(EXCLUDED.account_created_at, store_connections.account_created_at),
             status                = 'active',
             last_error            = NULL,
             last_verified_at      = NOW(),
             updated_at            = NOW()
       RETURNING *`,
      [
        params.userId,
        params.platform,
        params.credentialsEncrypted,
        params.accountEmail,
        params.accountType,
        params.accountCreatedAt,
      ],
    );
    const row = rows[0];
    if (!row) throw new Error('upsertConnection: INSERT ... RETURNING returned no row');
    return row;
  }

  async findConnection(
    userId: string,
    platform: StorePlatform,
  ): Promise<StoreConnectionRow | null> {
    const { rows } = await this.db.query<StoreConnectionRow>(
      `SELECT * FROM store_connections WHERE user_id = $1 AND platform = $2`,
      [userId, platform],
    );
    return rows[0] ?? null;
  }

  /** Record a failed credential probe so the UI can show why, not just "broken". */
  async markConnectionInvalid(id: string, error: string): Promise<void> {
    await this.db.query(
      `UPDATE store_connections
          SET status = 'invalid', last_error = $2, updated_at = NOW()
        WHERE id = $1`,
      [id, error.slice(0, 2000)],
    );
  }

  async markConnectionVerified(id: string): Promise<void> {
    await this.db.query(
      `UPDATE store_connections
          SET status = 'active', last_error = NULL, last_verified_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [id],
    );
  }

  async deleteConnection(userId: string, platform: StorePlatform): Promise<void> {
    await this.db.query(`DELETE FROM store_connections WHERE user_id = $1 AND platform = $2`, [
      userId,
      platform,
    ]);
  }

  // ─── Apps ──────────────────────────────────────────────────────────────────

  /**
   * Create the per-project store identity. Package name is written ONCE here and
   * never re-derived: Play treats a changed applicationId as an entirely different
   * app, and the name is globally unique and permanent across the whole store.
   */
  async createApp(params: {
    projectId: string;
    userId: string;
    platform: StorePlatform;
    packageName: string;
  }): Promise<StoreAppRow> {
    try {
      const { rows } = await this.db.query<StoreAppRow>(
        `INSERT INTO store_apps (project_id, user_id, platform, package_name, store_app_id, setup_state)
         VALUES ($1, $2, $3, $4, $4, 'not_started')
         RETURNING *`,
        [params.projectId, params.userId, params.platform, params.packageName],
      );
      const row = rows[0];
      if (!row) throw new Error('createApp: INSERT ... RETURNING returned no row');
      return row;
    } catch (err) {
      if ((err as { code?: string } | null)?.code === PG_UNIQUE_VIOLATION) {
        throw new AppError('This project is already set up for that store', {
          code: 'STORE_APP_ALREADY_EXISTS',
          statusCode: 409,
        });
      }
      throw err;
    }
  }

  async findApp(projectId: string, platform: StorePlatform): Promise<StoreAppRow | null> {
    const { rows } = await this.db.query<StoreAppRow>(
      `SELECT * FROM store_apps WHERE project_id = $1 AND platform = $2`,
      [projectId, platform],
    );
    return rows[0] ?? null;
  }

  async findAppById(id: string): Promise<StoreAppRow | null> {
    const { rows } = await this.db.query<StoreAppRow>(`SELECT * FROM store_apps WHERE id = $1`, [
      id,
    ]);
    return rows[0] ?? null;
  }

  /** Persist the generated upload keystore. Written once, retained for the app's life. */
  async setKeystore(
    id: string,
    keystoreEncrypted: string,
    passwordEncrypted: string,
    keyAlias: string,
  ): Promise<void> {
    await this.db.query(
      `UPDATE store_apps
          SET upload_keystore_encrypted = $2,
              upload_keystore_password_encrypted = $3,
              key_alias = $4,
              updated_at = NOW()
        WHERE id = $1`,
      [id, keystoreEncrypted, passwordEncrypted, keyAlias],
    );
  }

  async setSetupState(id: string, state: StoreSetupState): Promise<void> {
    await this.db.query(
      `UPDATE store_apps SET setup_state = $2, updated_at = NOW() WHERE id = $1`,
      [id, state],
    );
  }

  /**
   * Record the version we just shipped.
   *
   * GREATEST, not assignment: the real ceiling is max(ours, Play's), and a
   * concurrent or out-of-order write must never walk the counter backwards — a
   * reused versionCode is a hard 403 `apkUpgradeVersionConflict` from Play.
   */
  async setLastVersion(id: string, versionCode: number, versionName: string): Promise<void> {
    await this.db.query(
      `UPDATE store_apps
          SET last_version_code = GREATEST(last_version_code, $2),
              last_version_name = $3,
              updated_at = NOW()
        WHERE id = $1`,
      // `as unknown[]` because a mixed string/number array makes pg's overload
      // resolution pick the callback signature — the same cast apk-build.repository
      // already uses on its mixed-type UPDATE.
      [id, versionCode, versionName] as unknown[],
    );
  }

  // ─── Submissions ───────────────────────────────────────────────────────────

  /**
   * Insert a fresh `queued` submission. The partial unique index
   * `idx_one_active_store_submission_per_app` makes a concurrent second submit
   * fail with 23505 → surfaced as 409, so a double-click cannot spawn two uploads
   * into the user's real store account.
   */
  async createSubmission(params: {
    storeAppId: string;
    projectId: string;
    userId: string;
    track: StoreTrack;
    authorizedBy: string;
  }): Promise<StoreSubmissionRow> {
    try {
      const { rows } = await this.db.query<StoreSubmissionRow>(
        `INSERT INTO store_submissions
           (store_app_id, project_id, user_id, track, status, authorized_by, authorized_at)
         VALUES ($1, $2, $3, $4, 'queued', $5, NOW())
         RETURNING *`,
        [params.storeAppId, params.projectId, params.userId, params.track, params.authorizedBy],
      );
      const row = rows[0];
      if (!row) throw new Error('createSubmission: INSERT ... RETURNING returned no row');
      return row;
    } catch (err) {
      if ((err as { code?: string } | null)?.code === PG_UNIQUE_VIOLATION) {
        throw new AppError('A submission is already in progress for this app', {
          code: 'STORE_SUBMISSION_ALREADY_ACTIVE',
          statusCode: 409,
        });
      }
      throw err;
    }
  }

  async countActiveSubmissions(): Promise<number> {
    const { rows } = await this.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM store_submissions WHERE status = ANY($1::text[])`,
      [ACTIVE_SUBMISSION_STATUSES],
    );
    return parseInt(rows[0]?.count ?? '0', 10);
  }

  async setSubmissionStatus(id: string, status: StoreSubmissionStatus): Promise<void> {
    await this.db.query(
      `UPDATE store_submissions
          SET status = $2,
              started_at = COALESCE(started_at, CASE WHEN $2 <> 'queued' THEN NOW() END)
        WHERE id = $1`,
      [id, status],
    );
  }

  async setSubmissionContainerId(id: string, containerId: string): Promise<void> {
    await this.db.query(`UPDATE store_submissions SET container_id = $2 WHERE id = $1`, [
      id,
      containerId,
    ]);
  }

  async setAuditReport(id: string, report: AuditReport): Promise<void> {
    await this.db.query(`UPDATE store_submissions SET audit_report = $2::jsonb WHERE id = $1`, [
      id,
      JSON.stringify(report),
    ]);
  }

  async setSubmissionArtifact(
    id: string,
    artifactKey: string,
    sizeBytes: number,
    versionCode: number,
    versionName: string,
  ): Promise<void> {
    await this.db.query(
      `UPDATE store_submissions
          SET artifact_key = $2, size_bytes = $3, version_code = $4, version_name = $5
        WHERE id = $1`,
      [id, artifactKey, sizeBytes, versionCode, versionName] as unknown[],
    );
  }

  /** Uploaded to the store and awaiting review. */
  async markSubmitted(id: string): Promise<void> {
    await this.db.query(
      `UPDATE store_submissions
          SET status = 'in_review', submitted_at = NOW(), error = NULL
        WHERE id = $1`,
      [id],
    );
  }

  async markLive(id: string): Promise<void> {
    await this.db.query(
      `UPDATE store_submissions SET status = 'live', finished_at = NOW() WHERE id = $1`,
      [id],
    );
  }

  async markRejected(id: string, reason: string): Promise<void> {
    await this.db.query(
      `UPDATE store_submissions
          SET status = 'rejected', rejection_reason = $2, finished_at = NOW()
        WHERE id = $1`,
      [id, reason.slice(0, 4000)],
    );
  }

  /**
   * Terminal failure. Guarded against overwriting a submission that already
   * reached the store — a late cleanup error after a successful upload must not
   * flip a real, in-review submission to `failed`. Mirrors ApkBuildRepository's
   * `AND status <> 'ready'` guard.
   */
  async markFailed(id: string, error: string): Promise<void> {
    await this.db.query(
      `UPDATE store_submissions
          SET status = 'failed', error = $2, finished_at = NOW()
        WHERE id = $1 AND status NOT IN ('in_review', 'live')`,
      [id, error.slice(0, 4000)],
    );
  }

  async getLatestSubmission(storeAppId: string): Promise<StoreSubmissionRow | null> {
    const { rows } = await this.db.query<StoreSubmissionRow>(
      `SELECT * FROM store_submissions WHERE store_app_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [storeAppId],
    );
    return rows[0] ?? null;
  }

  async listSubmissions(storeAppId: string, limit = 20): Promise<StoreSubmissionRow[]> {
    const { rows } = await this.db.query<StoreSubmissionRow>(
      `SELECT * FROM store_submissions
        WHERE store_app_id = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [storeAppId, limit],
    );
    return rows;
  }

  async getSubmissionById(id: string): Promise<StoreSubmissionRow | null> {
    const { rows } = await this.db.query<StoreSubmissionRow>(
      `SELECT * FROM store_submissions WHERE id = $1`,
      [id],
    );
    return rows[0] ?? null;
  }

  /** Submissions stranded in an active state (used by the boot reconcile). */
  async findActiveSubmissions(): Promise<StoreSubmissionRow[]> {
    const { rows } = await this.db.query<StoreSubmissionRow>(
      `SELECT * FROM store_submissions WHERE status = ANY($1::text[])`,
      [ACTIVE_SUBMISSION_STATUSES],
    );
    return rows;
  }

  /** Submissions the review poller should reconcile against the store API. */
  async findSubmissionsInReview(limit = 100): Promise<StoreSubmissionRow[]> {
    const { rows } = await this.db.query<StoreSubmissionRow>(
      `SELECT * FROM store_submissions
        WHERE status = 'in_review'
        ORDER BY submitted_at ASC NULLS LAST
        LIMIT $1`,
      [limit],
    );
    return rows;
  }

  // ─── Listings ──────────────────────────────────────────────────────────────

  async upsertListing(
    storeAppId: string,
    listing: Partial<
      Pick<
        StoreListingRow,
        | 'title'
        | 'short_description'
        | 'full_description'
        | 'icon_key'
        | 'feature_graphic_key'
        | 'privacy_policy_url'
        | 'contact_email'
        | 'category'
      >
    > & {
      screenshot_keys?: string[] | undefined;
      data_safety?: Record<string, unknown> | null | undefined;
    },
  ): Promise<StoreListingRow> {
    const { rows } = await this.db.query<StoreListingRow>(
      `INSERT INTO store_listings
         (store_app_id, title, short_description, full_description, icon_key,
          feature_graphic_key, screenshot_keys, privacy_policy_url, contact_email,
          category, data_safety)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::jsonb, '[]'::jsonb), $8, $9, $10, $11::jsonb)
       ON CONFLICT (store_app_id) DO UPDATE
         SET title               = COALESCE(EXCLUDED.title, store_listings.title),
             short_description   = COALESCE(EXCLUDED.short_description, store_listings.short_description),
             full_description    = COALESCE(EXCLUDED.full_description, store_listings.full_description),
             icon_key            = COALESCE(EXCLUDED.icon_key, store_listings.icon_key),
             feature_graphic_key = COALESCE(EXCLUDED.feature_graphic_key, store_listings.feature_graphic_key),
             screenshot_keys     = CASE
                                     WHEN jsonb_array_length(EXCLUDED.screenshot_keys) > 0
                                       THEN EXCLUDED.screenshot_keys
                                     ELSE store_listings.screenshot_keys
                                   END,
             privacy_policy_url  = COALESCE(EXCLUDED.privacy_policy_url, store_listings.privacy_policy_url),
             contact_email       = COALESCE(EXCLUDED.contact_email, store_listings.contact_email),
             category            = COALESCE(EXCLUDED.category, store_listings.category),
             data_safety         = COALESCE(EXCLUDED.data_safety, store_listings.data_safety),
             updated_at          = NOW()
       RETURNING *`,
      [
        storeAppId,
        listing.title ?? null,
        listing.short_description ?? null,
        listing.full_description ?? null,
        listing.icon_key ?? null,
        listing.feature_graphic_key ?? null,
        listing.screenshot_keys ? JSON.stringify(listing.screenshot_keys) : null,
        listing.privacy_policy_url ?? null,
        listing.contact_email ?? null,
        listing.category ?? null,
        listing.data_safety ? JSON.stringify(listing.data_safety) : null,
      ],
    );
    const row = rows[0];
    if (!row) throw new Error('upsertListing: INSERT ... RETURNING returned no row');
    return row;
  }

  async findListing(storeAppId: string): Promise<StoreListingRow | null> {
    const { rows } = await this.db.query<StoreListingRow>(
      `SELECT * FROM store_listings WHERE store_app_id = $1`,
      [storeAppId],
    );
    return rows[0] ?? null;
  }

  /**
   * Titles + descriptions of every OTHER published app in the fleet, for the
   * uniqueness check. Play's Repetitive Content policy and Apple 4.3 compare
   * against every app on the store — not just one developer's catalogue — so
   * near-identical listings across our own generated apps are the documented way
   * this whole model gets flagged.
   */
  async findOtherPublishedListings(
    excludeStoreAppId: string,
    limit = 500,
  ): Promise<{ title: string | null; short_description: string | null }[]> {
    const { rows } = await this.db.query<{ title: string | null; short_description: string | null }>(
      `SELECT l.title, l.short_description
         FROM store_listings l
         JOIN store_apps a ON a.id = l.store_app_id
        WHERE l.store_app_id <> $1
          AND a.setup_state = 'verified'
        ORDER BY l.updated_at DESC
        LIMIT $2`,
      [excludeStoreAppId, limit],
    );
    return rows;
  }
}
