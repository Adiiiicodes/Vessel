// Reads for the /workspaces surface (T077).
//
// The one query here is the access rule from services/team/membership.ts,
// applied to a list instead of a single row. It is built from
// `workspaceAccessPredicate` rather than being written out again, so "owner OR
// team member" has exactly one definition and a change to it cannot leave the
// list and the per-workspace gates disagreeing — which is the shape of bug that
// shows up as "B can open the workspace but it is missing from their sidebar",
// or, far worse, the reverse.

import type { Pool } from 'pg';
import { workspaceAccessPredicate } from '../team/membership.js';
import type { WorkspaceSummary } from './types/workspace.dto.js';

interface WorkspaceListRow {
  id: string;
  title: string;
  status: string;
  team_id: string | null;
  is_owner: boolean;
  last_activity_at: Date | string | null;
  created_at: Date | string | null;
}

/**
 * Hard cap, no cursor.
 *
 * `GET /projects` is the paginated surface and stays the one a UI grows against.
 * This route exists so a client (and T077's acceptance check) can ask the
 * simple question "what can I reach", and a cap is a more honest answer to
 * "what if someone has 10,000 workspaces" than an unbounded query that ships
 * fine in development and times out once.
 */
const LIST_CAP = 200;

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export class WorkspaceRepository {
  constructor(private readonly db: Pool) {}

  /**
   * Every workspace this user owns OR can reach through a team, most recently
   * active first.
   *
   * `is_owner` is computed in SQL rather than compared in JS because the row's
   * `user_id` is then never shipped out of the database — the caller learns
   * whether the workspace is theirs without learning whose it is otherwise.
   */
  async listAccessible(userId: string): Promise<WorkspaceSummary[]> {
    const { rows } = await this.db.query<WorkspaceListRow>(
      `SELECT p.id, p.title, p.status, p.team_id,
              (p.user_id = $1) AS is_owner,
              p.last_activity_at, p.created_at
         FROM workspaces p
        WHERE ${workspaceAccessPredicate('p', '$1')}
        ORDER BY p.last_activity_at DESC
        LIMIT ${LIST_CAP}`,
      [userId],
    );

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      teamId: r.team_id,
      access: r.is_owner ? ('owner' as const) : ('team' as const),
      lastActivityAt: toIso(r.last_activity_at),
      createdAt: toIso(r.created_at),
    }));
  }
}
