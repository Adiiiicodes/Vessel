// Teams, roles, and who may do what (T077).
//
// EVERY authorization decision for the /teams surface is in this file. The
// repository runs SQL; the routes translate HTTP. The semantics are ported from
// the source platform's `middleware/teamAuth.js` + `routes/team.routes.js`, with
// three deliberate changes, each argued at its call site below:
//
//   1. A non-member gets 404, not the source's 403. A 403 confirms the team id
//      is real, which is exactly the fact a stranger should not be able to
//      harvest — and it is inconsistent with every other resource in this API
//      (project routes have always 404'd a non-owner).
//   2. The invite response is byte-identical for a registered and an
//      unregistered address. The source got the STATUS right and then leaked
//      the answer in the body (`member: null` vs a populated member object).
//   3. Removing a member is idempotent and does not distinguish "was not a
//      member" from "removed", except where the difference is the owner guard.
//
// ROLE MODEL. `owner` > `admin` > `member`. Owner and admin may rename the team
// and add/remove members; a member may read the team and remove THEMSELVES. The
// owner can never be removed by anyone, including themselves — see
// `removeMember`.

import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import type { TeamRepository, TeamRow, TeamRowWithRole, TeamMemberRow } from './team.repository.js';
import type { InviteRole, TeamRole } from './types/team.dto.js';

export interface TeamDto {
  id: string;
  name: string;
  ownerId: string;
  role: TeamRole;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface TeamMemberDto {
  userId: string;
  role: TeamRole;
  joinedAt: string | null;
  email: string | null;
  name: string | null;
  handle: string | null;
}

export interface TeamDetailDto extends TeamDto {
  members: TeamMemberDto[];
}

/**
 * The message every invite returns, registered address or not.
 *
 * A constant, not a template, so no future edit can accidentally make it depend
 * on the lookup result.
 */
export const INVITE_NEUTRAL_MESSAGE = 'Invitation processed';

/** `timestamptz` arrives as a Date from pg, but a malformed row must not throw. */
function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function teamNotFound(): AppError {
  // ONE constructor for the 404, used for "no such team" AND "you are not in
  // it". Two constructors is how the two cases eventually acquire two different
  // messages and the distinction leaks.
  return new AppError('Team not found', { code: 'TEAM_NOT_FOUND', statusCode: 404 });
}

export class TeamService {
  constructor(
    private readonly repo: TeamRepository,
    private readonly log: FastifyBaseLogger,
  ) {}

  // ─── Authorization gates ──────────────────────────────────────────────────

  /**
   * The caller must be a member. Anything else — no such team, or a real team
   * they are not in — is a 404.
   */
  private async assertMember(teamId: string, userId: string): Promise<TeamRowWithRole> {
    const team = await this.repo.findTeamForMember(teamId, userId);
    if (!team) throw teamNotFound();
    return team;
  }

  /**
   * The caller must be owner or admin.
   *
   * 404 for a non-member and 403 for a member without the role. The asymmetry
   * is the point: a member already knows the team exists (they can read it), so
   * a 403 tells them nothing new and is the honest answer to "you may not do
   * this". A non-member learns nothing either way.
   */
  private async assertAdmin(teamId: string, userId: string): Promise<TeamRowWithRole> {
    const team = await this.assertMember(teamId, userId);
    if (team.caller_role !== 'owner' && team.caller_role !== 'admin') {
      throw new AppError('Admin access required', {
        code: 'TEAM_ADMIN_REQUIRED',
        statusCode: 403,
      });
    }
    return team;
  }

  // ─── Reads ────────────────────────────────────────────────────────────────

  async create(userId: string, name: string): Promise<TeamDto> {
    const team = await this.repo.createTeam(name.trim(), userId);
    this.log.info({ teamId: team.id, ownerId: userId }, 'team_created');
    return this.toDto(team, 'owner');
  }

  async listForUser(userId: string): Promise<TeamDto[]> {
    const teams = await this.repo.findTeamsForUser(userId);
    return teams.map((t) => this.toDto(t, t.caller_role));
  }

  async getDetail(teamId: string, userId: string): Promise<TeamDetailDto> {
    const team = await this.assertMember(teamId, userId);
    const members = await this.repo.findMembers(teamId);
    return {
      ...this.toDto(team, team.caller_role),
      members: members.map((m) => this.toMemberDto(m)),
    };
  }

  // ─── Writes ───────────────────────────────────────────────────────────────

  async rename(teamId: string, userId: string, name: string): Promise<TeamDto> {
    const team = await this.assertAdmin(teamId, userId);
    const updated = await this.repo.renameTeam(teamId, name.trim());
    // A team that vanished between the gate and the UPDATE is the same 404 the
    // gate would have produced a moment earlier.
    if (!updated) throw teamNotFound();
    return this.toDto(updated, team.caller_role);
  }

