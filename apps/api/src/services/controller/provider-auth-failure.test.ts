// A turn that fails before it says anything must not be a success.
//
// THE LIVE RUN THIS IS TAKEN FROM. Fresh user, fresh `web-blank` workspace, one
// `chat` turn. The container's agent log, verbatim:
//
//   level=ERROR message="stream error" providerID=openrouter
//     modelID=deepseek/deepseek-v4-pro session.id=ses_f9c7a83cfffem9sJl2ikf6HwGc
//     error.error="AI_APICallError: User not found."
//   level=ERROR message=process session.id=ses_f9c7a83cfffem9sJl2ikf6HwGc
//     error="User not found."
//
// and the run the platform recorded for it:
//
//   {"status":"succeeded","terminationReason":"completed","costUsd":"0.000000",
//    "creditsCharged":1,"tokens":{...all zero...},
//    "error":{"message":"User not found."}}
//
// The agent never reached a model. It published `session.error` and went idle,
// and on the `prompt_async` path the observed idle is the whole proof of
// success — so the turn was classified `completed`, `RunChargeService` saw a
// billable status, and a user was charged for nothing at the 1-credit floor.
//
// The provider credential that produced it is an operator problem. THIS is the
// platform's: a failed turn that reports itself as a successful one.

import { describe, it, expect } from 'vitest';

import { runAstraOverHttp, turnFailedWithNothingToShow } from './session.js';
import { classifyTurn } from '../run/thread-turn.js';
import { emptyTokens, type AstraEvent, type AstraRunSpec, type AstraRunResult } from './types.js';
import type { OpencodeClient } from './opencode-client.js';

/** The scripted fake from controller.test.ts, kept to the shape this file uses. */
function fakeClient(script: AstraEvent[], status = 204): OpencodeClient {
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

const baseSpec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
  host: '127.0.0.1',
  port: 8000,
  platform: 'web',
  projectId: 'p1',
  generationId: 'g1',
  userId: 'u1',
  prompt: 'Reply with exactly the word OK and do nothing else.',
  directory: '/app',
  ...over,
});

/** The live shape: a provider error, then the same idle a finished turn emits. */
const PROVIDER_AUTH_FAILURE: AstraEvent[] = [
  {
    type: 'session.error',
    properties: { error: { data: { message: 'User not found.' } } },
  },
  { type: 'session.status', properties: { status: { type: 'idle' } } },
  { type: 'session.idle', properties: {} },
] as unknown as AstraEvent[];

const result = (over: Partial<AstraRunResult> = {}): Pick<
  AstraRunResult,
  'errorMessage' | 'tokens' | 'spentUsd'
> => ({
  errorMessage: 'User not found.',
  tokens: emptyTokens(),
  spentUsd: 0,
  ...over,
});

describe('a turn whose only output was its error', () => {
  it('is FAILED, not succeeded — the live regression, end to end through the driver', async () => {
    const res = await runAstraOverHttp(baseSpec(), {
      makeClient: () => fakeClient(PROVIDER_AUTH_FAILURE),
    });

    // The terminal really did arrive. That is the point: before the fix this
    // alone decided the outcome.
    expect(res.sawTerminal).toBe(true);
    // Recognised as the provider rejecting OUR key, and reported in fixed
    // public copy: `errorMessage` is what the run row and the panel show, and
    // OpenRouter's own sentence reads to a user as a problem with THEIR account.
    expect(res.providerFailure).toMatchObject({ kind: 'authentication', code: 'provider_authentication', retryable: false });
    expect(res.errorMessage).toBe(res.providerFailure?.message);
    expect(res.errorMessage).not.toContain('User not found');
    expect(res.spentUsd).toBe(0);
    expect(res.tokens.input + res.tokens.output).toBe(0);

    expect(res.outcome).toBe('failed');
  });

  it('reaches the runs row as failed/failed_engine, which is what stops the charge', async () => {
    const res = await runAstraOverHttp(baseSpec(), {
      makeClient: () => fakeClient(PROVIDER_AUTH_FAILURE),
    });
    const verdict = classifyTurn(res);

    expect(verdict.status).toBe('failed');
    expect(verdict.terminationReason).toBe('failed_engine');
    expect(verdict.event).toBe('run_error');
    // The driver's own code, not the generic one an engine crash gets.
    expect(verdict.errorCode).toBe('provider_authentication');

    // `RunChargeService.BILLABLE_STATUSES` is {succeeded, succeeded_with_warnings}.
    expect(['succeeded', 'succeeded_with_warnings']).not.toContain(verdict.status);
  });

  it('still succeeds when the turn answered — an error it recovered from is not a failure', async () => {
    const recovered: AstraEvent[] = [
      { type: 'session.error', properties: { error: { data: { message: 'rate limited' } } } },
      {
        type: 'message.part.updated',
        properties: {
          part: {
            type: 'step-finish',
            tokens: { input: 1000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      },
      { type: 'session.status', properties: { status: { type: 'idle' } } },
      { type: 'session.idle', properties: {} },
    ] as unknown as AstraEvent[];

    const res = await runAstraOverHttp(baseSpec(), { makeClient: () => fakeClient(recovered) });
    expect(res.errorMessage).toBe('rate limited');
    expect(res.spentUsd).toBeGreaterThan(0);
    expect(res.outcome).toBe('completed');
    expect(res.providerFailure).toBeNull();
  });
});

describe('turnFailedWithNothingToShow', () => {
  it('is true only for the barren case', () => {
    expect(turnFailedWithNothingToShow(result())).toBe(true);
  });

  it('is false when there was no error at all', () => {
    expect(turnFailedWithNothingToShow(result({ errorMessage: null }))).toBe(false);
  });

  it('is false when the turn spent money — real work was done and must bill', () => {
    expect(turnFailedWithNothingToShow(result({ spentUsd: 0.0004 }))).toBe(false);
  });

  it('is false when any token counter moved, including cache reads alone', () => {
    for (const t of [
      { ...emptyTokens(), input: 1 },
      { ...emptyTokens(), output: 1 },
      { ...emptyTokens(), reasoning: 1 },
      { ...emptyTokens(), cache: { read: 1, write: 0 } },
      { ...emptyTokens(), cache: { read: 0, write: 1 } },
    ]) {
      expect(turnFailedWithNothingToShow(result({ tokens: t }))).toBe(false);
    }
  });

  it('IGNORES prose entirely, because the live failure came back with the prompt in it', () => {
    // The run this file exists for stored an assistant message whose content
    // was the instruction block the turn was SENT. "It said something" was true
    // for a turn that never reached a model, which is why the meter — and only
    // the meter — decides.
    const echoed =
      'You are answering a question about the project at /app. This turn is ' +
      'READ-ONLY … Reply with exactly the word OK and do nothing else.';
    expect(
      turnFailedWithNothingToShow({ ...result(), ...({ text: echoed } as object) }),
    ).toBe(true);
  });
});
