// Maintenance expiry job — PM6 grace-window enforcement
// (DODO_PAYMENTS_INTEGRATION_PLAN.md §13.1, microdolphin-pricing.md
// "Maintenance Plan"): an app without active maintenance goes offline after
// 7 days (Free plan owner) or 30 days (paid-plan owner), measured from
// whichever is later of "maintenance ended" or "the app was created without
// ever having maintenance."
//
// Follows services/billing/jobs/subscription-expiry.job.ts's style
// deliberately: one atomic CTE inside a single transaction, no per-row
// try/catch (Postgres aborts the whole transaction on any query error inside
// it anyway), a plain { count, errors } report, own connection via
// `db.connect()` rather than the shared pool's `query()` so BEGIN/COMMIT/
// ROLLBACK apply to one physical connection.
//
// "Offline" reuses the EXISTING project_containers state machine
// (provisioning|running|stopped|failed|destroyed|resuming — migrations
// 006/015/016) rather than inventing a new status value anywhere: taking a
// container to 'stopped' is exactly what already makes an app stop being
// served (see the container-inactivity reaper in plugins/scheduler.ts for
// the same mechanism used for a different trigger). This job never mutates
// `projects.status` — the generation/ownership record is untouched; only
// the live container is taken down.
//
// NOT wired into plugins/scheduler.ts yet — see the task report for where
// and how to register it (the sibling subscription-expiry.job.ts is ALSO
// not currently wired there; this job should probably land alongside
// whatever change fixes that, not before).

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { MAINTENANCE_GRACE_DAYS_FREE, MAINTENANCE_GRACE_DAYS_PAID } from '../types/maintenance.types.js';

export interface MaintenanceExpiryReport {
  /** Number of distinct projects whose container was flipped to 'stopped' this run. */
  offlineCount: number;
  errors: string[];
}

export async function runMaintenanceExpiry(
  db: Pool,
  log: FastifyBaseLogger,
  now: Date = new Date(),
): Promise<MaintenanceExpiryReport> {
  const report: MaintenanceExpiryReport = { offlineCount: 0, errors: [] };

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query<{ offline_count: string }>(
      `WITH user_plan AS (
         SELECT s.user_id, p.code AS plan_code
         FROM subscriptions s
         JOIN plans p ON p.id = s.plan_id
         WHERE s.status = 'active'
       ),
       latest_maintenance AS (
         SELECT DISTINCT ON (project_id) project_id, status, expires_at
         FROM app_maintenance_subscriptions
         ORDER BY project_id, created_at DESC
       ),
       candidate AS (
         SELECT pr.id AS project_id,
                COALESCE(up.plan_code, 'free') AS plan_code,
                pr.created_at AS project_created_at,
                lm.status AS maint_status,
                lm.expires_at AS maint_expires_at
         FROM projects pr
         LEFT JOIN user_plan up ON up.user_id = pr.user_id
         LEFT JOIN latest_maintenance lm ON lm.project_id = pr.id
       ),
       to_expire AS (
         SELECT project_id FROM candidate
         WHERE maint_status IS DISTINCT FROM 'active'
           AND COALESCE(
                 maint_expires_at,
                 project_created_at + make_interval(days => CASE WHEN plan_code = 'free' THEN $1 ELSE $2 END)
               ) < $3
       ),
       stopped AS (
         UPDATE project_containers
         SET    status = 'stopped'
         WHERE  project_id IN (SELECT project_id FROM to_expire)
           AND  status IN ('running', 'provisioning', 'resuming')
         RETURNING project_id
       )
       SELECT COUNT(*)::text AS offline_count FROM to_expire`,
      [MAINTENANCE_GRACE_DAYS_FREE, MAINTENANCE_GRACE_DAYS_PAID, now],
    );

    report.offlineCount = parseInt(result.rows[0]?.offline_count ?? '0', 10);
    await client.query('COMMIT');

    if (report.offlineCount > 0) {
      log.info({ offlineCount: report.offlineCount }, 'Apps taken offline after maintenance grace period lapsed');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const msg = err instanceof Error ? err.message : String(err);
    report.errors.push(msg);
    log.error({ err }, 'Maintenance expiry cron failed');
  } finally {
    client.release();
  }

  return report;
}
