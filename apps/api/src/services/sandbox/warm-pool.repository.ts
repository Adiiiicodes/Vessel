// Phase B1 — Postgres-backed warm pool repository.
//
// Replaces the demolished Redis-list (`container:pool:available`) allocator
// with state-of-truth queries against the `warm_containers` table (mig 019).
//
// Critical method: `claim()` — atomic take under PM2-cluster contention.
// Uses CTE + SELECT FOR UPDATE SKIP LOCKED so concurrent claims never
// return the same row.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

export type WarmContainerStatus = 'building' | 'available' | 'claimed' | 'reaping';

export interface WarmContainerRow {
  container_id: string;
  preview_port: number;
  backend_port: number;
  image_id: string;
  host: string;
  status: WarmContainerStatus;
  created_at: Date;
  last_health_at: Date;
}

export interface InsertBuildingInput {
  containerId: string;
  previewPort: number;
  backendPort: number;
  imageId: string;
  host: string;
}

export class WarmPoolRepository {
  constructor(
    private readonly db: Pool,
    private readonly log?: FastifyBaseLogger,
  ) {}

  /**
   * Atomically claim the oldest available container. Concurrent callers each
   * get a distinct row (or null if pool empty). The `FOR UPDATE SKIP LOCKED`
   * clause is the lock contention primitive.
   */
  async claim(): Promise<WarmContainerRow | null> {
    const started = Date.now();
    const result = await this.db.query<WarmContainerRow>(
      `WITH next AS (
         SELECT container_id FROM warm_containers
          WHERE status = 'available'
          ORDER BY created_at
          LIMIT 1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE warm_containers
          SET status = 'claimed'
        WHERE container_id IN (SELECT container_id FROM next)
       RETURNING *`,
    );
    const row = result.rows[0] ?? null;
    this.log?.info(
      { op: 'warm_pool.claim', containerId: row?.container_id ?? null, durationMs: Date.now() - started },
      row ? 'warm_pool_claimed' : 'warm_pool_empty',
    );
    return row;
  }

  /**
   * Return a previously-claimed container back to the pool. Used when the
   * downstream provisioning step aborts before binding the container to a
   * project — the container is still healthy, so it goes back to `available`.
   * Returns true if a row was updated; false if the container was not in
   * `claimed` state (caller should log unexpected state).
   */
  async release(containerId: string): Promise<boolean> {
    const result = await this.db.query<{ container_id: string }>(
      `UPDATE warm_containers
          SET status = 'available'
        WHERE container_id = $1 AND status = 'claimed'
        RETURNING container_id`,
      [containerId],
    );
    const ok = (result.rowCount ?? 0) > 0;
    this.log?.info({ op: 'warm_pool.release', containerId, released: ok }, 'warm_pool_release');
    return ok;
  }

  /** Insert a row with status='building' at the start of buildWarmContainer. */
  async insertBuilding(input: InsertBuildingInput): Promise<void> {
    await this.db.query(
      `INSERT INTO warm_containers
         (container_id, preview_port, backend_port, image_id, host, status)
       VALUES ($1, $2, $3, $4, $5, 'building')`,
      [input.containerId, input.previewPort, input.backendPort, input.imageId, input.host] as unknown[],
    );
    this.log?.info({ op: 'warm_pool.insert_building', containerId: input.containerId }, 'warm_pool_insert_building');
  }

  /**
   * Promote a building row to available after the docker create + health check.
   * Scoped to `building` ONLY: a `claimed` row is in active use by a generation
   * and must return to `available` exclusively via the explicit `release()`
   * path — matching it here could resurrect an in-use container and let a
   * second caller double-claim it.
   */
  async markAvailable(containerId: string): Promise<void> {
    await this.db.query(
      `UPDATE warm_containers
          SET status = 'available', last_health_at = NOW()
        WHERE container_id = $1 AND status = 'building'`,
      [containerId],
    );
    this.log?.info({ op: 'warm_pool.mark_available', containerId }, 'warm_pool_mark_available');
  }

  /** Mark a row as 'reaping' before docker rm (idempotency guard). */
  async markReaping(containerId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE warm_containers
          SET status = 'reaping'
        WHERE container_id = $1 AND status != 'reaping'
        RETURNING container_id`,
      [containerId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** Hard delete after docker rm completes — used by reaper. */
  async deleteRow(containerId: string): Promise<void> {
    await this.db.query(`DELETE FROM warm_containers WHERE container_id = $1`, [containerId]);
  }

  /** Count rows in 'available' status — input to the refill arithmetic. */
  async countAvailable(): Promise<number> {
    const { rows } = await this.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM warm_containers WHERE status = 'available'`,
    );
    return parseInt(rows[0]?.count ?? '0', 10);
  }

  /**
   * Count rows that count toward the pool target — both 'available' AND the
   * in-flight 'building' rows. The refill deficit MUST use this, not
   * countAvailable: a build inserts a 'building' row at its start, so a reconcile
   * that fires while builds are in-flight (after every claim + the 30s safety
   * tick) would otherwise see available=0, recompute deficit=target, and build
   * `target` MORE on top of the in-flight ones — the runaway over-build. Counting
   * 'building' makes the deficit converge to exactly the target (2 in dev, 5+ and
   * scaling in prod).
   */
  async countAvailableOrBuilding(): Promise<number> {
    const { rows } = await this.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM warm_containers WHERE status IN ('available', 'building')`,
    );
    return parseInt(rows[0]?.count ?? '0', 10);
  }

  /** Returns stale rows (last_health_at older than maxAgeMs). Reaper input. */
  async listStale(maxAgeMs: number): Promise<WarmContainerRow[]> {
    const { rows } = await this.db.query<WarmContainerRow>(
      `SELECT * FROM warm_containers
        WHERE last_health_at < NOW() - ($1 || ' milliseconds')::interval
          AND status != 'reaping'`,
      [maxAgeMs.toString()],
    );
    return rows;
  }

  /** Touch last_health_at after a successful health probe. */
  async touchHealth(containerId: string): Promise<void> {
    await this.db.query(
      `UPDATE warm_containers SET last_health_at = NOW() WHERE container_id = $1`,
      [containerId],
    );
  }
}
