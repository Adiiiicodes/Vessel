/**
 * The Source Control view's wire half: `vcs:*` in, one piece of state out.
 *
 * IT SUBSCRIBES ITSELF rather than going through the workspace store, for the
 * same reason `use-search` does: this state has exactly one reader, unmounts
 * with it, and is worth nothing after the panel is closed. Putting a working
 * tree in the workspace store would mean yesterday's status rehydrating into a
 * panel nobody has opened.
 *
 * `vcs:changed` IS THE REFRESH, AND IT ARRIVES FOR OUR OWN MUTATIONS TOO. The
 * hub broadcasts it to the whole room including the actor (unlike
 * `file:changed`, which excludes its sender), so this hook has ONE refresh path
 * rather than two — and the one it has is the one every mutation exercises. A
 * client that refreshed only on its own success would have a second path that
 * runs only when a colleague commits, which is the path that rots unnoticed.
 *
 * NO ACK CALLBACKS ON THIS SOCKET (socket-contract §1 rule 5), so a reply is a
 * separate frame with nothing tying it to a request. That is fine for `status`
 * and `branches`, which are idempotent and whose latest answer is always the
 * one to keep — but NOT for `diff`, where two clicks in flight can land in
 * either order and the wrong one wins by arriving second. `vcs:diff` echoes
 * `path` and `staged`, and a reply for anything but the currently selected file
 * is dropped.
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { ClientEvents, ServerEvents } from '@vessel/contract';
import type {
  VcsBranchesPayload,
  VcsCommittedPayload,
  VcsDiffPayload,
  VcsErrorPayload,
  VcsPushedPayload,
  VcsStatusPayload,
} from '@vessel/contract';

import { selectSocket, useWorkspaceStore } from '@/stores/workspace';

/** Which file's diff the panel is showing. */
export interface SelectedDiff {
  path: string;
  staged: boolean;
}

export interface ScmState {
  status: VcsStatusPayload | null;
  branches: VcsBranchesPayload | null;
  /** The last `vcs:diff` for the current selection, or null while it is in flight. */
  diff: VcsDiffPayload | null;
  selected: SelectedDiff | null;
  /** The last commit anybody in this room made. */
  lastCommit: VcsCommittedPayload | null;
  lastPush: VcsPushedPayload | null;
  /** The last refusal, cleared by the next successful operation. */
  error: VcsErrorPayload | null;
  /** True until the first `vcs:status` has landed. */
  loading: boolean;
  busy: boolean;
}

const EMPTY: ScmState = {
  status: null,
  branches: null,
  diff: null,
  selected: null,
  lastCommit: null,
  lastPush: null,
  error: null,
  loading: true,
  busy: false,
};

export interface ScmApi extends ScmState {
  ready: boolean;
  refresh(): void;
  select(path: string, staged: boolean): void;
  clearSelection(): void;
  stage(paths: string[]): void;
  unstage(paths: string[]): void;
  commit(message: string): void;
  checkout(branch: string, create?: boolean): void;
  dismissError(): void;
}

