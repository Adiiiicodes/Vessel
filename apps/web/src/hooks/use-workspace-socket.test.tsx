/**
 * Inbound frames land in the store, and only in the store.
 *
 * This is the replacement for 200 lines of `sock.on(…)` in the project page,
 * and the failure mode it is written against is the one that made the page
 * need six refs: a handler that closes over stale state. Each handler here
 * reads `useWorkspaceStore.getState()` at call time, so the way to prove it is
 * to change the store BETWEEN frames and check the second frame saw the first
 * one's effect.
 */

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ServerEvents, type WorkspaceJoinedPayload } from '@vessel/contract';

import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';
import { useWorkspaceStore } from '@/stores/workspace';

const harness = vi.hoisted(() => ({
  socket: null as FakeSocket | null,
  replace: (path: string) => void path,
  project: {
    projectId: 'ws-1',
    name: 'demo',
    teamId: 't-1',
    type: 'node',
  } as Record<string, unknown>,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: harness.replace, push: () => {} }),
  useParams: () => ({ projectId: 'ws-1' }),
}));

vi.mock('@/lib/api-client', () => ({
  api: { get: vi.fn(async () => ({ project: harness.project })) },
  getToken: () => 'a-token',
}));

vi.mock('@/lib/init-editor-theme', () => ({ initEditorTheme: vi.fn() }));

vi.mock('@/lib/socket', () => ({
  connectSocket: () => harness.socket!.socket,
  disconnectSocket: vi.fn(),
}));

import { useWorkspaceSocket } from './use-workspace-socket';

function Probe({ workspaceId = 'ws-1' }: { workspaceId?: string }) {
  useWorkspaceSocket(workspaceId);
  return null;
}

function joined(over: Partial<WorkspaceJoinedPayload> = {}): WorkspaceJoinedPayload {
  return {
    workspaceId: 'ws-1',
    connectionId: 'c-me',
    you: { userId: 'u1', username: 'me' },
    presence: [
      { userId: 'u1', username: 'me', connectionId: 'c-me', joinedAt: 1 },
      { userId: 'u2', username: 'ada', connectionId: 'c-ada', joinedAt: 2 },
    ],
    locks: [
      {
        path: 'src/app.ts',
        lockedBy: { userId: 'u2', username: 'ada' },
        connectionId: 'c-ada',
        acquiredAt: 3,
      },
    ],
    notepad: { content: '# notes', version: 2, updatedBy: 'u2' },
    state: 'running',
    ...over,
  };
}

async function mount() {
  harness.socket = createFakeSocket();
  const view = render(<Probe />);
  // The hook fetches the project before it connects.
  await act(async () => {});
  return view;
}

beforeEach(() => {
  useWorkspaceStore.getState().reset();
  harness.project = { projectId: 'ws-1', name: 'demo', teamId: 't-1', type: 'node' };
});

afterEach(cleanup);

describe('joining', () => {
  it('emits workspace:join and files the whole initial state from one frame', async () => {
    await mount();
    const fake = harness.socket!;

    expect(fake.emitted[0]).toEqual({
      event: 'workspace:join',
      payload: { workspaceId: 'ws-1' },
    });
    expect(useWorkspaceStore.getState().connection).toBe('connecting');

    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));

    const s = useWorkspaceStore.getState();
    expect(s.connection).toBe('connected');
    expect(s.self).toEqual({ userId: 'u1', username: 'me' });
    expect(s.connectionId).toBe('c-me');
    expect(s.participants).toHaveLength(2);
    expect(Object.keys(s.locks)).toEqual(['src/app.ts']);
    expect(s.notepadVersion).toBe(2);
    expect(s.containerState).toBe('running');
    expect(s.project?.teamId).toBe('t-1');
  });

  it('refuses to connect to a workspace whose container errored', async () => {
    const seen: string[] = [];
    harness.replace = (path) => void seen.push(path);
    harness.project = {
      projectId: 'ws-1',
      name: 'demo',
      teamId: 't-1',
      type: 'node',
      container: { status: 'error', error: 'image build failed' },
    };

    await mount();

    expect(seen).toEqual(['/dashboard']);
    expect(useWorkspaceStore.getState().connection).toBe('error');
    expect(useWorkspaceStore.getState().connectionError).toBe('image build failed');
    expect(harness.socket!.emitted).toHaveLength(0);
    harness.replace = () => {};
  });
});

