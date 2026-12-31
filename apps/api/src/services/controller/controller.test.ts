// Unit tests for the Astra Controller drive layer (event-map, spend-watchdog,
// session driver). These run without a container — the driver is exercised
// against a scripted fake client. The full container integration is Part B.

import { describe, it, expect, vi } from 'vitest';
import { mapAstraEvent } from './event-map.js';
import { SpendWatchdog, priceTokens, rateFor, RATES } from './spend-watchdog.js';
import { runAstraOverHttp } from './session.js';
import type { OpencodeClient } from './opencode-client.js';
import type { AstraEvent, AstraRunSpec } from './types.js';

describe('event-map', () => {
  it('maps reasoning → agent_progress (thinking feed)', () => {
    const ev: AstraEvent = {
      type: 'message.part.updated',
      properties: { part: { type: 'reasoning', text: 'let me think' } },
    };
    const out = mapAstraEvent(ev);
    expect(out).toHaveLength(1);
    expect(out[0]!.eventName).toBe('agent_progress');
    expect((JSON.parse(out[0]!.data) as { data: { thinking: string } }).data.thinking).toBe('let me think');
  });

  it('maps a completed write tool → tool_call + file_write', () => {
    const ev: AstraEvent = {
      type: 'message.part.updated',
      properties: {
        part: { type: 'tool', tool: 'write', state: { status: 'completed', input: { filePath: 'index.html' } } },
      },
    };
    const out = mapAstraEvent(ev);
    const names = out.map((m) => m.eventName);
    expect(names).toEqual(['tool_call', 'file_write']);
    expect((JSON.parse(out[1]!.data) as { data: { path: string } }).data.path).toBe('index.html');
  });

  it('maps step-finish → cost_update', () => {
    const ev: AstraEvent = {
      type: 'message.part.updated',
      properties: { part: { type: 'step-finish', tokens: { input: 10 }, cost: 0.001 } },
    };
    const out = mapAstraEvent(ev);
    expect(out[0]!.eventName).toBe('cost_update');
  });

  it('does not forward boot noise / terminal lifecycle', () => {
    for (const type of ['plugin.added', 'session.status', 'session.idle', 'message.part.delta']) {
      expect(mapAstraEvent({ type, properties: {} })).toEqual([]);
    }
  });

  /**
   * session.error — the arm that put a red "Unknown error" row in the UI of two
   * VPS runs that then went on to FINISH.
   *
   * Two defects, and the tests are split so a regression names which one came
   * back: the message never reached the field the frontend reads, and an
   * ABORT (a watchdog or a user pressing Stop) was reported as an agent
   * failure. `agent_error` is in the route's ERROR_EVENTS set, so the second
   * one also decided whether a completed generation was persisted as errored.
   */
  describe('session.error', () => {
    /** The event the frontend actually renders, parsed. */
    function mapError(properties: Record<string, unknown>): { message?: string } | undefined {
      const out = mapAstraEvent({ type: 'session.error', properties });
      if (out.length === 0) return undefined;
      return JSON.parse(out[0]!.data) as { message?: string };
    }

    it('hoists a real message to where the frontend looks', () => {
      // streamEventUtils.ts reads `data.message` and falls back to the literal
      // string "Unknown error" — so an unflattened payload is indistinguishable
      // from no information at all.
      expect(mapError({ error: { message: 'openrouter 402: insufficient credit' } })?.message).toBe(
        'openrouter 402: insufficient credit',
      );
    });

    it('reads every payload shape opencode has been seen to emit', () => {
      expect(mapError({ error: 'boom' })?.message).toBe('boom');
      expect(mapError({ error: { data: { message: 'nested' } } })?.message).toBe('nested');
      expect(mapError({ message: 'top level' })?.message).toBe('top level');
      // Falling back to the NAME still beats "Unknown error".
      expect(mapError({ error: { name: 'ProviderAuthError' } })?.message).toBe('ProviderAuthError');
    });

    it('reads the DOUBLE-NESTED shape a real OpenRouter failure arrives in', () => {
      // Measured on the VPS 2026-08-15 — the provider timeout that put an
      // "Unknown error" row in the UI of a run that kept going. The first
      // version of the extractor missed exactly this shape and returned '',
      // so the fix did not fix the case it was written for.
      expect(
        mapError({
          error: { error: { code: 504, message: 'error code: 524\n', metadata: { error_type: 'timeout' } } },
        })?.message,
      ).toBe('error code: 524');
    });

    it('DROPS an abort — a cancelled turn is not a failed one', () => {
      // Generation 996d1090's entire log contained exactly one ERROR line, and
      // it was the watchdog cancelling the turn.
      for (const p of [
        { error: 'Aborted' },
        { error: { message: 'AbortError' } },
        { error: { message: 'The operation was aborted' } },
        { error: 'cancelled' },
      ]) {
        expect(mapAstraEvent({ type: 'session.error', properties: p })).toEqual([]);
      }
    });

    it('still reports a REAL error whose text merely mentions aborting', () => {
      // The regression this guards: a substring sweep for "abort" would swallow
      // a genuine provider failure, and a silently-dropped failure is far worse
      // than a spurious error row.
      const msg = 'aborted after 3 retries: 502 from openrouter';
      expect(mapError({ error: { message: msg } })?.message).toBe(msg);
    });

    it('still emits an event when the payload carries no text at all', () => {
      // Degrades to the frontend's own fallback rather than vanishing: an error
      // we cannot describe is still an error the user should see.
      expect(mapError({ error: {} })?.message).toBe('');
    });
  });
});

