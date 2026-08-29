/**
 * APPROVALS, QUESTIONS AND THE DIFF REVIEW — the four claims that are about
 * bytes leaving the browser rather than about pixels.
 *
 * `api.post` is the seam, not the route wrappers, because the thing worth
 * pinning is the REQUEST: § 6.4 and § 6.5 specify a path and a body each, and a
 * test against `replyPermission('r1','per_1','once')` would pass just as
 * happily if that function posted to the wrong URL. So the real
 * `replyPermission` / `answerQuestion` / `revertRun` run, and what is asserted
 * is the path and the JSON they produce.
 *
 * The socket is the house fake, so "exactly one `file:write`, and it carried the
 * old text" is a count of FRAMES rather than a spy on a method — which is the
 * only form in which the claim "the other two files were untouched" can be
 * made at all.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { api } from '@/lib/api-client';
import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';
import type { DecodedFrame } from '@/lib/stream-client';
import {
  applyFrame,
  emptyRun,
  resetAgentStore,
  useAgentStore,
  type RunView,
} from '@/stores/agent';
import { useWorkspaceStore } from '@/stores/workspace';

import { ChangesCard } from './changes-card';
import { PermissionCard } from './permission-card';
import { QuestionCard } from './question-card';

vi.mock('@/lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-client')>();
  return {
    ...actual,
    api: { ...actual.api, post: vi.fn(), get: vi.fn() },
  };
});

/** `api.post` is generic, so it is held as a bare `Mock` — the assertions are
 *  about the two arguments, and a generic signature only gets in the way. */
const post = api.post as unknown as Mock;

// ── fixtures ────────────────────────────────────────────────────────────────

const RUN = 'r1';

const frame = (id: number, event: string, data: unknown): DecodedFrame => ({
  id,
  event,
  data,
  text: JSON.stringify(data),
});

const ASK = {
  permissionId: 'per_1',
  action: 'bash',
  resources: ['rm -rf node_modules'],
  command: 'rm -rf node_modules',
  deadlineAt: new Date(Date.now() + 600_000).toISOString(),
  always: ['bash:rm *'],
  callId: 'c1',
};

const QUESTION_SET = {
  questionSetId: 'que_1',
  phase: 'agent_turn',
  deadlineAt: new Date(Date.now() + 600_000).toISOString(),
  questions: [
    {
      id: '0',
      text: 'What should the form collect?',
      multiSelect: false,
      options: [
        { id: 'Name and email', label: 'Name and email', recommended: true },
        { id: 'Everything', label: 'Everything' },
      ],
    },
  ],
};

/** Three files, as a turn that edited all three would report them. */
const PATCHES = ['app/a.ts', 'app/b.ts', 'app/c.ts'].map((path, index) => ({
  engine: 'astra',
  path: `/app/${path}`,
  unifiedDiff: `--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n-old ${index}\n+new ${index}`,
  oldContent: `old ${index}\n`,
  newContent: `new ${index}\n`,
  additions: 1,
  deletions: 1,
  change: 'modified',
  callId: `c${index}`,
  source: 'tool',
}));

/** Fold frames into a run and make it the active one. */
function seed(frames: DecodedFrame[]): RunView {
  const run = frames.reduce(applyFrame, emptyRun(RUN, 't1', 'build'));
  act(() => {
    useAgentStore.setState({
      workspaceId: 'w1',
      activeThreadId: 't1',
      activeRunId: RUN,
      runs: { [RUN]: run },
    });
  });
  return useAgentStore.getState().runs[RUN];
}

const writes = (socket: FakeSocket): Array<{ path: string; content: string }> =>
  socket.emitted
    .filter((e) => e.event === 'file:write')
    .map((e) => e.payload as { path: string; content: string });

let socket: FakeSocket;

beforeEach(() => {
  resetAgentStore();
  useWorkspaceStore.getState().reset();
  post.mockReset();
  post.mockResolvedValue({} as never);
  socket = createFakeSocket();
  useWorkspaceStore.getState().setSocket(socket.socket);
});

