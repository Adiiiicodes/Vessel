// Regression: a build turn cut off by the output cap reported itself as clean.
//
// MODEL_MAX_OUTPUT (opencode-config.ts) caps every response at 8192 tokens, and a
// tool call is atomic — its arguments are one JSON blob in one response. A
// `write`/`edit` of a file bigger than the cap therefore CANNOT be emitted, and
// when it overruns opencode records the call with `input: {}` /
// `error: "Tool execution aborted"` and the turn ends with HTTP 200 and a clean
// idle terminal.
//
// Generation feb1c2c2 ended exactly there: the model said "Now let me create the
// main feedback board page. I'll edit the existing page.tsx:", spent all 8192
// tokens inside that one `edit`, and stopped — so the template's own demo page
// (a landing page for a fictitious product) shipped as the delivered app while
// every terminal signal said success. `finishReason` was already captured and
// read by nothing but the cost ledger.
//
// The real step-finish part carries the reason under `reason` (verified against
// the run-2 session DB), which is why the fixtures use that key.

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { OpencodeClient } from './opencode-client.js';
import type { AstraEvent, AstraRunSpec, AstraRunResult } from './types.js';

/** One metered step whose finish reason is `reason`, then a clean terminal. */
function script(reason: string): AstraEvent[] {
  return [
    {
      type: 'message.part.updated',
      properties: {
        part: {
          type: 'step-finish',
          reason,
          tokens: { input: 1000, output: 8192, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    },
    { type: 'session.idle', properties: {} },
  ];
}

interface Sent {
  prompts: string[];
}

/**
 * A client whose turn N finishes with `reasons[N]` (last value repeats), so a
 * test states its truncation pattern as a list.
 */
function fakeClient(reasons: string[], sent: Sent, texts?: string[]): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
  let turn = 0;
  /**
   * The assistant messages this session has produced, in the order they were
   * said — which is the order `GET /session/:id/message?limit=N` returns them
   * in (the harness answers `all.slice(-limit)`). The async prompt returns 204
   * and no body, so this is where a turn's prose comes from now.
   */
  const messages: Array<{ info: unknown; parts: unknown }> = [];
  return {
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
    async sendPromptAsync(_sessionId: string, prompt: string) {
      const reason = reasons[Math.min(turn, reasons.length - 1)] ?? 'stop';
      const text = texts?.[Math.min(turn, texts.length - 1)] ?? '';
      turn++;
      sent.prompts.push(prompt);
      messages.push({ info: { role: 'assistant' }, parts: [{ type: 'text', text }] });
      for (const ev of script(reason)) handler?.(ev);
      return { status: 204 };
    },
    async listMessages(_sessionId: string, limit = 4) {
      return messages.slice(-limit);
    },
    async abort() {},
    async isIdle() {
      return true;
    },
  } as unknown as OpencodeClient;
}

const baseSpec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
  host: '127.0.0.1',
  port: 8000,
  platform: 'web',
  projectId: 'p1',
  generationId: 'g1',
  userId: 'u1',
  prompt: 'build the feedback board',
  directory: '/app',
  ...over,
});

const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
  vi.resetModules();
});

async function runTurn(
  reasons: string[],
  opts: { maxContinuations?: string; texts?: string[]; spec?: Partial<AstraRunSpec> } = {},
): Promise<{ res: AstraRunResult; sent: Sent }> {
  vi.resetModules();
  if (opts.maxContinuations !== undefined) {
    process.env['VESSEL_AGENT_MAX_TRUNCATION_CONTINUATIONS'] = opts.maxContinuations;
  } else {
    delete process.env['VESSEL_AGENT_MAX_TRUNCATION_CONTINUATIONS'];
  }
  const sent: Sent = { prompts: [] };
  const { runAstraOverHttp } = await import('./session.js');
  const res = await runAstraOverHttp(baseSpec(opts.spec), {
    makeClient: () => fakeClient(reasons, sent, opts.texts),
  });
  return { res, sent };
}

describe('a turn cut off by the output cap is continued, not reported clean', () => {
  it('leaves an untruncated turn byte-identical to before: one prompt, no continuations', async () => {
    const { res, sent } = await runTurn(['tool-calls']);
    expect(sent.prompts).toHaveLength(1);
    expect(sent.prompts[0]).toBe('build the feedback board');
    expect(res.continuations).toBe(0);
    expect(res.truncated).toBe(false);
    expect(res.outcome).toBe('completed');
  });

  it('continues a truncated turn and succeeds when the continuation finishes', async () => {
    // Turn 1 overruns mid-`edit`; turn 2 lands it. This is the feb1c2c2 shape
    // with the fix in place.
    const { res, sent } = await runTurn(['length', 'tool-calls']);
    expect(sent.prompts).toHaveLength(2);
    expect(res.continuations).toBe(1);
    // The whole point: the run is NOT flagged, because the work got finished.
    expect(res.truncated).toBe(false);
    expect(res.outcome).toBe('completed');
  });

  it('tells the continuation that the aborted tool call never ran', async () => {
    const { sent } = await runTurn(['length', 'stop']);
    const continuation = sent.prompts[1] ?? '';
    expect(continuation).toContain('NEVER RAN');
    expect(continuation).toContain('cut off');
    // It must also stop the model re-truncating the same way, and stop it
    // recovering by starting over — both cost the whole turn again.
    expect(continuation).toContain('several sequential edits');
    expect(continuation).toContain('Do not start over');
  });

  it('gives up after the bounded number of continuations and flags the turn', async () => {
    // Truncates forever. The budget is 2, so: original + 2 continuations = 3.
    const { res, sent } = await runTurn(['length'], { maxContinuations: '2' });
    expect(sent.prompts).toHaveLength(3);
    expect(res.continuations).toBe(2);
    // MUST NOT report success — this is what routes it into the repair loop.
    expect(res.truncated).toBe(true);
  });

  it('honours a continuation budget of zero (flags immediately, sends one prompt)', async () => {
    const { res, sent } = await runTurn(['length'], { maxContinuations: '0' });
    expect(sent.prompts).toHaveLength(1);
    expect(res.continuations).toBe(0);
    expect(res.truncated).toBe(true);
  });

  it('keeps the prose from every part of a continued turn', async () => {
    // The plan turn is parsed out of result.text and its <<<SUMMARY>>> marker can
    // land either side of a truncation, so replacing rather than joining would
    // throw away the half that carries it.
    const { res } = await runTurn(['length', 'stop'], {
      texts: ['<<<SUMMARY>>>\nA feedback board.', '<<<PLAN>>>\nRoutes: / and /admin.'],
    });
    expect(res.text).toContain('<<<SUMMARY>>>');
    expect(res.text).toContain('<<<PLAN>>>');
    // in the order they were said: the receipt list is chronological
    expect(res.text.indexOf('<<<SUMMARY>>>')).toBeLessThan(res.text.indexOf('<<<PLAN>>>'));
  });

  it('meters every continuation into the same turn, so the spend cap still binds', async () => {
    const { res } = await runTurn(['length'], { maxContinuations: '2' });
    // One metered step per prompt — the continuations are not free and must not
    // be invisible to the ledger or the watchdog.
    expect(res.calls).toHaveLength(3);
    expect(res.tokens.output).toBe(8192 * 3);
    expect(res.spentUsd).toBeGreaterThan(0);
  });
});
