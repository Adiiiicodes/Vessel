// Four driver behaviours ported from v2, each pinned to the failure it
// prevents:
//
//  1. the verify gate's verdict reaches the turn result (and the panel);
//  2. only an ASSISTANT message's text is relayed or kept as the agent's words;
//  3. the session's size survives an aborted, zero-token final step;
//  4. a truncation continuation restates what the user asked.
//
// The driver is exercised against a scripted fake client, as in
// controller.test.ts; the same behaviours run against the real harness in
// packages/astra/test/vessel-driver.test.ts.

import { describe, it, expect } from 'vitest';
import { runAstraOverHttp } from './session.js';
import { contextTokensFromCalls } from './context-size.js';
import { renderRequestAnchor, MAX_ANCHOR_REQUEST_CHARS } from './request-anchor.js';
import { emptyVerification, foldVerificationEvent, verificationStatus } from './verification.js';
import type { OpencodeClient } from './opencode-client.js';
import type { AstraEvent, AstraRunSpec } from './types.js';

const SES = 'ses_test';

/** Plays `turns[n]` on the n-th prompt (the last one repeats) and records what was sent. */
function fakeClient(turns: AstraEvent[][], sent: string[] = []): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
  return {
    async ping() {
      return true;
    },
    async createSession() {
      return { id: SES };
    },
    async subscribeEvents(onEvent: (ev: AstraEvent) => void, signal: AbortSignal) {
      handler = onEvent;
      await new Promise<void>((res) => {
        if (signal.aborted) return res();
        signal.addEventListener('abort', () => res(), { once: true });
      });
    },
    async sendPromptAsync(_sessionId: string, prompt: string) {
      const script = turns[Math.min(sent.length, turns.length - 1)] ?? [];
      sent.push(prompt);
      for (const ev of script) handler?.(ev);
      return { status: 204 };
    },
    async listMessages() {
      return [];
    },
    async abort() {},
  } as unknown as OpencodeClient;
}

const spec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
  host: '10.0.0.2',
  port: 8000,
  platform: 'web',
  projectId: 'ws1',
  generationId: 'run1',
  userId: 'u1',
  prompt: 'make a page',
  directory: '/app',
  ...over,
});

const IDLE: AstraEvent = { type: 'session.idle', properties: { sessionID: SES } };
const role = (id: string, r: string, sessionID = SES): AstraEvent => ({
  type: 'message.updated',
  properties: { sessionID, info: { id, role: r } },
});
const text = (messageID: string, said: string, id = `prt_${messageID}`): AstraEvent => ({
  type: 'message.part.updated',
  properties: { sessionID: SES, part: { type: 'text', id, messageID, text: said } },
});
const step = (input: number, reason = 'stop', cache = { read: 0, write: 0 }): AstraEvent => ({
  type: 'message.part.updated',
  properties: {
    sessionID: SES,
    part: { type: 'step-finish', reason, tokens: { input, output: input ? 10 : 0, reasoning: 0, cache } },
  },
});
const verify = (props: Record<string, unknown>, type = 'astra.verify'): AstraEvent => ({ type, properties: props });

interface Relayed {
  stream: { name: string; data: Record<string, unknown> }[];
  events: { name: string; data: string }[];
  chunks: string[];
}
const relays = (): Relayed & Pick<AstraRunSpec, 'onStream' | 'onEvent' | 'onChunk'> => {
  const r: Relayed = { stream: [], events: [], chunks: [] };
  return {
    ...r,
    onStream: (name, data) => r.stream.push({ name, data }),
    onEvent: (name, data) => r.events.push({ name, data }),
    onChunk: (chunk) => r.chunks.push(chunk),
  };
};

