// The multi-turn driver, against a scripted agent. (T097.)
//
// These run the REAL `runAstraOverHttp` — the watchdogs, the event translation,
// the metering and the terminal detection are all live — against a fake
// `OpencodeClient` that plays a script onto the event stream. That is the point:
// a test that stubs the driver proves the wiring and nothing about the
// guardrails, and the guardrails are the part with incidents behind them.

import { describe, it, expect, vi } from 'vitest';
import { runAstraOverHttp } from '../controller/session.js';
import type { OpencodeClient } from '../controller/opencode-client.js';
import type { AstraEvent } from '../controller/types.js';
import type { LlmCallRow } from '../usage/llm-usage.repository.js';
import {
  runThreadTurn,
  classifyTurn,
  type ThreadTurnDeps,
  type ThreadTurnInput,
} from './thread-turn.js';
import { budgetsForIntent, TURN_ARMS, renderThreadPrompt } from './thread-policy.js';

const WORKSPACE = 'ws-1';
const THREAD = 'th-1';
const USER = 'user-1';

/**
 * Config with tight arms, so an arm firing is a two-second test and not a
 * thirty-four-minute one.
 *
 * `noProgressMs` is small for a second reason: the watchdog polls at a quarter
 * of the SHORTEST time window, clamped to 1..10s, so a 60s stall budget would
 * put the first tick ten seconds away and no arm could ever fire inside a test.
 */
const AGENT_CONFIG = {
  noProgressMs: 4_000,
  maxWallclockMs: 60_000,
  toolExecutionMs: 60_000,
  noWriteProgressMs: 400,
  maxSpendUsd: 5,
  spendWinddownRatio: 0.8,
  motionNoProgressMs: 60_000,
  motionMaxWallclockMs: 60_000,
  planPhaseEnabled: false,
  opencodePort: 8000,
} as never;

interface Frame {
  event: string;
  data: Record<string, unknown>;
}

/** A scripted agent. `body` emits onto the event stream on real timers. */
function fakeAgent(
  body: (emit: (ev: AstraEvent) => void) => Promise<void> | void,
  opts: { sessionId?: string; text?: string } = {},
): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
  const sessionId = opts.sessionId ?? 'ses_new';
  return {
    async ping() {
      return true;
    },
    async createSession() {
      return { id: sessionId };
    },
    async sessionExists() {
      return true;
    },
    async subscribeEvents(onEvent: (ev: AstraEvent) => void, signal: AbortSignal) {
      handler = onEvent;
      await new Promise<void>((res) => {
        if (signal.aborted) return res();
        signal.addEventListener('abort', () => res(), { once: true });
      });
    },
    async sendPromptAsync() {
      void (async () => body((ev) => handler?.(ev)))();
      return { status: 204 };
    },
    async listMessages() {
      return [
        {
          info: { role: 'assistant', tokens: undefined },
          parts: [{ type: 'text', text: opts.text ?? 'done' }],
        },
      ];
    },
    async abort() {},
    async isIdle() {
      return true;
    },
  } as unknown as OpencodeClient;
}

