// Threads — a workspace's conversations. (T096, migration 0007.)
//
// The source models one project as one chat thread. That is why
// `projects.astra_session_id` exists on the workspace row at all: with exactly
// one conversation per workspace there was nowhere else to put it. An IDE
// workspace has many, so the agent session pointer moves here — all three
// columns of it, because `astra_sessions` is a PER-PLATFORM map written
// concurrently by the two engines of a dual run and moving only the scalar would
// drop the mobile half of every dual workspace.
//
// 0007 COPIES those columns rather than moving them; the workspace still carries
// its own set until 0008 drops them. Reads here are therefore authoritative for
// a thread, and the workspace's copy is the pre-M5 cache.

import type { Pool, PoolClient } from 'pg';

type Executor = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export interface ThreadRow {
  id: string;
  workspace_id: string;
  title: string;
  created_by: string | null;
  agent_session_id: string | null;
  /** `{ web: '<sid>', mobile: '<sid>' }` — one key per engine of a dual run. */
  agent_sessions: Record<string, string>;
  agent_session_meta: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
  /**
   * Deliberately separate from `updated_at`, which the table's trigger moves on
   * any write. Sorting a sidebar by `updated_at` floats a thread that was merely
   * renamed or archived to the top; this column answers the question the sidebar
   * is actually asking.
   */
  last_message_at: Date | null;
  archived: boolean;
}

/**
 * The SQL that resolves "which thread does this workspace's work belong to",
 * creating the thread if the workspace somehow has none.
 *
 * Shared as a string rather than duplicated because
 * `ProjectsRepository.updateOnTermination` and `insertMessage` both have to
 * splice it into the SAME statement as their own write — a run's terminal state
 * and the workspace's cache of it must land together or not at all, and a
 * message must not be able to exist without the thread it names. A Pool-level
 * transaction is not available to a repository whose tests hand it a `{ query }`
 * stub; a single statement is atomic anyway.
 *
 * `$1` is the workspace id. The data-modifying CTE and the plain read of
 * `threads` below it run on the same snapshot, so the UNION is not belt and
 * braces: the insert's row is invisible to the read, and the read's rows are
 * invisible to the insert's NOT EXISTS. Exactly one branch ever yields.
 */
export const DEFAULT_THREAD_CTE = `ensured_thread AS (
        INSERT INTO threads (workspace_id, title, created_by)
        SELECT w.id, w.title, w.user_id
          FROM workspaces w
         WHERE w.id = $1
           AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.workspace_id = w.id)
        RETURNING id, created_at
    ),
    target_thread AS (
        SELECT id FROM (
            SELECT id, created_at FROM ensured_thread
            UNION ALL
            SELECT id, created_at FROM threads WHERE workspace_id = $1
        ) s ORDER BY created_at ASC LIMIT 1
    )`;

export class ThreadsRepository {
  constructor(private readonly db: Pool) {}

  async create(args: {
    workspaceId: string;
    title: string;
    createdBy?: string | null;
  }): Promise<ThreadRow> {
    const { rows } = await this.db.query<ThreadRow>(
      `INSERT INTO threads (workspace_id, title, created_by)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [args.workspaceId, args.title, args.createdBy ?? null],
    );
    const row = rows[0];
    if (!row) throw new Error('ThreadsRepository.create: INSERT ... RETURNING returned no row');
    return row;
  }

  /**
   * The thread a workspace's work belongs to when nobody named one — the oldest
   * one, created if the workspace has none.
   *
   * Self-healing rather than assuming, because a workspace can reach this
   * without ever having gone through `createProject`: `POST /dev/workspaces`
   * inserts one directly, and 0007's backfill only covers the rows that existed
   * when it ran. The alternative is `thread_messages.thread_id` (NOT NULL) being
   * the thing that discovers the gap, at the moment a user sends a message.
   *
   * Returns null only when the workspace itself does not exist.
   */
  async ensureDefault(workspaceId: string, executor?: Executor): Promise<string | null> {
    const exec = executor ?? this.db;
    const { rows } = await exec.query<{ id: string }>(
      `WITH ensured AS (
           INSERT INTO threads (workspace_id, title, created_by)
           SELECT w.id, w.title, w.user_id
             FROM workspaces w
            WHERE w.id = $1
              AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.workspace_id = w.id)
           RETURNING id, created_at
       )
       SELECT id FROM (
           SELECT id, created_at FROM ensured
           UNION ALL
           SELECT id, created_at FROM threads WHERE workspace_id = $1
       ) s ORDER BY created_at ASC LIMIT 1`,
      [workspaceId],
    );
    return rows[0]?.id ?? null;
  }

  /**
   * A workspace's threads, most recently spoken in first. Archived threads are
   * excluded by default and sort last when asked for, which is the order
   * `threads_workspace_active_idx` is built for.
   */
  async listForWorkspace(
    workspaceId: string,
    opts?: { includeArchived?: boolean },
  ): Promise<ThreadRow[]> {
    const where = opts?.includeArchived ? '' : ' AND NOT archived';
    const { rows } = await this.db.query<ThreadRow>(
      `SELECT * FROM threads
        WHERE workspace_id = $1${where}
        ORDER BY archived ASC, last_message_at DESC NULLS LAST, created_at ASC`,
      [workspaceId],
    );
    return rows;
  }

  async findById(threadId: string): Promise<ThreadRow | null> {
    const { rows } = await this.db.query<ThreadRow>(`SELECT * FROM threads WHERE id = $1`, [
      threadId,
    ]);
    return rows[0] ?? null;
  }

  /**
   * Move `last_message_at` forward. Never backward: a late-arriving write for an
   * older message must not make a thread look staler than it is, which a bare
   * assignment would do and which the sidebar would render as a thread jumping
   * down the list on its own.
   */
  async touchLastMessageAt(threadId: string, at?: Date): Promise<void> {
    await this.db.query(
      `UPDATE threads
          SET last_message_at = GREATEST(COALESCE(last_message_at, 'epoch'::timestamptz), $2)
        WHERE id = $1`,
      [threadId, at ?? new Date()] as unknown[],
    );
  }

  async setArchived(threadId: string, archived: boolean): Promise<boolean> {
    const { rowCount } = await this.db.query(`UPDATE threads SET archived = $2 WHERE id = $1`, [
      threadId,
      archived,
    ] as unknown[]);
    return (rowCount ?? 0) > 0;
  }
}
