// User repository — database access layer

import type { Pool } from 'pg';
import { createUserId, type UserId } from '@vessel/shared';
import type { PreferencesDto, UserProfileDto } from './types/user.dto.js';

const DEFAULT_PREFERENCES: PreferencesDto = {
  theme: 'dark',
  emailNotifications: true,
  marketingEmails: false,
  locationEnabled: false,
  helpImprove: true,
};

export class UserRepository {
  constructor(private readonly db: Pool) {}

  async updateProfile(
    userId: UserId,
    data: { name: string; handle: string; bio: string | null; phone: string | null },
  ): Promise<void> {
    await this.db.query(
      `UPDATE users SET name = $1, handle = $2, bio = $3, phone = $4, updated_at = NOW() WHERE id = $5`,
      [data.name, data.handle, data.bio, data.phone, userId] as unknown[],
    );
  }

  async getProfile(userId: UserId): Promise<UserProfileDto | null> {
    const result = await this.db.query<{
      id: string;
      email: string;
      name: string;
      handle: string;
      bio: string | null;
      phone: string | null;
      created_at: Date;
    }>(
      `SELECT id, email, name, handle, bio, phone, created_at FROM users WHERE id = $1`,
      [userId],
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0]!;
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      handle: row.handle,
      bio: row.bio,
      phone: row.phone,
      created_at: row.created_at.toISOString(),
    };
  }

  async findUserByHandle(handle: string): Promise<UserId | null> {
    const result = await this.db.query<{ id: string }>(
      `SELECT id FROM users WHERE handle = $1`,
      [handle],
    );
    if (result.rows.length === 0) return null;
    return createUserId(result.rows[0]!.id);
  }

  async getPasswordHash(userId: UserId): Promise<string | null> {
    const result = await this.db.query<{ password_hash: string | null }>(
      `SELECT password_hash FROM users WHERE id = $1`,
      [userId],
    );
    if (result.rows.length === 0) return null;
    return result.rows[0]!.password_hash;
  }

  async updatePasswordHash(userId: UserId, newHash: string): Promise<void> {
    await this.db.query(
      `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
      [newHash, userId],
    );
  }

  /**
   * Delete every refresh session for a user. Mirrors
   * `AuthRepository.deleteAllUserSessions` — duplicated rather than shared
   * because the two services own separate repositories over the same pool.
   * Called after a password change so the change actually evicts other devices.
   */
  async deleteAllUserSessions(userId: UserId): Promise<void> {
    await this.db.query(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
  }

  async getPreferences(userId: UserId): Promise<PreferencesDto> {
    const result = await this.db.query<{
      theme: string;
      email_notifications: boolean;
      marketing_emails: boolean;
      location_enabled: boolean;
      help_improve: boolean;
    }>(
      `SELECT theme, email_notifications, marketing_emails, location_enabled, help_improve
       FROM user_preferences
       WHERE user_id = $1`,
      [userId],
    );
    if (result.rows.length === 0) return { ...DEFAULT_PREFERENCES };
    const row = result.rows[0]!;
    return {
      theme: row.theme as PreferencesDto['theme'],
      emailNotifications: row.email_notifications,
      marketingEmails: row.marketing_emails,
      locationEnabled: row.location_enabled,
      helpImprove: row.help_improve,
    };
  }

  async upsertPreferences(userId: UserId, data: Partial<PreferencesDto>): Promise<void> {
    const current = await this.getPreferences(userId);
    const merged: PreferencesDto = {
      theme: data.theme ?? current.theme,
      emailNotifications: data.emailNotifications ?? current.emailNotifications,
      marketingEmails: data.marketingEmails ?? current.marketingEmails,
      locationEnabled: data.locationEnabled ?? current.locationEnabled,
      helpImprove: data.helpImprove ?? current.helpImprove,
    };
    await this.db.query(
      `INSERT INTO user_preferences (user_id, theme, email_notifications, marketing_emails, location_enabled, help_improve, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         theme               = EXCLUDED.theme,
         email_notifications = EXCLUDED.email_notifications,
         marketing_emails    = EXCLUDED.marketing_emails,
         location_enabled    = EXCLUDED.location_enabled,
         help_improve        = EXCLUDED.help_improve,
         updated_at          = NOW()`,
      [
        userId,
        merged.theme,
        merged.emailNotifications,
        merged.marketingEmails,
        merged.locationEnabled,
        merged.helpImprove,
      ] as unknown[],
    );
  }

  async deleteUser(userId: UserId): Promise<void> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      // Tables that reference users(id) WITHOUT ON DELETE CASCADE.
      // Must be removed first — otherwise the CASCADE from users → subscriptions/wallets
      // would fail because these also reference subscriptions/wallets without CASCADE.
      await client.query('DELETE FROM ledger_transactions WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM usage_events WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM monthly_overflow_charges WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM topup_purchases WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM app_maintenance_subscriptions WHERE user_id = $1', [userId]);
      // Clean up containers (no FK, but avoids orphaned rows)
      await client.query('DELETE FROM project_containers WHERE user_id = $1', [userId]);
      // Now safe: remaining 11 FKs all have ON DELETE CASCADE
      await client.query('DELETE FROM users WHERE id = $1', [userId]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
