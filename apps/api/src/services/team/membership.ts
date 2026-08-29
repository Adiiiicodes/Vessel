// THE WORKSPACE ACCESS RULE — one definition, used everywhere (T077).
//
// A caller may READ a workspace (a `projects` row; "workspace" is the wire
// name, the table was deliberately not renamed) when EITHER:
//
//   1. they own it            — `projects.user_id = <caller>`, or
//   2. it belongs to a team they are a member of
//                             — `projects.team_id` is non-NULL and a
//                               `team_members` row pairs it with the caller.
//
// Rule 1 alone is the pre-T077 model, and a project with `team_id IS NULL`
// still resolves through it and only it. Attaching a workspace to a team is the
// single act that widens its audience, and it is performed by the workspace's
// owner (see TeamService.attachWorkspace).
//
// WHAT THIS RULE DOES **NOT** GRANT. It is a READ rule. Deliberately, and
// conservatively:
//
//   * DELETE of a workspace stays owner-only. Team membership is reversible by
//     removing a member; a deleted workspace and its volume are not.
//   * PATCH (rename/star), resume and stop stay owner-only. They are lifecycle
//     and cost decisions about someone else's resource, and nothing in the
//     product yet expresses "which roles may spend". Widening them later is a
//     one-line change here; narrowing them after the fact is a regression a
//     team would notice.
//   * The heartbeat IS membership-scoped, because its whole purpose is to keep
//     a workspace someone is working in from being reaped, and a team member
//     working in a shared workspace is exactly that person.
//
// 404, NEVER 403. Every gate below reports "not found" to a caller without
// access, matching the sibling project routes: whether a workspace exists is
// not something a non-member gets to learn by probing ids.

import type { Pool } from 'pg';
import { AppError } from '@vessel/shared';

/**
 * The access rule as a SQL predicate, so a query that already selects from
 * `projects` can apply it inline instead of paying a second round trip.
 *
 * `alias` and `userParam` are interpolated into SQL. They are ALWAYS literals
 * chosen at the call site (`'p'`, `'$1'`) and never carry request data — the
 * user id itself travels as a bound parameter, which is what `userParam` names.
 * Do not change that: this function is the one place in the module where a
 * caller could turn a value into SQL text.
 */
export function workspaceAccessPredicate(alias = 'p', userParam = '$1'): string {
  return (
    `(${alias}.user_id = ${userParam} OR (${alias}.team_id IS NOT NULL AND EXISTS (` +
    `SELECT 1 FROM team_members tm WHERE tm.team_id = ${alias}.team_id AND tm.user_id = ${userParam})))`
  );
}

/**
 * Does this user own, or have team access to, this workspace?
 *
 * Returns a boolean rather than throwing so a caller that wants to answer with
 * something other than the standard 404 body (the heartbeat sends
 * `{error:'not_found'}`) does not have to catch to do it.
 */
export async function hasWorkspaceAccess(
  db: Pool,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const { rows } = await db.query<{ one: number }>(
    `SELECT 1 AS one FROM workspaces p WHERE p.id = $2 AND ${workspaceAccessPredicate('p', '$1')}`,
    [userId, workspaceId],
  );
  return rows.length > 0;
}

/**
 * `hasWorkspaceAccess`, as a guard: throws the standard 404 when the caller has
 * neither ownership nor membership.
 */
export async function assertWorkspaceAccess(
  db: Pool,
  workspaceId: string,
  userId: string,
): Promise<void> {
  if (!(await hasWorkspaceAccess(db, workspaceId, userId))) {
    throw new AppError('Project not found', {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }
}
