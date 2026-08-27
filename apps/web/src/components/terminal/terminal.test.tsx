/**
 * The terminal's command:result handler — T079 defect 3.
 *
 * The bug was invisible to the type checker and to every existing test: the
 * handler declared its own inline parameter shape with an optional `code`, so
 * reading a field the contract does not have compiled cleanly and produced
 * `undefined ?? 0`. Every command reported success. These tests send the
 * contract's own payload and check that a non-zero status survives to the
 * screen.
 */
import { render, screen, act, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ServerEvents, type CommandResultPayload } from '@vessel/contract';

import { Terminal } from './index';
import { createFakeSocket } from '@/test/fake-socket';

afterEach(cleanup);

function result(over: Partial<CommandResultPayload> = {}): CommandResultPayload {
  return {
    commandId: 'cmd-1',
    command: 'pnpm build',
    exitCode: 0,
    stdout: '',
    stderr: '',
    cwd: '/workspace',
    durationMs: 12,
    ...over,
  };
}

describe('Terminal command:result', () => {
  it('renders the exit code the contract sent', () => {
    const fake = createFakeSocket();
    render(<Terminal results={[]} setResults={vi.fn()} socket={fake.socket} />);

    act(() => {
      fake.dispatch(ServerEvents.CommandResult, result({ exitCode: 127 }));
    });

    expect(screen.getByTestId('terminal-exit-code').textContent).toContain('127');
  });

  it('shows nothing for a command that succeeded', () => {
    const fake = createFakeSocket();
    render(<Terminal results={[]} setResults={vi.fn()} socket={fake.socket} />);

    act(() => {
      fake.dispatch(ServerEvents.CommandResult, result({ exitCode: 0 }));
    });

    expect(screen.queryByTestId('terminal-exit-code')).toBeNull();
  });

  it('opens the Error Detective on a failure — the thing `data.code` silently disabled', () => {
    const fake = createFakeSocket();
    render(<Terminal results={[]} setResults={vi.fn()} socket={fake.socket} />);

    expect(screen.queryByText(/AI Error Detective/)).toBeNull();

    act(() => {
      fake.dispatch(
        ServerEvents.CommandResult,
        result({ exitCode: 2, cwd: '/workspace/app' }),
      );
    });

    expect(screen.getByText(/AI Error Detective/)).not.toBeNull();
    // The cwd on the frame is authoritative — `cd` is how it changes.
    expect(screen.getByTestId('terminal-exit-code').textContent).toContain('2');
  });

  it('attaches its listeners once and detaches them all on unmount', () => {
    const fake = createFakeSocket();
    const view = render(
      <Terminal results={[]} setResults={vi.fn()} socket={fake.socket} />,
    );

    expect(fake.handlerCount(ServerEvents.CommandResult)).toBe(1);
    expect(fake.handlerCount(ServerEvents.TerminalOutput)).toBe(1);

    view.unmount();

    expect(fake.handlerCount(ServerEvents.CommandResult)).toBe(0);
    expect(fake.handlerCount(ServerEvents.TerminalOutput)).toBe(0);
  });
});
