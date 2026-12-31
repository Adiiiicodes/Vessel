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

import { StreamEvents } from '@vessel/contract';

import {
  ADOPT_POLL_MS,
  applyFrame,
  emptyRun,
  PINNED_EVENT_NAMES,
  postTurnLine,
  rememberBrief,
  settleRun,
  turnOutcome,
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

  it('shows one chip for the two back-to-back frames a single write sends', () => {
    const run = fold([
      frame(1, 'file_write', { engine: 'astra', path: 'app/page.tsx' }),
      frame(2, 'file_write', { engine: 'astra', path: 'app/page.tsx' }),
    ]);
    expect(run.timeline.filter((e) => e.kind === 'file')).toHaveLength(1);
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

  it('hands a brief whose run never came back as a draft, but not while a run is live', () => {
    useAgentStore.setState({ workspaceId: 'w1', pendingBrief: 'a pomodoro timer', activeRunId: 'run-1', draft: '' });
    useAgentStore.getState().releasePendingBrief();
    expect(useAgentStore.getState().pendingBrief).toBe('a pomodoro timer');
    useAgentStore.setState({ activeRunId: null });
    useAgentStore.getState().releasePendingBrief();
    expect(useAgentStore.getState().pendingBrief).toBeNull();
    expect(useAgentStore.getState().draft).toBe('a pomodoro timer');
  });

  it('keeps the brief of a failed boot as lost, and unlocks the composer', () => {
    useAgentStore.setState({ workspaceId: 'w1', pendingBrief: 'a pomodoro timer', lostBrief: null });
    useAgentStore.getState().losePendingBrief();
    expect(useAgentStore.getState().pendingBrief).toBeNull();
    expect(useAgentStore.getState().lostBrief).toBe('a pomodoro timer');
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

// ─────────────────────────────────────────────────────────────────────────────
// T104 — the human in the loop, and the diff review
// ─────────────────────────────────────────────────────────────────────────────

/**
 * THIS IS THE TEST THE THREE SPELLED-OUT EVENT NAMES EXIST FOR.
 *
 * `stores/agent.ts` matches `'file_patch'`, `'run_reverted'` and
 * `'run_restored'` as literals rather than as `StreamEvents.FilePatch`, because
 * the web CONTAINER's `@vessel/contract` is baked into its image and today's
 * image predates T099 — `StreamEvents.FilePatch` is `undefined` in the browser
 * while typechecking clean on this host, and a `case undefined:` arm silently
 * matches nothing. The full argument is over the constants.
 *
 * The cost of that is a name that can drift from the contract, and this is what
 * stops it: the test runs on the HOST, where `dist/` is current, so it compares
 * the store's belief against the contract's own value.
 */
describe('the three event names spelled out in this module', () => {
  it('match the contract exactly', () => {
    expect(PINNED_EVENT_NAMES.filePatch).toBe(StreamEvents.FilePatch);
    expect(PINNED_EVENT_NAMES.runReverted).toBe(StreamEvents.RunReverted);
    expect(PINNED_EVENT_NAMES.runRestored).toBe(StreamEvents.RunRestored);
  });
});

describe('applyFrame — permission asks', () => {
  const ASK = {
    permissionId: 'per_1',
    action: 'read',
    resources: ['app/.env.local'],
    path: '/app/app/.env.local',
    deadlineAt: '2026-08-29T12:00:00.000Z',
    always: ['*'],
    callId: 'c1',
  };

  it('makes a card, once, at the point the ask arrived', () => {
    const run = fold([frame(1, 'permission_asked', ASK)]);

    expect(run.asks).toHaveLength(1);
    expect(run.asks[0].decision).toBeNull();
    expect(run.asks[0].always).toEqual(['*']);
    // The agent reports the container's path; every other surface here says
    // `app/.env.local`.
    expect(run.asks[0].path).toBe('app/.env.local');

    const rows = run.timeline.filter((entry) => entry.kind === 'ask');
    expect(rows).toHaveLength(1);
  });

  it('does not make a SECOND card when the turn is replayed', () => {
    const run = fold([
      frame(1, 'permission_asked', ASK),
      frame(2, 'permission_resolved', {
        permissionId: 'per_1',
        decision: 'allowed',
        decidedBy: 'user',
        reply: 'once',
      }),
      // …and now the replay endpoint re-sends the whole turn.
      frame(1, 'permission_asked', ASK),
    ]);

    expect(run.asks).toHaveLength(1);
    expect(run.timeline.filter((e) => e.kind === 'ask')).toHaveLength(1);
    // AND THE OUTCOME SURVIVES THE REPLAY. Resetting it here would put three
    // live buttons back on a call that ended minutes ago.
    expect(run.asks[0].decision).toBe('allowed');
  });

  it('settles by whichever tab answered, host or user', () => {
    const run = fold([
      frame(1, 'permission_asked', ASK),
      frame(2, 'permission_resolved', {
        permissionId: 'per_1',
        decision: 'denied',
        decidedBy: 'host',
      }),
    ]);
    expect(run.asks[0].decision).toBe('denied');
    expect(run.asks[0].decidedBy).toBe('host');
  });

  it('shows an ask it only ever saw RESOLVED — a cursor between the two frames', () => {
    const run = fold([
      frame(7, 'permission_resolved', { permissionId: 'per_9', decision: 'timeout' }),
    ]);
    expect(run.asks).toHaveLength(1);
    expect(run.asks[0].decision).toBe('timeout');
    expect(run.timeline.filter((e) => e.kind === 'ask')).toHaveLength(1);
  });
});

describe('applyFrame — questions', () => {
  const SET = {
    questionSetId: 'que_1',
    phase: 'agent_turn',
    deadlineAt: '2026-08-29T12:00:00.000Z',
    questions: [
      {
        id: '0',
        text: 'Which database?',
        multiSelect: false,
        options: [
          { id: 'Postgres', label: 'Postgres', recommended: true },
          { id: 'SQLite', label: 'SQLite' },
        ],
      },
    ],
  };

  it('reads the set, its options and the recommendation', () => {
    const run = fold([frame(1, 'question_asked', SET)]);
    expect(run.questions).toHaveLength(1);
    expect(run.questions[0].questions[0].options.map((o) => o.id)).toEqual([
      'Postgres',
      'SQLite',
    ]);
    expect(run.questions[0].questions[0].options[0].recommended).toBe(true);
    expect(run.questions[0].resolved).toBe(false);
  });

  it('settles with the answers, in either shape the route echoes', () => {
    const run = fold([
      frame(1, 'question_asked', SET),
      frame(2, 'question_resolved', {
        questionSetId: 'que_1',
        source: 'user',
        answers: [{ questionId: '0', optionIds: ['Postgres'] }],
      }),
    ]);
    expect(run.questions[0].resolved).toBe(true);
    expect(run.questions[0].answers).toEqual([{ questionId: '0', optionIds: ['Postgres'] }]);
  });

  it('reads the bare positional array opencode itself takes', () => {
    const run = fold([
      frame(1, 'question_asked', SET),
      frame(2, 'question_resolved', {
        questionSetId: 'que_1',
        source: 'timeout',
        answers: [['Postgres'], []],
      }),
    ]);
    expect(run.questions[0].answers).toEqual([
      { questionId: '0', optionIds: ['Postgres'] },
      { questionId: '1', optionIds: [] },
    ]);
  });
});

describe('applyFrame — file patches', () => {
  const patch = (path: string, index: number) => ({
    engine: 'astra',
    path,
    unifiedDiff: `--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-old${index}\n+new${index}`,
    oldContent: `old${index}`,
    newContent: `new${index}`,
    additions: 1,
    deletions: 1,
    change: 'modified',
    callId: `c${index}`,
    source: 'tool',
  });

  it('groups by PATH, in the workspace-relative spelling', () => {
    const run = fold([
      frame(1, 'file_patch', patch('/app/app/a.ts', 1)),
      frame(2, 'file_patch', patch('/app/app/b.ts', 2)),
      frame(3, 'file_patch', patch('/app/app/a.ts', 3)),
    ]);

    expect(run.changes.map((c) => c.path)).toEqual(['app/a.ts', 'app/b.ts']);
    // Two edits to one file are two patches under one row, kept in order —
    // which is what a reject has to replay backwards.
    expect(run.changes[0].patches).toHaveLength(2);
    expect(run.changes[0].additions).toBe(2);
    expect(run.changes[0].unifiedDiff).toContain('+new1');
    expect(run.changes[0].unifiedDiff).toContain('+new3');
  });

  it('does not count a REPLAYED patch twice', () => {
    const one = patch('/app/app/a.ts', 1);
    const run = fold([frame(1, 'file_patch', one), frame(1, 'file_patch', one)]);
    expect(run.changes[0].patches).toHaveLength(1);
    expect(run.changes[0].additions).toBe(1);
  });

  it('keeps a created file created, however often it is then edited', () => {
    const run = fold([
      frame(1, 'file_patch', { ...patch('/app/app/new.ts', 1), change: 'created' }),
      frame(2, 'file_patch', patch('/app/app/new.ts', 2)),
    ]);
    expect(run.changes[0].change).toBe('created');
  });

  it('IGNORES a revert’s own patches — they are not a reviewable change', () => {
    const run = fold([
      frame(1, 'file_patch', patch('/app/app/a.ts', 1)),
      frame(2, 'file_patch', { ...patch('/app/app/a.ts', 9), source: 'revert' }),
    ]);
    // Folding it in would offer a Reject that inverts an undo, and would double
    // the line counts of a turn the user has already put back.
    expect(run.changes[0].patches).toHaveLength(1);
  });
});

describe('applyFrame — an undone run', () => {
  it('records run_reverted, and run_restored puts it back', () => {
    const undone = fold([
      frame(1, 'run_reverted', {
        runId: 'r1',
        files: ['/app/app/a.ts'],
        additions: 0,
        deletions: 2,
      }),
    ]);
    expect(undone.revertState).toBe('undone');
    expect(undone.reverted).toEqual({
      direction: 'undo',
      files: ['app/a.ts'],
      additions: 0,
      deletions: 2,
    });

    const back = applyFrame(
      undone,
      frame(2, 'run_restored', { runId: 'r1', files: [], additions: 2, deletions: 0 }),
    );
    expect(back.revertState).toBe('idle');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// T112 — a run that starts AFTER the panel mounted
//
// The defect T111's exit run found, in one sentence: `refreshThreads` called
// `selectThread` only `if (!activeThreadId)`, and `selectThread` was the one
// place that attached to a live run — so a panel opened while a workspace was
// still provisioning selected its thread before the run existed and never
// looked again. The turn was invisible until a reload, and a brief's first run
// starts 209 seconds after the browser lands on the page.
//
// The API is faked here rather than the transport alone, because the claim is
// about what the store DOES with an answer that changes between two reads.
// ─────────────────────────────────────────────────────────────────────────────

const threadRow = (id: string) => ({
  id,
  title: 'a recipe box',
  updatedAt: null,
  createdAt: null,
  messageCount: null,
});

const liveRun = (id: string) => ({
  id,
  status: 'running',
  intent: 'build',
  costUsd: null,
  tokens: null,
  error: null,
});

describe('adopting a run that started after the panel mounted', () => {
  it('attaches when a POLL finds one, on a thread that is already selected', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listThreads).mockResolvedValue([threadRow('t1')]);
      // The mount. The workspace is still provisioning: a thread exists (the
      // migration writes one with the workspace) and no run does.
      vi.mocked(getThread).mockResolvedValue({
        thread: threadRow('t1'),
        messages: [],
        run: null,
      });

      useAgentStore.getState().setWorkspace('w1');
      await useAgentStore.getState().refreshThreads();

      expect(useAgentStore.getState().activeThreadId).toBe('t1');
      expect(Fake.opened).toEqual([]);

      // 209 seconds later, `POST /workspaces` hands the brief to
      // `POST /threads/:id/turns` and the first run begins.
      vi.mocked(getThread).mockResolvedValue({
        thread: threadRow('t1'),
        messages: [
          { id: 'm1', role: 'user' as const, content: 'a recipe box', createdAt: null, runId: 'run-9' },
        ],
        run: liveRun('run-9'),
      });

      const stop = useAgentStore.getState().watchForRun();
      await vi.advanceTimersByTimeAsync(ADOPT_POLL_MS);
      stop();

      expect(Fake.opened).toEqual(['run-9']);
      expect(useAgentStore.getState().activeRunId).toBe('run-9');
      // FROM THE START. This panel holds none of this run's frames, so a cursor
      // would be a claim it cannot make — the same rule a reload follows.
      expect(Fake.last?.options.lastEventId).toBe(0);
      // The run's own user message came with it: nothing in this tab typed it.
      expect(useAgentStore.getState().messages.map((m) => m.content)).toEqual(['a recipe box']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps ONE timer however many times the view mounts', async () => {
    vi.useFakeTimers();
    try {
      useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', messagesState: 'ready' });
      vi.mocked(getThread).mockResolvedValue({
        thread: threadRow('t1'),
        messages: [],
        run: null,
      });

      // Three mounts — what clicking Explorer and back twice does.
      const stop = useAgentStore.getState().watchForRun();
      useAgentStore.getState().watchForRun();
      useAgentStore.getState().watchForRun();

      await vi.advanceTimersByTimeAsync(ADOPT_POLL_MS);
      expect(vi.mocked(getThread)).toHaveBeenCalledTimes(1);
      stop();

      // And the stop really stops: no request after it.
      await vi.advanceTimersByTimeAsync(ADOPT_POLL_MS * 3);
      expect(vi.mocked(getThread)).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Refresh adopts, where it used to re-read the thread LIST and nothing else', async () => {
    vi.mocked(listThreads).mockResolvedValue([threadRow('t1')]);
    vi.mocked(getThread).mockResolvedValue({
      thread: threadRow('t1'),
      messages: [],
      run: liveRun('run-7'),
    });
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', messagesState: 'ready' });

    await useAgentStore.getState().refreshThreads();

    expect(Fake.opened).toEqual(['run-7']);
  });

  it('does NOT open a second stream on the run it is already watching', async () => {
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', draft: 'go', messagesState: 'ready' });
    await useAgentStore.getState().send();
    expect(Fake.opened).toEqual(['run-1']);

    vi.mocked(getThread).mockResolvedValue({
      thread: threadRow('t1'),
      messages: [],
      run: liveRun('run-1'),
    });
    expect(await useAgentStore.getState().adoptActiveRun()).toBe(false);

    // A second `attach` would tear the working connection down and replay it.
    expect(Fake.opened).toEqual(['run-1']);
  });

  it('does NOT attach to a run that has already finished', async () => {
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', messagesState: 'ready' });
    vi.mocked(getThread).mockResolvedValue({
      thread: threadRow('t1'),
      messages: [],
      // `getThread` reports the thread's NEWEST run, live or not — reopening a
      // stream for one that has sent `done` can only answer with a synthetic one.
      run: { ...liveRun('run-old'), status: 'succeeded' },
    });

    expect(await useAgentStore.getState().adoptActiveRun()).toBe(false);
    expect(Fake.opened).toEqual([]);
  });

  it('a poll that fails is not an error on the screen', async () => {
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', messagesState: 'ready' });
    vi.mocked(getThread).mockRejectedValue(new Error('network'));

    expect(await useAgentStore.getState().adoptActiveRun()).toBe(false);
    // `error` is where a send failure and a refused reply go. A background tick
    // that lost a request is not something to apologise for.
    expect(useAgentStore.getState().error).toBeNull();
    expect(useAgentStore.getState().messagesState).toBe('ready');
  });
});

// ─────────────────────────────────────────────────────────────────────────────

const failure = (code: string, action: string) => ({
  code,
  title: `title of ${code}`,
  detail: `detail of ${code}`,
  action,
  incidentId: 'inc-1',
});

describe('how a turn ended', () => {
  it('keeps the API failure and says it once, with its action and incident id', () => {
    const run = fold([
      frame(1, 'run_error', { runId: 'r1', code: 'engine_failed', message: 'title of provider_auth', failure: failure('provider_auth', 'contact_support') }),
    ]);

    expect(run.failure?.incidentId).toBe('inc-1');
    expect(run.timeline).toHaveLength(0);
    expect(turnOutcome(run)).toEqual({
      tone: 'error',
      title: 'title of provider_auth',
      detail: 'detail of provider_auth',
      action: 'contact_support',
      incidentId: 'inc-1',
    });
  });

  it('shows a spend-cap stop even when the turn had already written prose', () => {
    const run = fold([
      frame(1, 'log', { text: 'Building the page' }),
      frame(2, 'run_cancelled', { runId: 'r1', reason: 'spend_cap', failure: failure('spend_cap', 'topup') }),
    ]);

    expect(turnOutcome(run)).toMatchObject({ tone: 'warn', title: 'title of spend_cap', action: 'topup' });
  });

  it('keeps the post-turn check line after the turn ends', () => {
    const run = fold([
      frame(1, 'status', { phase: 'verifying', text: 'Checking the app' }),
      frame(2, 'status', { phase: 'verifying', text: 'Checked the app — no problems found' }),
      frame(3, 'run_complete', { runId: 'r1', ok: true }),
    ]);

    expect(run.checkText).toBe('Checked the app — no problems found');
    expect(turnOutcome(run)?.tone).toBe('ok');
  });

  it('tells succeeded_with_warnings apart from a clean success', () => {
    const run = {
      ...fold([frame(1, 'run_complete', { runId: 'r1', ok: true })]),
      ledger: { costUsd: '0.01', tokens: null, status: 'succeeded_with_warnings' },
    };
    expect(turnOutcome(run)?.tone).toBe('warn');
    expect(turnOutcome(emptyRun('r1', 't1', 'build'))).toBeNull();
  });

  it('settles a run from its summary, and rebuilds the check line', () => {
    const run = settleRun(emptyRun('r1', 't1', 'build'), {
      id: 'r1',
      status: 'failed',
      intent: 'build',
      costUsd: '0.02',
      tokens: null,
      error: null,
      failure: failure('timed_out', 'retry'),
      postTurn: { preview: { ok: true }, checks: { ran: ['routes'], findings: [] }, timedOut: false },
    });

    expect(run.terminal && run.done).toBe(true);
    expect(run.ok).toBe(false);
    expect(run.ledger?.costUsd).toBe('0.02');
    expect(run.checkText).toBe('Checked the app — no problems found');
    expect(turnOutcome(run)).toMatchObject({ tone: 'error', action: 'retry' });
    expect(
      postTurnLine({ checks: { ran: ['x'], findings: [{ severity: 'error' }, { severity: 'advisory' }] } }),
    ).toBe('Checked the app — 1 problem found');
  });

  it('after a reload, shows how the latest turn ended and replays its timeline', async () => {
    vi.mocked(getThread).mockResolvedValue({
      thread: threadRow('t1'),
      messages: [{ id: 'm1', role: 'user' as const, content: 'go', createdAt: null, runId: 'run-5' }],
      run: null,
      latest: { ...liveRun('run-5'), status: 'failed', failure: failure('provider_quota', 'contact_support') },
    });
    useAgentStore.setState({ workspaceId: 'w1' });
    // The tab watched this run before the reload, so its last frame's cursor is
    // still in sessionStorage. The transcript is not: the replay starts at 0.
    rememberCursor('run-5', 40);

    await useAgentStore.getState().selectThread('t1');
    expect(Fake.last?.options.lastEventId).toBe(0);

    const state = useAgentStore.getState();
    expect(state.runs['run-5']?.terminal).toBe(true);
    expect(state.runs['run-5']?.resumed).toBe(false);
    expect(turnOutcome(state.runs['run-5']!)?.title).toBe('title of provider_quota');
    // The turn wrote no answer: an empty assistant entry hosts the outcome.
    expect(state.messages.map((m) => [m.role, m.runId])).toEqual([
      ['user', 'run-5'],
      ['assistant', 'run-5'],
    ]);
    expect(Fake.opened).toEqual(['run-5']);
  });

  it('settles a run the stream gave up on once the run has finished', async () => {
    useAgentStore.setState({ workspaceId: 'w1', activeThreadId: 't1', draft: 'go', messagesState: 'ready' });
    await useAgentStore.getState().send();
    (Fake.last as unknown as { state: string }).state = 'error';

    vi.mocked(getThread).mockResolvedValue({
      thread: threadRow('t1'),
      messages: [
        { id: 'm1', role: 'user' as const, content: 'go', createdAt: null, runId: 'run-1' },
        { id: 'm2', role: 'assistant' as const, content: 'built it', createdAt: null, runId: 'run-1' },
      ],
      run: null,
      latest: { ...liveRun('run-1'), status: 'succeeded', costUsd: '0.03' },
    });

    expect(await useAgentStore.getState().adoptActiveRun()).toBe(false);
    const state = useAgentStore.getState();
    expect(state.runs['run-1']?.done).toBe(true);
    expect(state.runs['run-1']?.ledger?.costUsd).toBe('0.03');
    expect(state.messages.map((m) => m.content)).toEqual(['go', 'built it']);
  });

  it('retry sends the prompt that started the run again', async () => {
    useAgentStore.setState({
      workspaceId: 'w1',
      activeThreadId: 't1',
      messagesState: 'ready',
      messages: [{ id: 'm1', role: 'user', content: 'make it blue', createdAt: null, runId: 'run-0' }],
    });
    await useAgentStore.getState().retry('run-0');
    expect(vi.mocked(startTurn)).toHaveBeenCalledWith('t1', 'make it blue', 'build');
  });
});

describe('a brief waiting for the boot', () => {
  it('is pending until its run is adopted, and the composer cannot send meanwhile', async () => {
    rememberBrief('w9', 'a recipe box');
    useAgentStore.getState().setWorkspace('w9');
    expect(useAgentStore.getState().pendingBrief).toBe('a recipe box');

    useAgentStore.setState({ activeThreadId: 't1', draft: 'something else', messagesState: 'ready' });
    await useAgentStore.getState().send();
    expect(vi.mocked(startTurn)).not.toHaveBeenCalled();

    vi.mocked(getThread).mockResolvedValue({
      thread: threadRow('t1'),
      messages: [{ id: 'm1', role: 'user' as const, content: 'a recipe box', createdAt: null, runId: 'run-9' }],
      run: liveRun('run-9'),
    });
    expect(await useAgentStore.getState().adoptActiveRun()).toBe(true);
    expect(useAgentStore.getState().pendingBrief).toBeNull();
    expect(sessionStorage.getItem('vessel.agent.pendingBrief.w9')).toBeNull();
  });
});
