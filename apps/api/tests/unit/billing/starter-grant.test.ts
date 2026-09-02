// The starter grant — how credit gets into a wallet, now that nothing sells it.
//
// THE GAP THIS CLOSES (ADR-0007 → ADR-0008). A publicly registered user had no
// `wallets` row, and `plans` is empty, so `deductCredits` found nothing to lock
// and returned NOT_ENOUGH_CREDITS. The charge was refused — and the run had
// already executed and already cost real provider money. Every run on this
// deployment was free to the user, unbilled in the ledger, and paid for by the
// operator, with `run_charge_refused` as the only trace.
//
// Users are created by the GO auth service, which knows nothing about wallets
// and deliberately still does not, so the wallet is opened lazily by whoever
// first needs it. That makes IDEMPOTENCE the whole design: the seam runs on
// every charge and every balance read, for the rest of the user's life.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { WalletService } from '../../../src/services/billing/wallet.service.js';
import { BillingRepository } from '../../../src/services/billing/billing.repository.js';
import { starterGrantCredits } from '../../../src/config/env/billing.js';

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() } as never;

const WALLET = {
  id: 'wallet-1',
  user_id: 'user-1',
  monthly_credits_remaining: 500,
  topup_credits_remaining: 0,
  frozen: false,
  updated_at: new Date(),
  rollover_credits_remaining: 0,
  rollover_expires_at: null,
};

interface RepoStub {
  findWalletByUserId: ReturnType<typeof vi.fn>;
  createWalletIfAbsent: ReturnType<typeof vi.fn>;
  insertLedgerTransaction: ReturnType<typeof vi.fn>;
  beginTransaction: ReturnType<typeof vi.fn>;
  commitTransaction: ReturnType<typeof vi.fn>;
  rollbackTransaction: ReturnType<typeof vi.fn>;
}