describe('spend-watchdog pricing', () => {
  it('reproduces the Phase-0 spike cost exactly', () => {
    const rate = RATES['openrouter/deepseek/deepseek-v4-pro']!;
    const cost = priceTokens(
      { input: 12699, output: 152, reasoning: 15, cache: { read: 0, write: 0 } },
      rate,
    );
    // 12699 × $1.30/M + (152+15) × $2.60/M, at the 2026-12-31 v4-pro rate.
    expect(cost).toBeCloseTo(0.0169429, 8);
  });

  it('fails closed on an unknown model (expensive default)', () => {
    const { known } = rateFor('openrouter/unknown/model');
    expect(known).toBe(false);
  });

  it('trips the spend cap and fires onBreach once', () => {
    const breaches: string[] = [];
    const wd = new SpendWatchdog({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      maxSpendUsd: 0.001,
      noProgressMs: 999_999,
      maxWallclockMs: 999_999,
      onBreach: (r) => breaches.push(r),
      now: () => 0,
    });
    wd.start();
    wd.addStep({ input: 100_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    wd.addStep({ input: 100_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    expect(breaches).toEqual(['spend_cap']);
  });

  it('trips the no-progress watchdog via injected clock', () => {
    let t = 0;
    const breaches: string[] = [];
    const wd = new SpendWatchdog({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      maxSpendUsd: 999,
      noProgressMs: 1000,
      maxWallclockMs: 999_999,
      onBreach: (r) => breaches.push(r),
      now: () => t,
    });
    wd.start();
    t = 1500; // 1.5s with no progress
    wd.tick();
    expect(breaches).toEqual(['no_progress']);
  });
});

// WIND-DOWN. Breaching the cap kills the turn outright and the caller keeps
// whatever was on disk at that instant — so a run that spent its last cent
// half-way through writing a section shipped an app in a state nobody designed.
// This arm is the early warning that lets the caller stop opening new fronts
// while there is still budget left to land the build.
describe('spend-watchdog wind-down', () => {
  function makeWd(over: {
    maxSpendUsd?: number;
    winddownRatio?: number | undefined;
    onWinddown?: ((d: { spentUsd: number; maxSpendUsd: number }) => void) | undefined;
  }): SpendWatchdog {
    return new SpendWatchdog({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      maxSpendUsd: over.maxSpendUsd ?? 1,
      noProgressMs: 999_999,
      maxWallclockMs: 999_999,
      winddownRatio: over.winddownRatio,
      ...(over.onWinddown ? { onWinddown: over.onWinddown } : {}),
      onBreach: () => undefined,
      now: () => 0,
    });
  }

  it('fires once when spend crosses the ratio, and does not breach', () => {
    const fired: number[] = [];
    // 200k input tokens on this model prices well under $1 but over 10% of it.
    const wd = makeWd({ maxSpendUsd: 1, winddownRatio: 0.0001, onWinddown: (d) => fired.push(d.spentUsd) });
    wd.start();
    wd.addStep({ input: 100_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    wd.addStep({ input: 100_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    expect(fired).toHaveLength(1);
    expect(wd.inWinddown).toBe(true);
    expect(wd.breachReason).toBeNull();
  });

  it('never fires when no ratio is configured', () => {
    // Absent config must leave behaviour exactly as it was before this existed.
    const fired: number[] = [];
    const wd = makeWd({ maxSpendUsd: 1, winddownRatio: undefined, onWinddown: (d) => fired.push(d.spentUsd) });
    wd.start();
    wd.addStep({ input: 500_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    expect(fired).toEqual([]);
    expect(wd.inWinddown).toBe(false);
  });

  it('ignores a nonsense ratio rather than disabling itself invisibly', () => {
    // A NaN threshold makes `spent >= NaN` false forever, which would silently
    // switch the arm off. Out-of-range values must be rejected at construction.
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      const fired: number[] = [];
      const wd = makeWd({ maxSpendUsd: 1, winddownRatio: bad, onWinddown: (d) => fired.push(d.spentUsd) });
      wd.start();
      wd.addStep({ input: 500_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
      expect(fired, `ratio ${String(bad)}`).toEqual([]);
    }
  });

  it('still signals wind-down when one step blows past both thresholds', () => {
    // The caller's "start nothing new" decision is just as valid after the fact,
    // so a single huge step must not skip straight to the breach in silence.
    const fired: number[] = [];
    const breaches: string[] = [];
    const wd = new SpendWatchdog({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      maxSpendUsd: 0.001,
      noProgressMs: 999_999,
      maxWallclockMs: 999_999,
      winddownRatio: 0.8,
      onWinddown: (d) => fired.push(d.spentUsd),
      onBreach: (r) => breaches.push(r),
      now: () => 0,
    });
    wd.start();
    wd.addStep({ input: 1_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    expect(fired).toHaveLength(1);
    expect(breaches).toEqual(['spend_cap']);
  });
});

// An in-flight tool call is LIVENESS, not silence. Production 05:13 IST (gen
// 44e9307b): one bash tool call (Metro bundling a large monorepo) ran >3 min,
// emitted a single `running` tool part and then nothing, and the no-progress arm
// killed a perfectly healthy engine at $0.134 with reason `no_progress`.
describe('spend-watchdog tool-execution liveness', () => {
  function makeWatchdog(
    breaches: string[],
    now: () => number,
    over: { noProgressMs?: number; toolExecutionMs?: number; maxSpendUsd?: number } = {},
  ): SpendWatchdog {
    const wd = new SpendWatchdog({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      maxSpendUsd: over.maxSpendUsd ?? 999,
      noProgressMs: over.noProgressMs ?? 1_000,
      maxWallclockMs: 999_999_999,
      toolExecutionMs: over.toolExecutionMs ?? 10_000,
      onBreach: (r) => breaches.push(r),
      now,
    });
    wd.start();
    return wd;
  }

  it('does not breach no_progress while a tool is still executing', () => {
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.toolStarted('ses_1:call_bash');
    t = 9_000; // 9x the stall budget of pure silence — but the tool is running
    wd.tick();
    expect(breaches).toEqual([]);
    expect(wd.inflightToolCount).toBe(1);
  });

  it('resumes normal no-progress accounting once the tool completes', () => {
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.toolStarted('ses_1:call_bash');
    t = 5_000;
    wd.toolFinished('ses_1:call_bash'); // completion is itself progress
    expect(wd.inflightToolCount).toBe(0);
    t = 5_900;
    wd.tick();
    expect(breaches).toEqual([]); // 900ms since completion — under budget
    t = 6_000;
    wd.tick();
    expect(breaches).toEqual(['no_progress']); // stall arm is live again
  });

  it('reaps a hung tool at the tool-execution ceiling', () => {
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.toolStarted('ses_1:call_bash');
    t = 9_999;
    wd.tick();
    expect(breaches).toEqual([]);
    t = 10_000;
    wd.tick();
    expect(breaches).toEqual(['tool_timeout']);
  });

  it('does not let a re-emitted running part push the ceiling forward', () => {
    // opencode re-emits the same part on every state change; refreshing the
    // start clock each time would make the ceiling unreachable forever.
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.toolStarted('ses_1:call_bash');
    t = 5_000;
    wd.toolStarted('ses_1:call_bash');
    t = 10_000;
    wd.tick();
    expect(breaches).toEqual(['tool_timeout']);
  });

  it('measures the ceiling from the OLDEST concurrent tool', () => {
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.toolStarted('ses_1:call_a');
    t = 4_000;
    wd.toolStarted('ses_1:call_b');
    t = 10_000;
    wd.tick();
    expect(breaches).toEqual(['tool_timeout']); // call_a has been in flight 10s
  });

  it('clamps a tool ceiling below the stall budget up to it', () => {
    // A shorter tool ceiling would reap a long tool EARLIER than the arm it
    // exists to relax — misconfiguration must not re-create the bug.
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t, { noProgressMs: 1_000, toolExecutionMs: 100 });
    wd.toolStarted('ses_1:call_bash');
    t = 999;
    wd.tick();
    expect(breaches).toEqual([]);
    t = 1_000;
    wd.tick();
    expect(breaches).toEqual(['tool_timeout']);
  });

  it('still enforces the spend cap while a tool is in flight', () => {
    // Liveness relaxes TIME, never money.
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => 0, { maxSpendUsd: 0.001 });
    wd.toolStarted('ses_1:call_bash');
    wd.addStep({ input: 100_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    wd.addStep({ input: 100_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    expect(breaches).toEqual(['spend_cap']);
  });
});

// A tool call blocked on a permission ask is reported as `running` exactly like
// a real execution, so it used to inherit the tool-execution ceiling and buy a
// deadlocked turn 15 minutes of silence. Generation 70db5940 (2026-08-03) spent
// 12m06s there without a single breach and was ended only by its container being
// destroyed. Blocked is not busy.
describe('spend-watchdog blocked-on-permission arm', () => {
  function makeWatchdog(
    breaches: string[],
    now: () => number,
    over: { noProgressMs?: number; toolExecutionMs?: number; permissionAskMs?: number } = {},
  ): SpendWatchdog {
    const wd = new SpendWatchdog({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      maxSpendUsd: 999,
      noProgressMs: over.noProgressMs ?? 10_000,
      maxWallclockMs: 999_999_999,
      toolExecutionMs: over.toolExecutionMs ?? 900_000,
      permissionAskMs: over.permissionAskMs ?? 1_000,
      onBreach: (r) => breaches.push(r),
      now,
    });
    wd.start();
    return wd;
  }

  it('reaps a tool blocked on an unanswered ask instead of granting it the tool ceiling', () => {
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.toolStarted('ses_1:call_read'); // opencode reports the blocked call `running`
    wd.permissionBlocked('per_deadlock');
    expect(wd.blockedAskCount).toBe(1);
    t = 999;
    wd.tick();
    expect(breaches).toEqual([]);
    t = 1_000;
    wd.tick();
    // `permission_unanswered`, NOT `tool_timeout`: the turn is blocked, not
    // executing. T098 split this reason out of `no_progress` — a blocked turn and
    // a silent one are different failures once a human can answer, and only one
    // of them is a defect.
    expect(breaches).toEqual(['permission_unanswered']);
  });

  it('answering the ask restores ordinary tool-liveness accounting', () => {
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.toolStarted('ses_1:call_read');
    wd.permissionBlocked('per_1');
    t = 500;
    wd.permissionUnblocked('per_1'); // the responder replied
    expect(wd.blockedAskCount).toBe(0);
    t = 60_000; // far past both the ask fuse and the stall budget
    wd.tick();
    expect(breaches).toEqual([]); // the tool is genuinely executing again
    expect(wd.inflightToolCount).toBe(1);
  });

  it('measures the fuse from the ask, not from the last event on the stream', () => {
    // A sibling session's chatter keeps calling progress(); it must not keep a
    // deadlocked turn alive.
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.permissionBlocked('per_1');
    for (t = 100; t < 1_000; t += 100) {
      wd.progress();
      wd.tick();
    }
    expect(breaches).toEqual([]);
    t = 1_000;
    wd.progress();
    wd.tick();
    expect(breaches).toEqual(['permission_unanswered']);
  });

  it('does not let a re-emitted ask push the fuse forward', () => {
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.permissionBlocked('per_1');
    t = 900;
    wd.permissionBlocked('per_1');
    t = 1_000;
    wd.tick();
    expect(breaches).toEqual(['permission_unanswered']);
  });

  it('measures from the OLDEST unanswered ask', () => {
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t);
    wd.permissionBlocked('per_a');
    t = 600;
    wd.permissionBlocked('per_b');
    t = 1_000;
    wd.tick();
    expect(breaches).toEqual(['permission_unanswered']); // per_a has waited 1000ms
  });

  it('never fires later than the ordinary stall budget when NOBODY can answer', () => {
    // A misconfigured fuse longer than noProgressMs would re-create the bug —
    // for a headless turn, where the ask resolves to nothing. That is the case
    // the clamp is for and it is the default.
    let t = 0;
    const breaches: string[] = [];
    const wd = makeWatchdog(breaches, () => t, { noProgressMs: 2_000, permissionAskMs: 900_000 });
    wd.permissionBlocked('per_1');
    t = 1_999;
    wd.tick();
    expect(breaches).toEqual([]);
    t = 2_000;
    wd.tick();
    expect(breaches).toEqual(['permission_unanswered']);
  });

  it('HONOURS a fuse longer than the stall budget when a human is answering', () => {
    // T098. The clamp above exists because a wait nobody will end is a stall;
    // when the ask is on somebody's screen the wait IS the feature, and three
    // minutes is not a human timescale. Same numbers as the test above, one flag
    // different, opposite outcome — which is the whole of the change.
    let t = 0;
    const breaches: string[] = [];
    const wd = new SpendWatchdog({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      maxSpendUsd: 999,
      noProgressMs: 2_000,
      maxWallclockMs: 999_999_999,
      toolExecutionMs: 900_000,
      permissionAskMs: 900_000,
      permissionAskAnswerable: true,
      onBreach: (r) => breaches.push(r),
      now: () => t,
    });
    wd.start();
    wd.permissionBlocked('per_1');
    t = 2_000; // past the stall budget the headless clamp would have used
    wd.tick();
    expect(breaches).toEqual([]);
    t = 899_999;
    wd.tick();
    expect(breaches).toEqual([]);
    // Still a FUSE, not the absence of one: a turn holds a container and an open
    // run row, so "the user closed the laptop" has to end somewhere.
    t = 900_000;
    wd.tick();
    expect(breaches).toEqual(['permission_unanswered']);
  });
});

/**
 * A scripted fake OpencodeClient: accepts the prompt with `status` and plays
 * `script` onto the event stream.
 *
 * The script is what ENDS the turn now. `prompt_async` answers 204 the instant
 * opencode takes the prompt and says nothing about how it went, so a fake that
 * only returned a status would describe a turn that started and never
 * finished — which is a real state, and the one `fakeTimedClient`'s stall tests
 * exercise deliberately.
 */
function fakeClient(script: AstraEvent[], status = 204, reachable = true): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
  const fake = {
    async ping() {
      return reachable;
    },
    async createSession() {
      return { id: 'ses_test' };
    },
    async subscribeEvents(onEvent: (ev: AstraEvent) => void, signal: AbortSignal) {
      handler = onEvent;
      await new Promise<void>((res) => {
        if (signal.aborted) return res();
        signal.addEventListener('abort', () => res(), { once: true });
      });
    },
    async sendPromptAsync() {
      for (const ev of script) handler?.(ev);
      return { status };
    },
    async listMessages() {
      return [];
    },
    async abort() {},
    async isIdle() {
      return true;
    },
  };
  return fake as unknown as OpencodeClient;
}

/** Like fakeClient, but the turn plays out on REAL timers so a genuinely
 *  silent stretch (and the watchdog's own poll interval) is exercised. */
function fakeTimedClient(
  body: (emit: (ev: AstraEvent) => void) => Promise<void>,
  status = 204,
): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
  const fake = {
    async ping() {
      return true;
    },
    async createSession() {
      return { id: 'ses_test' };
    },
    async subscribeEvents(onEvent: (ev: AstraEvent) => void, signal: AbortSignal) {
      handler = onEvent;
      await new Promise<void>((res) => {
        if (signal.aborted) return res();
        signal.addEventListener('abort', () => res(), { once: true });
      });
    },
    async sendPromptAsync() {
      // Fire and forget, exactly like the real one: the accept comes back in
      // milliseconds and the turn runs behind it. Awaiting the body here would
      // put the blocking call back and hide the thing these tests measure.
      void body((ev) => handler?.(ev));
      return { status };
    },
    async listMessages() {
      return [];
    },
    async abort() {},
    async isIdle() {
      return true;
    },
  };
  return fake as unknown as OpencodeClient;
}

const baseSpec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
  host: '127.0.0.1',
  port: 8000,
  platform: 'web',
  projectId: 'p1',
  generationId: 'g1',
  userId: 'u1',
  prompt: 'make a page',
  directory: '/app',
  ...over,
});

describe('runAstraOverHttp', () => {
  it('drives a completed run, sums tokens, surfaces the session id', async () => {
    const gotSession = vi.fn();
    const events: string[] = [];
    const script: AstraEvent[] = [
      { type: 'message.part.updated', properties: { part: { type: 'reasoning', text: 'thinking' } } },
      { type: 'message.part.updated', properties: { part: { type: 'tool', tool: 'write', state: { status: 'completed', input: { filePath: 'index.html' } } } } },
      { type: 'message.part.updated', properties: { part: { type: 'step-finish', tokens: { input: 1000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } } } },
      { type: 'session.status', properties: { status: { type: 'idle' } } },
      { type: 'session.idle', properties: {} },
    ];
    const res = await runAstraOverHttp(
      baseSpec({ onSessionId: gotSession, onEvent: (name) => events.push(name) }),
      { makeClient: () => fakeClient(script) },
    );
    expect(res.outcome).toBe('completed');
    expect(res.sessionId).toBe('ses_test');
    expect(gotSession).toHaveBeenCalledWith('ses_test');
    expect(res.sawTerminal).toBe(true);
    expect(res.tokens.input).toBe(1000);
    expect(res.spentUsd).toBeGreaterThan(0);
    expect(events).toContain('file_write');
    expect(events).toContain('cost_update');
  });

  it('returns connectFailed when opencode is unreachable', async () => {
    const res = await runAstraOverHttp(baseSpec(), { makeClient: () => fakeClient([], 200, false) });
    expect(res.connectFailed).toBe(true);
    expect(res.outcome).toBe('failed');
  });

  it('survives a long silent tool call past the no-progress budget', async () => {
    // End-to-end through handleEvent on REAL timers: the watchdog's poll floor
    // is 1s, so its 2s tick lands inside a 2.2s silence that is already past the
    // 1.5s stall budget. Without in-flight tracking this dies as `no_progress`
    // (the control below proves the same timing still kills a real stall).
    const res = await runAstraOverHttp(
      baseSpec({ noProgressMs: 1_500, toolExecutionMs: 60_000 }),
      {
        makeClient: () =>
          fakeTimedClient(async (emit) => {
            emit({
              type: 'message.part.updated',
              properties: {
                sessionID: 'ses_test',
                part: { type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'running' } },
              },
            });
            await new Promise((r) => setTimeout(r, 2200)); // Metro bundling, no events
            emit({
              type: 'message.part.updated',
              properties: {
                sessionID: 'ses_test',
                part: { type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'completed' } },
              },
            });
            emit({ type: 'session.idle', properties: { sessionID: 'ses_test' } });
          }),
      },
    );
    expect(res.timedOut).toBe(false);
    expect(res.outcome).toBe('completed');
  });

  it('still kills the same silence when NO tool is in flight', async () => {
    // The control: identical timing, no tool part — the stall arm must still fire.
    const res = await runAstraOverHttp(baseSpec({ noProgressMs: 1_500 }), {
      makeClient: () =>
        fakeTimedClient(async (emit) => {
          emit({
            type: 'message.part.updated',
            properties: { sessionID: 'ses_test', part: { type: 'reasoning', text: 'hm' } },
          });
          await new Promise((r) => setTimeout(r, 2200));
          emit({ type: 'session.idle', properties: { sessionID: 'ses_test' } });
        }),
    });
    expect(res.timedOut).toBe(true);
    expect(res.outcome).toBe('failed');
  });

  /**
   * THE STALE IDLE. `session.idle` is a level, not an edge: opencode publishes
   * it whenever the status map settles, so the idle belonging to the PREVIOUS
   * turn can be delivered milliseconds after this turn's prompt was accepted.
   * A driver that took the first idle it saw would end a turn before it had
   * started, report `completed`, and hand back an empty answer — and because
   * the accept is a 204, nothing else would contradict it.
   *
   * Here the first frame IS an idle. The turn must survive it and end on the
   * one that follows real work.
   */
  it('ignores an idle that arrives before the turn has produced anything', async () => {
    const script: AstraEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'ses_test' } },
      { type: 'message.updated', properties: { sessionID: 'ses_test' } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'ses_test',
          part: { type: 'step-finish', tokens: { input: 1000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } },
        },
      },
      { type: 'session.idle', properties: { sessionID: 'ses_test' } },
    ];
    const res = await runAstraOverHttp(baseSpec(), { makeClient: () => fakeClient(script) });
    expect(res.outcome).toBe('completed');
    // The step landed, which it could not have done if the first idle had torn
    // the stream down.
    expect(res.calls).toHaveLength(1);
  });

  /**
   * A turn opencode accepted and then never finished — the event stream died,
   * or the instance went away. The accept said 204 and means nothing; reporting
   * that as a success is how a dead run bills as a win.
   */
  it('does not report an accepted prompt with no terminal as completed', async () => {
    const res = await runAstraOverHttp(baseSpec({ noProgressMs: 300 }), {
      makeClient: () =>
        fakeTimedClient(async (emit) => {
          emit({ type: 'message.updated', properties: { sessionID: 'ses_test' } });
          // …and nothing ever again.
          await new Promise((r) => setTimeout(r, 1_500));
        }),
    });
    expect(res.sawTerminal).toBe(false);
    expect(res.outcome).toBe('failed');
  });

  /** An accept opencode refused outright is a failure, not a turn. */
  it('reports a rejected prompt as failed without waiting for a terminal', async () => {
    const res = await runAstraOverHttp(baseSpec(), {
      makeClient: () => fakeClient([], 400),
    });
    expect(res.outcome).toBe('failed');
    expect(res.sawTerminal).toBe(false);
  });

  /**
   * A turn's PROSE comes off the event stream, not off a second HTTP call.
   *
   * MEASURED: `GET /session/:id/message?limit=N` came back without usable text
   * parts on T097's first live turns, so `result.text` was empty for three
   * turns that had each said something — and the assistant's message never
   * reached the thread, because there was nothing to write. The words are on
   * the stream the driver is already reading.
   */
  it('takes the turn s prose off the stream', async () => {
    const script: AstraEvent[] = [
      // The role is what makes the text the AGENT's: the driver relays and
      // keeps a text part only for a message known to be an assistant message.
      { type: 'message.updated', properties: { sessionID: 'ses_test', info: { id: 'msg_1', role: 'assistant' } } },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'ses_test',
          part: { type: 'text', id: 'prt_1', messageID: 'msg_1', text: 'Added a footer' },
        },
      },
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'ses_test',
          // Re-emitted as it streams, carrying the whole part so far: the LAST
          // value wins, or the answer arrives doubled.
          part: { type: 'text', id: 'prt_1', messageID: 'msg_1', text: 'Added a footer with the year.' },
        },
      },
      { type: 'session.idle', properties: { sessionID: 'ses_test' } },
    ];
    const res = await runAstraOverHttp(baseSpec(), { makeClient: () => fakeClient(script) });
    expect(res.text).toBe('Added a footer with the year.');
  });

  it('keeps a cancelled turn s partial prose', async () => {
    const res = await runAstraOverHttp(baseSpec({ noProgressMs: 400 }), {
      makeClient: () =>
        fakeTimedClient(async (emit) => {
          emit({
            type: 'message.updated',
            properties: { sessionID: 'ses_test', info: { id: 'msg_1', role: 'assistant' } },
          });
          emit({
            type: 'message.part.updated',
            properties: {
              sessionID: 'ses_test',
              part: { type: 'text', id: 'prt_1', messageID: 'msg_1', text: 'I was saying' },
            },
          });
          await new Promise((r) => setTimeout(r, 2_000));
        }),
    });
    expect(res.outcome).toBe('failed');
    expect(res.text).toBe('I was saying');
  });

  it('classifies a spend-cap breach as failed+spendCapped', async () => {
    const script: AstraEvent[] = [
      { type: 'message.part.updated', properties: { part: { type: 'step-finish', tokens: { input: 10_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } } },
    ];
    const res = await runAstraOverHttp(baseSpec({ maxSpendUsd: 0.01 }), { makeClient: () => fakeClient(script) });
    expect(res.spendCapped).toBe(true);
    expect(res.outcome).toBe('failed');
  });
});
