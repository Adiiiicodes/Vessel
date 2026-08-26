// Maintenance repository — all database access for PM6 (app maintenance).
// Owns migration 048's two tables only: `maintenance_subscriptions` (parent,
// one per user) and `app_maintenance_subscriptions` (child, one per
// maintained project). Uses pg Pool with parameterized queries, matching
// billing.repository.ts's convention.
//
// Deliberately does NOT duplicate Dodo-product-catalog or payment-preference
// lookups — those already exist as public methods on
// `services/billing/billing.repository.ts` (`findDodoProduct`,
// `findPaymentPreferencesByUserId`, `setDodoCustomerId`,
// `findUserEmailById`) and `MaintenanceService` composes that repository
// read-only alongside this one, the same way `gateway.service.ts` already
// does. This file is only ever imported by, never imports, billing code.

import type { Pool } from 'pg';
import type {
  MaintenanceSubscriptionRecord,
  MaintenanceParentStatus,
  AppMaintenanceRecord,
  MaintenanceAppStatus,
  MaintainedAppRecord,
} from './types/maintenance.types.js';

const PARENT_COLUMNS = `
  id, user_id, provider, dodo_subscription_id, quantity, status,
  cancel_at_period_end, current_period_start, current_period_end,
  created_at, updated_at
`;

const CHILD_COLUMNS = `
  id, project_id, user_id, provider, status, monthly_price_cents,
  maintenance_subscription_id, activated_at, cancelled_at, expires_at,
  current_period_start, current_period_end, created_at, updated_at
`;

export class MaintenanceRepository {
  constructor(private readonly db: Pool) {}

  // ─── Parent (one Dodo subscription per user) ──────────────────────────────

