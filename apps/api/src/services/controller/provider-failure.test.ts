// A provider failure is recognised whatever shape it arrives in, and what the
// user is told never contains what the provider said.

import { describe, it, expect } from 'vitest';

import { classifyProviderFailure, providerFailure } from './provider-failure.js';
import { runAstraOverHttp } from './session.js';
import type { OpencodeClient } from './opencode-client.js';
import type { AstraEvent, AstraRunSpec } from './types.js';

/** What the harness publishes for a provider HTTP error (packages/astra/src/store/model.ts `APIError`). */
const apiError = (statusCode: number, message: string, responseBody = ''): Record<string, unknown> => ({
  sessionID: 'ses_test',
  error: { name: 'APIError', data: { message, statusCode, isRetryable: false, responseBody } },
});

describe('classifyProviderFailure', () => {
  it('a 401 from the provider is authentication — the failure a rejected OpenRouter key produces', () => {
    expect(classifyProviderFailure(apiError(401, 'User not found.', '{"error":{"message":"User not found.","code":401}}'))).toBe('authentication');
    expect(classifyProviderFailure(apiError(403, 'Invalid API key'))).toBe('authentication');
  });

  it('a 403 by itself is not a rejected key: a moderation refusal and the gateway s own refusals are 403s too', () => {
    const flagged = {
      sessionID: 'ses_test',
      error: {
        name: 'APIError',
        data: {
          message: 'openai/gpt-5 requires moderation on OpenAI. Your input was flagged.',
          statusCode: 403,
          isRetryable: false,
          responseBody: '{"error":{"message":"…flagged","code":403,"metadata":{"reasons":["violence"],"flagged_input":"…"}}}',
        },
      },
    };
    expect(classifyProviderFailure(flagged)).toBeNull();
    expect(classifyProviderFailure(apiError(403, 'Forbidden', '{"error":"no_open_run"}'))).toBeNull();
  });

  it('never reads the user s project as the provider speaking', () => {
    // The stuck guard's message lists what was being edited — and people build login pages.
    expect(
      classifyProviderFailure({
        sessionID: 'ses_test',
        error: { name: 'StuckLoopError', data: { message: 'Stuck loop: edit repeated 5 times (src/lib/authentication.ts, app/unauthorized/page.tsx). The turn was ended.' } },
      }),
    ).toBeNull();
    // A 400 whose body echoes a tool schema.
    expect(classifyProviderFailure(apiError(400, 'Bad Request', '{"error":{"message":"invalid schema for function setupAuthentication"}}'))).toBeNull();
    // An error thrown inside a step, wrapped by the harness, quoting a path.
    expect(classifyProviderFailure({ error: { name: 'UnknownError', data: { message: 'Cannot find module ./authentication' } } })).toBeNull();
    expect(classifyProviderFailure({ error: { name: 'UnknownError', data: { message: 'Agent not found: reviewer' } } })).toBeNull();
  });

  it('an upstream that dies mid-stream is unavailable: the SDK keeps only the message, and the harness quotes it', () => {
    expect(classifyProviderFailure({ sessionID: 'ses_test', error: { name: 'UnknownError', data: { message: '"Provider returned error"' } } })).toBe('unavailable');
    expect(classifyProviderFailure({ error: { name: 'UnknownError', data: { message: '"Internal Server Error"' } } })).toBe('unavailable');
    expect(classifyProviderFailure({ error: { name: 'UnknownError', data: { message: 'Bad Gateway' } } })).toBe('unavailable');
    // not anywhere in a sentence
    expect(classifyProviderFailure({ error: { name: 'UnknownError', data: { message: 'the dev server answered internal server error' } } })).toBeNull();
  });

  it('recognises it without a status code: the sentence alone, the error name alone, a nested code', () => {
    // the first live turn that hit a rejected key carried only this
    expect(classifyProviderFailure({ error: { data: { message: 'User not found.' } } })).toBe('authentication');
    expect(classifyProviderFailure({ error: { name: 'ProviderAuthError', data: { providerID: 'openrouter', message: 'x' } } })).toBe('authentication');
    expect(classifyProviderFailure({ error: { data: { message: 'No auth credentials found' } } })).toBe('authentication');
    expect(classifyProviderFailure({ error: { cause: { response: { error: { code: 401 } } } } })).toBe('authentication');
  });

  it('an empty balance is quota, by status or by wording', () => {
    expect(classifyProviderFailure(apiError(402, 'Payment Required'))).toBe('quota');
    expect(classifyProviderFailure({ error: { data: { message: 'Insufficient credits. Add more at …' } } })).toBe('quota');
    expect(classifyProviderFailure({ error: { data: { message: 'Quota exceeded. Check your plan and billing details.' } } })).toBe('quota');
  });

  it('rate limits, 5xx and network errors are unavailable', () => {
    expect(classifyProviderFailure(apiError(429, 'Too Many Requests'))).toBe('unavailable');
    expect(classifyProviderFailure(apiError(503, 'Service Unavailable'))).toBe('unavailable');
    expect(classifyProviderFailure({ error: { data: { message: 'fetch failed', metadata: { code: 'ECONNRESET' } } } })).toBe('unavailable');
  });

  it('authentication wins over a body that also sounds transient', () => {
    expect(classifyProviderFailure(apiError(401, 'Service Unavailable'))).toBe('authentication');
  });

  it('leaves every failure that is not the provider alone', () => {
    expect(classifyProviderFailure({ error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } })).toBeNull();
    expect(classifyProviderFailure({ error: { name: 'MessageOutputLengthError', data: {} } })).toBeNull();
    expect(classifyProviderFailure({ error: { name: 'ContextOverflowError', data: { message: 'prompt is too long' } } })).toBeNull();
    expect(classifyProviderFailure(apiError(404, 'model not found'))).toBeNull();
    expect(classifyProviderFailure({ error: { data: { message: 'rate limited' } } })).toBeNull();
    expect(classifyProviderFailure(undefined)).toBeNull();
  });

  it('survives a payload that refers to itself', () => {
    const loop: Record<string, unknown> = { error: { data: { message: 'x' } } };
    loop['self'] = loop;
    expect(classifyProviderFailure(loop)).toBeNull();
  });
});

