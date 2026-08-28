/**
 * Terminal tabs — T087.
 *
 * The source platform's Node server kept ONE implicit pty per socket, keyed by
 * `socket.id`, and a new
 * command killed the previous one; a second terminal was not a missing feature
 * so much as a structural impossibility. The contract fixed that by letting the
 * CLIENT choose `terminalId`, and this is the surface that uses it: n tabs, n
 * ptys, n screens, and output routed by id.
 *
 * What each tab must be is INDEPENDENT, and the tests below take that literally:
 * bytes addressed to one terminal reach that terminal's emulator and no other,
 * and closing one leaves the others running.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';
import type { FakeTerminal } from '@/test/fake-xterm';
import { useWorkspaceStore } from '@/stores/workspace';

/** One fake emulator per `new Terminal()`, in creation order. */
const holder = vi.hoisted(() => ({ terms: [] as FakeTerminal[] }));

vi.mock('@xterm/xterm', async () => {
  const { createFakeTerminal } = await import('@/test/fake-xterm');
  return {
    Terminal: class {
      constructor() {
        const term = createFakeTerminal();
        holder.terms.push(term);
        return term as unknown as object;
      }
    },
  };
});
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@/components/ai/AIErrorDetective', () => ({
  AIErrorDetective: () => <div data-testid="error-detective" />,
}));

import { TerminalPanel } from './terminal-panel';

const s = () => useWorkspaceStore.getState();

/**
 * The id the panel derives for its first terminal, given `seed()`'s connection.
 *
 * It is not the bare constant any more. The hub keys ptys by (workspaceId,
 * terminalId), so a workspace-wide default meant the SECOND browser in a room
 * had its `terminal:create` refused — see the header of `terminal-panel.tsx`
 * and the regression test at the bottom of this file.
 */
const FIRST = 'main-c-me';

function seed(): FakeSocket {
  const socket = createFakeSocket();
  act(() => {
    s().setSocket(socket.socket);
    s().setIdentity({ userId: 'u1', username: 'me' }, 'c-me');
  });
  return socket;
}

const framesOf = (socket: FakeSocket, event: string) =>
  socket.emitted.filter((e) => e.event === event).map((e) => e.payload);

beforeEach(() => {
  useWorkspaceStore.getState().reset();
  holder.terms = [];
});
afterEach(cleanup);

describe('the first terminal', () => {
  it('opens a pty for the panel, once', () => {
    const socket = seed();
    render(<TerminalPanel />);

    expect(framesOf(socket, 'terminal:create')).toEqual([
      { terminalId: FIRST, cols: 80, rows: 24, name: 'bash' },
    ]);
    expect(s().activeTerminalId).toBe(FIRST);
    expect(screen.getByTestId(`terminal-tab-${FIRST}`)).not.toBeNull();
  });

  it('does not ask for a second pty when output re-renders the panel', () => {
    const socket = seed();
    render(<TerminalPanel />);

    for (let i = 0; i < 10; i += 1) {
      act(() => s().appendTerminalOutput(FIRST, 'stdout', `line ${i}\n`, i));
    }

    expect(framesOf(socket, 'terminal:create')).toHaveLength(1);
  });
});

describe('more than one', () => {
  it('creates a second and a third, each with its own pty and its own screen', () => {
    const socket = seed();
    render(<TerminalPanel />);

    fireEvent.click(screen.getByTestId('terminal-new'));
    fireEvent.click(screen.getByTestId('terminal-new'));

    const created = framesOf(socket, 'terminal:create');
    expect(created).toHaveLength(3);
    expect(created.map((p) => (p as { name: string }).name)).toEqual([
      'bash',
      'Terminal 2',
      'Terminal 3',
    ]);
    expect(s().terminalOrder).toHaveLength(3);
    expect(holder.terms).toHaveLength(3);
    expect(new Set(created.map((p) => (p as { terminalId: string }).terminalId)).size).toBe(3);
  });

  it('routes output to the terminal it is addressed to and no other', () => {
    seed();
    render(<TerminalPanel />);
    fireEvent.click(screen.getByTestId('terminal-new'));
    const [firstTerm, secondTerm] = holder.terms;
    firstTerm.written = [];
    secondTerm.written = [];

    const [first, second] = s().terminalOrder;
    act(() => s().appendTerminalOutput(first, 'stdout', 'FOR-FIRST\n', 0));
    act(() => s().appendTerminalOutput(second, 'stdout', 'FOR-SECOND\n', 0));

    expect(firstTerm.written).toEqual(['FOR-FIRST\n']);
    expect(secondTerm.written).toEqual(['FOR-SECOND\n']);
  });

  it('shows one panel at a time, and switching tabs moves the active id', () => {
    seed();
    render(<TerminalPanel />);
    fireEvent.click(screen.getByTestId('terminal-new'));
    const [first, second] = s().terminalOrder;

    expect(s().activeTerminalId).toBe(second);
    expect(screen.getByTestId(`terminal-panel-${first}`).className).toContain('hidden');

    fireEvent.click(screen.getByTestId(`terminal-tab-${first}`));

    expect(s().activeTerminalId).toBe(first);
    expect(screen.getByTestId(`terminal-panel-${second}`).className).toContain('hidden');
    expect(screen.getByTestId(`terminal-panel-${first}`).className).not.toContain('hidden');
  });

  it('keeps every tab mounted, so the screen you left is still there', () => {
    seed();
    render(<TerminalPanel />);
    fireEvent.click(screen.getByTestId('terminal-new'));
    const [first] = s().terminalOrder;

    fireEvent.click(screen.getByTestId(`terminal-tab-${first}`));

    // Two emulators, neither disposed. Unmounting the hidden one would throw
    // away the alternate screen of whatever is running in it.
    expect(holder.terms).toHaveLength(2);
    expect(holder.terms.map((t) => t.disposed)).toEqual([false, false]);
  });
});

