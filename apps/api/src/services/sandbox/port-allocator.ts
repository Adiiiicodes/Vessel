// Phase B1 — Postgres-backed port allocator.
//
// Replaces the demolished Redis `runner:port:*` / `runner:ssh-port:*` SETNX
// allocator with INSERT ... ON CONFLICT DO NOTHING. The unique primary key
// on `port_allocations.port` is the atomicity primitive.
//
// Allocation strategy: sweep the configured range; first port whose INSERT
// returns a row AND whose Docker daemon does NOT already have that port
// bound is the winner. The Docker-port-free check survives rolling
// deploys: the outgoing PM2 worker may have just bound a port that
// allocator-stored rows haven't released yet — skip it.

import type { Pool } from 'pg';
import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';

export type PortKind = 'preview' | 'backend';

export interface PortRange {
  preview: { min: number; max: number };
  backend: { min: number; max: number };
}

export class PortAllocator {
  constructor(
    private readonly db: Pool,
    private readonly docker: Dockerode,
    private readonly range: PortRange,
    private readonly log?: FastifyBaseLogger,
  ) {}

  /**
   * Allocate a free port in the given kind's range and record the owner.
   * Throws AppError('PORT_RANGE_EXHAUSTED', 503) if no port is free.
   *
   * Pure-Postgres atomicity: INSERT ON CONFLICT DO NOTHING. If the port
   * happens to be docker-bound (rolling deploy), DELETE the just-inserted
   * row and continue scanning.
   */
  async allocate(kind: PortKind, ownerId: string): Promise<number> {
    const { min, max } = this.range[kind];
    const started = Date.now();
    for (let port = min; port <= max; port++) {
      const result = await this.db.query<{ port: number }>(
        `INSERT INTO port_allocations (port, port_kind, allocated_to)
              VALUES ($1, $2, $3)
         ON CONFLICT (port) DO NOTHING
            RETURNING port`,
        [port, kind, ownerId],
      );
      if (result.rowCount === 0) continue; // port already allocated
      if (await this.isDockerPortFree(port)) {
        this.log?.info(
          { op: 'port.allocate', kind, port, ownerId, durationMs: Date.now() - started },
          'port_allocated',
        );
        return port;
      }
      // Docker has the port — release the Postgres claim and keep scanning.
      await this.release(port);
    }
    throw new AppError(`No available ${kind} ports in ${min}..${max}`, {
      code: 'PORT_RANGE_EXHAUSTED',
      statusCode: 503,
    });
  }

  /** Release a port allocation. Idempotent — no error if the row is absent. */
  async release(port: number): Promise<void> {
    if (!this.db) return; // unit-test guard; db is required in production
    await this.db.query(`DELETE FROM port_allocations WHERE port = $1`, [port]);
  }

  /** Release every port currently allocated to `ownerId`. Used on container destroy. */
  async releaseByOwner(ownerId: string): Promise<number> {
    if (!this.db) return 0;
    const result = await this.db.query(
      `DELETE FROM port_allocations WHERE allocated_to = $1`,
      [ownerId],
    );
    return result.rowCount ?? 0;
  }

  /** Returns true if no running Docker container currently has this port bound. */
  private async isDockerPortFree(port: number): Promise<boolean> {
    try {
      const containers = await this.docker.listContainers({ all: false });
      return !containers.some((c) =>
        c.Ports?.some((p) => p.PublicPort === port),
      );
    } catch {
      // Docker unreachable — optimistically proceed; createContainer will
      // fail loudly if the port really is bound.
      return true;
    }
  }
}
