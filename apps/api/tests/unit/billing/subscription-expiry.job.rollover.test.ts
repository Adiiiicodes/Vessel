// Unit tests for the credit-rollover expiry sweep added to
// runSubscriptionExpiry (plan §14.5): zeroing wallets.rollover_credits_remaining
// once wallets.rollover_expires_at has passed, and writing an auditable
// ledger entry for the amount that expired.
//
// Kept in a dedicated file (rather than extending subscription-expiry.job.test.ts)
// so its own mock client can branch on the new 'WITH to_expire AS' query
// without touching the existing file's 'WITH expired AS' mock — minimizing
// risk of regressing its call-count-sensitive assertions.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { Mock } from 'vitest';
import { runSubscriptionExpiry } from '../../../src/services/billing/jobs/subscription-expiry.job.js';

interface MockClient {
  query: Mock;
  release: Mock;
}

function makeMockClient(results: { expiredCount?: string; rolloverExpiredCount?: string } = {}): MockClient {
  const queryFn = vi.fn().mockImplementation(async (sql: string) => {
    if (sql.includes('WITH expired AS')) {
      return { rows: [{ expired_count: results.expiredCount ?? '0' }] };
    }
    if (sql.includes('WITH to_expire AS')) {
      return { rows: [{ expired_rollover_count: results.rolloverExpiredCount ?? '0' }] };
    }
    return { rows: [] };
  });
  return { query: queryFn, release: vi.fn() };
}

function makeMockPool(client: MockClient): Pool {
  return { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool;
}

const mockLog = {
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
} as unknown as FastifyBaseLogger;

describe('runSubscriptionExpiry — credit rollover sweep (plan §14.5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns rolloverExpiredCount from the rollover sweep query', async () => {
    const client = makeMockClient({ rolloverExpiredCount: '2' });
    const db = makeMockPool(client);

    const report = await runSubscriptionExpiry(db, mockLog);

    expect(report.rolloverExpiredCount).toBe(2);
    expect(report.errors).toHaveLength(0);
  });

  it('defaults rolloverExpiredCount to 0 when nothing expired', async () => {
    const client = makeMockClient({});
    const db = makeMockPool(client);

    const report = await runSubscriptionExpiry(db, mockLog);

    expect(report.rolloverExpiredCount).toBe(0);
  });

  it('runs the sweep scoped to rollover_expires_at <= now AND rollover_credits_remaining > 0 (leaves an unexpired/empty bucket alone)', async () => {
    const client = makeMockClient({ rolloverExpiredCount: '1' });
    const db = makeMockPool(client);

    await runSubscriptionExpiry(db, mockLog);

    const sweepCall = (client.query.mock.calls as unknown[][]).find(
      (c) => typeof c[0] === 'string' && (c[0] as string).includes('WITH to_expire AS'),
    );
    expect(sweepCall).toBeDefined();
    const [sql] = sweepCall as [string, unknown[]];
    // The WHERE clause is the mechanism that leaves an unexpired (or already-
    // empty) bucket untouched — only rows matching both predicates are
    // selected for the zero-out + ledger insert.
    expect(sql).toMatch(/rollover_expires_at\s+IS NOT NULL/i);
    expect(sql).toMatch(/rollover_expires_at\s*<=\s*\$1/i);
    expect(sql).toMatch(/rollover_credits_remaining\s*>\s*0/i);
  });

  it('zeroes both rollover_credits_remaining and rollover_expires_at', async () => {
    const client = makeMockClient({ rolloverExpiredCount: '1' });
    const db = makeMockPool(client);

    await runSubscriptionExpiry(db, mockLog);

    const sweepCall = (client.query.mock.calls as unknown[][]).find(
      (c) => typeof c[0] === 'string' && (c[0] as string).includes('WITH to_expire AS'),
    );
    const [sql] = sweepCall as [string, unknown[]];
    expect(sql).toMatch(/rollover_credits_remaining\s*=\s*0/i);
    expect(sql).toMatch(/rollover_expires_at\s*=\s*NULL/i);
  });

  it('writes a monthly_expiry_reset ledger debit for the expired amount, keeping the ledger auditable', async () => {
    const client = makeMockClient({ rolloverExpiredCount: '1' });
    const db = makeMockPool(client);

    await runSubscriptionExpiry(db, mockLog);

    const sweepCall = (client.query.mock.calls as unknown[][]).find(
      (c) => typeof c[0] === 'string' && (c[0] as string).includes('WITH to_expire AS'),
    );
    const [sql] = sweepCall as [string, unknown[]];
    expect(sql).toMatch(/INSERT INTO ledger_transactions/i);
    expect(sql).toMatch(/'monthly_expiry_reset'/);
    expect(sql).toMatch(/'debit'/);
    // Amount comes from the pre-update snapshot (t.expired_amount), not the
    // post-update (zeroed) column — otherwise every expiry would ledger a 0.
    expect(sql).toMatch(/t\.expired_amount/);
  });

  it('logs info when rollover credits expire', async () => {
    const client = makeMockClient({ rolloverExpiredCount: '3' });
    const db = makeMockPool(client);

    await runSubscriptionExpiry(db, mockLog);

    expect(mockLog.info).toHaveBeenCalledWith(
      { rolloverExpiredCount: 3 },
      'Rollover credits expired after one-month carry window',
    );
  });

  it('does not log rollover info when nothing expired', async () => {
    const client = makeMockClient({ rolloverExpiredCount: '0' });
    const db = makeMockPool(client);

    await runSubscriptionExpiry(db, mockLog);

    expect(mockLog.info).not.toHaveBeenCalledWith(
      expect.objectContaining({ rolloverExpiredCount: expect.anything() }),
      expect.anything(),
    );
  });

  it('runs the rollover sweep in the same transaction: a failure there rolls back and is reported', async () => {
    const client: MockClient = {
      query: vi.fn()
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [{ expired_count: '1' }] }) // subscription-expiry CTE
        .mockRejectedValueOnce(new Error('rollover sweep failed')) // rollover CTE
        .mockResolvedValueOnce(undefined), // ROLLBACK
      release: vi.fn(),
    };
    const db = makeMockPool(client);

    const report = await runSubscriptionExpiry(db, mockLog);

    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('rollover sweep failed');
    // Whole transaction rolled back, so nothing here committed either.
    expect(report.rolloverExpiredCount).toBe(0);
    const calls = (client.query.mock.calls as unknown[][]).map((c) => c[0]);
    expect(calls).toContain('ROLLBACK');
    expect(calls).not.toContain('COMMIT');
  });
});
