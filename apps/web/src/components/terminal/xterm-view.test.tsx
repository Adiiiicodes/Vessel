/**
 * The xterm view's wiring — T087.
 *
 * Four claims, and the reason each one has a test rather than a reading:
 *
 *   1. The store's bytes reach `write()` ONCE and only the new ones. The store
 *      coalesces consecutive chunks by EXTENDING the last entry, so a naive
 *      "write every entry that changed" would re-write the whole line per frame
 *      and a `pnpm install` would print itself a thousand times over.
 *   2. A keystroke is one `terminal:input` frame carrying exactly the bytes the
 *      emulator produced — no line editing, no newline the shell did not ask for.
 *   3. A resize is one `terminal:resize` frame, and a resize to the size the pty
 *      already has is NO frame: a SIGWINCH per animation frame while a panel is
 *      dragged makes `top` redraw continuously.
 *   4. Exit code 0 is not a failure. That conflation is the T079 defect this
 *      surface used to have, in a different form, and it is worth keeping a test
 *      on through a rewrite of the component that had it.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';
import type { FakeTerminal } from '@/test/fake-xterm';
import { useWorkspaceStore } from '@/stores/workspace';

const holder = vi.hoisted(() => ({ term: null as unknown as FakeTerminal }));

vi.mock('@xterm/xterm', async () => {
  const { createFakeTerminal } = await import('@/test/fake-xterm');
  return {
    Terminal: class {
      constructor() {
        holder.term = createFakeTerminal();
        return holder.term as unknown as object;
      }
    },
  };
});
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));

import { XtermView } from './xterm-view';

const ID = 'main';
const s = () => useWorkspaceStore.getState();

function seed(): FakeSocket {
  const socket = createFakeSocket();
  act(() => {
    s().setSocket(socket.socket);
    s().ensureTerminal(ID, 'bash');
    s().setActiveTerminal(ID);
  });
  return socket;
}

const framesOf = (socket: FakeSocket, event: string) =>
  socket.emitted.filter((e) => e.event === event).map((e) => e.payload);

beforeEach(() => useWorkspaceStore.getState().reset());
afterEach(cleanup);

describe('bytes reach the emulator', () => {
  it('writes each chunk once, and a coalesced chunk contributes only its new bytes', () => {
    seed();
    render(<XtermView terminalId={ID} active />);
    holder.term.written = [];

    act(() => s().appendTerminalOutput(ID, 'stdout', 'hello ', 0));
    act(() => s().appendTerminalOutput(ID, 'stdout', 'world\n', 1));
    act(() => s().appendTerminalOutput(ID, 'stderr', 'boom\n', 2));

    // The store coalesced the first two into ONE entry ("hello world\n"); the
    // view must still have written six bytes then six, not six then twelve.
    expect(holder.term.written).toEqual(['hello ', 'world\n', 'boom\n']);
  });

  it('passes escape sequences through untouched — the emulator interprets them', () => {
    seed();
    render(<XtermView terminalId={ID} active />);
    holder.term.written = [];

    const redraw = '\x1b[2J\x1b[H\x1b[1;32mtop - 00:00:01\x1b[0m\r\n';
    act(() => s().appendTerminalOutput(ID, 'stdout', redraw, 0));

    expect(holder.term.written).toEqual([redraw]);
  });

  it('replays the scrollback the store already holds when it mounts', () => {
    seed();
    act(() => {
      s().appendTerminalOutput(ID, 'stdout', 'first\n', 0);
      s().appendTerminalOutput(ID, 'stderr', 'second\n', 1);
    });

    render(<XtermView terminalId={ID} active />);

    expect(holder.term.written.join('')).toBe('first\nsecond\n');
  });

  it('clears the screen when the buffer is cleared, rather than leaving orphaned bytes', () => {
    seed();
    render(<XtermView terminalId={ID} active />);
    act(() => s().appendTerminalOutput(ID, 'stdout', 'gone\n', 0));
    expect(holder.term.written).toContain('gone\n');

    act(() => s().clearTerminal(ID));

    expect(holder.term.clears).toBeGreaterThan(0);
    expect(holder.term.written).toEqual([]);
  });
});

describe('keystrokes reach the pty', () => {
  it('sends exactly what the emulator produced, as one terminal:input frame', () => {
    const socket = seed();
    render(<XtermView terminalId={ID} active />);

    act(() => holder.term.type('l'));
    act(() => holder.term.type('s'));
    act(() => holder.term.type('\r'));

    expect(framesOf(socket, 'terminal:input')).toEqual([
      { terminalId: ID, data: 'l' },
      { terminalId: ID, data: 's' },
      { terminalId: ID, data: '\r' },
    ]);
  });

  it('sends a control sequence verbatim — Ctrl+C is a byte, not a special case', () => {
    const socket = seed();
    render(<XtermView terminalId={ID} active />);

    act(() => holder.term.type('\x03'));

    expect(framesOf(socket, 'terminal:input')).toEqual([
      { terminalId: ID, data: '\x03' },
    ]);
  });
});

describe('resize', () => {
  it('tells the pty its new size once', () => {
    const socket = seed();
    render(<XtermView terminalId={ID} active />);

    act(() => holder.term.emitResize(120, 40));

    expect(framesOf(socket, 'terminal:resize')).toEqual([
      { terminalId: ID, cols: 120, rows: 40 },
    ]);
    expect(s().terminals[ID].cols).toBe(120);
    expect(s().terminals[ID].rows).toBe(40);
  });

  it('says nothing when the size has not actually changed', () => {
    const socket = seed();
    render(<XtermView terminalId={ID} active />);

    act(() => holder.term.emitResize(120, 40));
    act(() => holder.term.emitResize(120, 40));
    act(() => holder.term.emitResize(120, 40));

    expect(framesOf(socket, 'terminal:resize')).toHaveLength(1);
  });

  it('ignores a degenerate size — a hidden box measures zero', () => {
    const socket = seed();
    render(<XtermView terminalId={ID} active />);

    act(() => holder.term.emitResize(0, 0));

    expect(framesOf(socket, 'terminal:resize')).toEqual([]);
  });
});

describe('exit', () => {
  it('shows nothing at all before anything has finished', () => {
    seed();
    render(<XtermView terminalId={ID} active />);
    expect(screen.queryByTestId(`terminal-exit-${ID}`)).toBeNull();
  });

  it('shows exit 0 without offering to explain a success', () => {
    seed();
    render(<XtermView terminalId={ID} active onDiagnose={vi.fn()} />);

    act(() => s().setTerminalExit(ID, 0));

    expect(screen.getByTestId(`terminal-exit-code-${ID}`).textContent).toBe('exit 0');
    expect(screen.queryByTestId(`terminal-diagnose-${ID}`)).toBeNull();
  });

  it('offers the error detective on a non-zero exit, with the failure as a run_error', () => {
    seed();
    const onDiagnose = vi.fn();
    render(
      <XtermView
        terminalId={ID}
        active
        lastCommand="pnpm build"
        onDiagnose={onDiagnose}
        diagnoseContext={{ path: 'src/app.ts', language: 'typescript' }}
      />,
    );

    act(() => s().setTerminalExit(ID, 127));
    expect(screen.getByTestId(`terminal-exit-code-${ID}`).textContent).toBe('exit 127');

    fireEvent.click(screen.getByTestId(`terminal-diagnose-${ID}`));

    expect(onDiagnose).toHaveBeenCalledTimes(1);
    const request = onDiagnose.mock.calls[0][0];
    // The contract's own shape for "a run failed", not an ad-hoc object.
    expect(request.error).toEqual({
      runId: ID,
      code: 'exit_127',
      message: '`pnpm build` exited with code 127',
    });
    expect(request.context).toMatchObject({
      command: 'pnpm build',
      cwd: '/workspace',
      path: 'src/app.ts',
      language: 'typescript',
    });
  });
});

describe('lifecycle', () => {
  it('disposes the emulator and its listeners when the tab goes away', () => {
    const socket = seed();
    const view = render(<XtermView terminalId={ID} active />);
    const term = holder.term;

    view.unmount();

    expect(term.disposed).toBe(true);
    // A disposed emulator's listeners must not still be sending frames.
    act(() => term.type('x'));
    expect(framesOf(socket, 'terminal:input')).toEqual([]);
  });
});
