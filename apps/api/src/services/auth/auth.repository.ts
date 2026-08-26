// Auth repository — database access layer
// Prepared statements for hot queries (practice #60)

import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { createUserId, createSessionId, type UserId, type SessionId } from '@vessel/shared';
import type { UserRecord, SessionRecord } from './types/auth.types.js';
import { createHash } from 'node:crypto';

export class AuthRepository {
  constructor(private readonly db: Pool) {}

  // --- User Operations ---

  /**
   * Find user by email (case-insensitive).
   */
  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const result = await this.db.query<{
      id: string;
      email: string;
      password_hash: string | null;
      name: string;
      handle: string;
      bio: string | null;
      email_verified: boolean;
      email_verified_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, email, password_hash, name, handle, bio, email_verified, email_verified_at, created_at, updated_at
       FROM users
       WHERE LOWER(email) = LOWER($1)`,
      [email],
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0]!;
    return {
      id: createUserId(row.id),
      email: row.email,
      passwordHash: row.password_hash,
      name: row.name,
      handle: row.handle,
      bio: row.bio,
      emailVerified: row.email_verified,
      emailVerifiedAt: row.email_verified_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Find user by ID.
   */
  async findUserById(userId: UserId): Promise<UserRecord | null> {
    const result = await this.db.query<{
      id: string;
      email: string;
      password_hash: string | null;
      name: string;
      handle: string;
      bio: string | null;
      email_verified: boolean;
      email_verified_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, email, password_hash, name, handle, bio, email_verified, email_verified_at, created_at, updated_at
       FROM users
       WHERE id = $1`,
      [userId],
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0]!;
    return {
      id: createUserId(row.id),
      email: row.email,
      passwordHash: row.password_hash,
      name: row.name,
      handle: row.handle,
      bio: row.bio,
      emailVerified: row.email_verified,
      emailVerifiedAt: row.email_verified_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Create a new user.
   * Handle is derived from email prefix + UUID suffix to guarantee uniqueness.
   */
  async createUser(
    email: string,
    passwordHash: string,
    name: string,
  ): Promise<UserRecord> {
    const id = randomUUID();
    const handle = this.deriveHandle(email, id);

    const result = await this.db.query<{
      id: string;
      email: string;
      password_hash: string | null;
      name: string;
      handle: string;
      bio: string | null;
      email_verified: boolean;
      email_verified_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `INSERT INTO users (id, email, password_hash, name, handle, provider, email_verified, created_at, updated_at)
       VALUES ($1, LOWER($2), $3, $4, $5, 'email', FALSE, NOW(), NOW())
       RETURNING id, email, password_hash, name, handle, bio, email_verified, email_verified_at, created_at, updated_at`,
      [id, email, passwordHash, name, handle],
    );

    const row = result.rows[0]!;
    return {
      id: createUserId(row.id),
      email: row.email,
      passwordHash: row.password_hash,
      name: row.name,
      handle: row.handle,
      bio: row.bio,
      emailVerified: row.email_verified,
      emailVerifiedAt: row.email_verified_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Find user by OAuth provider and provider-specific ID.
   */
  async findUserByProviderId(provider: string, providerId: string): Promise<UserRecord | null> {
    const result = await this.db.query<{
      id: string;
      email: string;
      password_hash: string | null;
      name: string;
      handle: string;
      bio: string | null;
      email_verified: boolean;
      email_verified_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, email, password_hash, name, handle, bio, email_verified, email_verified_at, created_at, updated_at
       FROM users
       WHERE provider = $1 AND provider_id = $2`,
      [provider, providerId],
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0]!;
    return {
      id: createUserId(row.id),
      email: row.email,
      passwordHash: row.password_hash,
      name: row.name,
      handle: row.handle,
      bio: row.bio,
      emailVerified: row.email_verified,
      emailVerifiedAt: row.email_verified_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Create a new OAuth user (no password hash).
   * Handle is derived from email prefix + UUID suffix to guarantee uniqueness.
   */
  async createOAuthUser(
    email: string,
    name: string,
    provider: string,
    providerId: string,
  ): Promise<UserRecord> {
    const id = randomUUID();
    const handle = this.deriveHandle(email, id);

    const result = await this.db.query<{
      id: string;
      email: string;
      password_hash: string | null;
      name: string;
      handle: string;
      bio: string | null;
      email_verified: boolean;
      email_verified_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      // OAuth emails are verified by the identity provider — mark them as such immediately.
      `INSERT INTO users (id, email, password_hash, name, handle, provider, provider_id, email_verified, email_verified_at, created_at, updated_at)
       VALUES ($1, LOWER($2), NULL, $3, $4, $5, $6, TRUE, NOW(), NOW(), NOW())
       RETURNING id, email, password_hash, name, handle, bio, email_verified, email_verified_at, created_at, updated_at`,
      [id, email, name, handle, provider, providerId],
    );

    const row = result.rows[0]!;
    return {
      id: createUserId(row.id),
      email: row.email,
      passwordHash: row.password_hash,
      name: row.name,
      handle: row.handle,
      bio: row.bio,
      emailVerified: row.email_verified,
      emailVerifiedAt: row.email_verified_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Mark a user's email address as verified (BE-3).
   */
  async markEmailVerified(userId: UserId): Promise<void> {
    await this.db.query(
      `UPDATE users SET email_verified = TRUE, email_verified_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [userId],
    );
  }

  /**
   * Set a user's password hash (used by the password-reset flow, BE-2).
   */
  async updatePasswordHash(userId: UserId, passwordHash: string): Promise<void> {
    await this.db.query(
      `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
      [passwordHash, userId],
    );
  }

  // --- Session Operations ---

  /**
   * Create a new session/refresh token.
   */
  async createSession(
    userId: UserId,
    sessionId: SessionId,
    refreshToken: string,
    expiresAt: Date,
    userAgent: string | null,
    ipAddress: string | null,
  ): Promise<SessionRecord> {
    const id = sessionId;
    const refreshTokenHash = this.hashToken(refreshToken);

    const result = await this.db.query<{
      id: string;
      user_id: string;
      refresh_token_hash: string;
      user_agent: string | null;
      ip_address: string | null;
      expires_at: Date;
      created_at: Date;
      last_used_at: Date;
    }>(
      `INSERT INTO sessions (id, user_id, refresh_token_hash, user_agent, ip_address, expires_at, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
       RETURNING id, user_id, refresh_token_hash, user_agent, ip_address, expires_at, created_at, last_used_at`,
      [id, userId, refreshTokenHash, userAgent, ipAddress, expiresAt],
    );

    const row = result.rows[0]!;
    return {
      id: createSessionId(row.id),
      userId: createUserId(row.user_id),
      refreshTokenHash: row.refresh_token_hash,
      userAgent: row.user_agent,
      ipAddress: row.ip_address,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    };
  }

  /**
   * Find session by ID.
   */
  async findSessionById(sessionId: SessionId): Promise<SessionRecord | null> {
    const result = await this.db.query<{
      id: string;
      user_id: string;
      refresh_token_hash: string;
      user_agent: string | null;
      ip_address: string | null;
      expires_at: Date;
      created_at: Date;
      last_used_at: Date;
    }>(
      `SELECT id, user_id, refresh_token_hash, user_agent, ip_address, expires_at, created_at, last_used_at
       FROM sessions
       WHERE id = $1`,
       [sessionId],
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0]!;
    return {
      id: createSessionId(row.id),
      userId: createUserId(row.user_id),
      refreshTokenHash: row.refresh_token_hash,
      userAgent: row.user_agent,
      ipAddress: row.ip_address,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    };
  }

  /**
   * Rotate the session's refresh token — atomic compare-and-swap.
   *
   * The UPDATE only matches when the row STILL holds `oldTokenHash`, so when
   * several refreshes that share one refresh cookie arrive at once (two browser
   * tabs, or a reload that bootstraps + lazy-loads simultaneously) exactly ONE
   * wins the rotation. Returns true if THIS call performed the rotation, false
   * if a sibling already rotated the token first — the caller then serves the
   * sibling's freshly-issued pair from the grace cache instead of treating the
   * loser as token reuse and revoking the whole session (a spurious logout).
   */
  async rotateSession(
    sessionId: SessionId,
    oldTokenHash: string,
    newRefreshToken: string,
    newExpiresAt: Date,
  ): Promise<boolean> {
    const newTokenHash = this.hashToken(newRefreshToken);

    const result = await this.db.query(
      `UPDATE sessions
       SET refresh_token_hash = $1, expires_at = $2, last_used_at = NOW()
       WHERE id = $3 AND refresh_token_hash = $4`,
      // @types/pg overload resolution incorrectly matches (string|Date)[] against the callback
      // overload when Date is present. unknown[] is the standard workaround.
      [newTokenHash, newExpiresAt, String(sessionId), oldTokenHash] as unknown[],
    );

    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Delete a session (logout).
   */
  async deleteSession(sessionId: SessionId): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE id = $1', [sessionId]);
  }

  /**
   * Delete all sessions for a user (force logout all devices).
   */
  async deleteAllUserSessions(userId: UserId): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  }

  /**
   * Clean up expired sessions (run periodically).
   */
  async cleanExpiredSessions(): Promise<number> {
    const result = await this.db.query(
      'DELETE FROM sessions WHERE expires_at < NOW()',
    );
    return result.rowCount ?? 0;
  }

  /**
   * Hash refresh token for storage (SHA-256).
   * We don't store raw tokens - only hashes.
   */
  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * Verify a refresh token against stored hash.
   */
  verifyTokenHash(token: string, storedHash: string): boolean {
    const inputHash = this.hashToken(token);
    return inputHash === storedHash;
  }

  /**
   * Derive a unique handle from email prefix + first 6 hex chars of a UUID.
   * The UUID suffix makes it globally unique without a lookup.
   */
  private deriveHandle(email: string, id: string): string {
    const prefix = (email.split('@')[0] ?? 'user')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_');
    const suffix = id.replace(/-/g, '').slice(0, 6);
    return `${prefix.slice(0, 43)}_${suffix}`;
  }
}
