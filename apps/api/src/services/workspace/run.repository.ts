// Runs — one row per unit of work a thread asks for. (T096, migration 0007.)
//
// A run is what `projects.status` / `projects.termination_reason` used to
// approximate. Those columns describe the LAST thing that ran in a workspace,
// denormalised onto the workspace row because there was never more than one; the
// moment a second thread exists they have no defined value, because two
// concurrent turns race for one column and the loser's terminal state silently
// overwrites the winner's. `runs` is that state given a row of its own.
//
// THE WORKSPACE COLUMNS ARE STILL WRITTEN, as a cache, by
// `ProjectsRepository.updateOnTermination`. 0007 copies rather than moves them —
// a compatibility view can rename a column but not relocate one — and 0008 drops
// them once every reader is on this table. Until then `runs` is the source of
// truth and the workspace row is a derived copy, not the other way round.

import type { Pool, PoolClient } from 'pg';

/** Anything that can run a query — a Pool, or a client inside a transaction. */
type Executor = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * A run's lifecycle, which is deliberately NOT the workspace vocabulary.
 *
 * `generating` / `ready` / `ready_with_warnings` are workspace words: they
 * describe a workspace's readiness to be OPENED. A run is queued, running, or
 * over — and "over" has four different endings that a workspace's two-value
 * ready/failed split cannot express. `runs_status_check` rejects a workspace
 * word outright, so a writer that forgets to translate fails loudly here rather
 * than storing 'ready' in a status column that means something else.
 */
export type RunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'succeeded_with_warnings'
  | 'failed'
  | 'cancelled';

/** The eight reasons a run can end. Identical to the workspace vocabulary. */
export type RunTerminationReason =
  | 'completed'
  | 'completed_no_preview'
  | 'aborted_by_user'
  | 'client_disconnect'
  | 'failed_engine'
  | 'failed_pipeline'
  | 'timed_out'
  | 'workspace_not_bootable_generation_failed'
  /**
   * An ask reached a person and ran out its fuse unanswered (T098, migration
   * 0008). Distinct from `timed_out` because it is not a defect: the tab was
   * closed, the user walked away. Written only by the thread-turn path, which
   * is why `workspaces_termination_reason_check` is not widened for it —
   * `updateOnTermination` cannot produce it.
   */
  | 'unanswered_permission';

export interface RunRow {
  id: string;
  thread_id: string;
  workspace_id: string;
  status: RunStatus;
  termination_reason: RunTerminationReason | null;
  intent: Record<string, unknown>;
  /** numeric(14,6) — pg returns it as a decimal STRING, not a number. */
  cost_usd: string;
  credits_charged: number;
  tokens: Record<string, unknown>;
  started_at: Date;
  finished_at: Date | null;
  error: Record<string, unknown> | null;
  summary: Record<string, unknown> | null;
}

/**
 * Translate a workspace's terminal state into a run's.
 *
 * THE TERMINATION REASON WINS over the status, and that ordering is the whole
 * reason this is a function rather than a lookup table. `cancelEnginePipeline`
 * writes `{ status: 'ready', termination_reason: 'aborted_by_user' }` — a user
 * cancel is not a failure, so the workspace goes back to `ready` — and mapping
 * that on status alone would record the run as `succeeded`. A run the user
 * stopped did not succeed.
 *
 * The five call sites that write a terminal workspace state are the five that
 * need this; there is no second copy of the mapping anywhere.
 */
export function runStatusFor(
  workspaceStatus: 'generating' | 'ready' | 'ready_with_warnings' | 'failed',
  terminationReason: string | null,
): RunStatus {
  if (terminationReason === 'aborted_by_user' || terminationReason === 'client_disconnect') {
    return 'cancelled';
  }
  switch (workspaceStatus) {
    case 'generating':
      return 'running';
    case 'ready':
      return 'succeeded';
    case 'ready_with_warnings':
      return 'succeeded_with_warnings';
    case 'failed':
      return 'failed';
  }
}

export class RunsRepository {
  constructor(private readonly db: Pool) {}

  /**
   * Open a run. `id` is supplied by the caller rather than generated here
   * because the pipeline mints its generation id long before it has a database
   * row to put it in, and 0007's backfill reuses those ids verbatim so that
   * every telemetry row already keyed by one keeps pointing at the right run.
   */
  async start(args: {
    id?: string;
    threadId: string;
    workspaceId: string;
    intent?: Record<string, unknown>;
    /**
     * `queued` when the row is opened by a route that returns before the work
     * starts.
     *
     * `POST /threads/:id/turns` answers `202 {runId}` and drives the turn
     * behind it, so between those two instants the run exists and is not
     * running — and a caller polling `GET /runs/:id` in that window has to be
     * told the truth rather than a `running` that is a few hundred milliseconds
     * early. It also gives the janitor's `findInflight` something honest to
     * reconcile when a worker dies between the accept and the first frame:
     * `queued` for ten minutes is a run nobody ever started.
     *
     * Defaults to `running`, so every pre-existing caller is unchanged.
     */
    status?: Extract<RunStatus, 'queued' | 'running'>;
  }): Promise<RunRow> {
    const { rows } = await this.db.query<RunRow>(
      `INSERT INTO runs (id, thread_id, workspace_id, status, intent)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $5, $4::jsonb)
       RETURNING *`,
      [
        args.id ?? null,
        args.threadId,
        args.workspaceId,
        JSON.stringify(args.intent ?? {}),
        args.status ?? 'running',
      ],
    );
    const row = rows[0];
    if (!row) throw new Error('RunsRepository.start: INSERT ... RETURNING returned no row');
    return row;
  }