// ── through the driver ───────────────────────────────────────────────────────

interface Fake {
  client: OpencodeClient;
  emit: (ev: AstraEvent) => void;
  aborts: number;
}

/** A client whose turn only moves when the test says so — in particular, it never goes idle by itself. */
function fake(onPrompt: (f: Fake) => void, over: Record<string, unknown> = {}): Fake {
  let handler: ((ev: AstraEvent) => void) | undefined;
  const f: Fake = {
    emit: (ev) => handler?.(ev),
    aborts: 0,
    client: undefined as unknown as OpencodeClient,
  };
  f.client = {
    ping: async () => true,
    createSession: async () => ({ id: 'ses_test' }),
    async subscribeEvents(onEvent: (ev: AstraEvent) => void, signal: AbortSignal) {
      handler = onEvent;
      await new Promise<void>((res) => (signal.aborted ? res() : signal.addEventListener('abort', () => res(), { once: true })));
    },
    async sendPromptAsync() {
      onPrompt(f);
      return { status: 204 };
    },
    listMessages: async () => [],
    async abort() {
      f.aborts++;
      return true;
    },
    isIdle: async () => true,
    ...over,
  } as unknown as OpencodeClient;
  return f;
}

const spec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
  host: '127.0.0.1',
  port: 8000,
  platform: 'web',
  projectId: 'p1',
  generationId: 'g1',
  userId: 'u1',
  prompt: 'hello',
  directory: '/app',
  ...over,
});

const SECRET = 'sk-or-v1-0123456789abcdef';
const stepFinish = (id: string): AstraEvent => ({
  type: 'message.part.updated',
  properties: { sessionID: 'ses_test', part: { id, type: 'step-finish', tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } },
});
const retry = (attempt: number): AstraEvent => ({
  type: 'session.status',
  properties: { sessionID: 'ses_test', status: { type: 'retry', attempt, message: 'Provider is overloaded', next: 0 } },
});
const idle: AstraEvent = { type: 'session.idle', properties: { sessionID: 'ses_test' } };

