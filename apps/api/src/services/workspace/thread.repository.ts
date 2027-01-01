// Threads — a workspace's conversations. (T096, migration 0007.)
//
// The original design modelled one project as one chat thread. That is why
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

/** One message in a thread. Mirrors the `thread_messages` row. */
export interface ThreadMessageRow {
  id: string;
  thread_id: string;
  workspace_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  stream_events: unknown[];
  run_id: string | null;
  attachments: unknown[] | null;
  created_at: Date;
}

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

  // ── The agent session (T097) ──────────────────────────────────────────────
  //
  // THIS IS THE COST LEVER, and it is the reason `threads` carries these three
  // columns at all. A turn against a warm session already knows the workspace;
  // a cold one re-discovers it. Measured on the audit seam: a cold session ran
  // ~54% prompt-cache hit rate against ~89% warm, ~3.8x the uncached input
  // tokens, plus an @explore subagent re-reading the tree before it could do
  // anything. Multiply that by every turn of every chat thread.
  //
  // These mirror `ProjectsRepository`'s workspace-scoped versions exactly,
  // because the reuse decision (`sandbox/session-reuse.ts`) is the same
  // decision — what changed is WHOSE session it is. A workspace with three
  // threads holds three conversations, and pointing them all at one session id
  // would make every thread inherit the others' context: the second thread
  // would open already knowing about work the user did somewhere else, and the
  // context-headroom gate would see one session filling three times as fast.

  /**
   * Persist the session a turn ran in, so the NEXT turn of this thread can
   * continue it.
   *
   * Two stores, for the reason the workspace row has two: `agent_sessions` is the
   * PER-PLATFORM map, written per key so the two engines of a dual run cannot
   * clobber each other, and `agent_session_id` is the scalar every simple
   * reader uses. `opts.primary` defaults to true, so a single-engine thread —
   * which is every chat thread — writes both.
   */
  async setAgentSession(
    threadId: string,
    sessionId: string,
    platform?: string,
    opts?: { primary?: boolean },
  ): Promise<void> {
    if (platform) {
      if (opts?.primary !== false) {
        await this.db.query(
          `UPDATE threads
              SET agent_session_id = $2,
                  agent_sessions = COALESCE(agent_sessions, '{}'::jsonb)
                                   || jsonb_build_object($3::text, $2::text)
            WHERE id = $1`,
          [threadId, sessionId, platform],
        );
        return;
      }
      await this.db.query(
        `UPDATE threads
            SET agent_sessions = COALESCE(agent_sessions, '{}'::jsonb)
                                 || jsonb_build_object($3::text, $2::text)
          WHERE id = $1`,
        [threadId, sessionId, platform],
      );
      return;
    }
    await this.db.query(`UPDATE threads SET agent_session_id = $2 WHERE id = $1`, [
      threadId,
      sessionId,
    ]);
  }

  /**
   * The session id belonging to ONE platform of this thread.
   *
   * Falls back to the scalar pointer when the map has no entry, which is what a
   * thread written before it had a platform-keyed session looks like.
   */
  async getAgentSessionFor(threadId: string, platform: string): Promise<string | null> {
    const { rows } = await this.db.query<{
      agent_session_id: string | null;
      agent_sessions: Record<string, string> | null;
    }>(`SELECT agent_session_id, agent_sessions FROM threads WHERE id = $1`, [threadId]);
    const row = rows[0];
    if (!row) return null;
    return (row.agent_sessions ?? {})[platform] ?? row.agent_session_id;
  }

  /**
   * Record how full the session now is, so the next turn can decide whether
   * continuing it beats starting cold.
   *
   * Best-effort by contract: a failure here costs the NEXT turn its warm start
   * and nothing else, which is strictly better than failing a turn that has
   * already done its work.
   */
  async setAgentSessionMeta(
    threadId: string,
    platform: string,
    meta: { contextTokens: number; containerId?: string | undefined },
  ): Promise<void> {
    const value: Record<string, unknown> = {
      contextTokens: meta.contextTokens,
      updatedAt: new Date().toISOString(),
    };
    if (meta.containerId) value['containerId'] = meta.containerId;
    await this.db.query(
      `UPDATE threads
          SET agent_session_meta = COALESCE(agent_session_meta, '{}'::jsonb)
                                   || jsonb_build_object($2::text, $3::jsonb)
        WHERE id = $1`,
      [threadId, platform, JSON.stringify(value)],
    );
  }

  /**
   * Session metadata for ONE platform. Null when nothing was ever recorded —
   * which `decideRefineSessionReuse` reads as "we cannot prove there is room",
   * i.e. start cold. Unknown occupancy is deliberately not treated as empty:
   * resuming on a guess risks landing in a mid-turn compaction, which is worse
   * than the cold session it was trying to avoid.
   */
  async getAgentSessionMeta(
    threadId: string,
    platform: string,
  ): Promise<{ contextTokens?: number; containerId?: string; updatedAt?: string } | null> {
    const { rows } = await this.db.query<{ agent_session_meta: Record<string, unknown> | null }>(
      `SELECT agent_session_meta FROM threads WHERE id = $1`,
      [threadId],
    );
    const map = rows[0]?.agent_session_meta;
    if (!map || typeof map !== 'object') return null;
    const entry = map[platform];
    if (!entry || typeof entry !== 'object') return null;
    return entry as { contextTokens?: number; containerId?: string; updatedAt?: string };
  }

  // ── Messages (T097) ───────────────────────────────────────────────────────

  /**
   * Write one message to a NAMED thread.
   *
   * `ProjectsRepository.insertMessage` is the workspace-scoped sibling and it
   * resolves the thread itself, through `DEFAULT_THREAD_CTE` — always the
   * OLDEST thread of the workspace. That is right for its callers, which are
   * the generation and refine routes and predate threads being plural; it is
   * wrong here, where the caller has a thread id and means it.
   *
   * IT OPENS THE RUN IT NAMES, for the same reason the sibling does:
   * `thread_messages.run_id` has a foreign key and the write order is backwards
   * from what that implies — the user's message is written at the START of a
   * turn, and the assistant's at the end, after the run row is already closed.
   * `ON CONFLICT (id) DO NOTHING` is what lets the second write leave the
   * finished row alone. Referential integrity is checked after the whole
   * statement, so the child sees the parent the same statement inserted.
   *
   * `intent` is carried onto the run it opens so a row created this way is
   * indistinguishable from one `RunsRepository.start` made — a run whose intent
   * is `{}` cannot tell a chat turn from a build, and the arms differ.
   */
  async insertMessage(args: {
    threadId: string;
    workspaceId: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    streamEvents?: unknown[];
    runId?: string | null;
    attachments?: unknown[] | null;
    intent?: Record<string, unknown>;
  }): Promise<ThreadMessageRow> {
    const { rows } = await this.db.query<ThreadMessageRow>(
      `WITH ensured_run AS (
           INSERT INTO runs (id, thread_id, workspace_id, status, intent)
           SELECT $5::uuid, $1::uuid, $2::uuid, 'queued', $7::jsonb
            WHERE $5::uuid IS NOT NULL
           ON CONFLICT (id) DO NOTHING
       ),
       touched AS (
           UPDATE threads SET last_message_at = NOW() WHERE id = $1
       )
       INSERT INTO thread_messages
         (thread_id, workspace_id, role, content, stream_events, run_id, attachments)
       VALUES ($1, $2, $3, $4, $6::jsonb, $5, $8::jsonb)
       RETURNING *`,
      [
        args.threadId,
        args.workspaceId,
        args.role,
        args.content,
        args.runId ?? null,
        JSON.stringify(args.streamEvents ?? []),
        JSON.stringify(args.intent ?? {}),
        args.attachments ? JSON.stringify(args.attachments) : null,
      ],
    );
    const row = rows[0];
    if (!row) throw new Error('ThreadsRepository.insertMessage: INSERT returned no row');
    return row;
  }

  /** A thread's messages, oldest first — the order a conversation is read in. */
  async listMessages(threadId: string, limit = 200): Promise<ThreadMessageRow[]> {
    const { rows } = await this.db.query<ThreadMessageRow>(
      `SELECT * FROM thread_messages
        WHERE thread_id = $1
        ORDER BY created_at ASC
        LIMIT $2`,
      [threadId, limit],
    );
    return rows;
  }

  /**
   * A thread's NEWEST messages, returned oldest first.
   *
   * Not `listMessages` with a smaller limit: that one orders ascending and
   * limits, so on a long thread it answers with the OLDEST rows — right for a
   * panel that pages forward, and exactly wrong for the cold-start recap
   * (`run/thread-turn.ts`), which would brief the agent on how the conversation
   * began and omit everything the user said last.
   */
  async listRecentMessages(threadId: string, limit: number): Promise<ThreadMessageRow[]> {
    const { rows } = await this.db.query<ThreadMessageRow>(
      `SELECT * FROM thread_messages
        WHERE thread_id = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [threadId, limit],
    );
    return rows.reverse();
  }
}
