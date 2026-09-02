/**
 * The Source Control view, mounted — T109.
 *
 * Four things worth pinning, and each is a defect that would look like working
 * software:
 *
 *   1. STAGE SENDS THE RIGHT FRAME. `vcs:stage {paths:[…]}` with exactly the
 *      path clicked — never a widening, never a `-A`.
 *   2. A FILE CAN BE STAGED AND CHANGED AT ONCE. The same path appears in two
 *      groups with two different buttons, and a panel that collapsed them would
 *      show the version on disk as already staged.
 *   3. A SUPERSEDED DIFF IS DROPPED. Two clicks in flight land in either order
 *      and the wrong one wins by arriving second.
 *   4. `SECRET_DETECTED` RENDERS AS A LIST, NOT A TOAST, and each row goes to a
 *      file and a line.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClientEvents, ServerEvents } from '@vessel/contract';
import type { VcsChange, VcsStatusPayload } from '@vessel/contract';

import { useWorkspaceStore } from '@/stores/workspace';
import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';

const pushMock = vi.fn();
const capabilitiesMock = vi.fn();
vi.mock('@/lib/api-client', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api-client');
  return {
    ...actual,
    pushWorkspace: (...args: unknown[]) => pushMock(...args),
    getScmCapabilities: (...args: unknown[]) => capabilitiesMock(...args),
  };
});

// The explorer's open path is a socket round trip this file is not about.
vi.mock('@/hooks/use-file-locks', () => ({
  useFileLocks: () => ({ openFile: vi.fn(), closeFile: vi.fn(), saveFile: vi.fn() }),
}));

const { SourceControlView } = await import('./source-control-view');
const { ScmPushError } = await import('@/lib/api-client');

const s = (): ReturnType<typeof useWorkspaceStore.getState> => useWorkspaceStore.getState();

const change = (path: string, state: VcsChange['state'] = 'modified'): VcsChange => ({
  path,
  state,
});

const status = (over: Partial<VcsStatusPayload> = {}): VcsStatusPayload => ({
  workspaceId: 'ws-1',
  repository: true,
  branch: 'main',
  upstream: null,
  ahead: 0,
  behind: 0,
  unborn: false,
  staged: [],
  unstaged: [],
  untracked: [],
  truncated: false,
  durationMs: 4,
  ...over,
});

function mount(): { socket: FakeSocket } {
  const socket = createFakeSocket();
  act(() => {
    s().setSocket(socket.socket);
    s().setWorkspaceId('ws-1');
  });
  render(<SourceControlView />);
  return { socket };
}

const framesOf = (socket: FakeSocket, event: string): unknown[] =>
  socket.emitted.filter((e) => e.event === event).map((e) => e.payload);

beforeEach(() => {
  pushMock.mockReset();
  capabilitiesMock.mockReset();
  // The deployment every other test in this file assumes: a GitHub App, and a
  // caller who owns the workspace.
  capabilitiesMock.mockResolvedValue({
    pushConfigured: true,
    canPush: true,
    secretScan: 'pre-push',
  });
  useWorkspaceStore.getState().reset();
});
afterEach(cleanup);

describe('asking', () => {
  it('asks for the status and the branches as soon as it mounts', () => {
    const { socket } = mount();
    expect(framesOf(socket, ClientEvents.VcsStatus)).toHaveLength(1);
    expect(framesOf(socket, ClientEvents.VcsBranches)).toHaveLength(1);
  });

  it('re-asks on `vcs:changed`, which arrives for our own mutations too', () => {
    // ONE refresh path, exercised by every mutation. A client that refreshed
    // only on its own success would have a second path that runs when a
    // colleague commits — the one that rots unnoticed.
    const { socket } = mount();
    act(() => {
      socket.dispatch(ServerEvents.VcsChanged, {
        workspaceId: 'ws-1',
        operation: 'commit',
        by: { userId: 'u2', username: 'bob' },
      });
    });
    expect(framesOf(socket, ClientEvents.VcsStatus)).toHaveLength(2);
  });

  it('detaches its handlers WITH the handler, not by event name', () => {
    const { socket } = mount();
    expect(socket.handlerCount(ServerEvents.VcsStatus)).toBe(1);
    cleanup();
    expect(socket.handlerCount(ServerEvents.VcsStatus)).toBe(0);
  });
});

describe('the three groups', () => {
  it('shows a path that is staged AND changed in both, with both buttons', () => {
    // The reason `vcs:status` has three lists rather than one with a flag.
    const { socket } = mount();
    act(() => {
      socket.dispatch(
        ServerEvents.VcsStatus,
        status({ staged: [change('app/page.tsx')], unstaged: [change('app/page.tsx')] }),
      );
    });

    expect(screen.getByTestId('scm-file-staged-app/page.tsx')).toBeTruthy();
    expect(screen.getByTestId('scm-file-unstaged-app/page.tsx')).toBeTruthy();
    expect(screen.getByTestId('scm-toggle-unstage-app/page.tsx')).toBeTruthy();
    expect(screen.getByTestId('scm-toggle-stage-app/page.tsx')).toBeTruthy();
  });

  it('offers no stage button for a conflicted file', () => {
    // A button that staged a conflict would record the conflict markers as the
    // resolution.
    const { socket } = mount();
    act(() => {
      socket.dispatch(
        ServerEvents.VcsStatus,
        status({ unstaged: [change('app/merge.ts', 'conflicted')] }),
      );
    });
    expect(screen.queryByTestId('scm-toggle-stage-app/merge.ts')).toBeNull();
  });

  it('says so when there is no repository at all', () => {
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status({ repository: false, branch: null })));
    expect(screen.getByTestId('scm-empty').textContent).toMatch(/not a git repository/i);
  });
});

describe('staging', () => {
  it('stages exactly the path clicked', () => {
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status({ unstaged: [change('a.ts'), change('b.ts')] })));

    fireEvent.click(screen.getByTestId('scm-toggle-stage-a.ts'));

    // Exactly the path clicked — never a widening: `b.ts` was on screen and was
    // not touched, and there is no `all` flag a server could read as "and the rest".
    expect(framesOf(socket, ClientEvents.VcsStage)).toEqual([
      { workspaceId: 'ws-1', paths: ['a.ts'] },
    ]);
  });

  it('unstages exactly the path clicked', () => {
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status({ staged: [change('a.ts')] })));
    fireEvent.click(screen.getByTestId('scm-toggle-unstage-a.ts'));
    expect(framesOf(socket, ClientEvents.VcsUnstage)).toEqual([
      { workspaceId: 'ws-1', paths: ['a.ts'] },
    ]);
  });

  it('stages a whole group from its header, and skips the conflicts in it', () => {
    const { socket } = mount();
    act(() =>
      socket.dispatch(
        ServerEvents.VcsStatus,
        status({ unstaged: [change('a.ts'), change('c.ts', 'conflicted'), change('b.ts')] }),
      ),
    );

    fireEvent.click(screen.getByTestId('scm-stage-all-changes'));
    expect(framesOf(socket, ClientEvents.VcsStage)).toEqual([
      { workspaceId: 'ws-1', paths: ['a.ts', 'b.ts'] },
    ]);
  });
});

describe('committing', () => {
  it('sends the message and clears the box only once the commit LANDS', () => {
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status({ staged: [change('a.ts')] })));

    const box = screen.getByTestId('scm-message') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'feat: the thing' } });
    fireEvent.click(screen.getByTestId('scm-commit'));

    expect(framesOf(socket, ClientEvents.VcsCommit)).toEqual([
      { workspaceId: 'ws-1', message: 'feat: the thing' },
    ]);
    // NOT YET. A refusal (`nothing_staged` is the common one) must not cost
    // somebody the paragraph they typed.
    expect(box.value).toBe('feat: the thing');

    act(() =>
      socket.dispatch(ServerEvents.VcsCommitted, {
        workspaceId: 'ws-1',
        sha: 'abc1234',
        subject: 'feat: the thing',
        author: 'alice <alice@example.com>',
        authorSource: 'profile',
        filesChanged: 1,
        by: { userId: 'u1', username: 'alice' },
      }),
    );
    expect(box.value).toBe('');
  });

  it('disables Commit with an empty index, because git would refuse it', () => {
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status({ unstaged: [change('a.ts')] })));

    fireEvent.change(screen.getByTestId('scm-message'), { target: { value: 'x' } });
    expect((screen.getByTestId('scm-commit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a refusal without losing the message', () => {
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status({ staged: [change('a.ts')] })));
    fireEvent.change(screen.getByTestId('scm-message'), { target: { value: 'x' } });

    act(() =>
      socket.dispatch(ServerEvents.VcsError, {
        operation: 'commit',
        code: 'nothing_staged',
        message: 'there is nothing staged to commit',
        retryable: false,
      }),
    );
    expect(screen.getByTestId('scm-error').textContent).toMatch(/nothing staged/);
    expect((screen.getByTestId('scm-message') as HTMLTextAreaElement).value).toBe('x');
  });
});

describe('branches', () => {
  it('switches to a branch and creates one', () => {
    const { socket } = mount();
    act(() => {
      socket.dispatch(ServerEvents.VcsStatus, status());
      socket.dispatch(ServerEvents.VcsBranches, {
        workspaceId: 'ws-1',
        current: 'main',
        branches: [
          { name: 'main', current: true, upstream: null },
          { name: 'feature/scm', current: false, upstream: null },
        ],
      });
    });

    fireEvent.click(screen.getByTestId('scm-branch'));
    fireEvent.click(screen.getByTestId('scm-branch-feature/scm'));
    expect(framesOf(socket, ClientEvents.VcsCheckout)).toEqual([
      { workspaceId: 'ws-1', branch: 'feature/scm', create: false },
    ]);

    fireEvent.click(screen.getByTestId('scm-branch'));
    fireEvent.change(screen.getByTestId('scm-new-branch'), { target: { value: 'wip/x' } });
    fireEvent.click(screen.getByTestId('scm-create-branch'));
    expect(framesOf(socket, ClientEvents.VcsCheckout)[1]).toEqual({
      workspaceId: 'ws-1',
      branch: 'wip/x',
      create: true,
    });
  });

  it('shows ahead and behind beside the branch name', () => {
    const { socket } = mount();
    act(() =>
      socket.dispatch(
        ServerEvents.VcsStatus,
        status({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 }),
      ),
    );
    expect(screen.getByTestId('scm-branch').textContent).toContain('↑2');
    expect(screen.getByTestId('scm-branch').textContent).toContain('↓1');
  });
});

describe('the diff', () => {
  it('asks for the staged or the unstaged side depending on which row was clicked', () => {
    const { socket } = mount();
    act(() =>
      socket.dispatch(
        ServerEvents.VcsStatus,
        status({ staged: [change('a.ts')], unstaged: [change('a.ts')] }),
      ),
    );

    fireEvent.click(screen.getByTestId('scm-file-staged-a.ts'));
    expect(framesOf(socket, ClientEvents.VcsDiff)).toEqual([
      { workspaceId: 'ws-1', path: 'a.ts', staged: true },
    ]);

    fireEvent.click(screen.getByTestId('scm-file-unstaged-a.ts'));
    expect(framesOf(socket, ClientEvents.VcsDiff)[1]).toEqual({
      workspaceId: 'ws-1',
      path: 'a.ts',
      staged: false,
    });
  });

  it('drops a reply for a file the panel is no longer showing', () => {
    // No ack callbacks on this socket: two clicks in flight are two frames whose
    // replies can land in either order, and the wrong one wins by arriving second.
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status({ unstaged: [change('a.ts'), change('b.ts')] })));

    fireEvent.click(screen.getByTestId('scm-file-unstaged-a.ts'));
    fireEvent.click(screen.getByTestId('scm-file-unstaged-b.ts'));

    act(() =>
      socket.dispatch(ServerEvents.VcsDiff, {
        workspaceId: 'ws-1',
        path: 'a.ts',
        staged: false,
        diff: '@@ -1 +1 @@\n-STALE\n+STALE\n',
        binary: false,
        truncated: false,
      }),
    );
    expect(screen.queryByText(/STALE/)).toBeNull();

    act(() =>
      socket.dispatch(ServerEvents.VcsDiff, {
        workspaceId: 'ws-1',
        path: 'b.ts',
        staged: false,
        diff: '@@ -1 +1 @@\n-old\n+FRESH\n',
        binary: false,
        truncated: false,
      }),
    );
    expect(screen.getByTestId('agent-diff')).toBeTruthy();
    expect(screen.getByTestId('scm-diff').textContent).toContain('FRESH');
  });
});

describe('pushing', () => {
  it('sends the workspace id to the API, not to the socket', async () => {
    // The push is the one operation that needs a credential the hub does not
    // hold, so it is HTTP while everything else is a frame.
    pushMock.mockResolvedValue({
      workspaceId: 'ws-1',
      remote: 'origin',
      branch: 'main',
      remoteRef: 'refs/heads/main',
      sha: 'abc1234',
      forced: false,
      scanned: 3,
    });
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));

    fireEvent.click(screen.getByTestId('scm-push'));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('ws-1'));
    expect(framesOf(socket, ClientEvents.VcsPush)).toHaveLength(0);
  });

  it('renders SECRET_DETECTED as a blocking list naming file and line', async () => {
    pushMock.mockRejectedValue(
      new ScmPushError(409, 'SECRET_DETECTED', 'The push was blocked: 2 lines look like a credential.', [
        { path: 'src/keys.ts', line: 12, rule: 'private_key', preview: 'const K = [REDACTED]' },
        { path: '.env', line: 3, rule: 'env_assignment', preview: 'AUTH_SECRET=[REDACTED]' },
      ]),
    );
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));

    fireEvent.click(screen.getByTestId('scm-push'));

    const list = await screen.findByTestId('scm-secret-findings');
    expect(list).toBeTruthy();
    expect(screen.getByTestId('scm-secret-message').textContent).toMatch(/nothing was pushed|blocked/i);
    // NAMED, file and line, and each row is somewhere to go.
    expect(screen.getByTestId('scm-finding-src/keys.ts:12')).toBeTruthy();
    expect(screen.getByTestId('scm-finding-.env:3')).toBeTruthy();
    expect(list.textContent).toContain('src/keys.ts');
    expect(list.textContent).toContain(':12');
    expect(list.textContent).toContain('private_key');
    // The preview is the server's, already redacted; nothing here un-redacts it.
    expect(list.textContent).toContain('[REDACTED]');
  });

  it('keeps the findings until they are dismissed', async () => {
    pushMock.mockRejectedValue(
      new ScmPushError(409, 'SECRET_DETECTED', 'blocked', [
        { path: '.env', line: 1, rule: 'env_assignment', preview: 'X=[REDACTED]' },
      ]),
    );
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));
    fireEvent.click(screen.getByTestId('scm-push'));
    await screen.findByTestId('scm-secret-findings');

    // A toast would have gone by itself. This does not.
    act(() => socket.dispatch(ServerEvents.VcsStatus, status({ unstaged: [change('a.ts')] })));
    expect(screen.getByTestId('scm-secret-findings')).toBeTruthy();

    fireEvent.click(screen.getByTestId('scm-secret-dismiss'));
    expect(screen.queryByTestId('scm-secret-findings')).toBeNull();
  });

  it('renders the findings a SECRET_SCAN_TOO_LARGE refusal carries (T112)', async () => {
    // A diff over the 12 MiB read cap is refused rather than partly scanned,
    // and it brings the lines the scan DID read with it. Those are worth the
    // same list as any other finding — the code is not what makes a finding
    // actionable, the file and the line are.
    pushMock.mockRejectedValue(
      new ScmPushError(
        409,
        'SECRET_SCAN_TOO_LARGE',
        'The push was blocked: the change-set is larger than the 12 MiB the pre-push secret scan can read.',
        [{ path: '.env', line: 3, rule: 'env_assignment', preview: 'AUTH_SECRET=[REDACTED]' }],
      ),
    );
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));
    fireEvent.click(screen.getByTestId('scm-push'));

    await screen.findByTestId('scm-secret-findings');
    expect(screen.getByTestId('scm-finding-.env:3')).toBeTruthy();
    expect(screen.getByTestId('scm-secret-message').textContent).toMatch(/12 MiB/);
  });

  it('asks what this deployment can do, once, for the workspace it is showing', async () => {
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));
    await waitFor(() => expect(capabilitiesMock).toHaveBeenCalledWith('ws-1'));
    expect(capabilitiesMock).toHaveBeenCalledTimes(1);
  });

  it('disables Push and SAYS WHY when the deployment has no GitHub App', async () => {
    // The defect T109 named: the button was always enabled and the only way to
    // learn it could not work was to click it and read a 503.
    capabilitiesMock.mockResolvedValue({
      pushConfigured: false,
      canPush: true,
      secretScan: 'pre-push',
    });
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));

    const button = await screen.findByTestId('scm-push');
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));

    // A grey button with no sentence is the same dead end one click earlier.
    const reason = screen.getByTestId('scm-push-blocked');
    expect(reason.textContent).toMatch(/no GitHub App/i);

    fireEvent.click(button);
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('disables Push for a member who does not own the workspace', async () => {
    capabilitiesMock.mockResolvedValue({
      pushConfigured: true,
      canPush: false,
      secretScan: 'pre-push',
    });
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));

    await waitFor(() =>
      expect((screen.getByTestId('scm-push') as HTMLButtonElement).disabled).toBe(true),
    );
    expect(screen.getByTestId('scm-push-blocked').textContent).toMatch(/owner/i);
  });

  it('leaves Push enabled when the deployment can push', async () => {
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));

    await waitFor(() => expect(capabilitiesMock).toHaveBeenCalled());
    expect((screen.getByTestId('scm-push') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('scm-push-blocked')).toBeNull();
  });

  it('leaves Push ENABLED when the probe itself fails, and lets the click report it', async () => {
    // FAIL OPEN. A request that did not come back has said nothing about
    // whether a push would work; disabling on it would hide a working push
    // behind a network blip.
    capabilitiesMock.mockRejectedValue(new Error('network down'));
    pushMock.mockRejectedValue(
      new ScmPushError(503, 'GITHUB_NOT_CONFIGURED', 'no GitHub App on this deployment'),
    );
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));

    await waitFor(() => expect(capabilitiesMock).toHaveBeenCalled());
    const button = screen.getByTestId('scm-push') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.queryByTestId('scm-push-blocked')).toBeNull();

    fireEvent.click(button);
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('ws-1'));
  });

  it('does not render a findings list for a 503 with no GitHub App', async () => {
    pushMock.mockRejectedValue(
      new ScmPushError(503, 'GITHUB_NOT_CONFIGURED', 'no GitHub App on this deployment'),
    );
    const { socket } = mount();
    act(() => socket.dispatch(ServerEvents.VcsStatus, status()));
    fireEvent.click(screen.getByTestId('scm-push'));

    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    expect(screen.queryByTestId('scm-secret-findings')).toBeNull();
  });
});
