// The question net — the hang T097's first live chat turn found.
//
// The plan agent answered the question it was asked, then called its `question`
// tool to offer a follow-up, and the turn stopped: the tool call is parked on a
// Deferred with no timeout, and it is reported `running`, which is exactly the
// state that suppresses the no-progress arm. Nothing but the fifteen-minute
// tool ceiling was going to end it.

import { describe, it, expect, vi } from 'vitest';
import {
  parseQuestionAsk,
  parseQuestionResolved,
  parseQuestionAnswers,
  isQuestionRejection,
  normaliseQuestionAnswers,
} from './question-responder.js';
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
      // T099: the ask is SHOWN now, so it is parsed rather than merely counted.
      // `id: '0'` is the position, which is the identity — opencode's answers are
      // positional and its questions have no ids of their own.
      questions: [
        {
          id: '0',
          text: 'Would you like a file-by-file walkthrough?',
          header: 'Go deeper?',
          options: [],
          multiSelect: false,
          allowCustom: true,
        },
      ],
      callId: 'call_1',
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

describe('parseQuestionAsk — the options a user picks from', () => {
  const withOptions = (options: unknown, extra: Record<string, unknown> = {}): AstraEvent => ({
    type: 'question.asked',
    properties: {
      id: 'que_opt',
      sessionID: 'ses_test',
      questions: [{ question: 'Which fields?', options, ...extra }],
    },
  });

  it('carries label and description, and marks the recommended one', () => {
    const ask = parseQuestionAsk(
      withOptions([
        { label: 'Name and email (Recommended)', description: 'The usual minimum' },
        { label: 'Name, email and phone', description: 'Adds a phone field' },
      ]),
    );
    expect(ask?.questions[0]?.options).toEqual([
      {
        label: 'Name and email (Recommended)',
        description: 'The usual minimum',
        recommended: true,
      },
      { label: 'Name, email and phone', description: 'Adds a phone field' },
    ]);
  });

  it('falls back to opencode\'s ordering convention when nothing is marked', () => {
    // Its tool prompt tells the model to put the recommendation FIRST and to
    // append "(Recommended)"; the marker is the better signal and the order is
    // the one that is always there. Neither is a schema field — there is no flag.
    const ask = parseQuestionAsk(withOptions([{ label: 'Postgres' }, { label: 'SQLite' }]));
    expect(ask?.questions[0]?.options[0]?.recommended).toBe(true);
    expect(ask?.questions[0]?.options[1]?.recommended).toBeUndefined();
  });

  it('recommends NOTHING on a multi-select — the first of several is just first', () => {
    const ask = parseQuestionAsk(
      withOptions([{ label: 'Email' }, { label: 'Phone' }], { multiple: true }),
    );
    expect(ask?.questions[0]?.multiSelect).toBe(true);
    expect(ask?.questions[0]?.options.some((o) => o.recommended)).toBe(false);
  });

  it('treats an ABSENT `custom` as allowed, which is what opencode sends', () => {
    // The tool passes the schema variant that has no `custom` key at all, so the
    // opposite reading would silently remove the free-text box from every
    // question the agent ever asks.
    expect(parseQuestionAsk(withOptions([]))?.questions[0]?.allowCustom).toBe(true);
    expect(
      parseQuestionAsk(withOptions([], { custom: false }))?.questions[0]?.allowCustom,
    ).toBe(false);
  });
});

describe('normaliseQuestionAnswers — three spellings, one wire shape', () => {
  it('takes the single-answer form a one-question dialog sends', () => {
    expect(normaliseQuestionAnswers({ answer: 'Name and email' }, 1)).toEqual([
      ['Name and email'],
    ]);
  });

  it('takes the stream contract\'s AnswerEntry list and places it by index', () => {
    expect(
      normaliseQuestionAnswers(
        { answers: [{ questionId: '1', optionIds: ['SQLite'] }] },
        2,
      ),
    ).toEqual([[], ['SQLite']]);
  });

  it('passes opencode\'s own positional form straight through', () => {
    expect(normaliseQuestionAnswers({ answers: [['Email', 'Phone']] }, 1)).toEqual([
      ['Email', 'Phone'],
    ]);
  });

  it('PADS to the question count, because opencode zips positionally', () => {
    // A set of three answered only at index 2 must still send three entries. An
    // entry that is not there is not "unanswered" — it is an answer that lands
    // against the wrong question.
    expect(
      normaliseQuestionAnswers({ answers: [{ questionId: '2', optionIds: ['Yes'] }] }, 3),
    ).toEqual([[], [], ['Yes']]);
  });

  it('accepts free text, because an option id IS its label', () => {
    expect(normaliseQuestionAnswers({ answer: 'a company logo, actually' }, 1)).toEqual([
      ['a company logo, actually'],
    ]);
  });

  it('yields all-empty for a body that answered nothing, so a route can refuse it', () => {
    expect(normaliseQuestionAnswers({}, 2)).toEqual([[], []]);
    expect(normaliseQuestionAnswers({ answers: 'nonsense' }, 1)).toEqual([[]]);
  });
});

describe('parseQuestionAnswers / isQuestionRejection', () => {
  it('reads the answers off a reply, aligned to the questions by index', () => {
    expect(
      parseQuestionAnswers({
        type: 'question.replied',
        properties: { requestID: 'que_01', answers: [['Name and email'], []] },
      }),
    ).toEqual([
      { questionId: '0', optionIds: ['Name and email'] },
      { questionId: '1', optionIds: [] },
    ]);
  });

  it('tells a dismissal from an answer — the model is told different things', () => {
    expect(isQuestionRejection({ type: 'question.rejected', properties: {} })).toBe(true);
    expect(isQuestionRejection({ type: 'question.replied', properties: {} })).toBe(false);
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
