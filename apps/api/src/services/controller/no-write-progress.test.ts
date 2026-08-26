// Web run-4 (gen eee44259): a BUILD-VERIFY phase ran 34 minutes and ~$0.90
// chasing errors that were not there, then went quiet. The last `file_write`
// was 37 minutes before it stopped.
//
// Nothing in the watchdog family could see it, and every arm was working:
//
//   * `no_progress` — tool calls were flowing the entire time, so the stall
//     clock was reset continuously and never got near its budget.
//   * `tool_timeout` — each individual call returned quickly; the ceiling
//     bounds ONE call, not a sequence of them.
//   * `wallclock` — the turn was a motion build, so its ceiling was 45 min.
//     34 minutes fit inside it.
//   * `spend_cap` — $0.90 against a $2.50 cap.
//
// A reading loop and a repair loop are indistinguishable by activity. What
// separates them is that a repair eventually WRITES something, which is what
// this arm measures.

import { describe, it, expect, vi } from 'vitest';

import { SpendWatchdog, type BreachReason } from './spend-watchdog.js';

const MODEL = 'openrouter/deepseek/deepseek-v3';

interface Wd {
  wd: SpendWatchdog;
  breaches: BreachReason[];
  at: (ms: number) => void;
}

function makeWatchdog(over: Partial<ConstructorParameters<typeof SpendWatchdog>[0]> = {}): Wd {
  let t = 0;
  const breaches: BreachReason[] = [];
  const wd = new SpendWatchdog({
    model: MODEL,
    maxSpendUsd: 2.5,
    noProgressMs: 180_000,
    maxWallclockMs: 2_700_000, // the motion ceiling web run-4 ran under
    noWriteProgressMs: 600_000,
    now: () => t,
    onBreach: (reason) => breaches.push(reason),
    ...over,
  });
  wd.start();
  return {
    wd,
    breaches,
    at: (ms: number) => {
      t = ms;
    },
  };
}

describe('spend-watchdog no-write-progress arm', () => {
  it('reaps a turn that has been busy but has written nothing', () => {
    const { wd, breaches, at } = makeWatchdog();

    // Tool calls flowing the whole time — exactly web run-4's shape.
    for (let ms = 30_000; ms <= 570_000; ms += 30_000) {
      at(ms);
      wd.toolStarted(`t${ms}`);
      wd.toolFinished(`t${ms}`);
      wd.tick();
    }
    expect(breaches).toEqual([]);

    at(600_000);
    wd.tick();
    expect(breaches).toEqual(['no_write_progress']);
  });

  it('a write resets the clock — a productive repair loop is never touched', () => {
    const { wd, breaches, at } = makeWatchdog();

    at(550_000);
    wd.wrote();
    at(600_000);
    wd.tick();
    expect(breaches).toEqual([]);

    // ...and it fires 10 minutes after THAT write, not after the turn start.
    at(1_150_000);
    wd.tick();
    expect(breaches).toEqual(['no_write_progress']);
  });

  it('is armed from the turn start, so a turn that never writes at all is bounded', () => {
    const { wd, breaches, at } = makeWatchdog();
    at(600_000);
    wd.tick();
    expect(breaches).toEqual(['no_write_progress']);
  });

  it('an in-flight tool does NOT suppress it — that is the blind spot it exists to close', () => {
    const { wd, breaches, at } = makeWatchdog();

    // A long bash keeps `tool_timeout` as the governing arm and makes the ladder
    // return early. The write arm is checked above that on purpose.
    at(60_000);
    wd.toolStarted('long-bash');
    at(600_000);
    wd.tick();

    expect(breaches).toEqual(['no_write_progress']);
  });

  it('is OFF unless the turn asks for it (plan/audit turns write nothing by design)', () => {
    const { wd, breaches, at } = makeWatchdog({ noWriteProgressMs: 0 });
    at(5_000_000);
    wd.tick();
    // Only the wall clock, never the write arm.
    expect(breaches).toEqual(['wallclock']);
  });

  it('treats a non-numeric / negative budget as disabled rather than as instant death', () => {
    for (const bad of [undefined, -1, Number.NaN]) {
      const { wd, breaches, at } = makeWatchdog({ noWriteProgressMs: bad as number });
      // Keep the ordinary stall arm happy so only the write arm is in question.
      for (let ms = 60_000; ms <= 600_000; ms += 60_000) {
        at(ms);
        wd.progress();
        wd.tick();
      }
      expect(breaches).toEqual([]);
    }
  });

  it('yields to the spend cap — money first', () => {
    const { wd, breaches, at } = makeWatchdog({ maxSpendUsd: 0 });
    at(600_000);
    wd.tick();
    expect(breaches).toEqual(['spend_cap']);
  });

  it('fires at most once, like every other arm', () => {
    const { wd, breaches, at } = makeWatchdog();
    at(600_000);
    wd.tick();
    at(1_200_000);
    wd.tick();
    expect(breaches).toEqual(['no_write_progress']);
  });

  it('would have caught web run-4 at 10 minutes instead of 34', () => {
    const seen: BreachReason[] = [];
    const onBreach = vi.fn((reason: BreachReason) => {
      seen.push(reason);
    });
    let t = 0;
    const wd = new SpendWatchdog({
      model: MODEL,
      maxSpendUsd: 2.5,
      noProgressMs: 420_000, // motion stall budget
      maxWallclockMs: 2_700_000, // motion wall clock — 45 min
      noWriteProgressMs: 600_000,
      now: () => t,
      onBreach,
    });
    wd.start();

    // 34 minutes of continuous, productive-looking tool traffic and $0.90 spent.
    for (let ms = 15_000; ms <= 2_040_000; ms += 15_000) {
      t = ms;
      wd.toolStarted(`call-${ms}`);
      wd.toolFinished(`call-${ms}`);
      wd.tick();
      if (seen.length > 0) break;
    }

    expect(seen).toEqual(['no_write_progress']);
    // Under the OLD arms this ran to 34 min (2_040_000ms). Now it ends at 10.
    expect(t).toBeLessThanOrEqual(600_000);
  });
});
