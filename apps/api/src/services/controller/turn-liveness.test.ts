// What renews the stall clock, what renews the write clock, and what is the
// same fact delivered twice.

import { describe, it, expect } from 'vitest';

import { runAstraOverHttp } from './session.js';
import { SpendWatchdog, type BreachReason } from './spend-watchdog.js';
import { TurnLiveness, WRITE_PROGRESS_TOOLS } from './turn-liveness.js';
import type { OpencodeClient } from './opencode-client.js';
import type { AstraEvent, AstraRunSpec } from './types.js';

const S = 'ses_turn';

function rig(over: Partial<ConstructorParameters<typeof SpendWatchdog>[0]> = {}): {
  live: TurnLiveness;
  breaches: BreachReason[];
  /** Move the clock and let the watchdog look. */
  at: (ms: number) => void;
  see: (ev: AstraEvent, sid?: string | undefined, inTurn?: boolean) => boolean;
} {
  let t = 0;
  const breaches: BreachReason[] = [];
  const wd = new SpendWatchdog({
    model: 'openrouter/deepseek/deepseek-v3',
    maxSpendUsd: 2.5,
    noProgressMs: 180_000,
    maxWallclockMs: 3_600_000,
    toolExecutionMs: 900_000,
    now: () => t,
    onBreach: (reason) => breaches.push(reason),
    ...over,
  });
  wd.start();
  const live = new TurnLiveness(wd);
  return {
    live,
    breaches,
    at: (ms) => {
      t = ms;
      wd.tick();
    },
    see: (ev, sid = S, inTurn = true) => live.observe(ev, sid, inTurn),
  };
}

const part = (p: Record<string, unknown>): AstraEvent => ({ type: 'message.part.updated', properties: { sessionID: S, part: p } });
const text = (id: string, t: string, type = 'text'): AstraEvent => part({ id, type, text: t });
const tool = (callID: string, status: string, name = 'bash', input?: Record<string, unknown>): AstraEvent =>
  part({ id: `prt_${callID}`, callID, type: 'tool', tool: name, state: { status, ...(input ? { input } : {}) } });

describe('what counts as progress', () => {
  it('lifecycle chatter does not: a retry loop publishing statuses is reaped as the stall it is', () => {
    const r = rig();
    for (let ms = 10_000; ms < 180_000; ms += 10_000) {
      r.at(ms);
      r.see({ type: 'session.status', properties: { sessionID: S, status: { type: 'retry', attempt: ms } } });
      r.see({ type: 'message.updated', properties: { sessionID: S, info: { id: 'msg_1', role: 'assistant' } } });
      r.see({ type: 'message.part.delta', properties: { sessionID: S, delta: '' } }); // an empty delta is nothing
    }
    expect(r.breaches).toEqual([]);
    r.at(180_000);
    expect(r.breaches).toEqual(['no_progress']);
  });

  it('a non-empty delta, a new text snapshot and new reasoning each do', () => {
    const r = rig();
    r.at(170_000);
    r.see({ type: 'message.part.delta', properties: { sessionID: S, delta: 'x' } });
    r.at(340_000);
    r.see(text('prt_1', 'Reading the file'));
    r.at(510_000);
    r.see(text('prt_2', 'thinking…', 'reasoning'));
    r.at(680_000);
    expect(r.breaches).toEqual([]);
    r.at(690_000);
    expect(r.breaches).toEqual(['no_progress']);
  });

  it('the same snapshot again is a re-delivery; the same words in a NEW part are a loop, not progress', () => {
    const r = rig();
    expect(r.see(text('prt_1', 'Let me check that.'))).toBe(false);
    r.at(100_000);
    expect(r.see(text('prt_1', 'Let me check that.'))).toBe(true); // caller drops it
    expect(r.see(text('prt_9', 'Let me check that.'))).toBe(false); // relayed, but renews nothing
    r.at(180_000);
    expect(r.breaches).toEqual(['no_progress']);
  });

  it('only this turn’s session tree counts', () => {
    const r = rig();
    r.at(170_000);
    expect(r.see(text('prt_1', 'someone else'), 'ses_other', false)).toBe(false);
    r.at(180_000);
    expect(r.breaches).toEqual(['no_progress']);
  });
});