describe('inbound frames', () => {
  it('reads the leaving user’s name out of the roster the previous frame set', async () => {
    await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));

    act(() =>
      fake.dispatch(ServerEvents.PresenceLeft, {
        workspaceId: 'ws-1',
        userId: 'u2',
        connectionId: 'c-ada',
        reason: 'disconnected',
      }),
    );

    // If the handler had closed over the roster it was registered with, this
    // would still be two: the roster it saw would be the empty initial one.
    expect(useWorkspaceStore.getState().participants).toHaveLength(1);
    expect(useWorkspaceStore.getState().participants[0].userId).toBe('u1');
  });

  it('files terminal output under the terminal the frame names, creating it', async () => {
    await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));

    act(() =>
      fake.dispatch(ServerEvents.TerminalOutput, {
        terminalId: 'pty-7',
        stream: 'stdout',
        data: 'hello\n',
        seq: 0,
      }),
    );

    const terminal = useWorkspaceStore.getState().terminals['pty-7'];
    expect(terminal.lines[0].data).toBe('hello\n');
  });

  it('clears dirty on file:written, not on the keystroke', async () => {
    await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));

    act(() => {
      const s = useWorkspaceStore.getState();
      s.openFile('src/main.ts');
      s.setFileContent('src/main.ts', 'a', 1);
      s.markFileDirty('src/main.ts', true);
    });
    expect(useWorkspaceStore.getState().openFiles['src/main.ts'].dirty).toBe(true);

    act(() =>
      fake.dispatch(ServerEvents.FileWritten, {
        path: 'src/main.ts',
        size: 1,
        revision: 2,
        writtenBy: { userId: 'u1', username: 'me' },
      }),
    );

    const file = useWorkspaceStore.getState().openFiles['src/main.ts'];
    expect(file.dirty).toBe(false);
    expect(file.revision).toBe(2);
  });

  it('opens a locked file read-only instead of refusing to show it', async () => {
    await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));

    act(() =>
      fake.dispatch(ServerEvents.FileLocked, {
        path: 'src/app.ts',
        lockedBy: { userId: 'u2', username: 'ada' },
        acquiredAt: 4,
        message: 'ada is editing this file',
      }),
    );

    const file = useWorkspaceStore.getState().openFiles['src/app.ts'];
    expect(file).toBeDefined();
    expect(file.lockedBy?.username).toBe('ada');
    expect(useWorkspaceStore.getState().activePath).toBe('src/app.ts');
  });

  it('moves open tabs and locks when a directory is renamed', async () => {
    await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));
    act(() => useWorkspaceStore.getState().openFile('src/app.ts'));

    act(() =>
      fake.dispatch(ServerEvents.FileRenamed, {
        from: 'src',
        to: 'app',
        renamedBy: { userId: 'u2', username: 'ada' },
      }),
    );

    const s = useWorkspaceStore.getState();
    expect(s.openOrder).toEqual(['app/app.ts']);
    expect(s.activePath).toBe('app/app.ts');
    expect(Object.keys(s.locks)).toEqual(['app/app.ts']);
  });
});

describe('teardown', () => {
  it('releases every open file and wipes the store on unmount', async () => {
    const view = await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));
    act(() => {
      useWorkspaceStore.getState().openFile('a.ts');
      useWorkspaceStore.getState().openFile('b.ts');
    });

    view.unmount();

    const closes = fake.emitted.filter((e) => e.event === 'file:close');
    expect(closes.map((c) => (c.payload as { path: string }).path)).toEqual([
      'a.ts',
      'b.ts',
    ]);
    expect(useWorkspaceStore.getState().connection).toBe('idle');
    expect(useWorkspaceStore.getState().openOrder).toEqual([]);
  });

  it('detaches exactly the handlers it attached', async () => {
    const view = await mount();
    const fake = harness.socket!;
    expect(fake.handlerCount(ServerEvents.TerminalOutput)).toBe(1);
    expect(fake.handlerCount(ServerEvents.WorkspaceJoined)).toBe(2); // + the join timer

    view.unmount();

    expect(fake.handlerCount(ServerEvents.TerminalOutput)).toBe(0);
    expect(fake.handlerCount(ServerEvents.WorkspaceJoined)).toBe(0);
  });
});
