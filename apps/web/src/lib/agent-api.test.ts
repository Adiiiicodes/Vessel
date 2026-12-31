/**
 * MONEY, AND THE PARSE THAT MUST NOT HAPPEN.
 *
 * `runs.cost_usd` is a `NUMERIC` summed from `llm_call_events`, and § 5.4 of
 * the stream contract sends it as a decimal STRING with the instruction not to
 * `parseFloat` it. Everything below is about keeping that promise: the reader
 * hands the characters through untouched, and the formatter rounds them with
 * string arithmetic, so the figure on the screen is a function of what the API
 * sent and of nothing else.
 *
 * The rest of the file is the leniency `agent-api.ts` exists for — the run
 * route describes `intent` as an object and the turn route echoes it as a
 * string, and the two token shapes (the contract's flat one, the engine's
 * nested `cache` pair) both have to read.
 */

import { describe, expect, it } from 'vitest';

import { formatUsd, toRun, toTokens } from './agent-api';

describe('formatUsd', () => {
  it('rounds a decimal string without ever making it a number', () => {
    expect(formatUsd('0.041234')).toBe('$0.0412');
    expect(formatUsd('1.0422')).toBe('$1.0422');
    expect(formatUsd('0.0079')).toBe('$0.0079');
    expect(formatUsd('0.000000')).toBe('$0.0000');
  });

  it('rounds half up, and carries across the decimal point', () => {
    expect(formatUsd('0.00005')).toBe('$0.0001');
    expect(formatUsd('0.99999')).toBe('$1.0000');
    expect(formatUsd('9.99999')).toBe('$10.0000');
  });

  it('keeps precision a float would have lost', () => {
    // The point of the exercise. `Number('0.1').toFixed(20)` is
    // 0.10000000000000000555…; the string is 0.1 and stays 0.1.
    expect(formatUsd('0.1', 20)).toBe('$0.10000000000000000000');
    // Twenty-eight significant figures, which is well past a double.
    expect(formatUsd('1234.5678901234567890123456', 22)).toBe(
      '$1,234.5678901234567890123456',
    );
  });

  it('groups thousands and keeps a sign', () => {
    expect(formatUsd('12345.6789')).toBe('$12,345.6789');
    expect(formatUsd('-0.5')).toBe('-$0.5000');
    expect(formatUsd('7', 2)).toBe('$7.00');
    expect(formatUsd('0.5', 0)).toBe('$1');
  });

  it('answers null rather than a wrong number', () => {
    // A wrong figure is worse than an absent one: the absent one is visibly
    // absent, and the card says it is showing an estimate instead.
    expect(formatUsd(null)).toBeNull();
    expect(formatUsd(undefined)).toBeNull();
    expect(formatUsd('')).toBeNull();
    expect(formatUsd('null')).toBeNull();
    expect(formatUsd('$1.20')).toBeNull();
    expect(formatUsd('1e-7')).toBeNull();
    expect(formatUsd(Number.NaN)).toBeNull();
  });

  it('takes a number when that is all there is, and says so honestly', () => {
    // The estimate off the stream IS a JSON number, and it is formatted the
    // same way after the shortest round-trip through `toFixed`.
    expect(formatUsd(0.0123)).toBe('$0.0123');
    expect(formatUsd(1.0422)).toBe('$1.0422');
  });
});

describe('toRun', () => {
  it('keeps costUsd as the string the API sent', () => {
    const run = toRun({ id: 'r1', status: 'succeeded', costUsd: '0.041234' });
    expect(run?.costUsd).toBe('0.041234');
    expect(typeof run?.costUsd).toBe('string');
  });

  it('reads the intent out of the object § 5.4 actually sends', () => {
    expect(toRun({ id: 'r1', intent: { kind: 'refine', source: 'thread_turn' } })?.intent).toBe(
      'refine',
    );
    // …and out of the bare string `POST /threads/:id/turns` echoes back.
    expect(toRun({ id: 'r1', intent: 'build' })?.intent).toBe('build');
  });

  it('reads the error whether it is a string or an object', () => {
    expect(toRun({ id: 'r1', error: { message: 'the turn timed out' } })?.error).toBe(
      'the turn timed out',
    );
  });

  it('carries the persisted failure and post-turn report', () => {
    const run = toRun({
      id: 'r1',
      status: 'failed',
      termination_reason: 'timed_out',
      failure: { code: 'timed_out', title: 'The turn ran too long', detail: 'Try again.', action: 'retry', incidentId: 'i1' },
      postTurn: { timedOut: true },
    });
    expect(run?.failure).toEqual({
      code: 'timed_out',
      title: 'The turn ran too long',
      detail: 'Try again.',
      action: 'retry',
      incidentId: 'i1',
    });
    expect(run?.postTurn).toEqual({ timedOut: true });
    expect(run?.terminationReason).toBe('timed_out');
  });

  it('is null without an id — there is no run to talk about', () => {
    expect(toRun({ status: 'running' })).toBeNull();
    expect(toRun(null)).toBeNull();
  });
});

describe('toTokens', () => {
  it('reads the flat contract shape', () => {
    expect(
      toTokens({ input: 1_200, output: 300, reasoning: 4, cacheRead: 40, cacheWrite: 2 }),
    ).toEqual({ input: 1_200, output: 300, reasoning: 4, cacheRead: 40, cacheWrite: 2 });
  });

  it("reads the engine's nested cache pair", () => {
    expect(
      toTokens({ input: 15_446, output: 2_197, cache: { read: 2_179_928, write: 0 } }),
    ).toEqual({
      input: 15_446,
      output: 2_197,
      reasoning: 0,
      cacheRead: 2_179_928,
      cacheWrite: 0,
    });
  });

  it('is null when nothing was measured, rather than a row of zeros', () => {
    // "No usage recorded" and "used no tokens" are different facts, and a
    // zeroed block would report the second when it means the first.
    expect(toTokens(undefined)).toBeNull();
    expect(toTokens({})).toBeNull();
  });
});