const step = (input = 100): AstraEvent => ({
  type: 'message.part.updated',
  properties: {
    sessionID: 'ses_new',
    part: {
      type: 'step-finish',
      reason: 'stop',
      tokens: { input, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  },
});

const IDLE: AstraEvent = { type: 'session.idle', properties: { sessionID: 'ses_new' } };

/** A turn that reads, writes a file, and finishes. */
const HAPPY_TURN = (emit: (ev: AstraEvent) => void): void => {
  emit({ type: 'message.updated', properties: { sessionID: 'ses_new' } });
  emit({
    type: 'message.part.updated',
    properties: { sessionID: 'ses_new', part: { type: 'reasoning', text: 'planning the footer' } },
  });
  emit({
    type: 'message.part.updated',
    properties: {
      sessionID: 'ses_new',
      part: {
        type: 'tool',
        tool: 'write',
        callID: 'c1',
        state: { status: 'completed', input: { filePath: 'app/footer.tsx' }, output: '' },
      },
    },
  });
  emit(step());
  emit(IDLE);
};

interface Harness {
  deps: ThreadTurnDeps;
  frames: Frame[];
  input: ThreadTurnInput;
  finished: Array<Record<string, unknown>>;
  ledger: Array<Record<string, unknown>>;
  sessions: Array<{ threadId: string; sessionId: string }>;
  drivenSpecs: Array<Record<string, unknown>>;
  controllers: AbortController[];
}

function harness(
  client: OpencodeClient,
  over: {
    intent?: ThreadTurnInput['intent'];
    storedSession?: string | null;
    storedMeta?: { contextTokens?: number } | null;
    probeLive?: boolean;
  } = {},
): Harness {
  const frames: Frame[] = [];
  const finished: Array<Record<string, unknown>> = [];
  const ledger: Array<Record<string, unknown>> = [];
  const sessions: Array<{ threadId: string; sessionId: string }> = [];
  const drivenSpecs: Array<Record<string, unknown>> = [];
  const controllers: AbortController[] = [];

  const deps: ThreadTurnDeps = {
    config: { agent: AGENT_CONFIG } as never,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    threads: {
      getAgentSessionFor: async () => over.storedSession ?? null,
      getAgentSessionMeta: async () => over.storedMeta ?? null,
      setAgentSession: async (threadId: string, sessionId: string) => {
        sessions.push({ threadId, sessionId });
      },
      setAgentSessionMeta: async () => {},
      insertMessage: async () => ({}) as never,
    } as never,
    runs: {
      markRunning: async () => true,
      finish: async (args: Record<string, unknown>) => {
        finished.push(args);
        return true;
      },
    } as never,
    llmUsage: {
      insertCallEvents: async (rows: LlmCallRow[]) => {
        ledger.push(...(rows as unknown as Array<Record<string, unknown>>));
        return rows.length;
      },
    },
    container: {
      getProjectContainerRow: async () => ({ container_id: 'ctr-1', status: 'running' }),
      getContainerEndpoints: async () => ({ host: '127.0.0.1', ports: { agent: 8000 } }),
    },
    resume: { resume: async () => ({}) },
    waitForEngineServices: async () => {},
    cancelRegistry: {
      register: (_runId, _ws, controller) => controllers.push(controller),
      release: () => {},
    },
    probeSession: async () => over.probeLive ?? true,
    drive: (spec) => {
      drivenSpecs.push(spec as unknown as Record<string, unknown>);
      return runAstraOverHttp(spec, { makeClient: () => client });
    },
  };

  return {
    deps,
    frames,
    finished,
    ledger,
    sessions,
    drivenSpecs,
    controllers,
    input: {
      workspaceId: WORKSPACE,
      threadId: THREAD,
      runId: 'run-1',
      userId: USER,
      prompt: 'add a footer with the year',
      intent: over.intent ?? 'build',
      platform: 'web',
      writer: { write: (event, data) => frames.push({ event, data: data as Record<string, unknown> }) },
    },
  };
}

describe('a thread turn, end to end', () => {
  it('translates the agent stream into the contract and ends on done', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    const out = await runThreadTurn(h.deps, h.input);

    expect(out.status).toBe('succeeded');
    const names = h.frames.map((f) => f.event);
    // run_start first, done last, and nothing after it.
    expect(names[0]).toBe('run_start');
    expect(names[names.length - 1]).toBe('done');
    expect(names).toContain('thinking');
    expect(names).toContain('tool_result');
    expect(names).toContain('file_write');
    expect(names).toContain('cost_update');
    expect(names).toContain('run_complete');
    // Exactly one terminal, and it is not an error.
    expect(names.filter((n) => n === 'done')).toHaveLength(1);
    expect(names).not.toContain('run_error');

    const write = h.frames.find((f) => f.event === 'file_write');
    expect(write?.data['path']).toBe('app/footer.tsx');
    const cost = h.frames.filter((f) => f.event === 'cost_update').at(-1);
    expect((cost?.data['tokens'] as Record<string, number>).input).toBe(100);
  });

  it('meters the turn into llm_call_events against the RUN', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    await runThreadTurn(h.deps, h.input);
    expect(h.ledger).toHaveLength(1);
    expect(h.ledger[0]).toMatchObject({
      run_id: 'run-1',
      workspace_id: WORKSPACE,
      user_id: USER,
      stage: 'astra_build',
      call_index: 0,
    });
  });

  it('closes the run row with a status, a reason and a cost', async () => {
    const h = harness(fakeAgent(HAPPY_TURN));
    await runThreadTurn(h.deps, h.input);
    expect(h.finished).toHaveLength(1);
    expect(h.finished[0]).toMatchObject({
      runId: 'run-1',
      status: 'succeeded',
      terminationReason: 'completed',
    });
    expect(Number(h.finished[0]?.['costUsd'])).toBeGreaterThan(0);
  });
});

