// What marks a session as a fan-out worker, and what it may write. Ownership is enforced three times (docs/astra-rebuild/24 D5): the plan
// validator (disjoint), this per-session edit permission, and the snapshot audit after the join (bash writes bypass permissions).
import path from 'node:path';
import type { PermissionRule } from '../permission/index.js';
import type { MessageWithParts, Store } from '../store/index.js';

export const FORK_JOIN_META = 'astra_fork_join';
export const FORK_ASSIGNMENT_META = 'astra_fork_assignment';

export const isWorkerSession = (store: Pick<Store, 'getSession'> | undefined, sessionID: string): boolean =>
  store?.getSession(sessionID)?.metadata?.['role'] === 'worker';

/** Id of the newest merge message in a history (the append-only block the join wrote), if any. */
export function latestForkMergeID(messages: readonly MessageWithParts[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as MessageWithParts;
    if (m.info.role === 'user' && m.parts.some((p) => p.type === 'text' && p.metadata?.[FORK_JOIN_META] !== undefined)) return m.info.id;
  }
  return undefined;
}

/** Besides its owned files a worker may write its own helper folder and scratch folder. */
export const workerWritable = (unitIds: readonly string[], owns: readonly string[]): string[] => [
  ...owns,
  ...unitIds.flatMap((id) => [`components/units/${id}/**`, `.astra-work/${id}/**`]),
];

/**
 * Session permission rules for a worker: `edit` denied everywhere, then allowed on its own paths. Rules are last-match-wins and the session rules
 * come after the agent's, so these win; they never hide the edit tools from the model (the last rule for `edit` is not `*`). Patterns are built
 * like the writers build them: `path.relative(worktree, absolute)`. Reading stays open.
 */
export function workerRules(input: { directory: string; worktree: string; writable: readonly string[] }): PermissionRule[] {
  const rel = (p: string): string => path.relative(input.worktree, path.join(input.directory, p));
  return [{ permission: 'edit', pattern: '*', action: 'deny' }, ...input.writable.map((p): PermissionRule => ({ permission: 'edit', pattern: rel(p), action: 'allow' }))];
}
