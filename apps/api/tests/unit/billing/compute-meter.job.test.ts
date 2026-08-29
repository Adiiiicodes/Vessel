// The workspace compute meter (T110).
//
// What it has to get right, and what these tests pin:
//   • the interval is a grid on the UTC epoch, so every worker names it the same,
//   • one charge per running workspace per interval — a second tick inside the
//     same interval adds nothing,
//   • a stopped container is not billed,
//   • an empty wallet is a logged debt, not a stopped container.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

const { mockSvc } = vi.hoisted(() => ({
  mockSvc: { deductCreditsForAction: vi.fn() },
}));

vi.mock('../../../src/services/billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => mockSvc),
}));

import {
  runComputeMeter,
  intervalStartFor,
  computeIdempotencyKey,
} from '../../../src/services/billing/jobs/compute-meter.job.js';

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const WS_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WS_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function makeDb(rows: Array<{ workspace_id: string; user_id: string | null }>): {
  db: Pool;
  queries: string[];
} {
  const queries: string[] = [];
  const query = vi.fn(async (sql: string) => {
    queries.push(sql);
    return { rows, rowCount: rows.length };
  });
  return { db: { query } as unknown as Pool, queries };
}

const OK = {
  success: true,
  credits_deducted: 1,
  billed_via: 'monthly',
  monthly_used: 1,
  topup_used: 0,
  payg_used: 0,
  payg_multiplier: 1,
};

const savedEnv = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  process.env.COMPUTE_METER_INTERVAL_MINUTES = '15';
  process.env.COMPUTE_CREDITS_PER_INTERVAL = '1';
  mockSvc.deductCreditsForAction.mockResolvedValue(OK);
});
afterEach(() => {
  process.env = { ...savedEnv };
});

describe('intervalStartFor', () => {
  it('floors to the interval grid on the UTC epoch', () => {
    expect(intervalStartFor(new Date('2026-08-29T10:07:31.412Z'), 15)).toBe(
      '2026-08-29T10:00:00.000Z',
    );
    expect(intervalStartFor(new Date('2026-08-29T10:44:59.999Z'), 15)).toBe(
      '2026-08-29T10:30:00.000Z',
    );
  });

  it('gives two instants in one interval the SAME name', () => {
    // This is the whole idempotency scheme: two workers that booted minutes
    // apart must agree on the interval without talking to each other.
    const a = intervalStartFor(new Date('2026-08-29T10:00:00.001Z'), 2);
    const b = intervalStartFor(new Date('2026-08-29T10:01:59.999Z'), 2);
    expect(a).toBe(b);
    expect(a).toBe('2026-08-29T10:00:00.000Z');
  });

  it('gives the next interval a different name', () => {
    expect(intervalStartFor(new Date('2026-08-29T10:02:00.000Z'), 2)).toBe(
      '2026-08-29T10:02:00.000Z',
    );
  });
});

describe('computeIdempotencyKey', () => {
  it('names the workspace and the interval, in that order', () => {
    expect(computeIdempotencyKey(WS_A, '2026-08-29T10:00:00.000Z')).toBe(
      `compute:${WS_A}:2026-08-29T10:00:00.000Z`,
    );
  });
});