describe('one agent session per thread', () => {
  it('opens a session on the first turn and persists it the moment it is known', async () => {
    const h = harness(fakeAgent(HAPPY_TURN, { sessionId: 'ses_new' }), { storedSession: null });
    const out = await runThreadTurn(h.deps, h.input);
    expect(out.resumedSession).toBe(false);
    expect(h.sessions).toEqual([{ threadId: THREAD, sessionId: 'ses_new' }]);
    // A cold session is told where it is; there is nowhere else for it to learn.
    expect(String(h.drivenSpecs[0]?.['prompt'])).toContain('existing project at /app');
  });

  it('CONTINUES that session on the next turn, and stops re-sending the preamble', async () => {
    // The whole product: turn two saying "change the footer you just added"
    // only means anything if the model is still in the conversation where it
    // added one. The preamble drops out because the session already holds it —
    // re-sending it every turn pays twice and reads as a correction.
    const h = harness(fakeAgent(HAPPY_TURN, { sessionId: 'ses_new' }), {
      storedSession: 'ses_new',
      storedMeta: { contextTokens: 12_000 },
      probeLive: true,
    });
    const out = await runThreadTurn(h.deps, {
      ...h.input,
      runId: 'run-2',
      prompt: 'change the footer you just added to say Built with Vessel',
    });
    expect(out.resumedSession).toBe(true);
    expect(h.drivenSpecs[0]?.['resumeSessionId']).toBe('ses_new');
    expect(h.drivenSpecs[0]?.['prompt']).toBe(
      'change the footer you just added to say Built with Vessel',
    );
  });

  it('FAILS COLD when the session is not live in the running process', async () => {
    // A persisted id is not a live one: a container recycle leaves opencode
    // holding a stale DB handle, and prompting a dead id does no work at all.
    const h = harness(fakeAgent(HAPPY_TURN), {
      storedSession: 'ses_dead',
      storedMeta: { contextTokens: 12_000 },
      probeLive: false,
    });
    await runThreadTurn(h.deps, h.input);
    expect(h.drivenSpecs[0]?.['resumeSessionId']).toBeUndefined();
    expect(String(h.drivenSpecs[0]?.['prompt'])).toContain('existing project at /app');
  });

  it('FAILS COLD when nothing is known about how full the session is', async () => {
    // Unknown occupancy is not "empty" — resuming on a guess risks landing in a
    // mid-turn compaction, which is worse than the cold start it avoided.
    const h = harness(fakeAgent(HAPPY_TURN), { storedSession: 'ses_x', storedMeta: null });
    await runThreadTurn(h.deps, h.input);
    expect(h.drivenSpecs[0]?.['resumeSessionId']).toBeUndefined();
  });
});

