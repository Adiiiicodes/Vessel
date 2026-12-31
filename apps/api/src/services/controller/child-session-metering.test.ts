// Subagent (child-session) metering. opencode runs `@explore`/task subagents in
// their OWN sessions, and each emits its own step-finish token counts. The SSE
// subscription used to hard-filter on the parent session id, so every one of
// those steps was invisible: spentUsd under-reported (~28% on measured runs) and
// VESSEL_AGENT_MAX_SPEND_USD enforced against the undercount, letting a run bill past
// its cap before the watchdog saw it.
//
// These tests pin the two halves of the fix:
//   • the client adopts sessions announced with info.parentID inside our scope
//     (transitively) and keeps everything else out, and
//   • the driver meters the adopted child's tokens while NOT mistaking a child
//     going idle for its own terminal.

import { describe, it, expect, vi } from 'vitest';
import { OpencodeClient } from './opencode-client.js';
import { runAstraOverHttp } from './session.js';
import type { AstraEvent, AstraRunSpec } from './types.js';

/** Serve a canned SSE body from a stubbed fetch, then collect what got through. */
async function eventsFrom(lines: string[], sessionId: string): Promise<AstraEvent[]> {
  const body = lines.map((l) => `data: ${l}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, body: stream } as unknown as Response);
  const original = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    const client = new OpencodeClient({ baseUrl: 'http://127.0.0.1:8000', directory: '/app' });
    const got: AstraEvent[] = [];
    await client.subscribeEvents((ev) => got.push(ev), new AbortController().signal, sessionId);
    return got;
  } finally {
    globalThis.fetch = original;
  }
}

const j = (v: unknown): string => JSON.stringify(v);
const step = (sid: string, input: number): string =>
  j({
    type: 'message.part.updated',
    properties: {
      sessionID: sid,
      part: { type: 'step-finish', tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
    },
  });
const reasoning = (sid: string, text: string): string =>
  j({
    type: 'message.part.updated',
    properties: { sessionID: sid, part: { type: 'reasoning', text } },
  });

describe('OpencodeClient.subscribeEvents session scoping', () => {
  it('lets a subagent session through once it is announced as our child', async () => {
    const got = await eventsFrom(
      [
        step('ses_parent', 100),
        // The announcement is tagged with the CHILD's id — it must be inspected
        // before the scope filter, or the linkage is never learned.
        j({ type: 'session.created', properties: { sessionID: 'ses_child', info: { id: 'ses_child', parentID: 'ses_parent' } } }),
        step('ses_child', 4_000),
      ],
      'ses_parent',
    );
    const inputs = got
      .filter((e) => e.type === 'message.part.updated')
      .map((e) => ((e.properties['part'] as { tokens: { input: number } }).tokens.input));
    expect(inputs).toEqual([100, 4_000]);
  });

  it('adopts a grandchild (a subagent that spawns its own subagent)', async () => {
    const got = await eventsFrom(
      [
        j({ type: 'session.created', properties: { sessionID: 'ses_child', info: { parentID: 'ses_parent' } } }),
        j({ type: 'session.created', properties: { sessionID: 'ses_grand', info: { parentID: 'ses_child' } } }),
        step('ses_grand', 777),
      ],
      'ses_parent',
    );
    expect(got.some((e) => e.properties['sessionID'] === 'ses_grand' && e.type === 'message.part.updated')).toBe(true);
  });

  // Regression (train #18, thinking strip static during fresh generations):
  // a subagent's first burst of activity (its reasoning blob, in particular)
  // can arrive on the wire before the session.created/updated event that
  // reveals its parentID — opencode's own event emission for a child session
  // isn't guaranteed to order after the linkage announcement. The old filter
  // just dropped anything not yet in scope, permanently losing that child's
  // entire thinking burst. A greenfield build leans heavily on subagents
  // (unlike a single-session refine, where this filter never engages), which
  // is why the strip went static only on fresh generations.
  it('buffers and replays a child session event that arrives BEFORE its session.created', async () => {
    const got = await eventsFrom(
      [
        reasoning('ses_child', 'Thinking about the schema...'),
        j({ type: 'session.created', properties: { sessionID: 'ses_child', info: { parentID: 'ses_parent' } } }),
      ],
      'ses_parent',
    );
    const thinking = got.find(
      (e) => e.type === 'message.part.updated' && (e.properties['part'] as { type: string }).type === 'reasoning',
    );
    expect(thinking).toBeDefined();
    expect(thinking?.properties['sessionID']).toBe('ses_child');
  });

  it('delivers the announcement BEFORE the buffered events it explains, for a grandchild too', async () => {
    // The driver learns the turn's sessions from these same events. Handed a
    // child's buffered step first, it metered it as a stranger's — and did not
    // remember having done so, so a later gap reconcile billed it again.
    const created = (sid: string, parentID: string): string => j({ type: 'session.created', properties: { sessionID: sid, info: { id: sid, parentID } } });
    const got = await eventsFrom(
      [
        step('ses_grand', 30),
        created('ses_grand', 'ses_child'), // its parent is not ours yet: buffered behind its own step
        step('ses_child', 20),
        created('ses_child', 'ses_parent'),
      ],
      'ses_parent',
    );
    expect(got.map((e) => `${e.type}:${String(e.properties['sessionID'])}`)).toEqual([
      'session.created:ses_child',
      'message.part.updated:ses_child',
      'session.created:ses_grand',
      'message.part.updated:ses_grand',
    ]);
  });

  it('still excludes an unrelated session on the same server (dual-run isolation)', async () => {
    const got = await eventsFrom(
      [
        // A sibling driver's session — announced with no parent, so not ours.
        j({ type: 'session.created', properties: { sessionID: 'ses_other', info: {} } }),
        step('ses_other', 9_999),
        // ...and a child of THAT session must not leak in either.
        j({ type: 'session.created', properties: { sessionID: 'ses_other_kid', info: { parentID: 'ses_other' } } }),
        step('ses_other_kid', 8_888),
        step('ses_parent', 1),
      ],
      'ses_parent',
    );
    expect(got.map((e) => e.properties['sessionID'])).toEqual(['ses_parent']);
  });
});

/** A fake client that replays `script` and reports the given HTTP status. */
function fakeClient(script: AstraEvent[]): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
  return {
    async ping() {
      return true;
    },
    async createSession() {
      return { id: 'ses_parent' };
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
    async listMessages() {
      return [];
    },
    async abort() {},
    async isIdle() {
      return true;
    },
  } as unknown as OpencodeClient;
}

/** Like fakeClient, but on real timers, so WHEN a terminal is honoured is
 *  observable rather than collapsed into one synchronous burst. */
function fakeTimedClient(body: (emit: (ev: AstraEvent) => void) => Promise<void>): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
  return {
    async ping() {
      return true;
    },
    async createSession() {
      return { id: 'ses_parent' };
    },
    async subscribeEvents(onEvent: (ev: AstraEvent) => void, signal: AbortSignal) {
      handler = onEvent;
      await new Promise<void>((res) => {
        if (signal.aborted) return res();
        signal.addEventListener('abort', () => res(), { once: true });
      });
    },
    async sendPromptAsync() {
      void body((ev) => handler?.(ev));
      return { status: 204 };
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

const spec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
  host: '127.0.0.1',
  port: 8000,
  platform: 'web',
  projectId: 'p1',
  generationId: 'g1',
  userId: 'u1',
  prompt: 'build it',
  directory: '/app',
  ...over,
});

/**
 * The parent going idle — the turn's terminal.
 *
 * It has to be scripted explicitly now. On the blocking path the HTTP 200 was
 * the terminal and a script could end on its last step-finish; `prompt_async`
 * answers 204 before the turn has done anything, so a script with no idle
 * describes a turn that never finished — which the driver correctly waits on.
 */
const PARENT_IDLE: AstraEvent = { type: 'session.idle', properties: { sessionID: 'ses_parent' } };

const stepEvent = (sid: string, input: number): AstraEvent => ({
  type: 'message.part.updated',
  properties: {
    sessionID: sid,
    part: { type: 'step-finish', tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
  },
});

describe('runAstraOverHttp with child-session events', () => {
  it('includes the child session usage in the run total', async () => {
    const res = await runAstraOverHttp(spec(), {
      makeClient: () =>
        fakeClient([stepEvent('ses_parent', 1_000), stepEvent('ses_child', 4_000), PARENT_IDLE]),
    });
    expect(res.tokens.input).toBe(5_000);
    // Both steps land in the per-call ledger, so llm_call_events reconciles too.
    expect(res.calls).toHaveLength(2);
  });

  it('lets the spend cap see the child spend and trip on it', async () => {
    // The parent alone is under the cap; parent + subagent is over it. Before the
    // fix this run billed past the cap without the watchdog ever firing.
    const parentOnly = await runAstraOverHttp(spec({ maxSpendUsd: 2.0 }), {
      makeClient: () => fakeClient([stepEvent('ses_parent', 1_000_000), PARENT_IDLE]),
    });
    expect(parentOnly.spendCapped).toBe(false);

    const withChild = await runAstraOverHttp(spec({ maxSpendUsd: 2.0 }), {
      makeClient: () =>
        fakeClient([
          stepEvent('ses_parent', 1_000_000),
          stepEvent('ses_child', 1_000_000),
          PARENT_IDLE,
        ]),
    });
    expect(withChild.spendCapped).toBe(true);
    expect(withChild.outcome).toBe('failed');
  });

  it('does not treat a CHILD session going idle as the parent terminal', async () => {
    // A subagent finishes its task long before the parent turn is done, so its
    // idle arrives mid-run. On the blocking path the 200 was the terminal and
    // this could only ever be cosmetic; now the idle IS the terminal, so
    // honouring the wrong one ends the turn early — and the run reports
    // `completed` with whatever the parent had managed so far.
    //
    // The timing is the assertion: the parent's step is emitted 60ms AFTER the
    // child goes idle. If the child's idle had been taken, the driver would
    // have torn the stream down and that step would never have been metered.
    const res = await runAstraOverHttp(spec(), {
      makeClient: () =>
        fakeTimedClient(async (emit) => {
          emit({ type: 'message.updated', properties: { sessionID: 'ses_parent' } });
          emit({ type: 'session.idle', properties: { sessionID: 'ses_child' } });
          emit({
            type: 'session.status',
            properties: { sessionID: 'ses_child', status: { type: 'idle' } },
          });
          await new Promise((r) => setTimeout(r, 60));
          emit(stepEvent('ses_parent', 1_000));
          emit({ type: 'session.idle', properties: { sessionID: 'ses_parent' } });
        }),
    });
    expect(res.calls).toHaveLength(1);
    expect(res.outcome).toBe('completed');
  });

  it('still honours the parent session terminal', async () => {
    const res = await runAstraOverHttp(spec(), {
      makeClient: () =>
        fakeClient([
          // The user message opencode creates for the prompt — the first proof
          // that the turn we asked for has actually started, and what tells the
          // driver the idle behind it is ours rather than the previous turn's.
          { type: 'message.updated', properties: { sessionID: 'ses_parent' } },
          { type: 'session.idle', properties: { sessionID: 'ses_parent' } },
        ]),
    });
    expect(res.sawTerminal).toBe(true);
  });
});