describe('verification tally', () => {
  it('folds verify rounds: counts, the failing check once, autofix, give-up', () => {
    const v = emptyVerification();
    foldVerificationEvent(v, verify({ passed: false, check: 'typecheck', round: 0, giveUp: false, autofix: { resolved: 1, reverted: 2 } }));
    foldVerificationEvent(v, verify({ passed: false, check: 'typecheck', round: 1, giveUp: true, autofix: { resolved: 0, reverted: 0 } }));
    foldVerificationEvent(v, verify({ passed: true, round: 0, giveUp: false, autofix: { resolved: 0, reverted: 0 } }));
    expect(v.verify).toEqual({
      runs: 3, passed: 1, failed: 2, maxRound: 1, giveUps: 1, failedChecks: ['typecheck'], autofixResolved: 1, autofixReverted: 2,
    });
    expect(v.acceptance.runs).toBe(0);
  });

  it('counts a round with no `passed` as failed, and ignores the liveness events', () => {
    const v = emptyVerification();
    foldVerificationEvent(v, verify({ round: 0 }));
    foldVerificationEvent(v, verify({ elapsedMs: 5 }, 'astra.verify.finished'));
    expect(v.verify).toMatchObject({ runs: 1, passed: 0, failed: 1 });
  });

  it('keeps acceptance separate: unmet is the last run s level, not a sum', () => {
    const v = emptyVerification();
    foldVerificationEvent(v, verify({ passed: false, round: 0, unmet: 3, first: 'acceptance' }, 'astra.acceptance'));
    foldVerificationEvent(v, verify({ passed: false, round: 1, unmet: 1, first: 'acceptance' }, 'astra.acceptance'));
    expect(v.acceptance).toEqual({ runs: 2, passed: 0, failed: 2, maxRound: 1, giveUps: 0, unmet: 1, firsts: ['acceptance'] });
    expect(v.verify.runs).toBe(0);
  });

  it('names the check, and nothing else from the harness, in the status text', () => {
    expect(verificationStatus(verify({ passed: true }))).toEqual({ phase: 'verifying', text: 'Checked its work — no problems found' });
    expect(verificationStatus(verify({ passed: false, check: 'build:verify', note: 'SECRET=1' })).text).toBe(
      'Checking its work — build:verify failed, fixing it',
    );
    expect(verificationStatus(verify({ passed: false, check: 'typecheck', giveUp: true })).text).toBe(
      'Checked its work — typecheck is still failing',
    );
  });

  it('reports this turn s rounds on the result and as one status frame each', async () => {
    const r = relays();
    const res = await runAstraOverHttp(spec(r), {
      makeClient: () =>
        fakeClient([
          [
            step(1000),
            verify({ sessionID: SES, checks: ['typecheck', 'build:verify'], budgetMs: 1 }, 'astra.verify.started'),
            verify({ sessionID: 'ses_other', checks: ['typecheck'] }, 'astra.verify.started'),
            verify({ sessionID: SES, passed: false, check: 'typecheck', round: 0, giveUp: false, autofix: { resolved: 0, reverted: 0 } }),
            step(1200),
            verify({ sessionID: SES, passed: true, round: 1, giveUp: false, autofix: { resolved: 0, reverted: 0 } }),
            IDLE,
          ],
        ]),
    });
    expect(res.outcome).toBe('completed');
    expect(res.verification.verify).toMatchObject({ runs: 2, passed: 1, failed: 1, maxRound: 1, failedChecks: ['typecheck'] });
    expect(r.stream.filter((f) => f.name === 'status').map((f) => f.data)).toEqual([
      { phase: 'verifying', text: 'Checking its work — running typecheck, build:verify' },
      { phase: 'verifying', text: 'Checking its work — typecheck failed, fixing it' },
      { phase: 'verifying', text: 'Checked its work — no problems found' },
    ]);
  });

  it('speaks for the driven session s build only: a subagent s gate, another session s and an unscoped one are not folded', async () => {
    const r = relays();
    const res = await runAstraOverHttp(spec(r), {
      makeClient: () =>
        fakeClient([
          [
            { type: 'session.created', properties: { sessionID: 'ses_child', info: { id: 'ses_child', parentID: SES } } },
            // A subagent that wrote files runs its OWN gate. It gave up on a
            // typecheck the parent then fixed — folded, that reported a turn
            // that ended on a passing build as one that ended on a broken one.
            verify({ sessionID: 'ses_child', passed: false, check: 'typecheck', round: 0 }),
            verify({ sessionID: 'ses_child', passed: false, check: 'typecheck', round: 1, giveUp: true }),
            // Another turn's failed build, and one with no session at all: an
            // unscoped event reaches every driver on the server.
            verify({ sessionID: 'ses_other', passed: false, check: 'build:verify', round: 0, giveUp: true }),
            verify({ passed: false, check: 'build:verify', round: 0, giveUp: true }),
            verify({ sessionID: SES, passed: true, round: 0 }),
            IDLE,
          ],
        ]),
    });
    expect(res.verification.verify).toMatchObject({ runs: 1, passed: 1, failed: 0, giveUps: 0, failedChecks: [] });
    expect(r.stream.filter((f) => f.name === 'status').map((f) => f.data['text'])).toEqual(['Checked its work — no problems found']);
  });

  it('is all zero — never ran, not passed — on a turn with no gate events', async () => {
    const res = await runAstraOverHttp(spec(), { makeClient: () => fakeClient([[step(500), IDLE]]) });
    expect(res.verification).toEqual(emptyVerification());
  });
});

