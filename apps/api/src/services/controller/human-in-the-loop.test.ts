// The driver with a person watching. (T098 / T099.)
//
// Every other test of this driver asserts that an ask is ANSWERED, fast, by the
// host — because for a headless generation the alternatives are refuse and wait
// forever, and generation 70db5940 measured what waiting forever costs (12m06s
// of silence, $0.65, no app). These assert the opposite behaviour on the
// opposite premise: a thread turn from the IDE has somebody in front of it, so
// the ask is SHOWN and the turn waits.
//
// The seam between the two is one option — `permissionMode` / `questionMode` —
// and it defaults to `'auto'`, so a caller that never heard of this file gets
// the behaviour that cannot hang.

import { describe, it, expect } from 'vitest';
import { runAstraOverHttp } from './session.js';
import type { OpencodeClient } from './opencode-client.js';
import type { AstraEvent, AstraRunSpec } from './types.js';

/** An `edit` ask, with the metadata opencode really attaches to one. */
const EDIT_ASK: AstraEvent = {
  type: 'permission.asked',
  properties: {
    id: 'per_edit_1',
    sessionID: 'ses_test',
    permission: 'edit',
    patterns: ['app/page.tsx'],
    metadata: {
      filepath: '/app/app/page.tsx',
      diff: '--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new',
    },
    always: ['app/*'],
    tool: { messageID: 'msg_1', callID: 'call_edit' },
  },
};

const QUESTION_ASK: AstraEvent = {
  type: 'question.asked',
  properties: {
    id: 'que_1',
    sessionID: 'ses_test',
    questions: [
      {
        header: 'Contact fields',
        question: 'Which fields should the contact section have?',
        options: [
          { label: 'Name and email (Recommended)', description: 'The usual minimum' },
          { label: 'Name, email and message', description: 'Adds a message box' },
        ],
      },
    ],
    tool: { messageID: 'msg_1', callID: 'call_question' },
  },
};

const IDLE: AstraEvent = { type: 'session.idle', properties: { sessionID: 'ses_test' } };
const SAID: AstraEvent = {
  type: 'message.part.updated',
  properties: {
    sessionID: 'ses_test',
    part: { type: 'text', id: 'prt_1', messageID: 'msg_1', text: 'done' },
  },
};

interface Recorded {
  permissionReplies: { id: string; reply: string; message?: string | undefined }[];
  questionRejects: string[];
}

/**
 * A scripted agent.
 *
 * `later` runs after the initial script, on the next macrotask, so a test can
 * play the reply that a route would have sent — which is exactly how it arrives
 * in production: the route talks to opencode, opencode publishes
 * `permission.replied`, and the driver reads it off the stream it is already on.
 */
function fakeClient(
  rec: Recorded,
  script: AstraEvent[],
  later: AstraEvent[] = [],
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
      for (const ev of script) handler?.(ev);
      if (later.length > 0) {
        setTimeout(() => {
          for (const ev of later) handler?.(ev);
        }, 5);
      }
      return { status: 204 };
    },
    async listMessages() {
      return [];
    },
    async replyPermission(id: string, reply: string, message?: string) {
      rec.permissionReplies.push({ id, reply, message });
      return true;
    },
    async rejectQuestion(id: string) {
      rec.questionRejects.push(id);
      return true;
    },
    async abort() {},
    async isIdle() {
      return true;
    },
  };
  return fake as unknown as OpencodeClient;
}

const spec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
  host: '127.0.0.1',
  port: 8000,
  platform: 'web',
  projectId: 'p1',
  generationId: 'g1',
  userId: 'u1',
  prompt: 'add a contact section',
  directory: '/app',
  ...over,
});

function frames(): { seen: [string, Record<string, unknown>][]; onStream: AstraRunSpec['onStream'] } {
  const seen: [string, Record<string, unknown>][] = [];
  return { seen, onStream: (event, data) => seen.push([event, data]) };
}