describe('tool calls', () => {
  it('each state change is progress; a running tool is bounded by the tool ceiling, not the stall window', () => {
    const r = rig();
    r.see(tool('c1', 'pending'));
    r.see(tool('c1', 'running'));
    r.at(600_000); // ten silent minutes of `next build`
    expect(r.breaches).toEqual([]);
    expect(r.see(tool('c1', 'running'))).toBe(false); // streaming output: relayed
    expect(r.see(tool('c1', 'completed'))).toBe(false);
    r.at(779_000);
    expect(r.breaches).toEqual([]);
    r.at(780_000);
    expect(r.breaches).toEqual(['no_progress']);
  });

  it('a finished call re-delivered — a replay, or its output being pruned — renews nothing and is dropped', () => {
    const r = rig({ noWriteProgressMs: 600_000, noProgressMs: 3_000_000 });
    r.see(tool('c1', 'completed', 'write', { filePath: '/app/a.ts', content: 'a' }));
    for (let ms = 60_000; ms < 600_000; ms += 60_000) {
      r.at(ms);
      expect(r.see(tool('c1', 'completed', 'write', { filePath: '/app/a.ts', content: 'a' }))).toBe(true);
      expect(r.see(tool('c1', 'running', 'write'))).toBe(true); // out of order after the terminal
      r.see(tool(`r${ms}`, 'completed', 'read')); // the loop is busy, so only the write arm can see it
    }
    r.at(600_000);
    expect(r.breaches).toEqual(['no_write_progress']);
  });
});

describe('a provider that reuses its tool-call ids', () => {
  // OpenRouter-routed Gemini numbers calls per RESPONSE (`tool_0_bash`); some
  // OSS hosts send `call_0` every step. Keyed on that id, step two's call read
  // as step one's finished call re-delivered and was dropped whole.
  const call = (partId: string, status: string, name = 'bash', input?: Record<string, unknown>): AstraEvent =>
    part({ id: partId, callID: `tool_0_${name}`, type: 'tool', tool: name, state: { status, ...(input ? { input } : {}) } });

  it('a second call with the same callID is a new call: relayed, tracked in flight, its write counted', () => {
    const r = rig({ noWriteProgressMs: 400_000 });
    expect(r.see(call('prt_1', 'running'))).toBe(false);
    expect(r.see(call('prt_1', 'completed'))).toBe(false);

    // step two: a long build under the SAME provider id
    expect(r.see(call('prt_2', 'running'))).toBe(false);
    r.at(300_000); // past the stall window, inside the tool ceiling
    expect(r.breaches).toEqual([]);
    expect(r.see(call('prt_2', 'completed'))).toBe(false);

    // and a write through a reused id still renews the write clock
    expect(r.see(call('prt_3', 'completed', 'write', { filePath: 'a.ts', content: '1' }))).toBe(false);
    expect(r.see(call('prt_4', 'completed', 'write', { filePath: 'b.ts', content: '2' }))).toBe(false);
    r.at(460_000); // 160 s after those writes; past the write window measured from the turn's start
    expect(r.breaches).toEqual([]);

    // the part itself re-delivered is still the same fact twice
    expect(r.see(call('prt_2', 'completed'))).toBe(true);
  });
});

