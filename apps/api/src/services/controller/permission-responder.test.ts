// Tests for the host-side permission responder and its wiring into the driver.
//
// The bug these exist for: opencode parks a tool call on a Deferred that only an
// HTTP reply can settle, and there is no operator in the sandbox to send one.
// Generation 70db5940 (2026-08-03) asked to read `app/.env.local`, was never
// answered, and emitted nothing for 12m06s until its container was destroyed.
//
// Two guarantees are asserted here, in this order of importance:
//   1. an ask ALWAYS gets an answer, within one event-loop turn;
//   2. when the answer cannot be delivered, the turn dies loudly and quickly
//      instead of waiting — because guarantee 1 depends on a route and a payload
//      shape we do not own.

import { describe, it, expect, vi } from 'vitest';
import {
  parsePermissionAsk,
  parsePermissionReply,
  decidePermissionAsk,
  rejectionFeedback,
  AUTO_ALLOWED_ACTIONS,
} from './permission-responder.js';
import { runAstraOverHttp } from './session.js';
import type { OpencodeClient } from './opencode-client.js';
import type { AstraEvent, AstraRunSpec } from './types.js';

/** The event that deadlocked generation 70db5940, byte for byte in shape. */
const ENV_READ_ASK: AstraEvent = {
  type: 'permission.asked',
  properties: {
    id: 'per_fc5bfbfd3001k1L12coqjXxDq3',
    sessionID: 'ses_test',
    permission: 'read',
    patterns: ['app/.env.local'],
    metadata: {},
    always: ['*'],
    tool: { messageID: 'msg_1', callID: 'call_1' },
  },
};

describe('permission-responder decoding', () => {
  it('decodes the V1 ask that actually deadlocked a generation', () => {
    const ask = parsePermissionAsk(ENV_READ_ASK);
    expect(ask).toEqual({
      id: 'per_fc5bfbfd3001k1L12coqjXxDq3',
      sessionId: 'ses_test',
      action: 'read',
      resources: ['app/.env.local'],
      // T098 additions. `callId` pairs the dialog with the `tool_call` frame it
      // is blocking; `always` is what a user would be committing to by answering
      // "always" — approving every read for the session, not this one file — and
      // a user cannot consent to that without being shown it. `metadata` is
      // absent because this ask's was `{}`; a `read` ask carries none.
      callId: 'call_1',
      always: ['*'],
    });
  });

  it('decodes the V2 shape too — an ask we cannot parse is an ask we cannot answer', () => {
    const ask = parsePermissionAsk({
      type: 'permission.v2.asked',
      properties: { id: 'per_2', sessionID: 'ses_test', action: 'edit', resources: ['a.ts'] },
    });
    expect(ask?.action).toBe('edit');
    expect(ask?.resources).toEqual(['a.ts']);
  });

  it('still yields an id for an unrecognised action, so it can be timed out', () => {
    const ask = parsePermissionAsk({
      type: 'permission.asked',
      properties: { id: 'per_3', sessionID: 'ses_test' },
    });
    expect(ask).toEqual({ id: 'per_3', sessionId: 'ses_test', action: 'unknown', resources: [] });
  });

  it('ignores non-permission events and ids-less asks', () => {
    expect(parsePermissionAsk({ type: 'session.idle', properties: {} })).toBeNull();
    expect(parsePermissionAsk({ type: 'permission.asked', properties: {} })).toBeNull();
    expect(parsePermissionReply({ type: 'session.idle', properties: {} })).toBeNull();
    expect(
      parsePermissionReply({ type: 'permission.replied', properties: { requestID: 'per_1' } }),
    ).toBe('per_1');
  });
});

describe('permission-responder policy', () => {
  it('approves workspace reads — the file the platform itself provisioned', () => {
    expect(decidePermissionAsk(parsePermissionAsk(ENV_READ_ASK)!)).toBe('once');
  });

  it('approves doom_loop rather than erroring out of the stream processor', () => {
    expect(decidePermissionAsk({ id: 'x', sessionId: null, action: 'doom_loop', resources: ['read'] })).toBe(
      'once',
    );
  });

  it('rejects everything else, including actions that do not exist yet', () => {
    for (const action of ['edit', 'bash', 'webfetch', 'external_directory', 'something_new']) {
      expect(decidePermissionAsk({ id: 'x', sessionId: null, action, resources: [] })).toBe('reject');
    }
  });

  it('never answers "always" — a saved approval would outlive the turn', () => {
    // `always` writes into the project permission store and silently widens the
    // policy of every later run. Policy belongs in opencode-config.ts.
    const replies = [...AUTO_ALLOWED_ACTIONS, 'edit', 'bash'].map((action) =>
      decidePermissionAsk({ id: 'x', sessionId: null, action, resources: [] }),
    );
    expect(replies).not.toContain('always');
  });

  it('tells the model why it was refused and not to retry', () => {
    const msg = rejectionFeedback({ id: 'x', sessionId: null, action: 'bash', resources: ['/etc/*'] });
    expect(msg).toContain('bash');
    expect(msg).toContain('/etc/*');
    expect(msg).toMatch(/do not retry/i);
  });
});

// ── Driver wiring ──────────────────────────────────────────────────────────

