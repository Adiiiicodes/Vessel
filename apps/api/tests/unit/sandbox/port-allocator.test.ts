// Unit tests for PortAllocator (B1).
//
// Verifies:
//   - allocate() returns the first free port in range
//   - skips ports docker reports as bound (rolling deploy guard)
//   - throws PORT_RANGE_EXHAUSTED when the range is fully allocated
//   - release() / releaseByOwner() emit the expected DELETEs
//   - INSERT uses ON CONFLICT DO NOTHING (atomic acquire)

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool, QueryResult } from 'pg';
import type Dockerode from 'dockerode';
import { PortAllocator } from '../../../src/services/sandbox/port-allocator.js';

function makePool() {
  return { query: vi.fn() } as unknown as Pool & { query: ReturnType<typeof vi.fn> };
}

function makeDocker(boundPorts: number[] = []) {
  return {
    listContainers: vi.fn().mockResolvedValue(
      boundPorts.map((p) => ({ Ports: [{ PublicPort: p, PrivatePort: 3000, Type: 'tcp' }] })),
    ),
  } as unknown as Dockerode;
}

function rowResult<T>(rows: T[]): QueryResult<T> {
  return { rows, rowCount: rows.length, command: '', oid: 0, fields: [] } as QueryResult<T>;
}

const RANGE = {
  preview: { min: 8100, max: 8102 },  // small range to make exhaustion testable
  backend: { min: 9100, max: 9102 },
};

describe('PortAllocator.allocate', () => {
  it('returns the first port whose INSERT succeeds and which Docker has free', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([{ port: 8100 }])); // INSERT 8100 ok
    const allocator = new PortAllocator(pool, makeDocker(), RANGE);
    const port = await allocator.allocate('preview', 'container-1');
    expect(port).toBe(8100);
    // First call is the INSERT
    const sql = pool.query.mock.calls[0]?.[0] as string;
    expect(sql).toMatch(/ON CONFLICT \(port\) DO NOTHING/);
  });

  it('skips ports already allocated in Postgres', async () => {
    const pool = makePool();
    pool.query
      .mockResolvedValueOnce(rowResult([]))                 // 8100 conflict
      .mockResolvedValueOnce(rowResult([{ port: 8101 }])); // 8101 ok
    const allocator = new PortAllocator(pool, makeDocker(), RANGE);
    expect(await allocator.allocate('preview', 'c2')).toBe(8101);
  });

  it('skips ports Docker reports as bound (rolling-deploy guard)', async () => {
    const pool = makePool();
    pool.query
      .mockResolvedValueOnce(rowResult([{ port: 8100 }])) // INSERT 8100 succeeds
      .mockResolvedValueOnce(rowResult([]))                // DELETE 8100 release
      .mockResolvedValueOnce(rowResult([{ port: 8101 }])); // INSERT 8101 succeeds
    const allocator = new PortAllocator(pool, makeDocker([8100]), RANGE);
    const port = await allocator.allocate('preview', 'c3');
    expect(port).toBe(8101);
    // INSERT → DELETE → INSERT pattern
    const sqls = pool.query.mock.calls.map((c) => c[0] as string);
    expect(sqls[0]).toMatch(/INSERT/);
    expect(sqls[1]).toMatch(/DELETE/);
    expect(sqls[2]).toMatch(/INSERT/);
  });

  it('throws PORT_RANGE_EXHAUSTED when the whole range is taken', async () => {
    const pool = makePool();
    pool.query.mockResolvedValue(rowResult([])); // every INSERT conflicts
    const allocator = new PortAllocator(pool, makeDocker(), RANGE);
    await expect(allocator.allocate('preview', 'c4')).rejects.toThrow(/PORT_RANGE_EXHAUSTED|No available preview ports/);
  });

  it('honors the backend range for kind=backend', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([{ port: 9100 }]));
    const allocator = new PortAllocator(pool, makeDocker(), RANGE);
    expect(await allocator.allocate('backend', 'c5')).toBe(9100);
    const [, params] = pool.query.mock.calls[0] ?? [];
    expect(params).toEqual([9100, 'backend', 'c5']);
  });
});

describe('PortAllocator.release', () => {
  it('emits DELETE FROM port_allocations', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([]));
    const allocator = new PortAllocator(pool, makeDocker(), RANGE);
    await allocator.release(8100);
    const sql = pool.query.mock.calls[0]?.[0] as string;
    expect(sql).toMatch(/DELETE FROM port_allocations WHERE port = \$1/);
    expect(pool.query.mock.calls[0]?.[1]).toEqual([8100]);
  });
});

describe('PortAllocator.releaseByOwner', () => {
  it('returns the count of deleted rows', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([{ port: 8100 }, { port: 9100 }]));
    const allocator = new PortAllocator(pool, makeDocker(), RANGE);
    const n = await allocator.releaseByOwner('container-1');
    expect(n).toBe(2);
  });
});