describe('write progress', () => {
  it('covers every tool the harness writes with', () => {
    // packages/astra/src/guard/verify.ts WRITERS; pinned against the source in packages/astra/test/vessel-driver.test.ts
    for (const name of ['write', 'edit', 'apply_patch', 'multiedit', 'write_files']) expect(WRITE_PROGRESS_TOOLS.has(name)).toBe(true);
    const r = rig({ noWriteProgressMs: 600_000, noProgressMs: 3_000_000 });
    r.at(590_000);
    r.see(tool('c1', 'completed', 'multiedit', { filePath: '/app/a.ts', edits: [{ oldString: 'a', newString: 'b' }] }));
    r.at(1_180_000);
    r.see(tool('c2', 'completed', 'apply_patch', { patchText: '*** Begin Patch' }));
    r.at(1_770_000);
    r.see(tool('c3', 'completed', 'write_files', { files: [{ filePath: '/app/b.ts', content: 'b' }] }));
    r.at(2_360_000);
    expect(r.breaches).toEqual([]);
  });

  it('writing the same bytes to the same file again is not a change; a failed write is not one either', () => {
    const r = rig({ noWriteProgressMs: 600_000, noProgressMs: 3_000_000 });
    r.at(300_000);
    r.see(tool('c1', 'completed', 'write', { filePath: '/app/a.ts', content: 'same' }));
    r.at(850_000);
    r.see(tool('c2', 'completed', 'write', { filePath: '/app/a.ts', content: 'same' }));
    r.see(tool('c3', 'error', 'write', { filePath: '/app/b.ts', content: 'new' }));
    r.at(899_000);
    expect(r.breaches).toEqual([]);
    r.at(900_000);
    expect(r.breaches).toEqual(['no_write_progress']);
  });

  it('different content to the same file is', () => {
    const r = rig({ noWriteProgressMs: 600_000, noProgressMs: 3_000_000 });
    r.at(300_000);
    r.see(tool('c1', 'completed', 'write', { filePath: '/app/a.ts', content: 'one' }));
    r.at(850_000);
    r.see(tool('c2', 'completed', 'write', { filePath: '/app/a.ts', content: 'two' }));
    r.at(1_400_000);
    expect(r.breaches).toEqual([]);
  });
});

describe('the verify gate', () => {
  const gate = (type: string, sid: string | undefined = S): AstraEvent => ({ type, properties: sid ? { sessionID: sid } : {} });

  it('is alive while it runs, though it publishes nothing for minutes', () => {
    const r = rig();
    r.see(gate('astra.verify.started'));
    r.at(290_000); // a 290 s `build:verify` against a 180 s stall window
    expect(r.breaches).toEqual([]);
    r.see(gate('astra.verify.finished'));
    r.at(469_000);
    expect(r.breaches).toEqual([]);
    r.at(470_000); // after the gate, silence is the model's again
    expect(r.breaches).toEqual(['no_progress']);
  });

  it('is still bounded: a gate that never finishes hits the tool ceiling', () => {
    const r = rig();
    r.see(gate('astra.verify.started'));
    r.at(900_000);
    expect(r.breaches).toEqual(['tool_timeout']);
  });

  it('a lost `.finished` does not leave the turn on the tool ceiling: the round’s verdict closes it', () => {
    const r = rig();
    r.see(gate('astra.verify.started'));
    r.at(100_000);
    r.see({ type: 'astra.verify', properties: { sessionID: S, passed: true } });
    r.at(280_000);
    expect(r.breaches).toEqual(['no_progress']);
  });

  it('another turn’s gate, or one that names no session, holds nothing open', () => {
    const r = rig();
    r.see(gate('astra.verify.started', 'ses_other'), 'ses_other', false);
    r.live.observe(gate('astra.verify.started', undefined), undefined, true);
    r.at(180_000);
    expect(r.breaches).toEqual(['no_progress']);
  });
});

describe('metering', () => {
  it('a step-finish is metered once per part id', () => {
    const r = rig();
    const step = part({ id: 'prt_s1', type: 'step-finish', tokens: {} });
    expect(r.see(step)).toBe(false);
    expect(r.see(step)).toBe(true);
    // an id-less payload cannot be told apart, so it is never dropped
    expect(r.see(part({ type: 'step-finish' }))).toBe(false);
    expect(r.see(part({ type: 'step-finish' }))).toBe(false);
  });

  it('remembers a step from a session it has not yet been told is the turn’s', () => {
    // A child's buffered step can reach the driver before the announcement that
    // makes the child "in turn". The driver meters it regardless — so it must
    // be remembered regardless, or a gap reconcile re-reading it bills it twice.
    const r = rig();
    const step: AstraEvent = { type: 'message.part.updated', properties: { sessionID: 'ses_child', part: { id: 'prt_c1', type: 'step-finish', tokens: {} } } };
    expect(r.live.observe(step, 'ses_child', false)).toBe(false);
    expect(r.live.observe(step, 'ses_child', true)).toBe(true);
  });
});