describe('permissionMode: user — the ask is shown, not answered', () => {
  it('emits permission_asked and sends NOTHING to the agent', async () => {
    const rec: Recorded = { permissionReplies: [], questionRejects: [] };
    const { seen, onStream } = frames();
    const res = await runAstraOverHttp(
      spec({
        permissionMode: 'user',
        onStream,
        // The route's reply, arriving the way it really does.
        maxWallclockMs: 5_000,
      }),
      {
        makeClient: () =>
          fakeClient(rec, [EDIT_ASK], [
            {
              type: 'permission.replied',
              properties: { sessionID: 'ses_test', requestID: 'per_edit_1', reply: 'once' },
            },
            SAID,
            IDLE,
          ]),
      },
    );

    // THE POINT: the host did not answer for the user.
    expect(rec.permissionReplies).toEqual([]);

    const asked = seen.find(([e]) => e === 'permission_asked');
    expect(asked).toBeDefined();
    expect(asked?.[1]).toMatchObject({
      permissionId: 'per_edit_1',
      action: 'edit',
      resources: ['app/page.tsx'],
      // Lifted out of opencode's per-tool metadata so a dialog can render the
      // change without knowing the tool vocabulary.
      path: '/app/app/page.tsx',
      callId: 'call_edit',
      // What "always" would actually commit to. A user cannot consent to a
      // session-wide approval of `app/*` without being shown that is what it is.
      always: ['app/*'],
    });
    expect(String(asked?.[1]['diff'])).toContain('+new');
    expect(String(asked?.[1]['summary'])).toContain('edit');
    // Server-authoritative, and the host's rather than the agent's: opencode
    // parks an ask on a Deferred with no timeout of its own, so the only
    // deadline that exists is the one the watchdog is counting down.
    expect(Date.parse(String(asked?.[1]['deadlineAt']))).toBeGreaterThan(Date.now());

    // The reply the route sent comes back as an event, and THAT is what the
    // driver reports — it is the only place the outcome of somebody else's
    // reply exists.
    const resolved = seen.find(([e]) => e === 'permission_resolved');
    expect(resolved?.[1]).toMatchObject({
      permissionId: 'per_edit_1',
      decision: 'allowed',
      decidedBy: 'user',
      reply: 'once',
    });
    expect(res.outcome).toBe('completed');
    expect(res.permissionUnanswered).toBe(false);
  });

  it('reports a refusal as denied, and the turn still finishes', async () => {
    const rec: Recorded = { permissionReplies: [], questionRejects: [] };
    const { seen, onStream } = frames();
    const res = await runAstraOverHttp(spec({ permissionMode: 'user', onStream }), {
      makeClient: () =>
        fakeClient(rec, [EDIT_ASK], [
          {
            type: 'permission.replied',
            properties: { sessionID: 'ses_test', requestID: 'per_edit_1', reply: 'reject' },
          },
          SAID,
          IDLE,
        ]),
    });
    expect(seen.find(([e]) => e === 'permission_resolved')?.[1]).toMatchObject({
      decision: 'denied',
      decidedBy: 'user',
      reply: 'reject',
    });
    // A refusal is not a failure. opencode turns it into a tool error the model
    // adapts to, so the turn carries on and completes.
    expect(res.outcome).toBe('completed');
  });

  it('shows a re-emitted ask exactly once', async () => {
    const rec: Recorded = { permissionReplies: [], questionRejects: [] };
    const { seen, onStream } = frames();
    await runAstraOverHttp(spec({ permissionMode: 'user', onStream }), {
      makeClient: () =>
        fakeClient(rec, [EDIT_ASK, EDIT_ASK, EDIT_ASK], [
          {
            type: 'permission.replied',
            properties: { sessionID: 'ses_test', requestID: 'per_edit_1', reply: 'once' },
          },
          IDLE,
        ]),
    });
    expect(seen.filter(([e]) => e === 'permission_asked')).toHaveLength(1);
    expect(seen.filter(([e]) => e === 'permission_resolved')).toHaveLength(1);
  });

  it('ends the turn on the fuse when nobody answers, and says so by name', async () => {
    const rec: Recorded = { permissionReplies: [], questionRejects: [] };
    const { seen, onStream } = frames();
    const res = await runAstraOverHttp(
      spec({
        permissionMode: 'user',
        onStream,
        // A human timescale compressed to 60ms. The clamp to noProgressMs is
        // lifted for an answerable ask, so this is honoured as given.
        permissionAskMs: 60,
        noProgressMs: 30_000,
      }),
      { makeClient: () => fakeClient(rec, [EDIT_ASK]) },
    );

    expect(res.permissionUnanswered).toBe(true);
    // Kept ALONGSIDE timedOut, never instead of it, so every existing reader of
    // this result keeps working.
    expect(res.timedOut).toBe(true);
    // The dialog is closed on the way out. Without this the run ends and the
    // modal stays up forever waiting on a turn that is already over.
    expect(seen.find(([e]) => e === 'permission_resolved')?.[1]).toMatchObject({
      permissionId: 'per_edit_1',
      decision: 'timeout',
    });
  });
});