describe('the arms are opt-in per intent', () => {
  it('build and refine arm the no-write watchdog; chat does not', () => {
    expect(budgetsForIntent('build', AGENT_CONFIG).noWriteProgressMs).toBe(400);
    expect(budgetsForIntent('refine', AGENT_CONFIG).noWriteProgressMs).toBe(400);
    expect(budgetsForIntent('chat', AGENT_CONFIG).noWriteProgressMs).toBe(0);
  });

  it('every intent keeps the no-progress arm — a stall is a stall', () => {
    for (const intent of ['build', 'chat', 'refine'] as const) {
      expect(budgetsForIntent(intent, AGENT_CONFIG).noProgressMs, intent).toBe(4_000);
    }
  });

  it('KILLS a build turn that reads for ever and writes nothing', async () => {
    // The arm that would have ended web run-4 at ten minutes instead of
    // thirty-four. A build turn exists to change files.
    const h = harness(
      fakeAgent(async (emit) => {
        emit({ type: 'message.updated', properties: { sessionID: 'ses_new' } });
        for (let i = 0; i < 20; i += 1) {
          emit({
            type: 'message.part.updated',
            properties: {
              sessionID: 'ses_new',
              part: {
                type: 'tool',
                tool: 'read',
                callID: `c${i}`,
                state: { status: 'completed', input: { filePath: `f${i}.ts` }, output: '' },
              },
            },
          });
          await new Promise((r) => setTimeout(r, 130));
        }
        emit(IDLE);
      }),
      { intent: 'build' },
    );
    const out = await runThreadTurn(h.deps, h.input);
    expect(out.status).toBe('failed');
    expect(out.terminationReason).toBe('timed_out');
    expect(h.frames.find((f) => f.event === 'run_error')?.data['code']).toBe('timeout');
  });

  it('LETS THE SAME TURN FINISH when the intent is chat', async () => {
    // Identical timing, identical absence of writes. A question is not a build,
    // and a timer that kills every correct answer is not a guardrail.
    const h = harness(
      fakeAgent(async (emit) => {
        emit({ type: 'message.updated', properties: { sessionID: 'ses_new' } });
        for (let i = 0; i < 20; i += 1) {
          emit({
            type: 'message.part.updated',
            properties: {
              sessionID: 'ses_new',
              part: {
                type: 'tool',
                tool: 'read',
                callID: `c${i}`,
                state: { status: 'completed', input: { filePath: `f${i}.ts` }, output: '' },
              },
            },
          });
          await new Promise((r) => setTimeout(r, 130));
        }
        emit(step());
        emit(IDLE);
      }),
      { intent: 'chat' },
    );
    const out = await runThreadTurn(h.deps, h.input);
    expect(out.status).toBe('succeeded');
    expect(h.frames.map((f) => f.event)).not.toContain('run_error');
  });

  it('runs a chat turn as the READ-ONLY agent, so it cannot write at all', () => {
    // Enforcement rather than instruction. The no-write arm being off for chat
    // is only safe because there is nothing for it to catch.
    expect(TURN_ARMS.chat.agent).toBe('plan');
    expect(TURN_ARMS.build.agent).toBeUndefined();
  });

  it('sends a chat turn through the read-only agent on the wire', async () => {
    const h = harness(fakeAgent(HAPPY_TURN), { intent: 'chat' });
    await runThreadTurn(h.deps, h.input);
    expect(h.drivenSpecs[0]?.['agent']).toBe('plan');
    expect(h.ledger[0]).toMatchObject({ stage: 'astra_chat', is_refinement: true });
  });
});

describe('cancel', () => {
  it('stops the turn, records it as cancelled, and is NOT an error', async () => {
    const h = harness(
      fakeAgent(async (emit) => {
        emit({ type: 'message.updated', properties: { sessionID: 'ses_new' } });
        // …and then it works for a long time, until something stops it.
        await new Promise((r) => setTimeout(r, 5_000));
        emit(IDLE);
      }),
    );
    const turn = runThreadTurn(h.deps, h.input);
    // The registry hands the cancel route this controller. Give the driver a
    // moment to register and start before pulling it.
    await new Promise((r) => setTimeout(r, 120));
    expect(h.controllers).toHaveLength(1);
    h.controllers[0]?.abort();

    const out = await turn;
    expect(out.status).toBe('cancelled');
    expect(out.terminationReason).toBe('aborted_by_user');
    const names = h.frames.map((f) => f.event);
    expect(names).toContain('run_cancelled');
    // A cancel is not a failure. Classifying a user's Stop as one is what put a
    // permanent red chip in the chat history.
    expect(names).not.toContain('run_error');
    expect(names[names.length - 1]).toBe('done');
    expect(h.finished[0]).toMatchObject({ status: 'cancelled' });
  });

  it('does not restart a run something else already resolved', async () => {
    // The window between the route's 202 and the driver's first line is narrow
    // and real; a cancel that lands inside it must win.
    const h = harness(fakeAgent(HAPPY_TURN));
    h.deps.runs.markRunning = async () => false;
    const out = await runThreadTurn(h.deps, h.input);
    expect(out.status).toBe('cancelled');
    expect(h.drivenSpecs).toHaveLength(0);
  });
});

