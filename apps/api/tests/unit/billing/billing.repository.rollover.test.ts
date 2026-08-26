// Unit tests for BillingRepository's credit-rollover methods (plan §14.5,
// migration 045: wallets.rollover_credits_remaining / rollover_expires_at).
// Mirrors the SQL-text-assertion style already used for
// deductMonthlyCredits/deductTopupCredits above in billing.repository.test.ts.

import { describe, it, expect, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { BillingRepository, InsufficientCreditsError } from '../../../src/services/billing/billing.repository.js';

function makeClient(rowCount: number): PoolClient {
  return {
    query: vi.fn().mockResolvedValue({ rows: [], rowCount }),
    release: vi.fn(),
  } as unknown as PoolClient;
}

describe('BillingRepository.addRolloverCredits()', () => {
  it('adds to the existing rollover balance rather than overwriting it', async () => {
    const repo = new BillingRepository({} as never);
    const client = makeClient(1);
    const expiresAt = new Date('2026-08-27T00:00:00Z');

    await repo.addRolloverCredits('user-1', 40, expiresAt, client);

    const [sql, params] = (client.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/rollover_credits_remaining\s*=\s*rollover_credits_remaining\s*\+\s*\$1/i);
    expect(sql).toMatch(/rollover_expires_at\s*=\s*\$2/i);
    expect(params).toEqual([40, expiresAt, 'user-1']);
  });
});

describe('BillingRepository.deductRolloverCredits()', () => {
  it('resolves when rowCount is 1', async () => {
    const client = makeClient(1);
    const repo = new BillingRepository({} as never);
    await expect(repo.deductRolloverCredits('user-1', 5, client)).resolves.toBeUndefined();
  });

  it('throws InsufficientCreditsError("rollover") when rowCount is 0', async () => {
    const client = makeClient(0);
    const repo = new BillingRepository({} as never);
    await expect(repo.deductRolloverCredits('user-1', 5, client)).rejects.toBeInstanceOf(InsufficientCreditsError);
    await expect(repo.deductRolloverCredits('user-1', 5, client)).rejects.toThrow(/rollover/i);
  });

  it('includes AND rollover_credits_remaining >= $1 in the query', async () => {
    const client = makeClient(1);
    const repo = new BillingRepository({} as never);
    await repo.deductRolloverCredits('user-1', 5, client);
    const [sql] = (client.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/rollover_credits_remaining\s*>=\s*\$1/i);
  });
});

describe('BillingRepository.findWalletByUserId() / findWalletByUserIdForUpdate() — rollover columns', () => {
  it('selects rollover_credits_remaining and rollover_expires_at', async () => {
    const queryMock = vi.fn().mockResolvedValue({ rows: [] });
    const db = { query: queryMock } as never;
    const repo = new BillingRepository(db);

    await repo.findWalletByUserId('user-1');
    const [sql] = queryMock.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/rollover_credits_remaining/i);
    expect(sql).toMatch(/rollover_expires_at/i);
  });

  it('selects rollover columns in the FOR UPDATE variant too', async () => {
    const client = makeClient(0);
    (client.query as ReturnType<typeof vi.fn>).mockResolvedValue({ rows: [] });
    const repo = new BillingRepository({} as never);

    await repo.findWalletByUserIdForUpdate('user-1', client);
    const [sql] = (client.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/rollover_credits_remaining/i);
    expect(sql).toMatch(/rollover_expires_at/i);
    expect(sql).toMatch(/FOR UPDATE/i);
  });
});
