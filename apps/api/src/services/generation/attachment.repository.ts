// Generation attachment repository — database access layer for
// generation_attachments (image attachments staged into a generation's
// container; see BACKEND.md entry 8 / UX-AUDIT P0-7).
// Mirrors the figma.repository conventions (raw pg Pool + row mappers).

import type { Pool } from 'pg';

export interface AttachmentRecord {
  id: string;
  userId: string;
  storageKey: string;
  contentType: string;
  bytes: number;
  projectId: string | null;
  generationId: string | null;
  createdAt: Date;
  attachedAt: Date | null;
}

function rowToAttachment(row: Record<string, unknown>): AttachmentRecord {
  return {
    id: row.id as string,
    userId: row.user_id as string,
    storageKey: row.storage_key as string,
    contentType: row.content_type as string,
    bytes: row.bytes as number,
    projectId: (row.project_id as string | null) ?? null,
    generationId: (row.generation_id as string | null) ?? null,
    createdAt: row.created_at as Date,
    attachedAt: (row.attached_at as Date | null) ?? null,
  };
}

export class AttachmentRepository {
  constructor(private readonly db: Pool) {}

  async create(data: {
    userId: string;
    storageKey: string;
    contentType: string;
    bytes: number;
  }): Promise<AttachmentRecord> {
    const result = await this.db.query<Record<string, unknown>>(
      `INSERT INTO generation_attachments (user_id, storage_key, content_type, bytes)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [data.userId, data.storageKey, data.contentType, data.bytes],
    );
    return rowToAttachment(result.rows[0]!);
  }

  /** Count of this user's not-yet-attached uploads — backs the per-user upload quota. */
  async countPendingForUser(userId: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM generation_attachments
       WHERE user_id = $1 AND generation_id IS NULL`,
      [userId],
    );
    return Number(result.rows[0]?.count ?? '0');
  }

  /**
   * Fetch the given ids, scoped to userId (a foreign id simply doesn't come
   * back — the caller compares length against the requested id list to
   * detect a foreign/unknown id).
   */
  async findByIdsForUser(ids: string[], userId: string): Promise<AttachmentRecord[]> {
    if (ids.length === 0) return [];
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM generation_attachments WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [userId, ids],
    );
    return result.rows.map(rowToAttachment);
  }

  /** Mark a batch of attachments as consumed by a generation (stops orphan GC). */
  async markAttached(ids: string[], projectId: string, generationId: string): Promise<void> {
    if (ids.length === 0) return;
    const params: unknown[] = [generationId, projectId, ids];
    await this.db.query(
      `UPDATE generation_attachments
       SET generation_id = $1, project_id = $2, attached_at = NOW()
       WHERE id = ANY($3::uuid[])`,
      params,
    );
  }

  /** Orphan uploads (never attached to a generation) older than the TTL. */
  async findExpiredOrphans(olderThanMs: number, limit = 200): Promise<AttachmentRecord[]> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM generation_attachments
       WHERE generation_id IS NULL AND created_at < NOW() - $1::interval
       ORDER BY created_at ASC
       LIMIT $2`,
      [`${olderThanMs} milliseconds`, limit],
    );
    return result.rows.map(rowToAttachment);
  }

  async deleteByIds(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db.query(`DELETE FROM generation_attachments WHERE id = ANY($1::uuid[])`, [ids]);
  }
}
