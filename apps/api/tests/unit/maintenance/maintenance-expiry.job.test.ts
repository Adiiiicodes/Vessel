// Unit tests for runMaintenanceExpiry — PM6 grace-window enforcement.
// Mirrors tests/unit/billing/subscription-expiry.job.test.ts's mocking style
// (a mocked Pool.connect() -> client, asserting on the transaction lifecycle
// and the parsed count).
//
// The 7-day-Free / 30-day-paid boundary and "maintained apps are never
// touched" are implemented inside the job's single SQL CTE (see
// maintenance-expiry.job.ts) — this suite verifies the grace-day constants
// are wired into the query params correctly and that the job's
// transaction/report contract holds. Real day-boundary SQL semantics are not
// exercised here (no Postgres available in this unit-test environment,
// exactly like the sibling subscription-expiry job's own test suite) — see
// the task report for the recommended follow-up integration test.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { Mock } from 'vitest';
import { runMaintenanceExpiry } from '../../../src/services/maintenance/jobs/maintenance-expiry.job.js';
import { MAINTENANCE_GRACE_DAYS_FREE, MAINTENANCE_GRACE_DAYS_PAID } from '../../../src/services/maintenance/types/maintenance.types.js';

interface MockClient {
  query: Mock;
  release: Mock;
}

function makeMockClient(offlineCount = '0'): MockClient {
  const queryFn = vi.fn().mockImplementation(async (sql: string) => {
    if (sql.includes('WITH user_plan AS')) {
      return { rows: [{ offline_count: offlineCount }] };
    }
    return { rows: [] };
  });
  return { query: queryFn, release: vi.fn() };
}

function makeMockPool(client: MockClient): Pool {
  return { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool;
}

const mockLog = {
  info: vi.fn(), error: vi.fn(), warn: vi.fn(),
} as unknown as FastifyBaseLogger;

describe('runMaintenanceExpiry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns offlineCount parsed from the DB result', async () => {
    const client = makeMockClient('4');
    const db = makeMockPool(client);

    const report = await runMaintenanceExpiry(db, mockLog);

    expect(report.offlineCount).toBe(4);
    expect(report.errors).toHaveLength(0);
  });

  it('passes the 7-day Free / 30-day paid grace constants as query params', async () => {
    const client = makeMockClient('0');
    const db = makeMockPool(client);
    const now = new Date('2026-07-28T00:00:00Z');

    await runMaintenanceExpiry(db, mockLog, now);

    const mainCall = (client.query.mock.calls as unknown[][]).find((c) =>
      (c[0] as string).includes('WITH user_plan AS'),
    );
    expect(mainCall).toBeDefined();
    expect(mainCall![1]).toEqual([MAINTENANCE_GRACE_DAYS_FREE, MAINTENANCE_GRACE_DAYS_PAID, now]);
    expect(MAINTENANCE_GRACE_DAYS_FREE).toBe(7);
    expect(MAINTENANCE_GRACE_DAYS_PAID).toBe(30);
  });

  it('the query only stops containers currently running/provisioning/resuming, and never touches an active maintenance row', async () => {
    const client = makeMockClient('0');
    const db = makeMockPool(client);

    await runMaintenanceExpiry(db, mockLog);

    const sql = (client.query.mock.calls as unknown[][]).map((c) => c[0] as string).find((s) => s.includes('WITH user_plan AS'))!;
    // "leaves maintained apps alone": only rows whose latest maintenance
    // status is NOT 'active' are ever selected into to_expire.
    expect(sql).toContain(`maint_status IS DISTINCT FROM 'active'`);
    // "marks apps offline": the only mutation is project_containers -> stopped,
    // scoped to containers that are actually live right now.
    expect(sql).toMatch(/UPDATE\s+project_containers/);
    expect(sql).toContain(`SET    status = 'stopped'`);
    expect(sql).toContain(`status IN ('running', 'provisioning', 'resuming')`);
    // projects.status (the generation-lifecycle field) must never be touched.
    expect(sql).not.toMatch(/UPDATE\s+projects\b/);
  });

  it('commits transaction on success', async () => {
    const client = makeMockClient('1');
    const db = makeMockPool(client);

    await runMaintenanceExpiry(db, mockLog);

    const calls = (client.query.mock.calls as unknown[][]).map((c) => c[0]);
    expect(calls).toContain('BEGIN');
    expect(calls).toContain('COMMIT');
  });

  it('rolls back and records error on query failure', async () => {
    const client: MockClient = {
      query: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('connection lost'))
        .mockResolvedValueOnce(undefined),
      release: vi.fn(),
    };
    const db = makeMockPool(client);

    const report = await runMaintenanceExpiry(db, mockLog);

    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('connection lost');
    expect(report.offlineCount).toBe(0);
  });

  it('releases client even on error', async () => {
    const client: MockClient = {
      query: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce(undefined),
      release: vi.fn(),
    };
    const db = makeMockPool(client);

    await runMaintenanceExpiry(db, mockLog);

    expect(client.release).toHaveBeenCalled();
  });

  it('logs info when apps are taken offline', async () => {
    const client = makeMockClient('2');
    const db = makeMockPool(client);

    await runMaintenanceExpiry(db, mockLog);

    expect(mockLog.info).toHaveBeenCalledWith(
      { offlineCount: 2 },
      'Apps taken offline after maintenance grace period lapsed',
    );
  });

  it('does not log info when nothing expired', async () => {
    const client = makeMockClient('0');
    const db = makeMockPool(client);

    await runMaintenanceExpiry(db, mockLog);

    expect(mockLog.info).not.toHaveBeenCalled();
  });
});