  /**
   * Move a queued run to `running`, and re-stamp `started_at`.
   *
   * The clock is reset because `started_at` is what every duration in the
   * product is measured from, and a run that sat in a queue for a minute did
   * not spend that minute working. Guarded on `queued` so this can never
   * reopen a run that has already finished — a cancel racing the driver's own
   * start is the ordinary case, not a hypothetical, and the cancel must win.
   *
   * Returns whether it moved. False means somebody else already decided this
   * run's fate, and the caller should stop.
   */
  async markRunning(runId: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE runs SET status = 'running', started_at = NOW()
        WHERE id = $1 AND status = 'queued'`,
      [runId],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Close a run, recording what it cost.
   *
   * `finished_at` is set from the status rather than passed in, because
   * `runs_terminal_has_finished_at` is an EQUALITY — a terminal row without a
   * finish time and a running row with one are both rejected — and deriving it
   * here is the only way a caller cannot get the pair wrong.
   */
  async finish(args: {
    runId: string;
    status: RunStatus;
    terminationReason?: RunTerminationReason | null;
    costUsd?: number | string;
    creditsCharged?: number;
    tokens?: Record<string, unknown>;
    error?: Record<string, unknown> | null;
    summary?: Record<string, unknown> | null;
  }): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE runs
          SET status = $2,
              termination_reason = $3,
              cost_usd = COALESCE($4::numeric, cost_usd),
              credits_charged = COALESCE($5::integer, credits_charged),
              tokens = COALESCE($6::jsonb, tokens),
              error = COALESCE($7::jsonb, error),
              summary = COALESCE($8::jsonb, summary),
              finished_at = CASE WHEN $2 IN ('queued','running') THEN NULL ELSE NOW() END
        WHERE id = $1`,
      [
        args.runId,
        args.status,
        args.terminationReason ?? null,
        args.costUsd ?? null,
        args.creditsCharged ?? null,
        args.tokens ? JSON.stringify(args.tokens) : null,
        args.error ? JSON.stringify(args.error) : null,
        args.summary ? JSON.stringify(args.summary) : null,
      ] as unknown[],
    );
    return (rowCount ?? 0) > 0;
  }

  async findById(runId: string): Promise<RunRow | null> {
    const { rows } = await this.db.query<RunRow>(`SELECT * FROM runs WHERE id = $1`, [runId]);
    return rows[0] ?? null;
  }

  /** A workspace's runs, newest first. Spans every thread in it. */
  async listForWorkspace(workspaceId: string, limit = 50): Promise<RunRow[]> {
    const { rows } = await this.db.query<RunRow>(
      `SELECT * FROM runs WHERE workspace_id = $1 ORDER BY started_at DESC LIMIT $2`,
      [workspaceId, limit],
    );
    return rows;
  }

  /**
   * A thread's newest run, or null.
   *
   * The question `GET /threads/:id` has to answer for a client that has just
   * loaded: is there a turn in flight here, and if so which stream do I open?
   * Without it only the tab that STARTED a turn holds the run id, so a second
   * tab — or the same tab after a reload — sees a conversation with no way to
   * discover that it is still being written to.
   *
   * NEWEST, not "running": a client needs the finished run too, because that is
   * what tells it the last turn is over rather than that it missed the start of
   * one. `status` is what it switches on.
   */
  async latestForThread(threadId: string): Promise<RunRow | null> {
    const { rows } = await this.db.query<RunRow>(
      `SELECT * FROM runs WHERE thread_id = $1 ORDER BY started_at DESC LIMIT 1`,
      [threadId],
    );
    return rows[0] ?? null;
  }

  /** The run whose state `workspaces.status` is currently a cache of. */
  async latestForWorkspace(workspaceId: string): Promise<RunRow | null> {
    const { rows } = await this.db.query<RunRow>(
      `SELECT * FROM runs WHERE workspace_id = $1 ORDER BY started_at DESC LIMIT 1`,
      [workspaceId],
    );
    return rows[0] ?? null;
  }

  /**
   * Runs that never reached a terminal state. The janitor's question, and the
   * reason `runs_inflight_idx` is partial: this is a small set read often and
   * the index only has to hold the rows that are still open.
   */
  async findInflight(olderThanMs: number, executor?: Executor): Promise<RunRow[]> {
    const exec = executor ?? this.db;
    const { rows } = await exec.query<RunRow>(
      `SELECT * FROM runs
        WHERE status IN ('queued','running')
          AND started_at < NOW() - ($1::text || ' milliseconds')::interval
        ORDER BY started_at ASC`,
      [String(olderThanMs)],
    );
    return rows;
  }
}
