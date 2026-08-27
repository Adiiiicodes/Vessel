/**
 * The lock table, and the four things a component ever wants to do with it.
 *
 * Locks were a `FileLock[]` in the page, scanned linearly by the file tree for
 * every node on every render, and the open/close/save emits were spread across
 * `handleFileSelect` (which registered two one-shot socket handlers per click),
 * `closeCurrentProjectFile` and `handleApplyFix`. This is that logic, in one
 * place, keyed by path.
 *
 * `openFile` DOES NOT wait for `file:opened` before asking for the content, and
 * that is a deliberate change. The source only requested the file once the lock
 * was granted, so a file someone else was editing showed a full-screen "locked"
 * overlay and NOTHING to read. The contract's `file:read` needs no lock: the tab
 * opens either way, and the lock decides whether the editor is writable.
 */

'use client';

import { useCallback, useMemo } from 'react';

import { ClientEvents, type ActorRef, type FileLock } from '@vessel/contract';

import {
  selectLocks,
  selectSelf,
  selectSocket,
  useWorkspaceStore,
} from '@/stores/workspace';

export interface FileLocksApi {
  /** path → lock, for every lock in the workspace including our own. */
  locks: Record<string, FileLock>;
  /** Our user id, or '' before `workspace:joined`. */
  selfId: string;
  lockFor(path: string): FileLock | undefined;
  /** True when SOMEONE ELSE holds the lock — our own lock is not a blocker. */
  isLockedByOther(path: string): boolean;
  holderOf(path: string): ActorRef | null;
  /** Open a tab: request the lock and the content, in that order. */
  openFile(path: string): void;
  /** Close the tab and release the lock. */
  closeFile(path: string): void;
  /** Full-content save through `file:write`. Dirty clears on `file:written`. */
  saveFile(path: string, content: string): void;
}

export function useFileLocks(): FileLocksApi {
  const locks = useWorkspaceStore(selectLocks);
  const self = useWorkspaceStore(selectSelf);
  const socket = useWorkspaceStore(selectSocket);

  const selfId = self?.userId ?? '';

  const lockFor = useCallback((path: string) => locks[path], [locks]);

  const isLockedByOther = useCallback(
    (path: string) => {
      const lock = locks[path];
      return Boolean(lock && lock.lockedBy.userId !== selfId);
    },
    [locks, selfId],
  );

  const holderOf = useCallback(
    (path: string) => {
      const lock = locks[path];
      if (!lock || lock.lockedBy.userId === selfId) return null;
      return lock.lockedBy;
    },
    [locks, selfId],
  );

  const openFile = useCallback(
    (path: string) => {
      const store = useWorkspaceStore.getState();
      const already = store.openFiles[path];
      store.openFile(path, already ? undefined : { lockedBy: holderOf(path) });
      if (already) return;

      socket?.emit(ClientEvents.FileOpen, { path });
      socket?.emit(ClientEvents.FileRead, { path });
    },
    [socket, holderOf],
  );

  const closeFile = useCallback(
    (path: string) => {
      useWorkspaceStore.getState().closeFile(path);
      socket?.emit(ClientEvents.FileClose, { path });
    },
    [socket],
  );

  const saveFile = useCallback(
    (path: string, content: string) => {
      socket?.emit(ClientEvents.FileWrite, { path, content });
    },
    [socket],
  );

  return useMemo(
    () => ({
      locks,
      selfId,
      lockFor,
      isLockedByOther,
      holderOf,
      openFile,
      closeFile,
      saveFile,
    }),
    [locks, selfId, lockFor, isLockedByOther, holderOf, openFile, closeFile, saveFile],
  );
}
