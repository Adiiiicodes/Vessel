// Shared fixtures for the thread-turn tests (`thread-turn.test.ts`,
// `thread-post-turn.test.ts`): the scripted agent, the deps harness and the
// post-turn port. Not a test file and not imported by anything that ships.

import { vi } from 'vitest';
import { runAstraOverHttp } from '../controller/session.js';
import type { OpencodeClient } from '../controller/opencode-client.js';
import type { AstraEvent, AstraRunResult, AstraRunSpec } from '../controller/types.js';
import type { LlmCallRow } from '../usage/llm-usage.repository.js';
import { emptyVerification } from '../controller/verification.js';
import type { PostTurnPort, ThreadTurnDeps, ThreadTurnInput } from './thread-turn.js';
import type { PostTurnReport } from './thread-policy.js';

export const WORKSPACE = 'ws-1';
export const THREAD = 'th-1';
export const USER = 'user-1';

/**
 * Config with tight arms, so an arm firing is a two-second test and not a
 * thirty-four-minute one.
 *
 * `noProgressMs` is small for a second reason: the watchdog polls at a quarter
 * of the SHORTEST time window, clamped to 1..10s, so a 60s stall budget would
 * put the first tick ten seconds away and no arm could ever fire inside a test.
 */
export const AGENT_CONFIG = {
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

export interface Frame {
  event: string;
  data: Record<string, unknown>;
}

/** A scripted agent. `body` emits onto the event stream on real timers. */
export function fakeAgent(
  body: (emit: (ev: AstraEvent) => void) => Promise<void> | void,
  opts: { sessionId?: string; text?: string; live?: boolean } = {},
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
      return opts.live ?? true;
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

export const step = (input = 100): AstraEvent => ({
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

export const IDLE: AstraEvent = { type: 'session.idle', properties: { sessionID: 'ses_new' } };

/** A turn that reads, writes a file, and finishes. */
export const HAPPY_TURN = (emit: (ev: AstraEvent) => void): void => {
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

export interface Harness {
  deps: ThreadTurnDeps;
  frames: Frame[];
  input: ThreadTurnInput;
  finished: Array<Record<string, unknown>>;
  ledger: Array<Record<string, unknown>>;
  sessions: Array<{ threadId: string; sessionId: string }>;
  drivenSpecs: Array<Record<string, unknown>>;
  controllers: AbortController[];
  recapReads: Array<{ threadId: string; limit: number }>;
}

export function harness(
  client: OpencodeClient,
  over: {
    intent?: ThreadTurnInput['intent'];
    storedSession?: string | null;
    storedMeta?: { contextTokens?: number } | null;
    probeLive?: boolean;
    /** The thread's stored rows, oldest first. `run_id` defaults to an old run. */
    history?: Array<{ role: string; content: string; run_id?: string | null }>;
    historyFails?: boolean;
    /** The workspace exec port. Absent ⇒ the deps carry none. */
    exec?: (containerId: string, cmd: string) => Promise<string>;
  } = {},
): Harness {
  const frames: Frame[] = [];
  const finished: Array<Record<string, unknown>> = [];
  const ledger: Array<Record<string, unknown>> = [];
  const sessions: Array<{ threadId: string; sessionId: string }> = [];
  const drivenSpecs: Array<Record<string, unknown>> = [];
  const controllers: AbortController[] = [];
  const recapReads: Array<{ threadId: string; limit: number }> = [];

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
      listRecentMessages: async (threadId: string, limit: number) => {
        recapReads.push({ threadId, limit });
        if (over.historyFails) throw new Error('db down');
        return (over.history ?? []).map((m) => ({ run_id: 'run-0', ...m })).slice(-limit);
      },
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
    // The container declares the chat agent; the tests that say otherwise say so.
    probeAgent: async () => true,
    ...(over.exec ? { exec: over.exec } : {}),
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
    recapReads,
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

// ── AFTER A TURN THAT CHANGED FILES ─────────────────────────────────────────

/** A post-turn port that records what was asked of it, in order. */
export function postTurnPort(over: Partial<PostTurnPort> = {}): { port: PostTurnPort; calls: string[] } {
  const calls: string[] = [];
  const port: PostTurnPort = {
    capturePages: async () => {
      calls.push('capturePages');
      return ['app/page.tsx'];
    },
    ensurePreview: async () => {
      calls.push('ensurePreview');
      return { ok: true, lane: 'web', rungReached: 0, reason: null, notBootable: false };
    },
    runChecks: async () => {
      calls.push('runChecks');
      return { ran: ['page-sweep'], findings: [], skipped: [] };
    },
    ...over,
  };
  return { port, calls };
}

export const BROKEN_PAGE = {
  check: 'page-sweep' as const,
  severity: 'error' as const,
  message: '/pricing answered 500: TypeError: plans.map is not a function',
  route: '/pricing',
};

/** A driver result, for the turns whose ending is scripted rather than played. */
export const driven = (over: Partial<AstraRunResult> = {}): AstraRunResult => ({
  platform: 'web',
  outcome: 'completed',
  sessionId: 'ses_new',
  resumedSession: false,
  resumeUnavailable: false,
  cancelled: false,
  connectFailed: false,
  timedOut: false,
  spendCapped: false,
  spendWinddown: false,
  text: 'Added the footer.',
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  spentUsd: 0,
  calls: [],
  sawTerminal: true,
  truncated: false,
  continuations: 0,
  errorMessage: null,
  permissionDenials: [],
  permissionUnanswered: false,
  promptMessageId: null,
  verification: emptyVerification(),
  contextTokens: 0,
  ...over,
});

/** A scripted driver that reports one file written, then returns `results` in turn. */
export const scriptedDrive =
  (h: Harness, ...results: AstraRunResult[]): NonNullable<ThreadTurnDeps['drive']> =>
  (async (spec: AstraRunSpec) => {
    h.drivenSpecs.push(spec as unknown as Record<string, unknown>);
    spec.onStream?.('file_write', { engine: 'astra', path: 'app/footer.tsx' });
    return results[Math.min(h.drivenSpecs.length, results.length) - 1];
  }) as never;

/** Off the LAST close: a turn with a post-turn phase closes its run before it and again after. */
export const postTurnOf = (h: Harness): PostTurnReport | undefined =>
  (h.finished[h.finished.length - 1]?.['summary'] as { postTurn?: PostTurnReport } | undefined)?.postTurn;
