// The question net — the hang T097's first live chat turn found.
//
// The plan agent answered the question it was asked, then called its `question`
// tool to offer a follow-up, and the turn stopped: the tool call is parked on a
// Deferred with no timeout, and it is reported `running`, which is exactly the
// state that suppresses the no-progress arm. Nothing but the fifteen-minute
// tool ceiling was going to end it.

import { describe, it, expect, vi } from 'vitest';
import { parseQuestionAsk, parseQuestionResolved } from './question-responder.js';
import { runAstraOverHttp } from './session.js';
import type { OpencodeClient } from './opencode-client.js';
import type { AstraEvent, AstraRunSpec } from './types.js';

const ASK: AstraEvent = {
  type: 'question.v2.asked',
  properties: {
    id: 'que_01',
    sessionID: 'ses_test',
    questions: [
      { header: 'Go deeper?', question: 'Would you like a file-by-file walkthrough?', options: [] },
    ],
    tool: { messageID: 'msg_1', callID: 'call_1' },
  },
};

describe('parseQuestionAsk', () => {
  it('reads the v2 shape opencode publishes today', () => {
    expect(parseQuestionAsk(ASK)).toEqual({
      id: 'que_01',
      sessionId: 'ses_test',
      headers: ['Go deeper?'],
    });
  });

  it('reads the v1 name too, so a harness upgrade cannot reintroduce the hang', () => {
    const ask = parseQuestionAsk({
      type: 'question.asked',
      properties: { id: 'que_02', sessionID: 'ses_test', questions: [] },
    });
    expect(ask?.id).toBe('que_02');
  });

  it('falls back to the question text when there is no header', () => {
    const ask = parseQuestionAsk({
      type: 'question.v2.asked',
      properties: { id: 'que_03', questions: [{ question: 'Which database?' }] },
    });
    expect(ask?.headers).toEqual(['Which database?']);
  });

  it('is null for everything else', () => {
    for (const type of ['session.idle', 'message.part.updated', 'permission.asked']) {
      expect(parseQuestionAsk({ type, properties: { id: 'x' } }), type).toBeNull();
    }
    // An ask with no id cannot be rejected, so it is not one we can act on.
    expect(parseQuestionAsk({ type: 'question.v2.asked', properties: {} })).toBeNull();
  });
});

describe('parseQuestionResolved', () => {
  it('recognises a reply or a rejection, ours or anybody else s', () => {
    for (const type of [
      'question.v2.replied',
      'question.v2.rejected',
      'question.replied',
      'question.rejected',
    ]) {
      expect(
        parseQuestionResolved({ type, properties: { requestID: 'que_01', sessionID: 's' } }),
        type,
      ).toBe('que_01');
    }
  });

  it('is null for an ask, so an ask cannot unblock itself', () => {
    expect(parseQuestionResolved(ASK)).toBeNull();
  });
});

// ── The driver ───────────────────────────────────────────────────────────────

function fakeClient(
  script: AstraEvent[],
  rejected: string[],
  opts: { rejectOk?: boolean } = {},
): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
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
    async sendPromptAsync() {
      for (const ev of script) handler?.(ev);
      return { status: 204 };
    },
    async rejectQuestion(id: string) {
      rejected.push(id);
      if (opts.rejectOk === false) return false;
      // opencode announces the resolution, which is what unblocks the fuse.
      handler?.({
        type: 'question.v2.rejected',
        properties: { requestID: id, sessionID: 'ses_test' },
      });
      return true;
    },
    async listMessages() {
      return [];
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
  prompt: 'what does this project do?',
  directory: '/app',
  ...over,
});

describe('runAstraOverHttp declines a question instead of waiting on it', () => {
  it('rejects the ask and the turn completes', async () => {
    const rejected: string[] = [];
    const res = await runAstraOverHttp(baseSpec(), {
      makeClient: () =>
        fakeClient(
          [
            { type: 'message.updated', properties: { sessionID: 'ses_test' } },
            ASK,
            { type: 'session.idle', properties: { sessionID: 'ses_test' } },
          ],
          rejected,
        ),
    });
    expect(rejected).toEqual(['que_01']);
    expect(res.outcome).toBe('completed');
  });

  it('answers a re-emitted ask exactly once', async () => {
    const rejected: string[] = [];
    await runAstraOverHttp(baseSpec(), {
      makeClient: () =>
        fakeClient(
          [
            { type: 'message.updated', properties: { sessionID: 'ses_test' } },
            ASK,
            ASK,
            { type: 'session.idle', properties: { sessionID: 'ses_test' } },
          ],
          rejected,
        ),
    });
    expect(rejected).toEqual(['que_01']);
  });

  it('KILLS a turn whose rejection could not be delivered, on the ask fuse', async () => {
    // The guarantee that does not depend on the reject route working. Without
    // it this is the fifteen-minute tool ceiling again, and a chat turn that
    // looks like it hung.
    const rejected: string[] = [];
    const error = vi.fn();
    const res = await runAstraOverHttp(
      baseSpec({
        noProgressMs: 4_000,
        toolExecutionMs: 900_000,
        permissionAskMs: 150,
        log: { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      }),
      {
        makeClient: () =>
          fakeClient(
            [
              { type: 'message.updated', properties: { sessionID: 'ses_test' } },
              {
                type: 'message.part.updated',
                properties: {
                  sessionID: 'ses_test',
                  part: { type: 'tool', tool: 'question', callID: 'c1', state: { status: 'running' } },
                },
              },
              ASK,
            ],
            rejected,
            { rejectOk: false },
          ),
      },
    );
    expect(rejected).toEqual(['que_01']); // it did try
    expect(res.timedOut).toBe(true);
    expect(res.outcome).toBe('failed');
    const logged = (error.mock.calls as [unknown, string][]).map((c) => c[1]);
    expect(logged).toContain('astra_question_reject_failed');
  });
});
