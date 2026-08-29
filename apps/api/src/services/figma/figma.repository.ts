// Figma repository — database access layer for figma_connections.
// Mirrors the github.repository conventions (raw pg Pool + row mappers).

import type { Pool } from 'pg';
import { rowToFigmaConnection, type UpsertFigmaConnection } from './models/figma-token.model.js';
import type { FigmaConnectionRecord } from './types/figma.types.js';

export class FigmaRepository {
  constructor(private readonly db: Pool) {}

  /** Upsert the user's single Figma connection (UNIQUE(user_id)). */
  async saveConnection(data: UpsertFigmaConnection): Promise<FigmaConnectionRecord> {
    const params: unknown[] = [
      data.userId,
      data.figmaUserId,
      data.figmaHandle,
      data.accessTokenEncrypted,
      data.refreshTokenEncrypted,
      data.expiresAt,
      data.scopes ?? 'file_content:read',
      data.status ?? 'active',
    ];
    const result = await this.db.query(
      `INSERT INTO figma_connections (
        user_id, figma_user_id, figma_handle,
        access_token_encrypted, refresh_token_encrypted,
        expires_at, scopes, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (user_id) DO UPDATE SET
        figma_user_id = COALESCE(EXCLUDED.figma_user_id, figma_connections.figma_user_id),
        figma_handle = COALESCE(EXCLUDED.figma_handle, figma_connections.figma_handle),
        access_token_encrypted = EXCLUDED.access_token_encrypted,
        refresh_token_encrypted = EXCLUDED.refresh_token_encrypted,
        expires_at = EXCLUDED.expires_at,
        scopes = EXCLUDED.scopes,
        status = EXCLUDED.status,
        updated_at = NOW()
      RETURNING *`,
      params,
    );
    return rowToFigmaConnection(result.rows[0] as Record<string, unknown>);
  }

  async getConnectionByUserId(userId: string): Promise<FigmaConnectionRecord | null> {
    const result = await this.db.query<Record<string, unknown>>(
      'SELECT * FROM figma_connections WHERE user_id = $1 LIMIT 1',
      [userId],
    );
    const row = result.rows[0];
    return row ? rowToFigmaConnection(row) : null;
  }

  /** Rotate tokens after a refresh — never logs, never stores plaintext. */
  async updateTokens(
    userId: string,
    accessTokenEncrypted: string,
    refreshTokenEncrypted: string,
    expiresAt: Date,
  ): Promise<void> {
    const params: unknown[] = [accessTokenEncrypted, refreshTokenEncrypted, expiresAt, userId];
    await this.db.query(
      `UPDATE figma_connections
       SET access_token_encrypted = $1,
           refresh_token_encrypted = $2,
           expires_at = $3,
           updated_at = NOW()
       WHERE user_id = $4`,
      params,
    );
  }

  async deleteConnection(userId: string): Promise<boolean> {
    const result = await this.db.query(
      'DELETE FROM figma_connections WHERE user_id = $1',
      [userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Resolve a project's owner. The /internal/figma/* endpoints derive userId
   * from the PROJECT row — a container-supplied userId is never trusted.
   */
  async getProjectOwnerUserId(projectId: string): Promise<string | null> {
    const result = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM workspaces WHERE id = $1',
      [projectId],
    );
    return result.rows[0]?.user_id ?? null;
  }
}