interface FakeOpts {
  /** false ⇒ the reply route fails, which must NOT become a silent wait. */
  replyOk?: boolean;
  /** Events emitted once the prompt starts. */
  script?: AstraEvent[];
  /** No terminal is ever emitted, to simulate a wedged turn. */
  hang?: boolean;
}

function fakeClient(
  opts: FakeOpts,
  seen: { id: string; reply: string; message?: string | undefined }[],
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
    async sendPromptAsync(_id: string, _prompt: string, _signal?: AbortSignal) {
      for (const ev of opts.script ?? []) handler?.(ev);
      // `hang` is the same deadlock in the shape the async path has: opencode
      // ACCEPTED the prompt and the turn then never reaches a terminal, so the
      // driver waits on an idle that is not coming. (It used to be a blocking
      // POST that never returned.) Either way the ask fuse is the only thing
      // that can end it, which is what the test measures.
      return { status: 204 };
    },
    async listMessages() {
      return [];
    },
    async replyPermission(id: string, reply: string, message?: string) {
      seen.push({ id, reply, message });
      return opts.replyOk !== false;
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

describe('runAstraOverHttp permission handling', () => {
  it('answers the .env.local ask that deadlocked 70db5940, and the turn completes', async () => {
    const seen: { id: string; reply: string }[] = [];
    const res = await runAstraOverHttp(baseSpec(), {
      makeClient: () =>
        fakeClient({ script: [ENV_READ_ASK, { type: 'session.idle', properties: {} }] }, seen),
    });
    expect(seen).toEqual([{ id: 'per_fc5bfbfd3001k1L12coqjXxDq3', reply: 'once', message: undefined }]);
    expect(res.outcome).toBe('completed');
    expect(res.permissionDenials).toEqual([]);
  });

  it('rejects an unapprovable ask and surfaces it as a finding', async () => {
    const seen: { id: string; reply: string; message?: string | undefined }[] = [];
    const ask: AstraEvent = {
      type: 'permission.asked',
      properties: { id: 'per_9', sessionID: 'ses_test', permission: 'bash', patterns: ['rm -rf /'] },
    };
    const res = await runAstraOverHttp(baseSpec(), {
      makeClient: () => fakeClient({ script: [ask, { type: 'session.idle', properties: {} }] }, seen),
    });
    expect(seen[0]?.reply).toBe('reject');
    expect(seen[0]?.message).toMatch(/do not retry/i);
    expect(res.permissionDenials).toEqual([{ action: 'bash', resources: ['rm -rf /'] }]);
  });

  it('answers a re-emitted ask exactly once', async () => {
    const seen: { id: string; reply: string }[] = [];
    await runAstraOverHttp(baseSpec(), {
      makeClient: () =>
        fakeClient({ script: [ENV_READ_ASK, ENV_READ_ASK, { type: 'session.idle', properties: {} }] }, seen),
    });
    expect(seen).toHaveLength(1);
  });

  it('kills a turn whose reply could not be delivered, loudly, on the ask fuse', async () => {
    // The guarantee that does not depend on the reply route working. Without it
    // this is 70db5940 again: a blocked tool call reported as `running`, the
    // 15-minute tool ceiling, and silence.
    const seen: { id: string; reply: string }[] = [];
    const error = vi.fn();
    const script: AstraEvent[] = [
      {
        type: 'message.part.updated',
        properties: {
          sessionID: 'ses_test',
          part: { type: 'tool', tool: 'read', callID: 'call_1', state: { status: 'running' } },
        },
      },
      ENV_READ_ASK,
    ];
    const res = await runAstraOverHttp(
      baseSpec({
        // 4s stall budget ⇒ a 1s poll; the 150ms fuse is what actually fires,
        // and the 15-minute tool ceiling is what it has to beat.
        noProgressMs: 4_000,
        toolExecutionMs: 900_000,
        permissionAskMs: 150,
        log: { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      }),
      { makeClient: () => fakeClient({ replyOk: false, hang: true, script }, seen) },
    );

    expect(seen).toHaveLength(1); // it did try
    expect(res.timedOut).toBe(true);
    expect(res.outcome).toBe('failed');
    const calls = error.mock.calls as [{ asks?: { action: string }[] }, string][];
    const logged = calls.map((c) => c[1]);
    expect(logged).toContain('astra_permission_reply_failed');
    expect(logged).toContain('astra_permission_ask_unanswered');
    const unanswered = calls.find((c) => c[1] === 'astra_permission_ask_unanswered');
    expect(unanswered?.[0].asks?.[0]?.action).toBe('read');
  }, 10_000);

  it('a reply from somewhere else also unblocks the turn', async () => {
    const seen: { id: string; reply: string }[] = [];
    const res = await runAstraOverHttp(
      baseSpec({ noProgressMs: 4_000, permissionAskMs: 150 }),
      {
        makeClient: () =>
          fakeClient(
            {
              replyOk: false,
              script: [
                ENV_READ_ASK,
                {
                  type: 'permission.replied',
                  properties: {
                    sessionID: 'ses_test',
                    requestID: 'per_fc5bfbfd3001k1L12coqjXxDq3',
                    reply: 'once',
                  },
                },
                { type: 'session.idle', properties: {} },
              ],
            },
            seen,
          ),
      },
    );
    expect(res.timedOut).toBe(false);
    expect(res.outcome).toBe('completed');
  });
});