describe('assistant-only text relay', () => {
  const PROMPT = 'You are answering a question about the project at /app. SYSTEM PREAMBLE';

  it('never relays or keeps the user message s text as the agent s words', async () => {
    const r = relays();
    const res = await runAstraOverHttp(spec(r), {
      makeClient: () =>
        fakeClient([[role('msg_u', 'user'), text('msg_u', PROMPT), role('msg_a', 'assistant'), text('msg_a', 'Done.'), step(900), IDLE]]),
    });
    expect(res.text).toBe('Done.');
    expect(r.stream.filter((f) => f.name === 'log').map((f) => f.data['text'])).toEqual(['Done.']);
    const everything = JSON.stringify([r.stream, r.events, r.chunks]);
    expect(everything).not.toContain('SYSTEM PREAMBLE');
  });

  it('does not report the prompt as the reply of a turn whose agent said nothing', async () => {
    // The live defect: the first model call failed, the only text part of the
    // turn was the user message, and the thread stored it as the assistant's.
    const res = await runAstraOverHttp(spec(), {
      makeClient: () => fakeClient([[role('msg_u', 'user'), text('msg_u', PROMPT), IDLE]]),
    });
    expect(res.text).toBe('');
  });

  it('fails closed on a part whose message was never announced', async () => {
    const r = relays();
    const res = await runAstraOverHttp(spec(r), {
      makeClient: () => fakeClient([[text('msg_unknown', PROMPT), step(900), IDLE]]),
    });
    expect(res.text).toBe('');
    expect(JSON.stringify([r.stream, r.events, r.chunks])).not.toContain('SYSTEM PREAMBLE');
  });

  it('relays the part once its message is announced, even if the announcement came second', async () => {
    const r = relays();
    const res = await runAstraOverHttp(spec(r), {
      makeClient: () =>
        fakeClient([[text('msg_a', 'Add'), role('msg_a', 'assistant'), text('msg_a', 'Added a footer.'), step(900), IDLE]]),
    });
    expect(res.text).toBe('Added a footer.');
    expect(r.stream.filter((f) => f.name === 'log').map((f) => f.data['text'])).toEqual(['Added a footer.']);
  });

  it('still relays reasoning and tools, whose parts carry no role to check', async () => {
    const r = relays();
    await runAstraOverHttp(spec(r), {
      makeClient: () =>
        fakeClient([
          [
            { type: 'message.part.updated', properties: { sessionID: SES, part: { type: 'reasoning', messageID: 'm', text: 'hmm' } } },
            { type: 'message.part.updated', properties: { sessionID: SES, part: { type: 'tool', tool: 'read', callID: 'c1', state: { status: 'running' } } } },
            IDLE,
          ],
        ]),
    });
    expect(r.stream.map((f) => f.name)).toEqual(expect.arrayContaining(['thinking', 'tool_call']));
  });
});

describe('the receipt, for a turn whose text the stream did not give', () => {
  // `GET /session/:id/message?limit=N` is the last N messages in the order they
  // were said, earlier turns included.
  const tokens = (input: number): Record<string, unknown> => ({ input, output: 10, reasoning: 0, cache: { read: 0, write: 0 } });
  const said = (id: string, r: string, words: string, input?: number): { info: unknown; parts: unknown } => ({
    info: { id, role: r, ...(input ? { tokens: tokens(input) } : {}) },
    parts: [{ type: 'text', text: words }],
  });
  const earlier = [said('msg_u0', 'user', 'earlier prompt'), said('msg_a0', 'assistant', 'The previous turn s answer.', 7000)];
  const run = (receipt: { info: unknown; parts: unknown }[]): ReturnType<typeof runAstraOverHttp> =>
    runAstraOverHttp(spec(), {
      makeClient: () => ({ ...fakeClient([[role('msg_u', 'user'), IDLE]]), listMessages: async () => receipt }) as unknown as OpencodeClient,
    });

  it('is the NEWEST assistant message — not an intermediate one, and not an earlier turn s', async () => {
    const res = await run([
      ...earlier,
      said('msg_u', 'user', 'make a page'),
      said('msg_a1', 'assistant', 'I ll start by reading the layout.', 900),
      said('msg_a2', 'assistant', 'Added the footer.', 1200),
    ]);
    expect(res.text).toBe('Added the footer.');
    // and the metering fallback prices that call, not the previous turn's
    expect(res.calls.map((c) => c.tokens.input)).toEqual([1200]);
  });

  it('a turn that said nothing does not inherit the previous turn s answer or its cost', async () => {
    const res = await run([...earlier, said('msg_u', 'user', 'make a page')]);
    expect(res.text).toBe('');
    expect(res.calls).toEqual([]);
  });
});

