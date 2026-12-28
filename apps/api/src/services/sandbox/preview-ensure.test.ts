// The recovery ladder, with fake actions and a fake clock (ported from v2).
import { describe, expect, it } from 'vitest';
import {
  ensurePreviewReady,
  nextRung,
  type EnsureDeps,
  type EnsureLaneId,
  type EnsureRungEvent,
  type LaneVerdict,
} from './preview-ensure.js';

const OK: LaneVerdict = { status: 'ok' };
const down: LaneVerdict = { status: 'failed', reason: 'GET / did not answer', kind: 'serving' };
const unregistered: LaneVerdict = { status: 'failed', reason: 'state: port is not registered', kind: 'state' };

interface World {
  deps: EnsureDeps;
  log: string[];
  events: EnsureRungEvent[];
  maxInFlight: () => number;
}

/** Fake lane world: `verdicts[lane]` is consumed one per verify; the last one repeats. Every action is logged in order. */
function world(verdicts: Partial<Record<EnsureLaneId, LaneVerdict[]>>, extra: Partial<EnsureDeps> = {}): World {
  const log: string[] = [];
  const events: EnsureRungEvent[] = [];
  const queues = new Map<string, LaneVerdict[]>(Object.entries(verdicts).map(([k, v]) => [k, [...v]]));
  let clock = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const track = async <T>(name: string, fn: () => T, cost = 0): Promise<T> => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    log.push(name);
    await Promise.resolve();
    clock += cost;
    inFlight -= 1;
    return fn();
  };
  const deps: EnsureDeps = {
    verify: (lane) =>
      track(`verify:${lane}`, () => {
        const q = queues.get(lane) ?? [OK];
        return (q.length > 1 ? q.shift() : q[0]) ?? OK;
      }),
    register: (lane) => track(`register:${lane}`, () => undefined),
    restart: (lane) => track(`restart:${lane}`, () => undefined, 1_000),
    rebuild: (lane) => track(`rebuild:${lane}`, () => undefined, 1_000),
    onRung: (e) => events.push(e),
    now: () => clock,
    ...extra,
  };
  return { deps, log, events, maxInFlight: () => maxInFlight };
}

const run = (w: World, over: Partial<Parameters<typeof ensurePreviewReady>[0]> = {}): ReturnType<typeof ensurePreviewReady> =>
  ensurePreviewReady({ lanes: ['web'], deps: w.deps, budgetMs: 480_000, ...over });

describe('nextRung (the pure plan)', () => {
  const base = { notBootable: false, maxRung: 3 as const };
  it('registers only for a state verdict; a dead server goes straight to the restart', () => {
    expect(nextRung({ ...base, rung: 0, kind: 'state' })).toEqual({ rung: 1, action: 'register' });
    expect(nextRung({ ...base, rung: 0, kind: 'serving' })).toEqual({ rung: 2, action: 'restart' });
  });
  it('climbs restart then rebuild, and stops at rung 3: there is no model repair rung', () => {
    expect(nextRung({ ...base, rung: 1, kind: 'state' })).toEqual({ rung: 2, action: 'restart' });
    expect(nextRung({ ...base, rung: 2, kind: 'serving' })).toEqual({ rung: 3, action: 'rebuild' });
    expect(nextRung({ ...base, rung: 3, kind: 'serving' })).toBeNull();
  });
  it('honours maxRung and an unbootable workspace', () => {
    expect(nextRung({ ...base, rung: 2, kind: 'serving', maxRung: 2 })).toBeNull();
    expect(nextRung({ ...base, rung: 0, kind: 'serving', maxRung: 0 })).toBeNull();
    expect(nextRung({ ...base, rung: 2, kind: 'serving', notBootable: true })).toBeNull();
    // A defect is never climbed for, from any rung: no restart fixes source.
    for (const rung of [0, 1, 2] as const) expect(nextRung({ ...base, rung, kind: 'defect' })).toBeNull();
  });
});

