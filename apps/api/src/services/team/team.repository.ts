// Data access for teams, team members, and workspace↔team attachment (T077).
//
// SQL only. Every authorization decision lives in team.service.ts — this file
// answers questions, it does not decide who may ask them. The two exceptions
// are stated where they appear and are both belt-and-braces duplicates of a
// service check, not the only enforcement.

import type { Pool } from 'pg';
import type { TeamRole } from './types/team.dto.js';

export interface TeamRow {
  id: string;
  name: string;
  owner_id: string;
  created_at: Date | string | null;
  updated_at: Date | string | null;
}

/** A team row plus the ROLE OF THE CALLER who asked for it. */
export interface TeamRowWithRole extends TeamRow {
  caller_role: TeamRole;
}

export interface TeamMemberRow {
  user_id: string;
  role: TeamRole;
  created_at: Date | string | null;
  email: string | null;
  name: string | null;
  handle: string | null;
}

export class TeamRepository {
  constructor(private readonly db: Pool) {}

  /**
   * Create a team and its owner membership row.
   *
   * ONE statement, with data-modifying CTEs, so the two inserts share a single
   * implicit transaction. Doing it as two round trips would allow a crash
   * between them to leave a team whose owner is not a member — a team nobody,
   * including its owner, can read (every read gate goes through
   * `team_members`), and which no endpoint can repair.
   */
  async createTeam(name: string, ownerId: string): Promise<TeamRowWithRole> {
    const { rows } = await this.db.query<TeamRow>(
      `WITH t AS (
         INSERT INTO teams (name, owner_id) VALUES ($1, $2)
         RETURNING id, name, owner_id, created_at, updated_at
       ), m AS (
         INSERT INTO team_members (team_id, user_id, role)
         SELECT id, owner_id, 'owner' FROM t
       )
       SELECT * FROM t`,
      [name, ownerId],
    );
    const row = rows[0];
    if (!row) {
      // Unreachable: the INSERT either returns a row or throws.
      throw new Error('team_insert_returned_no_row');
    }
    return { ...row, caller_role: 'owner' };
  }

  /** Every team this user is a member of, with the role they hold in each. */
  async findTeamsForUser(userId: string): Promise<TeamRowWithRole[]> {
    const { rows } = await this.db.query<TeamRowWithRole>(
      `SELECT t.id, t.name, t.owner_id, t.created_at, t.updated_at,
              tm.role AS caller_role
         FROM teams t
         JOIN team_members tm ON tm.team_id = t.id AND tm.user_id = $1
        ORDER BY t.created_at ASC`,
      [userId],
    );
    return rows;
  }

  /**
   * One team, but ONLY if this user is a member of it.
   *
   * The membership condition is in the JOIN rather than applied afterwards, so
   * "the team does not exist" and "you are not in it" are the same `null` here
   * and the caller cannot accidentally distinguish them in a response.
   */
  async findTeamForMember(teamId: string, userId: string): Promise<TeamRowWithRole | null> {
    const { rows } = await this.db.query<TeamRowWithRole>(
      `SELECT t.id, t.name, t.owner_id, t.created_at, t.updated_at,
              tm.role AS caller_role
         FROM teams t
         JOIN team_members tm ON tm.team_id = t.id AND tm.user_id = $2
        WHERE t.id = $1`,
      [teamId, userId],
    );
    return rows[0] ?? null;
  }

  /** This user's role in this team, or null if they are not a member. */
  async roleOf(teamId: string, userId: string): Promise<TeamRole | null> {
    const { rows } = await this.db.query<{ role: TeamRole }>(
      `SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2`,
      [teamId, userId],
    );
    return rows[0]?.role ?? null;
  }

  /**
   * Members with their display fields joined in.
   *
   * Ordered owner → admin → member, then by join time, so the list reads as a
   * hierarchy without the client having to sort it.
   */
  async findMembers(teamId: string): Promise<TeamMemberRow[]> {
    const { rows } = await this.db.query<TeamMemberRow>(
      `SELECT tm.user_id, tm.role, tm.created_at,
              u.email, u.name, u.handle
         FROM team_members tm
         JOIN users u ON u.id = tm.user_id
        WHERE tm.team_id = $1
        ORDER BY CASE tm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                 tm.created_at ASC`,
      [teamId],
    );
    return rows;
  }

  async renameTeam(teamId: string, name: string): Promise<TeamRow | null> {
    // `updated_at` is maintained by trg_teams_updated_at, not set here.
    const { rows } = await this.db.query<TeamRow>(
      `UPDATE teams SET name = $2 WHERE id = $1
       RETURNING id, name, owner_id, created_at, updated_at`,
      [teamId, name],
    );
    return rows[0] ?? null;
  }

  /**
   * Add a member, idempotently.
   *
   * ON CONFLICT DO NOTHING rather than DO UPDATE: re-inviting somebody must
   * never CHANGE their role. The owner is already a member with role 'owner',
   * so an invite naming the owner's address is a no-op here — that is the
   * "never add the owner twice" guarantee, enforced by the primary key rather
   * than by a read-then-write the service could race with itself.
   */
  async addMember(teamId: string, userId: string, role: TeamRole): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `INSERT INTO team_members (team_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (team_id, user_id) DO NOTHING`,
      [teamId, userId, role],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Remove a member.
   *
   * `AND role <> 'owner'` is deliberate duplication — TeamService already
   * refuses to reach here for the owner. It is the second lock on the one
   * operation in this module that cannot be undone by the person it happens to:
   * an owner removed from their own team loses every route into it, including
   * the one that would add them back.
   */
  async removeMember(teamId: string, userId: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `DELETE FROM team_members
        WHERE team_id = $1 AND user_id = $2 AND role <> 'owner'`,
      [teamId, userId],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Resolve an email to a user id.
   *
   * `LOWER(email) = LOWER($1)` — email case is not identity, and the auth
   * repository looks accounts up the same way. A case-sensitive match here
   * would make an invite to `Sam@x.com` silently miss the account registered as
   * `sam@x.com`, and (because the response is neutral by design) the inviter
   * would never find out.
   */
  async findUserIdByEmail(email: string): Promise<string | null> {
    const { rows } = await this.db.query<{ id: string }>(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [email],
    );
    return rows[0]?.id ?? null;
  }

  /**
   * Attach a workspace the caller OWNS to a team.
   *
   * The ownership condition is in the UPDATE, not a preceding SELECT: a
   * check-then-write would let a workspace change hands between the two, and
   * the only thing worse than failing to share a workspace is sharing somebody
   * else's. Returns null when the row does not exist or is not the caller's —
   * the same 404 either way.
   */
  async attachWorkspace(
    teamId: string,
    workspaceId: string,
    ownerId: string,
  ): Promise<{ id: string; team_id: string | null } | null> {
    const { rows } = await this.db.query<{ id: string; team_id: string | null }>(
      `UPDATE workspaces SET team_id = $1
        WHERE id = $2 AND user_id = $3
        RETURNING id, team_id`,
      [teamId, workspaceId, ownerId],
    );
    return rows[0] ?? null;
  }
}
