// Unit tests for the WarmPoolRepository (B1).
//
// Strategy: stub the pg Pool with a vi.fn().query that returns pre-canned
// shapes per call. The repo is mostly thin SQL — the value of unit-testing
// here is verifying the SQL we send (atomic claim shape, etc.) and the
// boolean return contract.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool, QueryResult } from 'pg';
import { WarmPoolRepository } from '../../../src/services/sandbox/warm-pool.repository.js';

function makePool() {
  return { query: vi.fn() } as unknown as Pool & { query: ReturnType<typeof vi.fn> };
}

function rowResult<T>(rows: T[]): QueryResult<T> {
  return { rows, rowCount: rows.length, command: '', oid: 0, fields: [] } as QueryResult<T>;
}

describe('WarmPoolRepository.claim', () => {
  let pool: ReturnType<typeof makePool>;
  let repo: WarmPoolRepository;

  beforeEach(() => {
    pool = makePool();
    repo = new WarmPoolRepository(pool);
  });

  it('returns the claimed row when one is available', async () => {
    pool.query.mockResolvedValueOnce(
      rowResult([
        {
          container_id: 'c1',
          preview_port: 8100,
          backend_port: 9100,
          image_id: 'sandbox-base:latest',
          host: 'localhost',
          status: 'claimed',
          created_at: new Date(),
          last_health_at: new Date(),
        },
      ]),
    );
    const row = await repo.claim();
    expect(row?.container_id).toBe('c1');
    // The SQL must use FOR UPDATE SKIP LOCKED — pinned for regression.
    const sql = (pool.query.mock.calls[0]?.[0] as string) ?? '';
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql).toMatch(/SET status = 'claimed'/);
  });

  it('returns null when no available row exists', async () => {
    pool.query.mockResolvedValueOnce(rowResult([]));
    expect(await repo.claim()).toBeNull();
  });
});

describe('WarmPoolRepository.release', () => {
  it('returns true when an in-claimed row is moved to available', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([{ container_id: 'c1' }]));
    const repo = new WarmPoolRepository(pool);
    expect(await repo.release('c1')).toBe(true);
    const sql = pool.query.mock.calls[0]?.[0] as string;
    expect(sql).toMatch(/SET status = 'available'/);
    expect(sql).toMatch(/status = 'claimed'/);
  });

  it('returns false when no row was updated (wrong state)', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([]));
    const repo = new WarmPoolRepository(pool);
    expect(await repo.release('c1')).toBe(false);
  });
});

describe('WarmPoolRepository.countAvailable', () => {
  it('parses the COUNT string return', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([{ count: '7' }]));
    const repo = new WarmPoolRepository(pool);
    expect(await repo.countAvailable()).toBe(7);
  });

  it('handles empty result rows as zero', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([]));
    const repo = new WarmPoolRepository(pool);
    expect(await repo.countAvailable()).toBe(0);
  });
});

describe('WarmPoolRepository.markAvailable', () => {
  it('updates status and bumps last_health_at', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([]));
    const repo = new WarmPoolRepository(pool);
    await repo.markAvailable('c1');
    const sql = pool.query.mock.calls[0]?.[0] as string;
    expect(sql).toMatch(/SET status = 'available', last_health_at = NOW\(\)/);
    // markAvailable is scoped to 'building' ONLY; claimed→available goes through
    // the explicit release() path (guards against double-claim of an in-use row).
    expect(sql).toMatch(/status = 'building'/);
  });
});

describe('WarmPoolRepository.listStale', () => {
  it('parameterises maxAgeMs and excludes reaping rows', async () => {
    const pool = makePool();
    pool.query.mockResolvedValueOnce(rowResult([]));
    const repo = new WarmPoolRepository(pool);
    await repo.listStale(60_000);
    const [, params] = pool.query.mock.calls[0] ?? [];
    expect(params).toEqual(['60000']);
    const sql = pool.query.mock.calls[0]?.[0] as string;
    expect(sql).toMatch(/last_health_at < NOW\(\)/);
    expect(sql).toMatch(/status != 'reaping'/);
  });
});
