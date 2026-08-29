/**
 * The reducer, and the four store behaviours that are decisions rather than
 * plumbing.
 *
 * THE REDUCER IS WHERE THE BUGS WOULD BE. Nineteen events become visible state
 * in one `switch`, and three of the arms are the whole feature: a tool result
 * must update the row its start made and never add a second one; a cost update
 * is CUMULATIVE and therefore replaces rather than adds; and a cancellation is
 * not an error, which the engine's own persistence layer learned the hard way
 * (a closed tab wrote a permanent red chip into the history).
 *
 * The store's own tests are the ones a browser cannot easily prove: that a
 * turn's prose becomes exactly one assistant message however many times the
 * terminal frame is replayed, and that Stop sends exactly one cancel.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { cancelRun, getRun, getThread, listThreads, startTurn } from '@/lib/agent-api';
import {
  RunStream,
  noteRun,
  rememberCursor,
  type DecodedFrame,
} from '@/lib/stream-client';

import {
  applyFrame,
  emptyRun,
  useAgentStore,
  workspacePath,
  type RunView,
  type TimelineEntry,
} from './agent';

// ── the transport, faked ─────────────────────────────────────────────────────
//
// The store is the thing under test; a real `RunStream` would put a `fetch` at
// a route that does not exist yet. The fake keeps the OPTIONS it was handed, so
// the assertions can check what the store asked for (which run, from which
// cursor) and push frames in as if the server had sent them.

vi.mock('@/lib/stream-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/stream-client')>();

  class FakeRunStream {
    static last: FakeRunStream | null = null;
    static opened: string[] = [];

    readonly runId: string;
    readonly options: { runId: string; lastEventId?: number; onFrame(f: unknown): void };
    state = 'idle';
    closed = false;

    constructor(options: { runId: string; lastEventId?: number; onFrame(f: unknown): void }) {
      this.options = options;
      this.runId = options.runId;
      FakeRunStream.last = this;
      FakeRunStream.opened.push(options.runId);
    }

    start() {
      this.state = 'open';
      return this;
    }

    close() {
      this.closed = true;
      this.state = 'closed';
    }

    get lastEventId() {
      return this.options.lastEventId ?? 0;
    }

    push(id: number, event: string, data: unknown) {
      this.options.onFrame({ id, event, data, text: JSON.stringify(data) });
    }
  }

  return { ...actual, RunStream: FakeRunStream };
});

vi.mock('@/lib/agent-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/agent-api')>();
  return {
    ...actual,
    startTurn: vi.fn(),
    cancelRun: vi.fn(),
    listThreads: vi.fn(),
    getThread: vi.fn(),
    getRun: vi.fn(),
  };
});

interface FakeStream {
  runId: string;
  options: { lastEventId?: number };
  closed: boolean;
  push(id: number, event: string, data: unknown): void;
}
const Fake = RunStream as unknown as {
  last: FakeStream | null;
  opened: string[];
};

// ── helpers ──────────────────────────────────────────────────────────────────

const frame = (id: number, event: string, data: unknown): DecodedFrame => ({
  id,
  event,
  data,
  text: JSON.stringify(data),
});

const fold = (frames: DecodedFrame[], run: RunView = emptyRun('r1', 't1', 'build')): RunView =>
  frames.reduce(applyFrame, run);

const tools = (run: RunView): Extract<TimelineEntry, { kind: 'tool' }>[] =>
  run.timeline.filter((e): e is Extract<TimelineEntry, { kind: 'tool' }> => e.kind === 'tool');

beforeEach(() => {
  sessionStorage.clear();
  useAgentStore.getState().reset();
  Fake.last = null;
  Fake.opened = [];
  // The implementations are set HERE rather than in the `vi.mock` factory
  // because `vitest.config.ts` sets `restoreMocks: true`, which resets every
  // mock's implementation between tests. A factory implementation would
  // therefore work in the first test of the file and in no other.
  vi.mocked(startTurn).mockResolvedValue('run-1');
  vi.mocked(cancelRun).mockResolvedValue(undefined);
  vi.mocked(listThreads).mockResolvedValue([]);
  // The ledger, answered. A run summary with a cost is what stops
  // `refreshLedger` scheduling its one retry, which would otherwise fire two
  // seconds after the test that triggered it has finished.
  vi.mocked(getRun).mockResolvedValue({
    id: 'run-1',
    status: 'succeeded',
    intent: 'build',
    costUsd: '0.041234',
    tokens: { input: 1_200, output: 300, reasoning: 0, cacheRead: 40, cacheWrite: 0 },
    error: null,
  });
  vi.mocked(getThread).mockImplementation(async (id: string) => ({
    thread: { id, title: 'T', updatedAt: null, createdAt: null, messageCount: null },
    messages: [],
    run: null,
  }));
});

// ─────────────────────────────────────────────────────────────────────────────

describe('applyFrame', () => {
  it('accumulates thinking and prose separately', () => {
    const run = fold([
      frame(1, 'thinking', { engine: 'astra', text: 'considering the footer' }),
      frame(2, 'log', { engine: 'astra', text: 'Adding a footer.' }),
      frame(3, 'thinking', { engine: 'astra', text: 'checking the year' }),
    ]);

    expect(run.thinking).toBe('considering the footer\nchecking the year');
    expect(run.prose).toBe('Adding a footer.');
    expect(run.frames).toBe(3);
  });

  it('updates the row a tool_call made instead of adding a second one', () => {
    const run = fold([
      frame(1, 'tool_call', {
        engine: 'astra',
        callId: 'c1',
        name: 'edit',
        status: 'running',
        input: { path: 'app/page.tsx' },
      }),
      frame(2, 'tool_result', {
        engine: 'astra',
        callId: 'c1',
        name: 'edit',
        status: 'completed',
        durationMs: 812,
      }),
    ]);

    expect(tools(run)).toHaveLength(1);
    expect(tools(run)[0]).toMatchObject({
      key: 'c1',
      name: 'edit',
      status: 'completed',
      durationMs: 812,
      input: { path: 'app/page.tsx' },
    });
  });

  it('keeps two concurrent tools apart by callId', () => {
    const run = fold([
      frame(1, 'tool_call', { engine: 'astra', callId: 'a', name: 'read', status: 'running' }),
      frame(2, 'tool_call', { engine: 'astra', callId: 'b', name: 'grep', status: 'running' }),
      frame(3, 'tool_result', { engine: 'astra', callId: 'b', name: 'grep', status: 'completed' }),
    ]);

    expect(tools(run).map((t) => [t.key, t.status])).toEqual([
      ['a', 'running'],
      ['b', 'completed'],
    ]);
  });

  it('shows a tool_result whose start it never saw', () => {
    const run = fold([
      frame(9, 'tool_result', { engine: 'astra', callId: 'z', name: 'bash', status: 'error', error: 'exit 1' }),
    ]);

    expect(tools(run)).toHaveLength(1);
    expect(tools(run)[0]).toMatchObject({ key: 'z', status: 'error', error: 'exit 1' });
  });

  it('SPELLS A WRITTEN PATH THE WAY EVERY OTHER SURFACE DOES', () => {
    // The agent runs INSIDE the container and says so: `generation_events` for
    // run a8327bae — a real thread turn through T097's driver — holds
    // `{"path": "/app/app/layout.tsx", "engine": "astra"}` for a file the
    // explorer, the tabs and the model registry all call `app/layout.tsx`.
    // Untranslated, the chip names a file the user cannot find and the tab
    // showing it never refreshes.
    const run = fold([
      frame(1, 'file_write', { engine: 'astra', path: '/app/app/layout.tsx' }),
      // The older mapper (`event-map.ts`, still behind the generation pipeline,
      // whose runs replay through the same endpoint) nests it.
      frame(2, 'file_write', { engine: 'astra', data: { path: '/app/lib/db.ts' } }),
    ]);

    expect(run.files).toEqual(['app/layout.tsx', 'lib/db.ts']);
  });

  it('leaves a relative path alone, `app/` and all', () => {
    expect(workspacePath('app/page.tsx')).toBe('app/page.tsx');
    expect(workspacePath('/app/app/page.tsx')).toBe('app/page.tsx');
    expect(workspacePath('./app/page.tsx')).toBe('app/page.tsx');
    expect(workspacePath('/etc/passwd')).toBe('etc/passwd');
    expect(workspacePath('/app')).toBe('');
  });

  it('collects file writes as chips, once each', () => {
    const run = fold([
      frame(1, 'file_write', { engine: 'astra', path: 'app/page.tsx' }),
      frame(2, 'file_write', { engine: 'astra', path: 'app/footer.tsx' }),
      frame(3, 'file_write', { engine: 'astra', path: 'app/page.tsx' }),
    ]);

    expect(run.files).toEqual(['app/page.tsx', 'app/footer.tsx']);
    // The timeline keeps all three: writing the same file twice is something
    // that happened, and the chips are a log rather than a set.
    expect(run.timeline.filter((e) => e.kind === 'file')).toHaveLength(3);
  });

  it('replaces the cost rather than adding to it — the engine sends a total', () => {
    const tokens = { input: 10, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    const run = fold([
      frame(1, 'cost_update', { engine: 'astra', tokens, costUsd: 0.01 }),
      frame(2, 'cost_update', { engine: 'astra', tokens, costUsd: 0.04 }),
    ]);

    expect(run.cost?.costUsd).toBe(0.04);
  });

  it('renders plan_ready as a plan, with the steps and files it carries', () => {
    const run = fold([
      frame(1, 'plan_ready', {
        engine: 'astra',
        summary: 'Add a footer to every page.',
        steps: ['Read app/layout.tsx', { title: 'Write app/footer.tsx' }, '   '],
        files: ['app/footer.tsx', { path: 'app/layout.tsx' }],
      }),
    ]);

    expect(run.plan).toEqual({
      summary: 'Add a footer to every page.',
      steps: ['Read app/layout.tsx', 'Write app/footer.tsx'],
      files: ['app/footer.tsx', 'app/layout.tsx'],
    });
    // The card IS the announcement. A "Plan ready" row under it would be the
    // same fact twice in a 260-pixel panel.
    expect(run.timeline).toHaveLength(0);
  });

  it('takes a bare summary — which is all the contract promises', () => {
    const run = fold([frame(1, 'plan_ready', { engine: 'astra', summary: 'Just prose.' })]);
    expect(run.plan).toEqual({ summary: 'Just prose.', steps: [], files: [] });
  });

  it('reads the plan the ONLY producer actually sends — nested, and engine "web"', () => {
    // Measured, not assumed. `run/turn.ts:450` is the one line in the API that
    // emits `plan_ready`, and this is its payload byte for byte; the single
    // `plan_ready` row in this deployment's `generation_events` is the same
    // shape. The contract declares `{engine, summary}` flat, so a client
    // written strictly to it renders no plan at all.
    const run = fold([
      frame(1, 'plan_ready', {
        engine: 'web',
        data: { summary: 'A one-page portfolio. Five sections in order.' },
      }),
    ]);

    expect(run.plan?.summary).toBe('A one-page portfolio. Five sections in order.');
  });

  it('PREFERS THE FRAME THAT CLAIMS TO BE THE RUN TOTAL, over the one that came last', () => {
    // The two orders of magnitude, in one test. The repository's own fixture
    // (`metered-charge.test.ts`) has a per-step frame at $0.0079 and the run
    // total at $1.0422, and `run-cost.ts` records that a verification turn
    // streams its steps AFTER the total. "The last cost_update" is therefore a
    // hundred-and-thirtieth of the bill.
    const tokens = { input: 10, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    const run = fold([
      frame(1, 'cost_update', { engine: 'astra', tokens, costUsd: 0.0079 }),
      frame(2, 'cost_update', { engine: 'astra', tokens, costUsd: 1.0422, final: true }),
      frame(3, 'cost_update', { engine: 'astra', tokens, costUsd: 0.0079 }),
    ]);

    expect(run.cost).toMatchObject({ costUsd: 1.0422, final: true });
  });

  it("reads the engine's own nested cost frame, cache pair and all", () => {
    // `{engine, data:{tokens:{…, cache:{read,write}}, cost}}` — the shape
    // `sse-persist.util.ts` records as the reason no `cost_update` ever reached
    // `stream_events`: the mapper was reading `data.costUsd`.
    const run = fold([
      frame(1, 'cost_update', {
        engine: 'astra',
        data: {
          tokens: { input: 15_446, output: 2_197, reasoning: 0, cache: { read: 2_179_928, write: 0 } },
          cost: 1.0422,
          final: true,
        },
      }),
    ]);

    expect(run.cost?.costUsd).toBe(1.0422);
    expect(run.cost?.tokens).toEqual({
      input: 15_446,
      output: 2_197,
      reasoning: 0,
      cacheRead: 2_179_928,
      cacheWrite: 0,
    });
  });

  it('lets run_complete state the total, and holds it against a later step frame', () => {
    const tokens = { input: 10, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    const run = fold([
      frame(1, 'cost_update', { engine: 'astra', tokens, costUsd: 0.0079 }),
      frame(2, 'run_complete', {
        runId: 'r1',
        ok: true,
        previewUrl: null,
        artifactUrl: null,
        durationMs: 900,
        costUsd: 1.0422,
      }),
      frame(3, 'cost_update', { engine: 'astra', tokens, costUsd: 0.0079 }),
    ]);

    expect(run.cost?.costUsd).toBe(1.0422);
  });

  it('treats run_error as terminal, with a note a reader can act on', () => {
    const run = fold([frame(1, 'run_error', { runId: 'r1', code: 'timeout', message: 'the turn timed out' })]);

    expect(run.terminal).toBe(true);
    expect(run.ok).toBe(false);
    expect(run.error).toEqual({ code: 'timeout', message: 'the turn timed out' });
  });

  it('treats run_cancelled as terminal and NOT as a failure', () => {
    const run = fold([frame(1, 'run_cancelled', { runId: 'r1', reason: 'user' })]);

    expect(run.terminal).toBe(true);
    expect(run.error).toBeNull();
    expect(run.cancelReason).toBe('user');
    expect(run.cancelledAt).not.toBeNull();
  });

  it('ends on done, and survives an event it has never heard of', () => {
    const run = fold([
      frame(1, 'some_future_event', { whatever: true }),
      frame(2, 'done', { source: 'live' }),
    ]);

    expect(run.done).toBe(true);
    expect(run.timeline).toHaveLength(0);
    expect(run.frames).toBe(2);
  });

  it('says so when the stream serves a different run — the cross-turn hazard, seen', () => {
    const run = fold([
      frame(1, 'run_start', { runId: 'SOMEONE-ELSE', workspaceId: 'w', engine: 'astra', agent: 'build' }),
    ]);

    const notes = run.timeline.filter((e) => e.kind === 'note');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ tone: 'error' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('the store', () => {
  it('sends a turn, opens its stream, and folds the frames into the run', async () => {
    useAgentStore.setState({
      workspaceId: 'w1',
      activeThreadId: 't1',
      draft: '  add a footer with the year  ',
      intent: 'build',
      messagesState: 'ready',
    });

    await useAgentStore.getState().send();

    expect(startTurn).toHaveBeenCalledWith('t1', 'add a footer with the year', 'build');
    expect(useAgentStore.getState().draft).toBe('');
    expect(useAgentStore.getState().messages.map((m) => m.role)).toEqual(['user']);
    expect(Fake.opened).toEqual(['run-1']);
    // A FRESH turn starts at 0, whatever the last one got to.
    expect(Fake.last?.options.lastEventId).toBe(0);

    Fake.last!.push(1, 'tool_call', { engine: 'astra', callId: 'c1', name: 'edit', status: 'running' });
    Fake.last!.push(2, 'file_write', { engine: 'astra', path: 'app/footer.tsx' });

    const run = useAgentStore.getState().runs['run-1'];
    expect(run.files).toEqual(['app/footer.tsx']);
    expect(run.timeline).toHaveLength(2);
  });

  it('turns the finished turn into exactly one assistant message, however often it replays', async () => {
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', draft: 'go', messagesState: 'ready' });
    await useAgentStore.getState().send();

    Fake.last!.push(1, 'log', { engine: 'astra', text: 'Added a footer.' });
    Fake.last!.push(2, 'run_complete', {
      runId: 'run-1',
      ok: true,
      previewUrl: null,
      artifactUrl: null,
      durationMs: 900,
      costUsd: 0.02,
    });
    Fake.last!.push(3, 'done', { source: 'live' });
    // The same terminal frame again — what a reconnect that replays past the
    // end of the turn delivers.
    Fake.last!.push(2, 'run_complete', {
      runId: 'run-1',
      ok: true,
      previewUrl: null,
      artifactUrl: null,
      durationMs: 900,
      costUsd: 0.02,
    });

    const messages = useAgentStore.getState().messages;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1].content).toBe('Added a footer.');
    expect(messages[1].runId).toBe('run-1');
  });

  it('sends exactly one cancel however many times Stop is pressed', async () => {
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', draft: 'go', messagesState: 'ready' });
    await useAgentStore.getState().send();

    await Promise.all([
      useAgentStore.getState().stop(),
      useAgentStore.getState().stop(),
    ]);
    await useAgentStore.getState().stop();

    expect(cancelRun).toHaveBeenCalledTimes(1);
    expect(cancelRun).toHaveBeenCalledWith('run-1');
    expect(useAgentStore.getState().runs['run-1'].cancelSentAt).not.toBeNull();
  });

  it('does not cancel a run that has already ended', async () => {
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', draft: 'go', messagesState: 'ready' });
    await useAgentStore.getState().send();
    Fake.last!.push(1, 'run_complete', {
      runId: 'run-1',
      ok: true,
      previewUrl: null,
      artifactUrl: null,
      durationMs: 1,
      costUsd: 0,
    });

    await useAgentStore.getState().stop();
    expect(cancelRun).not.toHaveBeenCalled();
  });

  it('puts the prompt back in the box when the turn is refused', async () => {
    vi.mocked(startTurn).mockRejectedValueOnce({
      error: 'workspace is not running',
      status: 409,
    });
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', draft: 'go', messagesState: 'ready' });

    await useAgentStore.getState().send();

    const state = useAgentStore.getState();
    expect(state.draft).toBe('go');
    expect(state.messages).toHaveLength(0);
    expect(state.error).toBe('workspace is not running');
  });

  it('picks the run this tab was watching back up, in its own thread', async () => {
    noteRun('run-9', { threadId: 't7', intent: 'refine' });
    rememberCursor('run-9', 31);

    await useAgentStore.getState().resume();

    expect(Fake.opened).toEqual(['run-9']);
    expect(useAgentStore.getState().activeThreadId).toBe('t7');
    expect(useAgentStore.getState().runs['run-9'].resumed).toBe(true);
  });

  it('REPLAYS FROM 0 after a reload, because the transcript went with the page', async () => {
    // The stored cursor says "I already have everything up to 31". After a
    // reload that claim is false — `runs` is empty — so honouring it would show
    // the tail of a turn and silently lose its first half. The end-to-end suite
    // is what found this: the reloaded panel came back with one tool row where
    // the turn had two.
    noteRun('run-9', { threadId: 't7', intent: 'refine' });
    rememberCursor('run-9', 31);

    await useAgentStore.getState().resume();

    expect(Fake.last?.options.lastEventId).toBe(0);
    expect(useAgentStore.getState().runs['run-9'].replayedFrom).toBe(0);
  });

  it('DOES honour the cursor when the frames it covers are still in memory', async () => {
    // The same call, with the run already in the store — a reconnect inside a
    // live session rather than a reload. Re-sending what is already rendered
    // would duplicate every row.
    noteRun('run-9', { threadId: 't7', intent: 'refine' });
    rememberCursor('run-9', 31);
    useAgentStore.setState({ runs: { 'run-9': emptyRun('run-9', 't7', 'refine') } });

    await useAgentStore.getState().resume();

    expect(Fake.last?.options.lastEventId).toBe(31);
  });

  it('does nothing on resume when this tab was not watching anything', async () => {
    await useAgentStore.getState().resume();
    expect(Fake.opened).toEqual([]);
  });

  it('queues every file_write for the editor, INCLUDING a repeat of the same path', async () => {
    // `files` is a deduplicated set — it answers "which files did this turn
    // touch". The queue is not: two writes to one path are two things that
    // happened to the bytes on disk, and the second one still has to reach the
    // tab showing them.
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', draft: 'go', messagesState: 'ready' });
    await useAgentStore.getState().send();

    Fake.last!.push(1, 'file_write', { engine: 'astra', path: 'app/page.tsx' });
    Fake.last!.push(2, 'file_write', { engine: 'astra', path: 'app/footer.tsx' });
    Fake.last!.push(3, 'file_write', { engine: 'astra', path: 'app/page.tsx' });
    Fake.last!.push(4, 'file_write', { engine: 'astra', path: '' });

    const writes = useAgentStore.getState().fileWrites;
    expect(writes.map((w) => w.path)).toEqual([
      'app/page.tsx',
      'app/footer.tsx',
      'app/page.tsx',
    ]);
    // Monotonic ids: the consumer drains by id, so a late mount does not
    // replay the turn at itself.
    expect(writes.map((w) => w.id)).toEqual([1, 2, 3]);
    expect(writes.every((w) => w.runId === 'run-1')).toBe(true);
  });

  it('FETCHES THE LEDGER ON DONE, and shows that rather than the stream estimate', async () => {
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', draft: 'go', messagesState: 'ready' });
    await useAgentStore.getState().send();

    Fake.last!.push(1, 'cost_update', {
      engine: 'astra',
      tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: 0.0079,
    });
    expect(useAgentStore.getState().runs['run-1'].cost?.costUsd).toBe(0.0079);
    expect(getRun).not.toHaveBeenCalled();

    Fake.last!.push(2, 'done', { source: 'live' });
    await vi.waitFor(() =>
      expect(useAgentStore.getState().runs['run-1'].ledgerState).toBe('ready'),
    );

    expect(getRun).toHaveBeenCalledWith('run-1');
    // THE DECIMAL STRING, VERBATIM. Not 0.041234 the double.
    expect(useAgentStore.getState().runs['run-1'].ledger?.costUsd).toBe('0.041234');
    // …and the estimate is still there, untouched, because they are different
    // facts and the card says which one it is showing.
    expect(useAgentStore.getState().runs['run-1'].cost?.costUsd).toBe(0.0079);
  });

  it('survives a ledger that will not answer, and keeps the estimate', async () => {
    vi.mocked(getRun).mockRejectedValue({ error: 'not_found', status: 404 });
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', draft: 'go', messagesState: 'ready' });
    await useAgentStore.getState().send();

    Fake.last!.push(1, 'cost_update', {
      engine: 'astra',
      tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: 0.0079,
      final: true,
    });
    Fake.last!.push(2, 'done', { source: 'live' });

    await vi.waitFor(() =>
      expect(useAgentStore.getState().runs['run-1'].ledgerState).toBe('error'),
    );
    expect(useAgentStore.getState().runs['run-1'].ledger).toBeNull();
    expect(useAgentStore.getState().runs['run-1'].cost?.costUsd).toBe(0.0079);
    // A receipt that did not arrive is not a failed turn.
    expect(useAgentStore.getState().error).toBeNull();
  });

  it('lets the second write own the pulse its predecessor started', () => {
    const store = useAgentStore.getState();
    store.notePulse('app/page.tsx', 1);
    store.notePulse('app/page.tsx', 2);
    // The first write's timer, arriving late.
    store.clearPulse('app/page.tsx', 1);
    expect(useAgentStore.getState().pulses['app/page.tsx']).toBe(2);

    store.clearPulse('app/page.tsx', 2);
    expect(useAgentStore.getState().pulses['app/page.tsx']).toBeUndefined();
  });
});