afterEach(cleanup);

// ─────────────────────────────────────────────────────────────────────────────

/**
 * The card as the timeline actually mounts it — SUBSCRIBED.
 *
 * `run-timeline.tsx` looks the ask up out of the store for every render, because
 * the row holds an id and the ask under it goes on changing. Handing the card a
 * snapshot here would make it a different component from the shipped one, and
 * the settle-in-place assertion below is exactly the thing that difference would
 * hide.
 */
function LiveAsk() {
  const ask = useAgentStore((s) => s.runs[RUN].asks[0]);
  return <PermissionCard runId={RUN} ask={ask} />;
}

describe('PermissionCard', () => {
  const mount = () => {
    seed([frame(1, 'permission_asked', ASK)]);
    render(<LiveAsk />);
  };

  it.each([
    ['agent-permission-once', 'once'],
    ['agent-permission-always', 'always'],
    ['agent-permission-reject', 'reject'],
  ])('%s posts { reply: %s } to the run’s permission route', async (testId, reply) => {
    mount();
    await act(async () => {
      fireEvent.click(screen.getByTestId(testId));
    });

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/runs/r1/permissions/per_1', { reply });
  });

  it('does NOT settle on the POST — it waits for permission_resolved', async () => {
    mount();
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-permission-once'));
    });

    // The route replies to the AGENT; the driver writes the frame (§ 6.4). A
    // card that drew its own outcome would be wrong for the length of the round
    // trip and simply wrong when the reply was refused downstream.
    expect(useAgentStore.getState().runs[RUN].asks[0].decision).toBeNull();
    expect(screen.getByTestId('agent-permission').getAttribute('data-state')).toBe('sending');

    act(() => {
      useAgentStore.setState((state) => ({
        runs: {
          [RUN]: applyFrame(
            state.runs[RUN],
            frame(2, 'permission_resolved', {
              permissionId: 'per_1',
              decision: 'allowed',
              decidedBy: 'user',
              reply: 'once',
            }),
          ),
        },
      }));
    });

    expect(useAgentStore.getState().runs[RUN].asks[0].decision).toBe('allowed');
    // …and the card settles IN PLACE, where the ask arrived.
    const card = screen.getByTestId('agent-permission');
    expect(card.getAttribute('data-state')).toBe('resolved');
    expect(card.getAttribute('data-decision')).toBe('allowed');
    expect(screen.queryByTestId('agent-permission-once')).toBeNull();
  });

  it('sends ONE reply however many times the buttons are pressed', async () => {
    mount();
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-permission-once'));
      fireEvent.click(screen.getByTestId('agent-permission-reject'));
    });
    // A second answer to a settled ask comes back 404, which a user reads as
    // "it did not work".
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('shows what an "always" would approve, and a countdown', () => {
    mount();
    expect(screen.getByTestId('agent-permission-always-scope').textContent).toContain('bash:rm *');
    expect(screen.getByTestId('agent-permission-countdown').textContent).toMatch(/^\d+:\d\d$/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('QuestionCard', () => {
  it('answers with the selected LABELS, one entry per question, in order', async () => {
    const run = seed([frame(1, 'question_asked', QUESTION_SET)]);
    render(<QuestionCard runId={RUN} ask={run.questions[0]} />);

    await act(async () => {
      // The recommended one, which is the first.
      fireEvent.click(screen.getAllByTestId('agent-question-option')[0]);
    });

    // § 6.5: opencode's options have no ids, so the id IS the label and the
    // question's id is its index. Nothing holds a table between ask and answer.
    expect(post).toHaveBeenCalledWith('/runs/r1/questions/que_1', {
      answers: [{ questionId: '0', optionIds: ['Name and email'] }],
    });
  });

  it('pre-focuses the recommended option and selects NOTHING', () => {
    const run = seed([frame(1, 'question_asked', QUESTION_SET)]);
    render(<QuestionCard runId={RUN} ask={run.questions[0]} />);

    const [recommended, other] = screen.getAllByTestId('agent-question-option');
    expect(recommended.getAttribute('data-recommended')).toBe('true');
    expect(document.activeElement).toBe(recommended);
    // "A default that answers itself is the behaviour this replaces."
    expect(recommended.getAttribute('aria-pressed')).toBe('false');
    expect(other.getAttribute('aria-pressed')).toBe('false');
    expect(post).not.toHaveBeenCalled();
  });

  it('takes a typed answer the ask never offered', async () => {
    const run = seed([frame(1, 'question_asked', QUESTION_SET)]);
    render(<QuestionCard runId={RUN} ask={run.questions[0]} />);

    const box = screen.getByTestId('agent-question-text');
    await act(async () => {
      fireEvent.change(box, { target: { value: 'Just a phone number' } });
      fireEvent.keyDown(box, { key: 'Enter' });
    });

    expect(post).toHaveBeenCalledWith('/runs/r1/questions/que_1', {
      answers: [{ questionId: '0', optionIds: ['Just a phone number'] }],
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('ChangesCard — rejecting one file', () => {
  function seedThree(): RunView {
    const run = seed([
      ...PATCHES.map((patch, index) => frame(index + 1, 'file_patch', patch)),
      frame(9, 'run_complete', { runId: RUN, ok: true, durationMs: 1, costUsd: 0.01 }),
    ]);
    act(() => {
      const store = useWorkspaceStore.getState();
      for (const [index, path] of ['app/a.ts', 'app/b.ts', 'app/c.ts'].entries()) {
        store.openFile(path, { content: `new ${index}\n`, revision: 7 });
      }
    });
    return run;
  }

  it('groups three patches into three files, workspace-relative', () => {
    const run = seedThree();
    expect(run.changes.map((c) => c.path)).toEqual(['app/a.ts', 'app/b.ts', 'app/c.ts']);
    expect(run.changes.every((c) => c.review === 'pending')).toBe(true);
  });

  it('sends exactly ONE file:write, for the middle file, carrying its old text', async () => {
    seedThree();
    render(<ChangesCard run={useAgentStore.getState().runs[RUN]} />);

    const middle = screen
      .getAllByTestId('agent-change')
      .find((row) => row.getAttribute('data-path') === 'app/b.ts')!;
    await act(async () => {
      fireEvent.click(middle.querySelector('[data-testid="agent-change-reject"]')!);
    });

    expect(writes(socket)).toEqual([{ path: 'app/b.ts', content: 'old 1\n' }]);
    // The other two are untouched — no write, and still pending.
    const after = useAgentStore.getState().runs[RUN].changes;
    expect(after.map((c) => c.review)).toEqual(['pending', 'rejected', 'pending']);
  });

  it('puts the old text into the open editor too', async () => {
    seedThree();
    render(<ChangesCard run={useAgentStore.getState().runs[RUN]} />);

    const middle = screen
      .getAllByTestId('agent-change')
      .find((row) => row.getAttribute('data-path') === 'app/b.ts')!;
    await act(async () => {
      fireEvent.click(middle.querySelector('[data-testid="agent-change-reject"]')!);
    });

    // `file:written` comes back with a revision and NO content, so a tab left
    // to the socket alone would go on showing the agent's version.
    expect(useWorkspaceStore.getState().openFiles['app/b.ts'].content).toBe('old 1\n');
  });

  it('DELETES a file the run created rather than writing an empty one', async () => {
    seed([
      frame(1, 'file_patch', {
        engine: 'astra',
        path: '/app/app/new.ts',
        unifiedDiff: '--- a/app/new.ts\n+++ b/app/new.ts\n@@ -0,0 +1,1 @@\n+hello',
        newContent: 'hello\n',
        additions: 1,
        deletions: 0,
        change: 'created',
        callId: 'c9',
        source: 'tool',
      }),
      frame(2, 'run_complete', { runId: RUN, ok: true, durationMs: 1, costUsd: 0.01 }),
    ]);
    render(<ChangesCard run={useAgentStore.getState().runs[RUN]} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-change-reject'));
    });

    expect(writes(socket)).toEqual([]);
    expect(socket.emitted.filter((e) => e.event === 'file:delete')).toEqual([
      { event: 'file:delete', payload: { path: 'app/new.ts' } },
    ]);
  });

  it('Accept marks the file reviewed and writes nothing at all', async () => {
    seedThree();
    render(<ChangesCard run={useAgentStore.getState().runs[RUN]} />);

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('agent-change-accept')[0]);
    });

    expect(socket.emitted.filter((e) => e.event.startsWith('file:'))).toEqual([]);
    expect(useAgentStore.getState().runs[RUN].changes[0].review).toBe('accepted');
  });

  it('Accept all clears every pending file in one gesture', async () => {
    seedThree();
    render(<ChangesCard run={useAgentStore.getState().runs[RUN]} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-changes-accept-all'));
    });

    expect(
      useAgentStore.getState().runs[RUN].changes.every((c) => c.review === 'accepted'),
    ).toBe(true);
  });
});

describe('ChangesCard — undoing the whole run', () => {
  it('posts to /undo exactly once and queues a refresh per file', async () => {
    post.mockResolvedValue({
      runId: RUN,
      direction: 'undo',
      files: ['app/a.ts'],
      additions: 0,
      deletions: 1,
      patches: [
        {
          path: 'app/a.ts',
          unifiedDiff: '--- a/app/a.ts\n+++ b/app/a.ts\n@@ -1,1 +1,1 @@\n-new 0\n+old 0',
          additions: 1,
          deletions: 1,
          change: 'modified',
          source: 'revert',
        },
      ],
    } as never);

    seed([
      frame(1, 'file_patch', PATCHES[0]),
      frame(2, 'run_complete', { runId: RUN, ok: true, durationMs: 1, costUsd: 0.01 }),
    ]);
    render(<ChangesCard run={useAgentStore.getState().runs[RUN]} />);

    const undo = screen.getByTestId('agent-run-undo');
    await act(async () => {
      fireEvent.click(undo);
      fireEvent.click(undo);
    });

    expect(post.mock.calls.filter(([url]) => url === '/runs/r1/undo')).toHaveLength(1);
    expect(useAgentStore.getState().runs[RUN].revertState).toBe('undone');
    // The editors are refreshed through the SAME queue a `file_write` uses, so
    // an undo gets T103's dirty/clean/closed handling for free.
    expect(useAgentStore.getState().fileWrites.map((w) => w.path)).toEqual(['app/a.ts']);
  });

  it('refuses to claim an undo that moved no file', async () => {
    // The live shape of the defect: 200, and nothing moved, because `/app` is
    // not a git repository and the agent's revert has no snapshot to restore.
    post.mockResolvedValue({
      runId: RUN,
      direction: 'undo',
      files: [],
      additions: 0,
      deletions: 0,
      patches: [],
    } as never);

    seed([
      frame(1, 'file_patch', PATCHES[0]),
      frame(2, 'run_complete', { runId: RUN, ok: true, durationMs: 1, costUsd: 0.01 }),
    ]);
    render(<ChangesCard run={useAgentStore.getState().runs[RUN]} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-run-undo'));
    });

    const run = useAgentStore.getState().runs[RUN];
    expect(run.revertState).toBe('idle');
    expect(run.reverted).toBeNull();
    expect(run.revertError).toContain('nothing was put back');
    // No phantom refreshes for files that did not move.
    expect(useAgentStore.getState().fileWrites).toHaveLength(0);
  });

  it('offers no Undo while the turn is still running', () => {
    seed([frame(1, 'file_patch', PATCHES[0])]);
    render(<ChangesCard run={useAgentStore.getState().runs[RUN]} />);
    // opencode answers 409 on a busy session; not offering it beats offering it
    // and explaining the 409.
    expect(screen.queryByTestId('agent-run-undo')).toBeNull();
  });
});
