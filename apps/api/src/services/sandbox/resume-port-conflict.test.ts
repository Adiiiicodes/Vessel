// Train #28 — resume port-conflict resilience.
//
// Live incident: a resume's WarmContainerPool.claimContainer() cold-start
// fallback (pool exhausted) called buildWarmContainer(), whose
// WarmPoolRepository.insertBuilding() died with Postgres 23505 on
// `warm_containers_preview_port_key` — PortAllocator legitimately re-handed a
// port (atomic only against `port_allocations`) that a stale `warm_containers`
// row was still squatting on. Every retry hit the identical port, so the
// project stayed unresumable until a manual row fix.
//
// This suite drives WarmContainerPool.claimContainer() end-to-end against an
// in-memory fake of `warm_containers` / `port_allocations` so the exact 23505
// collision reproduces, and asserts:
//   1. the cold-start path sweeps dead orphans (pruneOrphansLocked) before
//      building, when it can acquire the shared advisory lock;
//   2. even when the sweep is skipped (lock held elsewhere), the
//      belt-and-braces retry in allocatePortsAndInsertBuilding reallocates
//      ONLY the conflicting port and succeeds;
//   3. the normal (pool-not-exhausted) resume path is unaffected.

import { describe, it, expect, vi, type Mock } from 'vitest';
import { WarmContainerPool } from './container.service.js';
import type { ContainerService } from './container.service.js';
import { PortAllocator } from './port-allocator.js';

interface WarmRow {
  container_id: string;
  preview_port: number;
  backend_port: number;
  image_id: string;
  host: string;
  status: string;
  created_at: Date;
}

type QueryResult = { rows: unknown[]; rowCount: number };
type QueryFn = (sql: string, params?: unknown[]) => Promise<QueryResult>;
type ConnectFn = () => Promise<{ query: QueryFn; release: () => void }>;

/**
 * In-memory fake of the two warm-pool tables (migration 019) plus a fake
 * Docker daemon, wired so `WarmContainerPool` (real class) exercises its real
 * SQL against this state instead of Postgres.
 */
interface Fakes {
  db: { query: Mock<Parameters<QueryFn>, ReturnType<QueryFn>>; connect: Mock<Parameters<ConnectFn>, ReturnType<ConnectFn>> };
  docker: { listContainers: Mock<unknown[], Promise<unknown[]>>; getContainer: (id: string) => { inspect: () => Promise<unknown> } };
  warmContainers: Map<string, WarmRow>;
  portAllocations: Map<number, { port_kind: string; allocated_to: string }>;
}