describe('classifyTurn — an unanswered ask is not a stall', () => {
  const base = {
    platform: 'web' as const,
    outcome: 'failed' as const,
    sessionId: 'ses_1',
    resumedSession: false,
    resumeUnavailable: false,
    cancelled: false,
    connectFailed: false,
    timedOut: true,
    spendCapped: false,
    spendWinddown: false,
    text: '',
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    spentUsd: 0,
    calls: [],
    sawTerminal: false,
    truncated: false,
    continuations: 0,
    permissionDenials: [],
    permissionUnanswered: true,
    promptMessageId: null,
    errorMessage: null,
  };

  it('records unanswered_permission, not timed_out', () => {
    // Both flags are set — `permissionUnanswered` is kept ALONGSIDE `timedOut`
    // so every existing reader keeps working — and the specific name has to win,
    // or "the user walked away" lands in the same bucket as "the model stopped
    // emitting", which is the bucket anyone counting defects counts.
    expect(classifyTurn(base)).toEqual({
      status: 'failed',
      terminationReason: 'unanswered_permission',
      event: 'run_error',
      errorCode: 'unanswered_permission',
    });
  });

  it('still yields timed_out for every other watchdog arm', () => {
    expect(classifyTurn({ ...base, permissionUnanswered: false }).terminationReason).toBe(
      'timed_out',
    );
  });

  it('is outranked by a cancel, because a Stop decides whether a run is charged', () => {
    expect(classifyTurn({ ...base, cancelled: true }).terminationReason).toBe('aborted_by_user');
  });
});

describe('classifyTurn', () => {
  const base = {
    outcome: 'completed' as const,
    cancelled: false,
    spendCapped: false,
    timedOut: false,
    connectFailed: false,
    truncated: false,
  };

  it('a cancel outranks a breach — a stopped run did not fail for cost', () => {
    const v = classifyTurn({ ...base, cancelled: true, spendCapped: true } as never);
    expect(v).toMatchObject({ status: 'cancelled', event: 'run_cancelled', cancelReason: 'user' });
  });

  it('a spend cap is a cancellation with a reason, not a red error', () => {
    const v = classifyTurn({ ...base, outcome: 'failed', spendCapped: true } as never);
    expect(v).toMatchObject({ event: 'run_cancelled', cancelReason: 'spend_cap' });
  });

  it('every other watchdog arm is a timeout error', () => {
    const v = classifyTurn({ ...base, outcome: 'failed', timedOut: true } as never);
    expect(v).toMatchObject({ event: 'run_error', errorCode: 'timeout' });
  });

  it('a truncated turn is a WARNING, never a clean success', () => {
    // Its last tool call never ran, so the work it announced is not on disk.
    // Reporting it as done is how generation feb1c2c2 shipped a starter template.
    const v = classifyTurn({ ...base, truncated: true } as never);
    expect(v).toMatchObject({ status: 'succeeded_with_warnings', event: 'run_complete' });
  });
});

describe('renderThreadPrompt', () => {
  it('sends the user words alone into a warm session', () => {
    expect(renderThreadPrompt({ intent: 'build', prompt: 'hi', warmSession: true })).toBe('hi');
  });

  it('gives a cold chat session the read-only rule its agent already enforces', () => {
    const p = renderThreadPrompt({ intent: 'chat', prompt: 'what is this?', warmSession: false });
    expect(p).toContain('READ-ONLY');
    expect(p.endsWith('what is this?')).toBe(true);
  });
});
