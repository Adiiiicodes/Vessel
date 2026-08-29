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
  /**
   * The CONVERSATION this image was attached to, or null for the generation
   * composer's uploads (T107, migration 0010).
   *
   * It is a second scope beside `userId`, not a replacement for it. Ownership
   * says who uploaded the bytes; the thread says which message they belong to
   * and — through the thread's workspace — which team may see them. A shared
   * workspace needs the second: a teammate reading the thread has to be able to
   * render the screenshot the turn was given, and `user_id` cannot express
   * that.
   */
  threadId: string | null;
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
    projectId: (row.workspace_id as string | null) ?? null,
    generationId: (row.run_id as string | null) ?? null,
    threadId: (row.thread_id as string | null) ?? null,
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
    /** T107 — set by `POST /threads/:id/attachments`, null on the generation path. */
    threadId?: string | null;
    /**
     * The thread's workspace, written AT UPLOAD rather than only when a run
     * consumes the row. It is what `GET /attachments/:id` runs
     * `hasWorkspaceAccess` against, and an image that is only serveable once a
     * turn has consumed it is an image the composer cannot show back.
     */
    workspaceId?: string | null;
  }): Promise<AttachmentRecord> {
    const result = await this.db.query<Record<string, unknown>>(
      `INSERT INTO generation_attachments
         (user_id, storage_key, content_type, bytes, thread_id, workspace_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        data.userId,
        data.storageKey,
        data.contentType,
        data.bytes,
        data.threadId ?? null,
        data.workspaceId ?? null,
      ],
    );
    return rowToAttachment(result.rows[0]!);
  }

  /**
   * One row by id, with NO scope applied.
   *
   * Deliberately unscoped, and deliberately the only method here that is: the
   * serving route's rule is "owner OR a member of the thread's workspace", and
   * membership is a join this repository has no business making. So it reads
   * the row and hands the caller `userId` + `workspaceId` to decide with. Every
   * caller must then answer 404 — never 403 — on a failed check, matching every
   * sibling route: whether an id exists is not something a stranger learns.
   */
  async findById(id: string): Promise<AttachmentRecord | null> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM generation_attachments WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowToAttachment(row) : null;
  }

  /**
   * Fetch the given ids, scoped to a THREAD — the turn route's resolver.
   *
   * Thread-scoped rather than user-scoped because a turn is taken in a shared
   * conversation: a teammate must be able to send an image somebody else on the
   * team uploaded to the same thread, and `findByIdsForUser` would 404 it. The
   * caller has already proved workspace membership before reaching this.
   */
  async findByIdsForThread(ids: string[], threadId: string): Promise<AttachmentRecord[]> {
    if (ids.length === 0) return [];
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM generation_attachments
        WHERE thread_id = $1 AND id = ANY($2::uuid[])`,
      [threadId, ids],
    );
    return result.rows.map(rowToAttachment);
  }

  /**
   * The thread's uploads that no turn has consumed yet — what the composer
   * shows as "attached to the message you are typing", and what a turn that
   * names no ids picks up.
   */
  async listPendingForThread(threadId: string, limit = 20): Promise<AttachmentRecord[]> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM generation_attachments
        WHERE thread_id = $1 AND run_id IS NULL
        ORDER BY created_at ASC
        LIMIT $2`,
      [threadId, limit],
    );
    return result.rows.map(rowToAttachment);
  }

  /**
   * Remove ONE not-yet-consumed upload the caller owns. Returns the row when it
   * went, null when there was nothing to remove.
   *
   * `run_id IS NULL` is the whole of the safety here: an attachment a turn has
   * already been given is part of that turn's record, and deleting it would
   * leave a run whose prompt names a file nothing can serve.
   */
  async deletePendingOwned(id: string, userId: string): Promise<AttachmentRecord | null> {
    const result = await this.db.query<Record<string, unknown>>(
      `DELETE FROM generation_attachments
        WHERE id = $1 AND user_id = $2 AND run_id IS NULL
        RETURNING *`,
      [id, userId],
    );
    const row = result.rows[0];
    return row ? rowToAttachment(row) : null;
  }

  /** Count of this user's not-yet-attached uploads — backs the per-user upload quota. */
  async countPendingForUser(userId: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM generation_attachments
       WHERE user_id = $1 AND run_id IS NULL`,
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
       SET run_id = $1, workspace_id = $2, attached_at = NOW()
       WHERE id = ANY($3::uuid[])`,
      params,
    );
  }

  /** Orphan uploads (never attached to a generation) older than the TTL. */
  async findExpiredOrphans(olderThanMs: number, limit = 200): Promise<AttachmentRecord[]> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM generation_attachments
       WHERE run_id IS NULL AND created_at < NOW() - $1::interval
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
