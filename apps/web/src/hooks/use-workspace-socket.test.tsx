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
import { useAgentStore } from '@/stores/agent';
import { useWorkspaceStore } from '@/stores/workspace';

const harness = vi.hoisted(() => ({
  socket: null as FakeSocket | null,
  replace: (path: string) => void path,
  // THE REAL `GET /workspaces/:id` BODY — the workspace row, flat. This stub used
  // to be `{projectId, name, teamId, type}` wrapped in a `project` key, which
  // is the shape an earlier version of apps/web used and not the shape
  // apps/api sends (`ProjectDetailSchema`: `{id, title, status, engine,
  // platform, container, messages}`). A stub that agrees with the code instead
  // of with the server is how a hook that always threw kept a green suite.
  project: {
    id: 'ws-1',
    title: 'demo',
    status: 'ready',
    engine: 'web',
    platform: null,
    container: { status: 'running', previewUrl: null, port: 3000 },
  } as Record<string, unknown>,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: harness.replace, push: () => {} }),
  useParams: () => ({ projectId: 'ws-1' }),
}));

vi.mock('@/lib/api-client', () => ({
  api: { get: vi.fn(async () => harness.project) },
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
  harness.project = {
    id: 'ws-1',
    title: 'demo',
    status: 'ready',
    engine: 'web',
    platform: null,
    container: { status: 'running', previewUrl: null, port: 3000 },
  };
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
    // The detail response carries no team id — see ProjectDetailResponse.
    expect(s.project).toEqual({
      projectId: 'ws-1',
      name: 'demo',
      teamId: '',
      type: 'web',
    });
  });

  it('refuses to connect to a workspace whose container errored', async () => {
    const seen: string[] = [];
    harness.replace = (path) => void seen.push(path);
    harness.project = {
      id: 'ws-1',
      title: 'demo',
      status: 'ready',
      engine: 'web',
      platform: null,
      // `container.error` is not in ProjectDetailSchema — fast-json-stringify
      // strips anything the schema does not name — so the message is this
      // client's, not the API's.
      container: { status: 'error', previewUrl: null, port: null },
    };

    await mount();

    expect(seen).toEqual(['/dashboard']);
    expect(useWorkspaceStore.getState().connection).toBe('error');
    expect(useWorkspaceStore.getState().connectionError).toBe(
      'Container setup failed. Please recreate the project.',
    );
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
    // Our OWN save. Nothing to fetch — we have the bytes; we sent them.
    expect(
      fake.emitted.filter((e) => e.event === 'file:read'),
    ).toHaveLength(0);
  });

  it('asks for the bytes when SOMEBODY ELSE saves a file we have open', async () => {
    // T081, found with two browsers. `file:written` carries a size and a
    // revision and no content, so an observer recorded the new revision and
    // carried on rendering text that no longer existed on disk — with no
    // gesture that would fetch it, because reopening an already-open tab is a
    // no-op. The file in the container had changed and the screen had not.
    await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));

    act(() => {
      const s = useWorkspaceStore.getState();
      s.openFile('src/main.ts');
      s.setFileContent('src/main.ts', 'before', 1);
    });

    act(() =>
      fake.dispatch(ServerEvents.FileWritten, {
        path: 'src/main.ts',
        size: 6,
        revision: 9,
        writtenBy: { userId: 'u2', username: 'ada' },
      }),
    );

    expect(fake.emitted.filter((e) => e.event === 'file:read')).toEqual([
      { event: 'file:read', payload: { path: 'src/main.ts' } },
    ]);
  });

  it('keeps unsaved text when somebody else writes the file, and waits for the bytes before the revision', async () => {
    // An outside write (the agent, another person) must not revert the typist:
    // the editor keeps its text and the banner offers a reload. And a CLEAN
    // editor must not take the new revision before the new text arrives, or it
    // stamps keystrokes on the old text with it.
    await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));
    act(() => {
      const s = useWorkspaceStore.getState();
      s.openFile('src/dirty.ts');
      s.setFileContent('src/dirty.ts', 'mine', 1);
      s.markFileDirty('src/dirty.ts', true);
      s.openFile('src/clean.ts');
      s.setFileContent('src/clean.ts', 'old', 1);
    });

    for (const p of ['src/dirty.ts', 'src/clean.ts']) {
      act(() =>
        fake.dispatch(ServerEvents.FileWritten, {
          path: p,
          size: 3,
          revision: 7,
          writtenBy: { userId: '', username: 'outside the editor' },
        }),
      );
    }

    const files = useWorkspaceStore.getState().openFiles;
    expect(files['src/dirty.ts'].dirty).toBe(true);
    expect(useAgentStore.getState().stale['src/dirty.ts']).toBeDefined();
    expect(files['src/clean.ts'].revision).toBe(1);
    expect(fake.emitted.filter((e) => e.event === 'file:read')).toEqual([
      { event: 'file:read', payload: { path: 'src/clean.ts' } },
    ]);
  });

  it("puts the agent's caret in the store, and takes it out when the run ends", async () => {
    await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));

    act(() =>
      fake.dispatch(ServerEvents.AgentCursor, {
        runId: 'r1', startedBy: 'u2', active: true, path: 'src/a.ts', activity: 'edit', find: 'x',
      }),
    );
    expect(useWorkspaceStore.getState().agentCursors.r1).toEqual({
      runId: 'r1', startedBy: 'u2', path: 'src/a.ts', activity: 'edit', line: null, find: 'x',
    });

    act(() => fake.dispatch(ServerEvents.AgentCursor, { runId: 'r1', startedBy: 'u2', active: false }));
    expect(useWorkspaceStore.getState().agentCursors).toEqual({});
  });

  it('does not chase a file nobody here has open', async () => {
    // The broadcast reaches everyone in the workspace. A client that re-read
    // every path anybody saved would turn one person's `pnpm format` into a
    // `docker exec cat` per file per browser in the room.
    await mount();
    const fake = harness.socket!;
    act(() => fake.dispatch(ServerEvents.WorkspaceJoined, joined()));

    act(() =>
      fake.dispatch(ServerEvents.FileWritten, {
        path: 'src/never-opened.ts',
        size: 1,
        revision: 3,
        writtenBy: { userId: 'u2', username: 'ada' },
      }),
    );

    expect(fake.emitted.filter((e) => e.event === 'file:read')).toHaveLength(0);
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