describe('ensurePreviewReady ladder', () => {
  it('rung 0: a lane that verifies is left alone', async () => {
    const w = world({ web: [OK] });
    const res = await run(w);
    expect(res).toMatchObject({ ok: true, lanes: [{ lane: 'web', ok: true, rung: 0, reason: null }] });
    expect(w.log).toEqual(['verify:web']);
  });

  it('a defect verdict stops the ladder at rung 0 with its reason: nothing is registered, restarted or rebuilt', async () => {
    const w = world({ web: [{ status: 'failed', reason: 'GET / answered 500', kind: 'defect' }] });
    const res = await run(w);
    expect(res.lanes[0]).toEqual({ lane: 'web', ok: false, rung: 0, reason: 'GET / answered 500' });
    expect(w.log).toEqual(['verify:web']);
  });

  it('rung 1: re-registers when only the proxy state is wrong, without touching the server', async () => {
    const w = world({ web: [unregistered, OK] });
    const res = await run(w);
    expect(res.lanes[0]).toMatchObject({ ok: true, rung: 1 });
    expect(w.log).toEqual(['verify:web', 'register:web', 'verify:web']);
  });

  it('rung 1 is skipped for a dead server (registering a dead port frames a dead upstream), and rung 2 restarts it', async () => {
    const w = world({ web: [down, OK] });
    const res = await run(w);
    expect(res.lanes[0]).toMatchObject({ ok: true, rung: 2 });
    expect(w.log).toEqual(['verify:web', 'restart:web', 'verify:web']);
  });

  it('a restart that leaves the lane unregistered is followed by a register at the same rung', async () => {
    const w = world({ web: [down, unregistered, OK] });
    const res = await run(w);
    expect(res.lanes[0]).toMatchObject({ ok: true, rung: 2 });
    expect(w.log).toEqual(['verify:web', 'restart:web', 'verify:web', 'register:web', 'verify:web']);
  });

  it('rung 3: a clobbered dist survives a restart and is fixed by the clean rebuild', async () => {
    const w = world({ web: [down, down, OK] });
    const res = await run(w);
    expect(res.lanes[0]).toMatchObject({ ok: true, rung: 3 });
    expect(w.log).toEqual(['verify:web', 'restart:web', 'verify:web', 'rebuild:web', 'verify:web']);
  });

  it('exhaustion: stops after the rebuild and reports the concrete reason, never a model turn', async () => {
    const w = world({ web: [down] });
    const res = await run(w);
    expect(res).toMatchObject({ ok: false, lanes: [{ ok: false, rung: 3, reason: 'GET / did not answer' }] });
    expect(w.log).toEqual(['verify:web', 'restart:web', 'verify:web', 'rebuild:web', 'verify:web']);
  });

  it('a workspace with no dev-server strategy is not rebuilt after the restart says so', async () => {
    const unbootable = new Error('nothing to boot');
    const w = world({ web: [down] }, {
      restart: async () => { w.log.push('restart:web'); throw unbootable; },
      isNotBootable: (e) => e === unbootable,
    });
    const res = await run(w);
    expect(res.lanes[0]).toMatchObject({ ok: false, rung: 2 });
    expect(w.log).not.toContain('rebuild:web');
  });

  it('a throwing action or verify is a failed rung, never a throw out of the ladder', async () => {
    const w = world({}, {
      verify: async () => { throw new Error('probe exploded'); },
      restart: async () => { throw new Error('boot exploded'); },
    });
    const res = await run(w);
    expect(res.ok).toBe(false);
    expect(res.lanes[0]?.reason).toContain('verification threw: probe exploded');
  });

  it('reports each rung with its action and outcome', async () => {
    const w = world({ web: [down, OK] });
    await run(w);
    expect(w.events).toMatchObject([
      { rung: 0, action: 'verify', ok: false, reason: 'GET / did not answer' },
      { rung: 2, action: 'restart', ok: true },
    ]);
  });
});

describe('budget, abort and lanes', () => {
  it('budget exhaustion stops before the next rung', async () => {
    const w = world({ web: [down] });
    const res = await run(w, { budgetMs: 500 });
    // The restart (1 s) spends the budget; the rebuild never starts.
    expect(res).toMatchObject({ ok: false, budgetExhausted: true });
    expect(w.log).toEqual(['verify:web', 'restart:web', 'verify:web']);
    expect(res.lanes[0]?.reason).toContain('ensure budget is spent');
  });

  it('a budget that is already spent still verifies every lane once (rung 0 is free)', async () => {
    const w = world({ web: [OK], mobile: [OK] });
    const res = await run(w, { lanes: ['web', 'mobile'], budgetMs: 0 });
    expect(res.ok).toBe(true);
    expect(w.log).toEqual(['verify:web', 'verify:mobile']);
  });

  it('abort stops the ladder at the next rung boundary', async () => {
    let aborted = false;
    const w = world({ web: [down] }, { aborted: () => aborted });
    const restart = w.deps.restart.bind(w.deps);
    w.deps.restart = async (lane) => { await restart(lane); aborted = true; };
    const res = await run(w);
    expect(res.lanes[0]).toMatchObject({ ok: false, rung: 2, reason: 'aborted' });
    expect(w.log).not.toContain('rebuild:web');
  });

  it('lanes run serially, in the order given, never concurrently', async () => {
    const w = world({ web: [down, OK], mobile: [down, OK] });
    await run(w, { lanes: ['web', 'mobile'] });
    expect(w.log).toEqual(['verify:web', 'restart:web', 'verify:web', 'verify:mobile', 'restart:mobile', 'verify:mobile']);
    expect(w.maxInFlight()).toBe(1);
  });

  it('after one lane fails the later lanes are only verified, not spent on', async () => {
    const w = world({ web: [down], mobile: [down] });
    const res = await run(w, { lanes: ['web', 'mobile'] });
    expect(res.ok).toBe(false);
    expect(w.log.filter((l) => l.endsWith(':mobile'))).toEqual(['verify:mobile']);
  });
});