export function useScm(): ScmApi {
  const socket = useWorkspaceStore(selectSocket);
  // EVERY REQUEST CARRIES IT, and the server IGNORES it in favour of the room
  // this connection is in — the same rule `presence:list` and the lifecycle
  // events follow. It is on the wire because the contract's request payloads all
  // carry it and a client that could omit it would be a client whose frames the
  // next reader of the contract cannot recognise.
  const workspaceId = useWorkspaceStore((s) => s.workspaceId) ?? '';
  const [state, setState] = useState<ScmState>(EMPTY);

  /**
   * The selection the panel is waiting on, in a ref rather than in state.
   * The handler is registered once and must see the LATEST value; a closure over
   * a state variable would keep the value from the render that registered it and
   * reject every reply after the first — `use-search`'s `pending` ref, for the
   * same reason.
   */
  const pending = useRef<SelectedDiff | null>(null);

  useEffect(() => {
    if (!socket) return;

    const onStatus = (payload: VcsStatusPayload): void => {
      setState((s) => ({ ...s, status: payload, loading: false, busy: false, error: null }));
    };
    const onBranches = (payload: VcsBranchesPayload): void => {
      setState((s) => ({ ...s, branches: payload, busy: false }));
    };
    const onDiff = (payload: VcsDiffPayload): void => {
      const want = pending.current;
      // SUPERSEDED. Two clicks in flight land in either order.
      if (!want || want.path !== payload.path || want.staged !== payload.staged) return;
      setState((s) => ({ ...s, diff: payload }));
    };
    const onCommitted = (payload: VcsCommittedPayload): void => {
      setState((s) => ({ ...s, lastCommit: payload, busy: false, error: null }));
    };
    const onPushed = (payload: VcsPushedPayload): void => {
      setState((s) => ({ ...s, lastPush: payload, busy: false, error: null }));
    };
    const onChanged = (): void => {
      // The one refresh path, exercised by our own mutations and by everybody
      // else's. A `vcs:status` follows our own mutation directly, so this is
      // the ONLY thing that keeps a second person's panel honest.
      socket.emit(ClientEvents.VcsStatus, { workspaceId });
      socket.emit(ClientEvents.VcsBranches, { workspaceId });
    };
    const onError = (payload: VcsErrorPayload): void => {
      setState((s) => ({ ...s, error: payload, busy: false, loading: false }));
    };

    socket.on(ServerEvents.VcsStatus, onStatus);
    socket.on(ServerEvents.VcsBranches, onBranches);
    socket.on(ServerEvents.VcsDiff, onDiff);
    socket.on(ServerEvents.VcsCommitted, onCommitted);
    socket.on(ServerEvents.VcsPushed, onPushed);
    socket.on(ServerEvents.VcsChanged, onChanged);
    socket.on(ServerEvents.VcsError, onError);

    socket.emit(ClientEvents.VcsStatus, { workspaceId });
    socket.emit(ClientEvents.VcsBranches, { workspaceId });

    return () => {
      // WITH the handler. A bare `off(event)` would drop every other listener
      // for the same event, which is how T079's defect 1 happened.
      socket.off(ServerEvents.VcsStatus, onStatus);
      socket.off(ServerEvents.VcsBranches, onBranches);
      socket.off(ServerEvents.VcsDiff, onDiff);
      socket.off(ServerEvents.VcsCommitted, onCommitted);
      socket.off(ServerEvents.VcsPushed, onPushed);
      socket.off(ServerEvents.VcsChanged, onChanged);
      socket.off(ServerEvents.VcsError, onError);
    };
  }, [socket, workspaceId]);

  const refresh = useCallback(() => {
    if (!socket) return;
    socket.emit(ClientEvents.VcsStatus, { workspaceId });
    socket.emit(ClientEvents.VcsBranches, { workspaceId });
  }, [socket, workspaceId]);

  const select = useCallback(
    (path: string, staged: boolean) => {
      pending.current = { path, staged };
      setState((s) => ({ ...s, selected: { path, staged }, diff: null }));
      socket?.emit(ClientEvents.VcsDiff, { workspaceId, path, staged });
    },
    [socket, workspaceId],
  );

  const clearSelection = useCallback(() => {
    pending.current = null;
    setState((s) => ({ ...s, selected: null, diff: null }));
  }, []);

  /** Every mutation reports itself busy first, so the panel's buttons go quiet
   *  for the round trip rather than inviting a second click. */
  const begin = useCallback(() => {
    setState((s) => ({ ...s, busy: true, error: null }));
  }, []);

  const stage = useCallback(
    (paths: string[]) => {
      if (!socket || paths.length === 0) return;
      begin();
      socket.emit(ClientEvents.VcsStage, { workspaceId, paths });
    },
    [socket, workspaceId, begin],
  );

  const unstage = useCallback(
    (paths: string[]) => {
      if (!socket || paths.length === 0) return;
      begin();
      socket.emit(ClientEvents.VcsUnstage, { workspaceId, paths });
    },
    [socket, workspaceId, begin],
  );

  const commit = useCallback(
    (message: string) => {
      const trimmed = message.trim();
      // Refused HERE as well as on the server, because an empty message is a
      // client bug — the button is disabled — and a round trip to be told so is
      // a round trip the user watches.
      if (!socket || !trimmed) return;
      begin();
      socket.emit(ClientEvents.VcsCommit, { workspaceId, message: trimmed });
    },
    [socket, workspaceId, begin],
  );

  const checkout = useCallback(
    (branch: string, create = false) => {
      const trimmed = branch.trim();
      if (!socket || !trimmed) return;
      begin();
      socket.emit(ClientEvents.VcsCheckout, { workspaceId, branch: trimmed, create });
    },
    [socket, workspaceId, begin],
  );

  const dismissError = useCallback(() => {
    setState((s) => ({ ...s, error: null }));
  }, []);

  return {
    ...state,
    ready: Boolean(socket),
    refresh,
    select,
    clearSelection,
    stage,
    unstage,
    commit,
    checkout,
    dismissError,
  };
}