function stubRepo(svc: WalletService, over: Partial<RepoStub> = {}): RepoStub {
  const repo: RepoStub = {
    findWalletByUserId: vi.fn().mockResolvedValue(null),
    createWalletIfAbsent: vi.fn().mockResolvedValue({ ...WALLET }),
    insertLedgerTransaction: vi.fn().mockResolvedValue(undefined),
    beginTransaction: vi.fn().mockResolvedValue({}),
    commitTransaction: vi.fn().mockResolvedValue(undefined),
    rollbackTransaction: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
  // The service builds its own repository in the constructor.
  (svc as unknown as { repo: RepoStub }).repo = repo;
  return repo;
}

function service(): WalletService {
  return new WalletService({} as never, log);
}

describe('starterGrantCredits', () => {
  const saved = process.env.STARTER_GRANT_CREDITS;
  afterEach(() => {
    if (saved === undefined) delete process.env.STARTER_GRANT_CREDITS;
    else process.env.STARTER_GRANT_CREDITS = saved;
  });

  it('defaults to 500 when unset', () => {
    delete process.env.STARTER_GRANT_CREDITS;
    expect(starterGrantCredits()).toBe(500);
  });

  it('reads the environment when set', () => {
    process.env.STARTER_GRANT_CREDITS = '25';
    expect(starterGrantCredits()).toBe(25);
  });

  it('treats a negative or unparseable value as no grant, never as NaN', () => {
    process.env.STARTER_GRANT_CREDITS = '-5';
    expect(starterGrantCredits()).toBe(0);
    // A NaN grant would be written into `monthly_credits_remaining` and make
    // every later balance comparison quietly false instead of loud.
    process.env.STARTER_GRANT_CREDITS = 'plenty';
    expect(starterGrantCredits()).toBe(500);
  });
});

describe('WalletService.ensureWallet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.STARTER_GRANT_CREDITS;
  });

  it('opens a wallet with the grant and records it as a ledger credit', async () => {
    const svc = service();
    const repo = stubRepo(svc);

    await svc.ensureWallet('user-1');

    expect(repo.createWalletIfAbsent).toHaveBeenCalledWith('user-1', 500, expect.anything());
    expect(repo.insertLedgerTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        walletId: 'wallet-1',
        subscriptionId: null,
        amountCredits: 500,
        direction: 'credit',
        transactionType: 'starter_grant',
        creditSource: 'monthly',
      }),
    );
    expect(repo.commitTransaction).toHaveBeenCalled();
  });

  it('does nothing at all when the user already has a wallet', async () => {
    const svc = service();
    const repo = stubRepo(svc, { findWalletByUserId: vi.fn().mockResolvedValue({ ...WALLET }) });

    await svc.ensureWallet('user-1');

    expect(repo.beginTransaction).not.toHaveBeenCalled();
    expect(repo.createWalletIfAbsent).not.toHaveBeenCalled();
    expect(repo.insertLedgerTransaction).not.toHaveBeenCalled();
  });

  // The race that matters: two first-charges land together, both read "no
  // wallet", both try to open one. `ON CONFLICT (user_id) DO NOTHING` gives the
  // loser back no row, and the loser must then write NO grant — otherwise the
  // user is funded twice and nothing anywhere errors.
  it('writes no grant when it loses the insert race', async () => {
    const svc = service();
    const repo = stubRepo(svc, { createWalletIfAbsent: vi.fn().mockResolvedValue(null) });

    await svc.ensureWallet('user-1');

    expect(repo.insertLedgerTransaction).not.toHaveBeenCalled();
    expect(repo.commitTransaction).not.toHaveBeenCalled();
    expect(repo.rollbackTransaction).toHaveBeenCalled();
  });

  // Layer 3: the partial unique index (migration 0013). Belt to the insert's
  // braces — it catches a double grant written by any path, not just this one.
  it('swallows the unique violation from the one-grant-per-user index', async () => {
    const svc = service();
    const repo = stubRepo(svc, {
      insertLedgerTransaction: vi.fn().mockRejectedValue(
        Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' }),
      ),
    });

    await expect(svc.ensureWallet('user-1')).resolves.toBeUndefined();
    expect(repo.rollbackTransaction).toHaveBeenCalled();
    expect(repo.commitTransaction).not.toHaveBeenCalled();
  });

  it('still raises an error that is not a duplicate grant', async () => {
    const svc = service();
    stubRepo(svc, {
      insertLedgerTransaction: vi.fn().mockRejectedValue(new Error('connection terminated')),
    });

    await expect(svc.ensureWallet('user-1')).rejects.toThrow('connection terminated');
  });

  it('opens the wallet but writes no ledger row when the grant is switched off', async () => {
    process.env.STARTER_GRANT_CREDITS = '0';
    const svc = service();
    const repo = stubRepo(svc, {
      createWalletIfAbsent: vi.fn().mockResolvedValue({ ...WALLET, monthly_credits_remaining: 0 }),
    });

    await svc.ensureWallet('user-1');

    expect(repo.createWalletIfAbsent).toHaveBeenCalledWith('user-1', 0, expect.anything());
    // A zero-credit ledger entry would be a row that records nothing happening.
    expect(repo.insertLedgerTransaction).not.toHaveBeenCalled();
    expect(repo.commitTransaction).toHaveBeenCalled();
  });
});

describe('BillingRepository.createWalletIfAbsent', () => {
  it('inserts ON CONFLICT DO NOTHING, so a second caller gets null back', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const repo = new BillingRepository({ query } as never);

    const created = await repo.createWalletIfAbsent('user-1', 500);

    expect(created).toBeNull();
    const sql = String(query.mock.calls[0]![0]);
    // DO NOTHING, never DO UPDATE: `createWallet`'s DO UPDATE overwrites the
    // monthly balance, which for a grant would re-fund a user who had spent it.
    expect(sql).toContain('ON CONFLICT (user_id) DO NOTHING');
    expect(sql).not.toContain('DO UPDATE');
  });
});