describe('runComputeMeter', () => {
  it('charges each running workspace once, keyed by workspace and interval', async () => {
    const { db } = makeDb([
      { workspace_id: WS_A, user_id: USER_A },
      { workspace_id: WS_B, user_id: USER_B },
    ]);

    const report = await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:07:00.000Z'));

    expect(report).toMatchObject({
      intervalStart: '2026-08-29T10:00:00.000Z',
      candidates: 2,
      charged: 2,
      replayed: 0,
      unpaid: 0,
      failed: 0,
      creditsCharged: 2,
    });
    expect(mockSvc.deductCreditsForAction).toHaveBeenCalledTimes(2);

    const [userId, body, internal] = mockSvc.deductCreditsForAction.mock.calls[0]!;
    expect(userId).toBe(USER_A);
    expect(body).toEqual({ action_type: 'compute_minutes', project_id: WS_A });
    expect(internal.idempotencyKey).toBe(`compute:${WS_A}:2026-08-29T10:00:00.000Z`);
    expect(internal.reference).toEqual({ type: 'workspace', id: WS_A });
    expect(internal.metadata).toEqual({
      interval_start: '2026-08-29T10:00:00.000Z',
      interval_minutes: 15,
    });
    // No run, and no cost inputs. Rent is not work a run did.
    expect(body).not.toHaveProperty('generation_id');
    expect(body).not.toHaveProperty('cost_inputs');
  });

  it('asks only for RUNNING containers — a stopped one is not billed', async () => {
    const { db, queries } = makeDb([]);
    await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:07:00.000Z'));
    expect(queries[0]).toContain("pc.status = 'running'");
    expect(mockSvc.deductCreditsForAction).not.toHaveBeenCalled();
  });

  it('adds nothing on a second tick inside the same interval', async () => {
    const { db } = makeDb([{ workspace_id: WS_A, user_id: USER_A }]);

    const first = await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:00:30.000Z'));
    expect(first).toMatchObject({ charged: 1, replayed: 0, creditsCharged: 1 });

    // The deduction's own probe replays; the meter reports it as replayed and
    // adds no credits. The key it sent is identical, which is why.
    mockSvc.deductCreditsForAction.mockResolvedValue({
      ...OK,
      already_deducted: true,
      credits_deducted: 1,
      monthly_used: 0,
    });
    const second = await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:14:59.000Z'));
    expect(second).toMatchObject({ charged: 0, replayed: 1, creditsCharged: 0 });

    const keys = mockSvc.deductCreditsForAction.mock.calls.map(
      (c: unknown[]) => (c[2] as { idempotencyKey: string }).idempotencyKey,
    );
    expect(keys[0]).toBe(keys[1]);
  });

  it('charges again once the interval rolls over', async () => {
    const { db } = makeDb([{ workspace_id: WS_A, user_id: USER_A }]);
    await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:14:00.000Z'));
    await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:15:00.000Z'));
    const keys = mockSvc.deductCreditsForAction.mock.calls.map(
      (c: unknown[]) => (c[2] as { idempotencyKey: string }).idempotencyKey,
    );
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).toContain('10:15:00.000Z');
  });

  it('logs an unpayable interval as a debt and stops nothing', async () => {
    const { db } = makeDb([{ workspace_id: WS_A, user_id: USER_A }]);
    mockSvc.deductCreditsForAction.mockResolvedValue({
      success: false,
      credits_deducted: 0,
      billed_via: 'monthly',
      error_code: 'NOT_ENOUGH_CREDITS',
    });

    const report = await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:07:00.000Z'));

    expect(report).toMatchObject({ charged: 0, unpaid: 1, creditsCharged: 0 });
    const warned = vi
      .mocked(fakeLogger.warn)
      .mock.calls.find((c) => c[1] === 'compute_charge_unpaid');
    expect(warned).toBeDefined();
    expect(warned![0]).toMatchObject({
      workspace_id: WS_A,
      credits_owed: 1,
      error_code: 'NOT_ENOUGH_CREDITS',
    });
  });

  it('keeps going when one workspace throws', async () => {
    const { db } = makeDb([
      { workspace_id: WS_A, user_id: USER_A },
      { workspace_id: WS_B, user_id: USER_B },
    ]);
    mockSvc.deductCreditsForAction
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(OK);

    const report = await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:07:00.000Z'));

    expect(report).toMatchObject({ failed: 1, charged: 1 });
  });

  it('skips a container whose owner cannot be resolved', async () => {
    const { db } = makeDb([{ workspace_id: WS_A, user_id: null }]);
    const report = await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:07:00.000Z'));
    expect(mockSvc.deductCreditsForAction).not.toHaveBeenCalled();
    expect(report).toMatchObject({ candidates: 1, charged: 0 });
  });

  it('is OFF at zero, and does not even query', async () => {
    process.env.COMPUTE_METER_INTERVAL_MINUTES = '0';
    const { db, queries } = makeDb([{ workspace_id: WS_A, user_id: USER_A }]);
    const report = await runComputeMeter(db, fakeLogger);
    expect(queries).toHaveLength(0);
    expect(report).toMatchObject({ candidates: 0, charged: 0, intervalStart: '' });

    process.env.COMPUTE_METER_INTERVAL_MINUTES = '15';
    process.env.COMPUTE_CREDITS_PER_INTERVAL = '0';
    const off = await runComputeMeter(db, fakeLogger);
    expect(off).toMatchObject({ candidates: 0, charged: 0 });
    expect(mockSvc.deductCreditsForAction).not.toHaveBeenCalled();
  });

  it('carries the configured interval into the key and the metadata', async () => {
    process.env.COMPUTE_METER_INTERVAL_MINUTES = '2';
    const { db } = makeDb([{ workspace_id: WS_A, user_id: USER_A }]);
    await runComputeMeter(db, fakeLogger, new Date('2026-08-29T10:07:30.000Z'));
    const [, , internal] = mockSvc.deductCreditsForAction.mock.calls[0]!;
    expect(internal.idempotencyKey).toBe(`compute:${WS_A}:2026-08-29T10:06:00.000Z`);
    expect(internal.metadata.interval_minutes).toBe(2);
  });
});