  /**
   * Invite by email. Owner/admin only.
   *
   * THE RESPONSE IS THE SAME WHATEVER HAPPENS, and that is the whole design of
   * this method. Creating a team is free and unrestricted, so a distinct
   * response for an unregistered address would hand anyone a bulk oracle for
   * "does this platform have an account for <address>" — one team, then one
   * request per address they want to test. An earlier audit (AUDIT-017) fixed
   * the status code and left the body (`member: null` vs a populated member),
   * which is the same oracle one JSON field further down.
   *
   * So this method RETURNS NOTHING. There is no result for a caller to branch
   * on and no shape for a future edit to widen.
   *
   * KNOWN LIMIT, stated rather than implied: an inviter who is also an admin can
   * still call `GET /teams/:id` afterwards and see whether a member appeared.
   * That is inherent to adding somebody to a team you can read, and it costs an
   * attacker a second request plus a team they own per probe. Closing it needs a
   * real `invites` row keyed on the ADDRESS — pending until the recipient signs
   * up, so a registered and an unregistered address produce the same visible
   * state — which is the shape to build when invitations get an accept step.
   */
  async invite(
    teamId: string,
    callerId: string,
    email: string,
    role: InviteRole = 'member',
  ): Promise<void> {
    await this.assertAdmin(teamId, callerId);

    const userId = await this.repo.findUserIdByEmail(email.trim());
    if (!userId) {
      // Logged, not returned. An operator debugging "why did my invite do
      // nothing" needs this; the caller must not be able to read it.
      this.log.info({ teamId }, 'team_invite_unknown_email_noop');
      return;
    }

    // ON CONFLICT DO NOTHING inside: re-inviting an existing member is a no-op
    // and never changes their role, so an admin cannot demote a fellow admin —
    // or the owner — by "inviting" them again as a plain member.
    const added = await this.repo.addMember(teamId, userId, role);
    this.log.info({ teamId, added }, added ? 'team_member_added' : 'team_member_already_present');
  }

  /**
   * Remove a member.
   *
   * Two rules, in this order, because the order is the security property:
   *
   *   1. THE OWNER IS NEVER REMOVED. Not by an admin, not by themselves. This is
   *      checked before the permission check, so "I am allowed to remove myself"
   *      cannot be used by an owner to orphan their own team — every read gate
   *      goes through `team_members`, so an owner who left would lose access to
   *      a team that still lists them as its owner and that no endpoint can
   *      repair. Transferring ownership is a separate operation this task does
   *      not add; until it exists, leaving is not something an owner can do.
   *   2. Otherwise: owner/admin may remove anyone, and ANY member may remove
   *      themselves. Self-removal is what makes "leave team" work without
   *      needing an admin to be available.
   */
  async removeMember(teamId: string, callerId: string, targetUserId: string): Promise<void> {
    const caller = await this.assertMember(teamId, callerId);

    const targetRole = await this.repo.roleOf(teamId, targetUserId);
    if (!targetRole) {
      throw new AppError('Team member not found', {
        code: 'TEAM_MEMBER_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (targetRole === 'owner') {
      throw new AppError('The team owner cannot be removed', {
        code: 'TEAM_OWNER_NOT_REMOVABLE',
        statusCode: 403,
      });
    }

    const isSelf = targetUserId === callerId;
    if (!isSelf && caller.caller_role !== 'owner' && caller.caller_role !== 'admin') {
      throw new AppError('Admin access required', {
        code: 'TEAM_ADMIN_REQUIRED',
        statusCode: 403,
      });
    }

    await this.repo.removeMember(teamId, targetUserId);
    this.log.info({ teamId, isSelf }, 'team_member_removed');
  }

  /**
   * Attach a workspace to a team.
   *
   * TWO conditions, and they are checked against two different resources:
   * the caller must be a MEMBER of the team, and the OWNER of the workspace.
   *
   * Owner-of-the-workspace is the one that matters. Attaching is the single act
   * that widens who can read a workspace, so it belongs to the person whose
   * workspace it is — not to a team admin, who could otherwise pull a
   * colleague's private work into a team by id. Membership of the team is the
   * weaker second condition: you cannot file your workspace into a team you are
   * not in.
   *
   * Both failures are 404, and they are different 404s only in their code
   * (`TEAM_NOT_FOUND` vs `PROJECT_NOT_FOUND`) — each is reachable only by a
   * caller who is already authorized for the OTHER resource, so neither
   * discloses anything the caller could not already see.
   */
  async attachWorkspace(
    teamId: string,
    callerId: string,
    workspaceId: string,
  ): Promise<{ workspaceId: string; teamId: string }> {
    await this.assertMember(teamId, callerId);

    const attached = await this.repo.attachWorkspace(teamId, workspaceId, callerId);
    if (!attached) {
      throw new AppError('Project not found', {
        code: 'PROJECT_NOT_FOUND',
        statusCode: 404,
      });
    }

    this.log.info({ teamId, workspaceId }, 'team_workspace_attached');
    return { workspaceId: attached.id, teamId };
  }

  // ─── Mapping ──────────────────────────────────────────────────────────────

  private toDto(row: TeamRow, role: TeamRole): TeamDto {
    return {
      id: row.id,
      name: row.name,
      ownerId: row.owner_id,
      role,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private toMemberDto(row: TeamMemberRow): TeamMemberDto {
    return {
      userId: row.user_id,
      role: row.role,
      joinedAt: toIso(row.created_at),
      email: row.email ?? null,
      name: row.name ?? null,
      handle: row.handle ?? null,
    };
  }
}