describe('closing', () => {
  it('kills the pty with SIGHUP and drops the tab', () => {
    const socket = seed();
    render(<TerminalPanel />);
    fireEvent.click(screen.getByTestId('terminal-new'));
    const [first, second] = s().terminalOrder;

    fireEvent.click(screen.getByTestId(`terminal-close-${second}`));

    // SIGINT — the contract's default — would only interrupt the foreground
    // command and leave a shell nobody can see.
    expect(framesOf(socket, 'terminal:kill')).toEqual([
      { terminalId: second, signal: 'SIGHUP' },
    ]);
    expect(s().terminalOrder).toEqual([first]);
    expect(screen.queryByTestId(`terminal-tab-${second}`)).toBeNull();
    expect(s().activeTerminalId).toBe(first);
  });

  it('leaves the other terminals running', () => {
    seed();
    render(<TerminalPanel />);
    fireEvent.click(screen.getByTestId('terminal-new'));
    const [first, second] = s().terminalOrder;
    const survivor = holder.terms[0];

    fireEvent.click(screen.getByTestId(`terminal-close-${second}`));

    expect(survivor.disposed).toBe(false);
    act(() => s().appendTerminalOutput(first, 'stdout', 'still here\n', 1));
    expect(survivor.written).toContain('still here\n');
  });
});

describe('renaming', () => {
  it('double-click opens an editor on the tab, and Enter commits', () => {
    seed();
    render(<TerminalPanel />);

    fireEvent.doubleClick(screen.getByTestId(`terminal-tab-${FIRST}`));
    const input = screen.getByTestId(`terminal-rename-${FIRST}`) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'build' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(s().terminals[FIRST].name).toBe('build');
    expect(screen.getByTestId(`terminal-tab-${FIRST}`).textContent).toContain('build');
  });

  it('Escape leaves the name alone', () => {
    seed();
    render(<TerminalPanel />);

    fireEvent.doubleClick(screen.getByTestId(`terminal-tab-${FIRST}`));
    const input = screen.getByTestId(`terminal-rename-${FIRST}`) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'discarded' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(s().terminals[FIRST].name).toBe('bash');
  });

  it('refuses a blank name rather than showing a nameless tab', () => {
    seed();
    render(<TerminalPanel />);
    act(() => s().renameTerminal(FIRST, '   '));
    expect(s().terminals[FIRST].name).toBe('bash');
  });
});

describe('the error detective', () => {
  it('stays out of the way until a terminal offers it', () => {
    seed();
    render(<TerminalPanel />);
    expect(screen.queryByTestId('error-detective')).toBeNull();

    act(() => s().setTerminalExit(FIRST, 2));
    fireEvent.click(screen.getByTestId(`terminal-diagnose-${FIRST}`));

    expect(screen.getByTestId('error-detective')).not.toBeNull();
  });
});

describe('two people, one workspace', () => {
  it('does not ask the hub for the same terminal id twice', () => {
    // THE T081 REGRESSION. `sessions map[string]*Session // workspaceID \x00
    // terminalID` (apps/hub/internal/pty) means a terminal id is unique per
    // WORKSPACE, not per browser. Both panels asked for 'main', so the second
    // one's `terminal:create` came back as
    // `conflict: a terminal with that id is already open` — and which of the two
    // people lost their terminal depended on who finished loading first. Two
    // real browsers in one room is the only place this shows up, which is why a
    // suite this thorough did not have it.
    const first = seed();
    render(<TerminalPanel />);
    const idA = (framesOf(first, 'terminal:create')[0] as { terminalId: string })
      .terminalId;

    cleanup();
    act(() => useWorkspaceStore.getState().reset());

    const socketB = createFakeSocket();
    act(() => {
      s().setSocket(socketB.socket);
      s().setIdentity({ userId: 'u2', username: 'ada' }, 'c-ada-99');
    });
    render(<TerminalPanel />);
    const idB = (framesOf(socketB, 'terminal:create')[0] as { terminalId: string })
      .terminalId;

    expect(idA).toBe('main-c-me');
    expect(idB).toBe('main-c-ada-99');
    expect(idA).not.toBe(idB);
  });
});
