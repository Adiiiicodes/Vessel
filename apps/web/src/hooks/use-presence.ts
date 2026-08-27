/**
 * Who is in the workspace.
 *
 * `Presence` is per CONNECTION — a user with two tabs open is two entries with
 * one `userId` — while the avatar strip wants one face per person. The
 * deduplication happens here, once, behind a `useMemo` keyed on the roster
 * array, rather than in a zustand selector: a selector that builds a new array
 * on every call re-renders its subscriber on every unrelated store write, which
 * would undo exactly what the store was introduced to fix.
 */

'use client';

import { useMemo } from 'react';

import type { ActorRef, Presence } from '@vessel/contract';

import type { User } from '@/types/user';

import {
  selectParticipants,
  selectSelf,
  useWorkspaceStore,
} from '@/stores/workspace';

export interface PresenceApi {
  /** One entry per connection, as the hub sees it. */
  participants: Presence[];
  /** One entry per person, for the avatar strip. */
  users: User[];
  self: ActorRef | null;
  selfId: string;
  /** Everyone except us — who a "3 others here" label counts. */
  others: User[];
}

export function usePresence(): PresenceApi {
  const participants = useWorkspaceStore(selectParticipants);
  const self = useWorkspaceStore(selectSelf);

  return useMemo(() => {
    const byUser = new Map<string, User>();
    for (const entry of participants) {
      if (!byUser.has(entry.userId)) {
        byUser.set(entry.userId, { id: entry.userId, username: entry.username });
      }
    }
    const users = [...byUser.values()];
    const selfId = self?.userId ?? '';
    return {
      participants,
      users,
      self,
      selfId,
      others: users.filter((u) => u.id !== selfId),
    };
  }, [participants, self]);
}
