/**
 * One terminal's output stream, and the emits that drive it.
 *
 * The subscription is deliberately narrow — `state.terminals[id]` and nothing
 * else — because this is the slice that moves thousands of times during a
 * build. A component that calls this hook re-renders per chunk; a component
 * that does not, does not. That separation is the whole point of the store, and
 * `workspace.render-isolation.test.tsx` is the assertion that it holds.
 */

'use client';

import { useCallback, useMemo } from 'react';

import { ClientEvents } from '@vessel/contract';

import {
  selectSocket,
  useWorkspaceStore,
  type TerminalLine,
} from '@/stores/workspace';

/** Terminals are 80x24 until the panel measures itself. */
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

export interface TerminalStream {
  id: string;
  name: string;
  lines: TerminalLine[];
  /** null before anything has finished. 0 is a real exit code, not "no code". */
  exitCode: number | null;
  cwd: string;
  /** Create the pty if the hub does not know this id yet. */
  create(): void;
  /** Run one command to completion; the result arrives as `command:result`. */
  run(command: string): void;
  /** Write to the pty's stdin. */
  sendInput(data: string): void;
  /** SIGINT by default — the Ctrl+C the source's `terminal-kill` sent. */
  kill(signal?: string): void;
  /** Locally clears the buffer. The pty is untouched. */
  clear(): void;
  /** Append a locally-produced line (the echoed command, a notice). */
  echo(data: string, stream?: TerminalLine['stream']): void;
}

const EMPTY_LINES: TerminalLine[] = [];

export function useTerminalStream(terminalId: string): TerminalStream {
  const terminal = useWorkspaceStore((s) => s.terminals[terminalId]);
  const socket = useWorkspaceStore(selectSocket);

  const create = useCallback(() => {
    useWorkspaceStore.getState().ensureTerminal(terminalId);
    socket?.emit(ClientEvents.TerminalCreate, {
      terminalId,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
    });
  }, [socket, terminalId]);

  const run = useCallback(
    (command: string) => {
      const store = useWorkspaceStore.getState();
      store.ensureTerminal(terminalId);
      store.setTerminalExit(terminalId, -1);
      store.appendTerminalOutput(terminalId, 'input', `${command}\n`);
      socket?.emit(ClientEvents.CommandRun, {
        commandId: `${terminalId}:${Date.now()}`,
        command,
      });
    },
    [socket, terminalId],
  );

  const sendInput = useCallback(
    (data: string) => {
      socket?.emit(ClientEvents.TerminalInput, { terminalId, data });
    },
    [socket, terminalId],
  );

  const kill = useCallback(
    (signal = 'SIGINT') => {
      socket?.emit(ClientEvents.TerminalKill, { terminalId, signal });
    },
    [socket, terminalId],
  );

  const clear = useCallback(
    () => useWorkspaceStore.getState().clearTerminal(terminalId),
    [terminalId],
  );

  const echo = useCallback(
    (data: string, stream: TerminalLine['stream'] = 'info') => {
      const store = useWorkspaceStore.getState();
      store.ensureTerminal(terminalId);
      store.appendTerminalOutput(terminalId, stream, data);
    },
    [terminalId],
  );

  return useMemo(
    () => ({
      id: terminalId,
      name: terminal?.name ?? 'Terminal',
      lines: terminal?.lines ?? EMPTY_LINES,
      exitCode: terminal?.exitCode ?? null,
      cwd: terminal?.cwd ?? '/workspace',
      create,
      run,
      sendInput,
      kill,
      clear,
      echo,
    }),
    [terminalId, terminal, create, run, sendInput, kill, clear, echo],
  );
}