describe('permissionMode: auto — unchanged, and still the default', () => {
  it('answers without being asked to, and attributes the decision to the host', async () => {
    const rec: Recorded = { permissionReplies: [], questionRejects: [] };
    const { seen, onStream } = frames();
    const res = await runAstraOverHttp(spec({ onStream }), {
      makeClient: () => fakeClient(rec, [EDIT_ASK], [SAID, IDLE]),
    });
    // No mode was stated at all — the default is the one that cannot hang.
    expect(rec.permissionReplies[0]?.reply).toBe('reject'); // `edit` is not auto-allowed
    expect(seen.find(([e]) => e === 'permission_asked')).toBeUndefined();
    expect(seen.find(([e]) => e === 'permission_resolved')?.[1]).toMatchObject({
      decision: 'denied',
      decidedBy: 'host',
    });
    expect(res.outcome).toBe('completed');
  });
});

describe('questionMode: user — the hang T097 found, answered', () => {
  it('emits question_asked with the options and marks the recommended one', async () => {
    const rec: Recorded = { permissionReplies: [], questionRejects: [] };
    const { seen, onStream } = frames();
    const res = await runAstraOverHttp(spec({ questionMode: 'user', onStream }), {
      makeClient: () =>
        fakeClient(rec, [QUESTION_ASK], [
          {
            type: 'question.replied',
            properties: {
              sessionID: 'ses_test',
              requestID: 'que_1',
              answers: [['Name and email (Recommended)']],
            },
          },
          SAID,
          IDLE,
        ]),
    });

    // The turn was NOT declined out from under the user — which is what T097
    // did, and what it said in its own log was a placeholder.
    expect(rec.questionRejects).toEqual([]);

    const asked = seen.find(([e]) => e === 'question_asked');
    expect(asked?.[1]).toMatchObject({ questionSetId: 'que_1', phase: 'agent_turn' });
    const questions = asked?.[1]['questions'] as Record<string, unknown>[];
    expect(questions[0]).toMatchObject({
      id: '0',
      header: 'Contact fields',
      text: 'Which fields should the contact section have?',
      multiSelect: false,
      allowCustom: true,
    });
    // `id` IS the label, so the route can forward what the client echoes without
    // holding an id→label table between the ask and the answer.
    expect(questions[0]!['options']).toEqual([
      {
        id: 'Name and email (Recommended)',
        label: 'Name and email (Recommended)',
        description: 'The usual minimum',
        recommended: true,
      },
      {
        id: 'Name, email and message',
        label: 'Name, email and message',
        description: 'Adds a message box',
      },
    ]);

    // And the turn CONTINUES rather than stalling to the tool ceiling.
    expect(seen.find(([e]) => e === 'question_resolved')?.[1]).toMatchObject({
      questionSetId: 'que_1',
      source: 'user',
      answers: [{ questionId: '0', optionIds: ['Name and email (Recommended)'] }],
    });
    expect(res.outcome).toBe('completed');
  });

  it('auto mode still declines, and now says so on the stream', async () => {
    const rec: Recorded = { permissionReplies: [], questionRejects: [] };
    const { seen, onStream } = frames();
    await runAstraOverHttp(spec({ onStream }), {
      makeClient: () =>
        fakeClient(rec, [QUESTION_ASK], [
          { type: 'question.rejected', properties: { requestID: 'que_1' } },
          SAID,
          IDLE,
        ]),
    });
    expect(rec.questionRejects).toEqual(['que_1']);
    expect(seen.find(([e]) => e === 'question_asked')).toBeUndefined();
    // `declined` rather than `user`: opencode reports a rejection to the model as
    // a dismissed tool call, not as an answer, and a UI should not draw it as one.
    expect(seen.find(([e]) => e === 'question_resolved')?.[1]).toMatchObject({
      source: 'declined',
    });
  });
});

describe('the prompt message id — what undo reverts to', () => {
  it('captures the FIRST user message of the turn', async () => {
    const rec: Recorded = { permissionReplies: [], questionRejects: [] };
    const res = await runAstraOverHttp(spec({}), {
      makeClient: () =>
        fakeClient(rec, [
          {
            type: 'message.updated',
            properties: { sessionID: 'ses_test', info: { id: 'msg_turn_1', role: 'user' } },
          },
          {
            type: 'message.updated',
            properties: { sessionID: 'ses_test', info: { id: 'msg_turn_2', role: 'assistant' } },
          },
          // A truncation continuation sends further user messages into the same
          // turn. Undoing the run means undoing from where it BEGAN.
          {
            type: 'message.updated',
            properties: { sessionID: 'ses_test', info: { id: 'msg_turn_3', role: 'user' } },
          },
          SAID,
          IDLE,
        ]),
    });
    expect(res.promptMessageId).toBe('msg_turn_1');
  });

  it('is null when the agent never announced one, so undo refuses rather than guessing', async () => {
    const rec: Recorded = { permissionReplies: [], questionRejects: [] };
    const res = await runAstraOverHttp(spec({}), {
      makeClient: () => fakeClient(rec, [SAID, IDLE]),
    });
    expect(res.promptMessageId).toBeNull();
  });
});