describe('session size from the last metered call', () => {
  const call = (input: number, read = 0, write = 0): { tokens: { input: number; cache: { read: number; write: number } } } => ({
    tokens: { input, cache: { read, write } },
  });

  it('is the last call s prompt occupancy, cache included', () => {
    expect(contextTokensFromCalls([call(100, 10, 5), call(900, 90, 10)])).toBe(1000);
    expect(contextTokensFromCalls([])).toBe(0);
  });

  it('walks back past an aborted zero-token final step', () => {
    expect(contextTokensFromCalls([call(40_000, 20_000), call(0), call(0)])).toBe(60_000);
    expect(contextTokensFromCalls([call(0)])).toBe(0);
    expect(contextTokensFromCalls([call(5_000), call(Number.NaN)])).toBe(5_000);
  });

  it('puts it on the turn result', async () => {
    const res = await runAstraOverHttp(spec(), {
      makeClient: () => fakeClient([[step(40_000, 'tool-calls', { read: 20_000, write: 0 }), step(0, 'stop'), IDLE]]),
    });
    expect(res.calls).toHaveLength(2);
    expect(res.contextTokens).toBe(60_000);
  });
});

describe('request anchor on a continuation', () => {
  it('renders nothing for nothing, and the request verbatim when it fits', () => {
    expect(renderRequestAnchor(undefined)).toBe('');
    expect(renderRequestAnchor('   ')).toBe('');
    const out = renderRequestAnchor('  add a dark mode toggle  ');
    expect(out).toContain('\nadd a dark mode toggle\n\n');
    expect(out.endsWith('\n\n')).toBe(true);
  });

  it('keeps the head AND the tail of a long request, within the cap', () => {
    const request = `HEAD-MARK ${'x'.repeat(5_000)} do not touch the auth flow TAIL-MARK`;
    const out = renderRequestAnchor(request);
    expect(out).toContain('HEAD-MARK');
    expect(out).toContain('TAIL-MARK');
    expect(out).toContain('[middle omitted]');
    const body = out.slice(out.indexOf(':\n') + 2, -2);
    expect(body.length).toBe(MAX_ANCHOR_REQUEST_CHARS);
  });

  it('prepends the request to the continuation, not to the first prompt', async () => {
    const sent: string[] = [];
    const res = await runAstraOverHttp(spec({ prompt: 'PREAMBLE\n\nbuild the feedback board', userRequest: 'build the feedback board' }), {
      makeClient: () => fakeClient([[step(1000, 'length'), IDLE], [step(1100, 'stop'), IDLE]], sent),
    });
    expect(res.continuations).toBe(1);
    expect(sent[0]).toBe('PREAMBLE\n\nbuild the feedback board');
    expect(sent[1]!.startsWith('WHAT YOU WERE ASKED THIS TURN')).toBe(true);
    expect(sent[1]).toContain('\nbuild the feedback board\n\n');
    expect(sent[1]).not.toContain('PREAMBLE');
    expect(sent[1]).toContain('hit the output limit');
  });

  it('anchors on the prompt itself when the caller named no request', async () => {
    const sent: string[] = [];
    await runAstraOverHttp(spec({ prompt: 'rename the footer component' }), {
      makeClient: () => fakeClient([[step(1000, 'length'), IDLE], [step(1100, 'stop'), IDLE]], sent),
    });
    expect(sent[1]).toContain('\nrename the footer component\n\n');
  });
});