// ── through the driver ───────────────────────────────────────────────────────

describe('the driver', () => {
  const spec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
    host: '127.0.0.1', port: 8000, platform: 'web', projectId: 'p1', generationId: 'g1', userId: 'u1', prompt: 'hello', directory: '/app', ...over,
  });

  function client(onPrompt: (emit: (ev: AstraEvent) => void, signal: AbortSignal) => void): OpencodeClient {
    let handler: ((ev: AstraEvent) => void) | undefined;
    let stream: AbortSignal | undefined;
    return {
      ping: async () => true,
      createSession: async () => ({ id: S }),
      async subscribeEvents(onEvent: (ev: AstraEvent) => void, signal: AbortSignal) {
        handler = onEvent;
        stream = signal;
        await new Promise<void>((res) => (signal.aborted ? res() : signal.addEventListener('abort', () => res(), { once: true })));
      },
      async sendPromptAsync() {
        onPrompt((ev) => handler?.(ev), stream as AbortSignal);
        return { status: 204 };
      },
      listMessages: async () => [],
      abort: async () => true,
      isIdle: async () => true,
    } as unknown as OpencodeClient;
  }

  it('a turn that only chatters is stalled: events arriving are not the turn being alive', async () => {
    // A status every 40 ms, forever. Before, each one reset the stall clock and
    // this turn ran to its wall clock.
    const c = client((emit, signal) => {
      const timer = setInterval(() => emit({ type: 'session.status', properties: { sessionID: S, status: { type: 'busy' } } }), 40);
      signal.addEventListener('abort', () => clearInterval(timer), { once: true });
    });
    const res = await runAstraOverHttp(spec({ noProgressMs: 300 }), { makeClient: () => c });
    expect(res.timedOut).toBe(true);
    expect(res.outcome).toBe('failed');
  });

  it('meters a re-delivered step once and relays a re-delivered answer once', async () => {
    const said: string[] = [];
    const step: AstraEvent = part({ id: 'prt_s1', type: 'step-finish', tokens: { input: 1000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } });
    const answer: AstraEvent = part({ id: 'prt_t1', messageID: 'msg_a', type: 'text', text: 'Done.' });
    const c = client((emit) => {
      emit({ type: 'message.updated', properties: { sessionID: S, info: { id: 'msg_a', role: 'assistant' } } });
      for (const ev of [answer, step, answer, step]) emit(ev);
      emit({ type: 'session.idle', properties: { sessionID: S } });
    });
    const res = await runAstraOverHttp(spec({ onStream: (name, data) => name === 'log' && said.push(String((data as { text?: string }).text)) }), { makeClient: () => c });
    expect(res.calls).toHaveLength(1);
    expect(res.tokens.input).toBe(1000);
    expect(res.text).toBe('Done.');
    expect(said).toEqual(['Done.']);
  });

  it('text that arrives before its message is announced is not lost to the dedupe once it is', async () => {
    const answer: AstraEvent = part({ id: 'prt_t1', messageID: 'msg_a', type: 'text', text: 'Done.' });
    const c = client((emit) => {
      emit(answer); // role unknown ⇒ withheld
      emit({ type: 'message.updated', properties: { sessionID: S, info: { id: 'msg_a', role: 'assistant' } } });
      emit(answer); // the same snapshot, now known to be the agent's
      emit({ type: 'session.idle', properties: { sessionID: S } });
    });
    const res = await runAstraOverHttp(spec(), { makeClient: () => c });
    expect(res.text).toBe('Done.');
  });
});