  async findParentByUserId(userId: string): Promise<MaintenanceSubscriptionRecord | null> {
    const result = await this.db.query<MaintenanceSubscriptionRecord>(
      `SELECT ${PARENT_COLUMNS} FROM maintenance_subscriptions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  /** Only a live (non-cancelled) parent — the one `enableForApp` should reuse. */
  async findLiveParentByUserId(userId: string): Promise<MaintenanceSubscriptionRecord | null> {
    const result = await this.db.query<MaintenanceSubscriptionRecord>(
      `SELECT ${PARENT_COLUMNS} FROM maintenance_subscriptions
       WHERE user_id = $1 AND status IN ('pending', 'active', 'past_due')
       ORDER BY created_at DESC
       LIMIT 1`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  async findParentById(id: string): Promise<MaintenanceSubscriptionRecord | null> {
    const result = await this.db.query<MaintenanceSubscriptionRecord>(
      `SELECT ${PARENT_COLUMNS} FROM maintenance_subscriptions WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async findParentByDodoSubscriptionId(dodoSubscriptionId: string): Promise<MaintenanceSubscriptionRecord | null> {
    const result = await this.db.query<MaintenanceSubscriptionRecord>(
      `SELECT ${PARENT_COLUMNS} FROM maintenance_subscriptions WHERE dodo_subscription_id = $1`,
      [dodoSubscriptionId],
    );
    return result.rows[0] ?? null;
  }

  async createParent(userId: string): Promise<MaintenanceSubscriptionRecord> {
    const result = await this.db.query<MaintenanceSubscriptionRecord>(
      `INSERT INTO maintenance_subscriptions (user_id, provider, quantity, status)
       VALUES ($1, 'dodo', 0, 'pending')
       RETURNING ${PARENT_COLUMNS}`,
      [userId],
    );
    return result.rows[0]!;
  }

  async attachDodoSubscription(
    parentId: string,
    params: { dodoSubscriptionId: string; status: MaintenanceParentStatus; quantity: number },
  ): Promise<MaintenanceSubscriptionRecord> {
    const result = await this.db.query<MaintenanceSubscriptionRecord>(
      `UPDATE maintenance_subscriptions
       SET dodo_subscription_id = $1, status = $2, quantity = $3, updated_at = NOW()
       WHERE id = $4
       RETURNING ${PARENT_COLUMNS}`,
      [params.dodoSubscriptionId, params.status, params.quantity, parentId],
    );
    return result.rows[0]!;
  }

  async updateParentQuantity(parentId: string, quantity: number): Promise<void> {
    await this.db.query<Record<string, unknown>>(
      `UPDATE maintenance_subscriptions SET quantity = $1, updated_at = NOW() WHERE id = $2`,
      [quantity, parentId],
    );
  }

  async updateParentStatus(
    parentId: string,
    status: MaintenanceParentStatus,
    opts: { cancelAtPeriodEnd?: boolean } = {},
  ): Promise<void> {
    await this.db.query<Record<string, unknown>>(
      `UPDATE maintenance_subscriptions
       SET status = $1,
           cancel_at_period_end = COALESCE($2, cancel_at_period_end),
           updated_at = NOW()
       WHERE id = $3`,
      [status, opts.cancelAtPeriodEnd ?? null, parentId],
    );
  }

  async updateParentPeriod(parentId: string, periodStart: Date, periodEnd: Date): Promise<void> {
    await this.db.query<Record<string, unknown>>(
      `UPDATE maintenance_subscriptions
       SET current_period_start = $1, current_period_end = $2, updated_at = NOW()
       WHERE id = $3`,
      [periodStart, periodEnd, parentId],
    );
  }

  // ─── Child (one row per maintained project) ───────────────────────────────

  async findActiveByProjectId(projectId: string): Promise<AppMaintenanceRecord | null> {
    const result = await this.db.query<AppMaintenanceRecord>(
      `SELECT ${CHILD_COLUMNS} FROM app_maintenance_subscriptions
       WHERE project_id = $1 AND status = 'active'
       LIMIT 1`,
      [projectId],
    );
    return result.rows[0] ?? null;
  }

  /** Most recent row for a project regardless of status — used to detect a prior cancellation. */
  async findLatestByProjectId(projectId: string): Promise<AppMaintenanceRecord | null> {
    const result = await this.db.query<AppMaintenanceRecord>(
      `SELECT ${CHILD_COLUMNS} FROM app_maintenance_subscriptions
       WHERE project_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [projectId],
    );
    return result.rows[0] ?? null;
  }

  async countActiveByParentId(parentId: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM app_maintenance_subscriptions
       WHERE maintenance_subscription_id = $1 AND status = 'active'`,
      [parentId],
    );
    return parseInt(result.rows[0]?.count ?? '0', 10);
  }

  async insertChild(params: {
    projectId: string;
    userId: string;
    maintenanceSubscriptionId: string;
    status: MaintenanceAppStatus;
  }): Promise<AppMaintenanceRecord> {
    const result = await this.db.query<AppMaintenanceRecord>(
      `INSERT INTO app_maintenance_subscriptions (
         project_id, user_id, provider, status, monthly_price_cents,
         maintenance_subscription_id, activated_at, current_period_start, current_period_end
       )
       VALUES ($1, $2, 'dodo', $3, 1000, $4, NOW(), NOW(), NOW() + INTERVAL '1 month')
       RETURNING ${CHILD_COLUMNS}`,
      [params.projectId, params.userId, params.status, params.maintenanceSubscriptionId],
    );
    return result.rows[0]!;
  }

  async markChildActive(childId: string): Promise<void> {
    await this.db.query<Record<string, unknown>>(
      `UPDATE app_maintenance_subscriptions SET status = 'active', updated_at = NOW() WHERE id = $1`,
      [childId],
    );
  }

  /** Flips every still-pending child of a parent to active — used once the parent's checkout confirms. */
  async activatePendingChildrenOfParent(parentId: string): Promise<void> {
    await this.db.query<Record<string, unknown>>(
      `UPDATE app_maintenance_subscriptions
       SET status = 'active', updated_at = NOW()
       WHERE maintenance_subscription_id = $1 AND status = 'pending'`,
      [parentId],
    );
  }

  async markChildCancelled(childId: string, expiresAt: Date): Promise<AppMaintenanceRecord> {
    const result = await this.db.query<AppMaintenanceRecord>(
      `UPDATE app_maintenance_subscriptions
       SET status = 'cancelled', cancelled_at = NOW(), expires_at = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING ${CHILD_COLUMNS}`,
      [expiresAt, childId],
    );
    return result.rows[0]!;
  }

  /**
   * Cancel every still-active child of a parent — used when the whole Dodo
   * subscription is cancelled. `make_interval(days => ...)` avoids the
   * integer/text `||` concatenation ambiguity that `(days || ' days')::interval`
   * would otherwise hit.
   */
  async cancelAllActiveChildrenOfParent(parentId: string, expiresAtByGraceDays: number): Promise<void> {
    await this.db.query<Record<string, unknown>>(
      `UPDATE app_maintenance_subscriptions
       SET status = 'cancelled', cancelled_at = NOW(),
           expires_at = NOW() + make_interval(days => $2),
           updated_at = NOW()
       WHERE maintenance_subscription_id = $1 AND status = 'active'`,
      [parentId, expiresAtByGraceDays],
    );
  }

  async listByUserId(userId: string): Promise<MaintainedAppRecord[]> {
    const result = await this.db.query<MaintainedAppRecord>(
      `SELECT ams.id, ams.project_id, ams.user_id, ams.provider, ams.status,
              ams.monthly_price_cents, ams.maintenance_subscription_id,
              ams.activated_at, ams.cancelled_at, ams.expires_at,
              ams.current_period_start, ams.current_period_end,
              ams.created_at, ams.updated_at,
              p.title AS project_title
       FROM app_maintenance_subscriptions ams
       LEFT JOIN projects p ON p.id = ams.project_id
       WHERE ams.user_id = $1
       ORDER BY ams.status = 'active' DESC, ams.created_at DESC`,
      [userId],
    );
    return result.rows;
  }

  // ─── Cross-domain lookups (projects / users / plans) ──────────────────────
  // Kept local (raw SQL) rather than importing project/billing repositories,
  // so this file has no code-level dependency on either parallel workstream.

  async findProjectOwnerId(projectId: string): Promise<string | null> {
    const result = await this.db.query<{ user_id: string }>(
      `SELECT user_id FROM projects WHERE id = $1`,
      [projectId],
    );
    return result.rows[0]?.user_id ?? null;
  }

  /**
   * The plan code backing the user's currently active paid-or-free
   * subscription — 'free' when none is active. Drives the 7-day (Free) vs
   * 30-day (paid) grace window.
   */
  async findActivePlanCode(userId: string): Promise<string> {
    const result = await this.db.query<{ code: string }>(
      `SELECT p.code
       FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
       WHERE s.user_id = $1 AND s.status = 'active'
       ORDER BY s.created_at DESC
       LIMIT 1`,
      [userId],
    );
    return result.rows[0]?.code ?? 'free';
  }
}
