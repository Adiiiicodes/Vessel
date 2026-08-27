/**
 * One terminal's byte stream, and the emits that drive it.
 *
 * TWO ENTRY POINTS, ON PURPOSE. The functions at the top take a terminal id and
 * read the socket out of the store; the hook below wraps them and adds a
 * SUBSCRIPTION to that terminal's session. They are separate because
 * subscribing is the expensive half and not everyone needs it.
 *
 * `terminals[id]` is the slice that moves thousands of times during a build.
 * Anything that selects it re-renders per chunk — which is right for the Output
 * view, whose whole job is to render those frames, and wrong for the xterm
 * emulator, which owns a screen React does not draw. `XtermView` therefore uses
 * the plain functions and writes to its emulator from a store subscription, so
 * a `pnpm install` costs it zero React renders while its screen fills up. That
 * is the number `stores/render-isolation.test.tsx` measures.
 *
 * `lines` is a LINE LIST in name only. The store only ever extends the last
 * entry or pushes a new one, so a consumer that remembers "entry i, byte j" can
 * emit exactly the bytes it has not seen. The entries are still tagged with a
 * stream name and a `seq` because the Output view renders the frames
 * themselves, and `seq` is the field that makes a dropped chunk detectable.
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
export const DEFAULT_COLS = 80;
export const DEFAULT_ROWS = 24;

// ─────────────────────────────────────────────────────────────────────────────
// The emits, without a subscription
// ─────────────────────────────────────────────────────────────────────────────

/** Open a pty. Safe to call for an id the store already knows. */
export function createTerminal(
  terminalId: string,
  cols = DEFAULT_COLS,
  rows = DEFAULT_ROWS,
  name?: string,
): void {
  const store = useWorkspaceStore.getState();
  store.ensureTerminal(terminalId, name);
  store.setTerminalSize(terminalId, cols, rows);
  store.socket?.emit(ClientEvents.TerminalCreate, { terminalId, cols, rows, name });
}

/** Write to the pty's stdin — every keystroke the emulator produces. */
export function sendTerminalInput(terminalId: string, data: string): void {
  useWorkspaceStore
    .getState()
    .socket?.emit(ClientEvents.TerminalInput, { terminalId, data });
}

/**
 * Tell the pty how big the window is.
 *
 * A no-op when the size has not changed, and the store's identity check is what
 * decides that: `setTerminalSize` returns the state unchanged for a size it
 * already holds, so "did this resize change anything" is answered by the same
 * value the resize is recorded in rather than by a ref that can drift from what
 * was actually sent. A SIGWINCH per animation frame while a panel is dragged
 * makes `top` redraw itself continuously.
 */
export function resizeTerminal(terminalId: string, cols: number, rows: number): void {
  if (cols <= 0 || rows <= 0) return;
  const store = useWorkspaceStore.getState();
  const before = store.terminals[terminalId];
  if (!before || (before.cols === cols && before.rows === rows)) return;
  store.setTerminalSize(terminalId, cols, rows);
  store.socket?.emit(ClientEvents.TerminalResize, { terminalId, cols, rows });
}

/** `signal` omitted ⇒ SIGINT, per the contract — the Ctrl+C of `terminal-kill`. */
export function killTerminal(terminalId: string, signal = 'SIGINT'): void {
  useWorkspaceStore
    .getState()
    .socket?.emit(ClientEvents.TerminalKill, { terminalId, signal });
}

/**
 * Close a tab: kill the pty and drop the session.
 *
 * SIGHUP, not the contract's default SIGINT. The tab is going away, so the pty
 * should too; SIGINT would interrupt the foreground command and leave a shell
 * nobody can see, holding a container process for the rest of the session.
 */
export function closeTerminal(terminalId: string): void {
  killTerminal(terminalId, 'SIGHUP');
  useWorkspaceStore.getState().removeTerminal(terminalId);
}

// ─────────────────────────────────────────────────────────────────────────────
// The hook, for consumers that render the bytes
// ─────────────────────────────────────────────────────────────────────────────

export interface TerminalStream {
  id: string;
  name: string;
  lines: TerminalLine[];
  /** null before anything has finished. 0 is a real exit code, not "no code". */
  exitCode: number | null;
  cwd: string;
  cols: number;
  rows: number;
  create(cols?: number, rows?: number, name?: string): void;
  /** Run one command to completion; the result arrives as `command:result`. */
  run(command: string): void;
  sendInput(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  close(): void;
  /** Rename the tab. Local: the contract has no rename event. */
  rename(name: string): void;
  /** Locally clears the buffer. The pty is untouched. */
  clear(): void;
  /** Append a locally-produced line (the echoed command, a notice). */
  echo(data: string, stream?: TerminalLine['stream']): void;
}

const EMPTY_LINES: TerminalLine[] = [];

export function useTerminalStream(terminalId: string): TerminalStream {
  const terminal = useWorkspaceStore((s) => s.terminals[terminalId]);
  const socket = useWorkspaceStore(selectSocket);

  const create = useCallback(
    (cols?: number, rows?: number, name?: string) =>
      createTerminal(terminalId, cols, rows, name),
    [terminalId],
  );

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
    (data: string) => sendTerminalInput(terminalId, data),
    [terminalId],
  );

  const resize = useCallback(
    (cols: number, rows: number) => resizeTerminal(terminalId, cols, rows),
    [terminalId],
  );

  const kill = useCallback(
    (signal?: string) => killTerminal(terminalId, signal),
    [terminalId],
  );

  const close = useCallback(() => closeTerminal(terminalId), [terminalId]);

  const rename = useCallback(
    (name: string) => useWorkspaceStore.getState().renameTerminal(terminalId, name),
    [terminalId],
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
      cols: terminal?.cols ?? DEFAULT_COLS,
      rows: terminal?.rows ?? DEFAULT_ROWS,
      create,
      run,
      sendInput,
      resize,
      kill,
      close,
      rename,
      clear,
      echo,
    }),
    [
      terminalId,
      terminal,
      create,
      run,
      sendInput,
      resize,
      kill,
      close,
      rename,
      clear,
      echo,
    ],
  );
}