function makeFakes(opts: { deadContainerIds?: Set<string> } = {}): Fakes {
  const deadContainerIds = opts.deadContainerIds ?? new Set<string>();
  const warmContainers = new Map<string, WarmRow>();
  const portAllocations = new Map<number, { port_kind: string; allocated_to: string }>();

  function insertPortAllocation(port: number, kind: string, owner: string): number {
    if (portAllocations.has(port)) return 0; // ON CONFLICT DO NOTHING
    portAllocations.set(port, { port_kind: kind, allocated_to: owner });
    return 1;
  }

  function insertWarmContainer(row: WarmRow): void {
    for (const existing of warmContainers.values()) {
      if (existing.preview_port === row.preview_port) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
          constraint: 'warm_containers_preview_port_key',
        });
      }
      if (existing.backend_port === row.backend_port) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
          constraint: 'warm_containers_backend_port_key',
        });
      }
    }
    warmContainers.set(row.container_id, row);
  }

  function route(sql: string, params: unknown[] = []): QueryResult {
    // PortAllocator.allocate — INSERT INTO port_allocations ... RETURNING port
    if (sql.includes('INSERT INTO port_allocations')) {
      const [port, kind, owner] = params as [number, string, string];
      const inserted = insertPortAllocation(port, kind, owner);
      return inserted
        ? { rows: [{ port }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    // PortAllocator.release
    if (sql.includes('DELETE FROM port_allocations WHERE port = $1')) {
      const [port] = params as [number];
      portAllocations.delete(port);
      return { rows: [], rowCount: 1 };
    }
    // PortAllocator.releaseByOwner
    if (sql.includes('DELETE FROM port_allocations WHERE allocated_to = $1')) {
      const [owner] = params as [string];
      let count = 0;
      for (const [port, v] of portAllocations) {
        if (v.allocated_to === owner) {
          portAllocations.delete(port);
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }
    // WarmPoolRepository.claim — pool is always empty in these tests (forces
    // the cold-start fallback under test).
    if (sql.includes('FOR UPDATE SKIP LOCKED')) {
      return { rows: [], rowCount: 0 };
    }
    // WarmPoolRepository.insertBuilding
    if (sql.includes('INSERT INTO warm_containers')) {
      const [containerId, previewPort, backendPort, imageId, host] = params as [
        string, number, number, string, string,
      ];
      insertWarmContainer({
        container_id: containerId,
        preview_port: previewPort,
        backend_port: backendPort,
        image_id: imageId,
        host,
        status: 'building',
        created_at: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }
    // Cold-start markClaimed UPDATE
    if (sql.includes("SET status = 'claimed' WHERE container_id")) {
      const [containerId] = params as [string];
      const row = warmContainers.get(containerId);
      if (row) row.status = 'claimed';
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    // pruneOrphanedRows's orphan scan
    if (sql.includes('SELECT container_id, status, created_at FROM warm_containers')) {
      return { rows: Array.from(warmContainers.values()), rowCount: warmContainers.size };
    }
    // WarmPoolRepository.deleteRow
    if (sql.includes('DELETE FROM warm_containers WHERE container_id = $1')) {
      const [containerId] = params as [string];
      const existed = warmContainers.delete(containerId);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }
    // Advisory lock acquire (pruneOrphansLocked / reconcilePool)
    if (sql.includes('pg_try_advisory_xact_lock')) {
      return { rows: [{ acquired: true }], rowCount: 1 };
    }
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`unhandled fake SQL: ${sql}`);
  }

  const query: QueryFn = (sql, params) => Promise.resolve(route(sql, params ?? []));
  const db = {
    query: vi.fn(query),
    connect: vi.fn<Parameters<ConnectFn>, ReturnType<ConnectFn>>(() =>
      Promise.resolve({ query, release: () => undefined }),
    ),
  };

  const docker = {
    // no docker-bound ports; isDockerPortFree (PortAllocator) and the
    // resolveSandboxContainer label lookup (isContainerAlive) both see none.
    listContainers: vi.fn<unknown[], Promise<unknown[]>>().mockResolvedValue([]),
    getContainer: (id: string) => ({
      inspect: () =>
        deadContainerIds.has(id)
          ? Promise.reject(new Error('no such container'))
          : Promise.resolve({ State: { Running: true } }),
    }),
  };

  return { db, docker, warmContainers, portAllocations };
}

function makePool(
  fakes: Fakes,
  opts: { lockAcquired?: boolean; portMax?: number } = {},
): WarmContainerPool {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const config = {
    docker: {
      warmPoolTargetSize: 2,
      poolSafetyCheckIntervalS: 999_999, // never fires during the test
      warmPoolImage: 'sandbox-base',
      previewHost: 'localhost',
      coldStartFallback: true,
      buildTimeoutSeconds: 120,
      maxConcurrentRefills: 4,
      previewPortMin: 8100,
      previewPortMax: opts.portMax ?? 8101,
      backendPortMin: 9100,
      backendPortMax: opts.portMax ? opts.portMax + 1000 : 9101,
    },
  };

  if (opts.lockAcquired === false) {
    const original = fakes.db.query.getMockImplementation()!;
    fakes.db.query.mockImplementation((sql: string, params?: unknown[]) => {
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return Promise.resolve({ rows: [{ acquired: false }], rowCount: 1 });
      }
      return original(sql, params);
    });
    fakes.db.connect.mockImplementation(() =>
      Promise.resolve({
        query: (sql: string, params?: unknown[]) => {
          if (sql.includes('pg_try_advisory_xact_lock')) {
            return Promise.resolve({ rows: [{ acquired: false }], rowCount: 1 });
          }
          return Promise.resolve(original(sql, params ?? []));
        },
        release: () => undefined,
      }),
    );
  }

  const portAllocator = new PortAllocator(
    fakes.db as never,
    fakes.docker as never,
    {
      preview: { min: config.docker.previewPortMin, max: config.docker.previewPortMax },
      backend: { min: config.docker.backendPortMin, max: config.docker.backendPortMax },
    },
    log as never,
  );
  const containerService = {
    portAllocator,
    containerLauncher: {
      launch: vi.fn().mockResolvedValue({ containerId: 'docker-abc', bridgeIp: '172.17.0.5' }),
    },
    getContainerEndpoints: vi.fn().mockResolvedValue({ host: '127.0.0.1', ports: { astra: 4000 } }),
  } as unknown as ContainerService;

  const pool = new WarmContainerPool(
    fakes.docker as never,
    {} as never,
    config as never,
    containerService,
    log as never,
    fakes.db as never,
  );
  return pool;
}

describe('WarmContainerPool cold-start port-conflict resilience (Train #28)', () => {
  it('sweeps a dead orphan before building, so the build never collides', async () => {
    const fakes = makeFakes({ deadContainerIds: new Set(['dead-1']) });
    // Stale orphan: docker container is gone, but the row + its port survive.
    fakes.warmContainers.set('dead-1', {
      container_id: 'dead-1',
      preview_port: 8100,
      backend_port: 9100,
      image_id: 'sandbox-base',
      host: 'localhost',
      status: 'claimed',
      created_at: new Date(),
    });
    const pool = makePool(fakes, { lockAcquired: true });

    const entry = await pool.claimContainer();

    // The orphan was reaped by the pre-build sweep, freeing 8100 for reuse —
    // no 23505, no reallocation needed.
    expect(entry.previewPort).toBe(8100);
    expect(entry.backendPort).toBe(9100);
    expect(fakes.warmContainers.has('dead-1')).toBe(false);
  });

  it('reallocates only the conflicting port and retries once when the sweep is skipped', async () => {
    const fakes = makeFakes({ deadContainerIds: new Set(['dead-1']) });
    // Same orphan, but this time the advisory lock is held by "another
    // worker" so the pre-build sweep is a no-op — reproducing the exact
    // reported collision.
    fakes.warmContainers.set('dead-1', {
      container_id: 'dead-1',
      preview_port: 8100,
      backend_port: 9999, // out of range so only the preview port collides
      image_id: 'sandbox-base',
      host: 'localhost',
      status: 'claimed',
      created_at: new Date(),
    });
    const pool = makePool(fakes, { lockAcquired: false, portMax: 8101 });

    const entry = await pool.claimContainer();

    // 8100 was taken by the orphan → insertBuilding hit 23505 on preview_port
    // → retry reallocated ONLY the preview port (8101 is next in the 8100-8101
    // range) and kept the already-correct backend port (9100).
    expect(entry.previewPort).toBe(8101);
    expect(entry.backendPort).toBe(9100);
    // The orphan row is untouched (no sweep ran) — proves the fix works even
    // when the secondary hygiene sweep doesn't fire.
    expect(fakes.warmContainers.has('dead-1')).toBe(true);
  });

  it('propagates a second, genuine collision instead of retrying forever', async () => {
    const fakes = makeFakes();
    // Only one preview port in range, and it's permanently occupied by a
    // LIVE (non-orphan) container — a real exhaustion, not a stale row.
    fakes.warmContainers.set('live-1', {
      container_id: 'live-1',
      preview_port: 8100,
      backend_port: 9998,
      image_id: 'sandbox-base',
      host: 'localhost',
      status: 'available',
      created_at: new Date(),
    });
    const pool = makePool(fakes, { lockAcquired: false, portMax: 8100 });

    await expect(pool.claimContainer()).rejects.toThrow();
  });

  it('normal (pool-not-exhausted) resume path is unaffected', async () => {
    const fakes = makeFakes();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const config = {
      docker: {
        warmPoolTargetSize: 2,
        poolSafetyCheckIntervalS: 999_999,
        warmPoolImage: 'sandbox-base',
        previewHost: 'localhost',
        coldStartFallback: true,
        buildTimeoutSeconds: 120,
        maxConcurrentRefills: 4,
        previewPortMin: 8100,
        previewPortMax: 8199,
        backendPortMin: 9100,
        backendPortMax: 9199,
      },
    };
    // Simulate an AVAILABLE row so repo.claim() succeeds without touching the
    // build path at all.
    const originalQuery = fakes.db.query.getMockImplementation()!;
    fakes.db.query.mockImplementation((sql: string, params?: unknown[]) => {
      if (sql.includes('FOR UPDATE SKIP LOCKED')) {
        return Promise.resolve({
          rows: [
            {
              container_id: 'warm-1',
              preview_port: 8150,
              backend_port: 9150,
              image_id: 'sandbox-base',
              host: 'localhost',
              status: 'claimed',
            },
          ],
          rowCount: 1,
        });
      }
      return originalQuery(sql, params);
    });
    const portAllocator = new PortAllocator(
      fakes.db as never,
      fakes.docker as never,
      {
        preview: { min: config.docker.previewPortMin, max: config.docker.previewPortMax },
        backend: { min: config.docker.backendPortMin, max: config.docker.backendPortMax },
      },
      log as never,
    );
    const launch = vi.fn();
    const containerService = {
      portAllocator,
      containerLauncher: { launch },
      getContainerEndpoints: vi.fn(),
    } as unknown as ContainerService;
    const pool = new WarmContainerPool(
      fakes.docker as never,
      {} as never,
      config as never,
      containerService,
      log as never,
      fakes.db as never,
    );

    const entry = await pool.claimContainer();

    expect(entry.containerId).toBe('warm-1');
    expect(entry.previewPort).toBe(8150);
    expect(entry.backendPort).toBe(9150);
    // The build/prune machinery under test was never invoked.
    expect(launch).not.toHaveBeenCalled();
  });
});
