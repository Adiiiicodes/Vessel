import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { Mock } from 'vitest';
import { runSubscriptionExpiry } from '../../../src/services/billing/jobs/subscription-expiry.job.js';

interface MockClient {
  query: Mock;
  release: Mock;
}

function makeMockClient(queryResults: Record<string, unknown> = {}): MockClient {
  const queryFn = vi.fn().mockImplementation(async (sql: string) => {
    if (sql.includes('WITH expired AS')) {
      return { rows: [{ expired_count: queryResults.expiredCount ?? '0' }] };
    }
    return { rows: [] };
  });
  return {
    query: queryFn,
    release: vi.fn(),
  };
}

function makeMockPool(client: MockClient): Pool {
  return {
    connect: vi.fn().mockResolvedValue(client),
  } as unknown as Pool;
}

const mockLog = {
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
} as unknown as FastifyBaseLogger;

describe('runSubscriptionExpiry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns expiredCount from the DB result', async () => {
    const client = makeMockClient({ expiredCount: '3' });
    const db = makeMockPool(client);

    const report = await runSubscriptionExpiry(db, mockLog);

    expect(report.expiredCount).toBe(3);
    expect(report.errors).toHaveLength(0);
  });

  it('commits transaction on success', async () => {
    const client = makeMockClient({ expiredCount: '1' });
    const db = makeMockPool(client);

    await runSubscriptionExpiry(db, mockLog);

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

    const report = await runSubscriptionExpiry(db, mockLog);

    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('connection lost');
    expect(report.expiredCount).toBe(0);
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

    await runSubscriptionExpiry(db, mockLog);

    expect(client.release).toHaveBeenCalled();
  });

  it('logs info when subscriptions are expired', async () => {
    const client = makeMockClient({ expiredCount: '2' });
    const db = makeMockPool(client);

    await runSubscriptionExpiry(db, mockLog);

    expect(mockLog.info).toHaveBeenCalledWith(
      { expiredCount: 2 },
      'Subscriptions auto-expired after grace period',
    );
  });
});