describe('the driver, on a provider failure', () => {
  it('ends the turn EARLY on a rejected key — it does not wait for an idle that may never come', async () => {
    const chunks: string[] = [];
    // No idle is ever published. Before this, the driver sat until the
    // no-progress arm (3 min by default) and reported a timeout.
    const f = fake((x) => x.emit({ type: 'session.error', properties: apiError(401, `User not found. key=${SECRET} https://openrouter.ai/api/v1`) }));
    const started = Date.now();
    const res = await runAstraOverHttp(spec({ onChunk: (c) => chunks.push(c) }), { makeClient: () => f.client });

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res.outcome).toBe('failed');
    expect(res.timedOut).toBe(false);
    expect(res.providerFailure).toEqual(providerFailure('authentication'));
    expect(f.aborts).toBe(1); // the session is told to stop, once
    expect(res.abortUnconfirmed).toBe(false);
    // nothing the provider said reaches the result or the stream
    const visible = JSON.stringify(res) + chunks.join('');
    expect(visible).not.toContain(SECRET);
    expect(visible).not.toContain('openrouter.ai');
    expect(visible).not.toContain('User not found');
  });

  it('a turn the stuck guard ended while editing an auth file is NOT a provider failure: the real cause is what is reported', async () => {
    const stuck = 'Stuck loop: edit repeated 5 times (src/lib/authentication.ts). The turn was ended.';
    const f = fake((x) => {
      x.emit({ type: 'session.error', properties: { sessionID: 'ses_test', error: { name: 'StuckLoopError', data: { message: stuck } } } });
      x.emit(idle);
    });
    const res = await runAstraOverHttp(spec(), { makeClient: () => f.client });
    expect(res.providerFailure).toBeNull();
    expect(res.errorMessage).toBe(stuck);
    expect(f.aborts).toBe(0);
  });

  it('ends early on an empty balance too, as quota', async () => {
    const f = fake((x) => x.emit({ type: 'session.error', properties: apiError(402, 'Insufficient credits') }));
    const res = await runAstraOverHttp(spec(), { makeClient: () => f.client });
    expect(res.outcome).toBe('failed');
    expect(res.providerFailure?.code).toBe('provider_quota');
  });

  it('reads the same failure off the assistant message when the session.error was missed', async () => {
    const f = fake((x) =>
      x.emit({
        type: 'message.updated',
        properties: { sessionID: 'ses_test', info: { id: 'msg_a', role: 'assistant', error: { name: 'APIError', data: { message: 'Unauthorized', statusCode: 401, isRetryable: false } } } },
      }),
    );
    const res = await runAstraOverHttp(spec(), { makeClient: () => f.client });
    expect(res.providerFailure?.code).toBe('provider_authentication');
    expect(res.outcome).toBe('failed');
  });

  it('a streak of retries ends the turn as provider_unavailable instead of running to the wall clock', async () => {
    const f = fake((x) => {
      x.emit(retry(1));
      x.emit(retry(1)); // the same attempt re-published is not a second failure
      x.emit(retry(2));
      x.emit(retry(3));
    });
    const res = await runAstraOverHttp(spec({ maxConsecutiveProviderFailures: 3, providerFailureWindowMs: 0 }), { makeClient: () => f.client });
    expect(res.outcome).toBe('failed');
    expect(res.timedOut).toBe(true); // the unbilled bucket
    expect(res.providerFailure?.code).toBe('provider_unavailable');
    expect(f.aborts).toBe(1);
  });

  it('retries the engine recovers from are not a failure: a metered call resets the streak', async () => {
    const f = fake((x) => {
      x.emit(retry(1));
      x.emit(retry(2));
      x.emit(stepFinish('prt_1'));
      x.emit(retry(1));
      x.emit(retry(2));
      x.emit(stepFinish('prt_2'));
      x.emit(idle);
    });
    const res = await runAstraOverHttp(spec({ maxConsecutiveProviderFailures: 3, providerFailureWindowMs: 0 }), { makeClient: () => f.client });
    expect(res.outcome).toBe('completed');
    expect(res.providerFailure).toBeNull();
    expect(res.calls).toHaveLength(2);
  });
});

describe('the driver, stopping a session', () => {
  it('a cancel whose abort the engine refused is still cancelled, and says the stop is unconfirmed', async () => {
    const ctl = new AbortController();
    const f = fake(() => ctl.abort(), { abort: async () => false });
    const res = await runAstraOverHttp(spec({ abortSignal: ctl.signal }), { makeClient: () => f.client });
    expect(res.cancelled).toBe(true);
    expect(res.abortUnconfirmed).toBe(true);
  });

  it('an accepted abort is not enough either: the session must read idle afterwards', async () => {
    const ctl = new AbortController();
    const f = fake(() => ctl.abort(), { isIdle: async () => false });
    const res = await runAstraOverHttp(spec({ abortSignal: ctl.signal }), { makeClient: () => f.client });
    expect(res.outcome).toBe('cancelled');
    expect(res.abortUnconfirmed).toBe(true);
  });

  it('a confirmed stop, and a turn that was never stopped, report nothing', async () => {
    const ctl = new AbortController();
    const stopped = await runAstraOverHttp(spec({ abortSignal: ctl.signal }), { makeClient: () => fake(() => ctl.abort()).client });
    expect(stopped.cancelled).toBe(true);
    expect(stopped.abortUnconfirmed).toBe(false);
    const clean = await runAstraOverHttp(spec(), { makeClient: () => fake((x) => { x.emit(stepFinish('prt_1')); x.emit(idle); }).client });
    expect(clean.outcome).toBe('completed');
    expect(clean.abortUnconfirmed).toBe(false);
  });
});

describe('the watchdog’s provider-failure arm', () => {
  it('needs the streak to be both long enough in count AND in time; a success clears it', async () => {
    const { SpendWatchdog } = await import('./spend-watchdog.js');
    let t = 0;
    const breaches: string[] = [];
    const wd = new SpendWatchdog({
      model: 'openrouter/deepseek/deepseek-v3',
      maxSpendUsd: 2.5,
      noProgressMs: 3_600_000,
      maxWallclockMs: 3_600_000,
      maxConsecutiveProviderFailures: 3,
      providerFailureWindowMs: 120_000,
      now: () => t,
      onBreach: (reason) => breaches.push(reason),
    });
    wd.start();
    // three failures in four seconds: a blip the engine's backoff rides out
    for (t = 0; t <= 4_000; t += 2_000) wd.providerFailed();
    expect(breaches).toEqual([]);
    wd.providerSucceeded();
    t = 200_000;
    wd.tick(); // the old streak is gone, however long ago it began
    expect(breaches).toEqual([]);
    wd.providerFailed();
    wd.providerFailed();
    t = 330_000;
    wd.tick(); // long enough, but only two
    expect(breaches).toEqual([]);
    wd.providerFailed();
    expect(breaches).toEqual(['provider_failures']);
  });
});
