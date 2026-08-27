// TypeBox request/response schemas for the /teams routes (T077).
//
// Wire format only — DB row shapes live in team.repository.ts.

import { Type, type Static } from '@sinclair/typebox';

/**
 * A uuid `pattern`, not `format: 'uuid'` — mirrors project.dto.ts's
 * IdParamsSchema. `format` keywords only fire when `ajv-formats` is registered,
 * and it is not registered on this instance; a `pattern` is enforced by AJV
 * core, so a non-uuid path segment is rejected as a 400 here instead of
 * reaching Postgres and coming back as a 22P02 → 500.
 */
const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const Uuid = Type.String({ pattern: UUID_PATTERN });

/** The three roles, in descending authority. */
export const TeamRoleSchema = Type.Union([
  Type.Literal('owner'),
  Type.Literal('admin'),
  Type.Literal('member'),
]);
export type TeamRole = Static<typeof TeamRoleSchema>;

/**
 * The roles an INVITE may grant. 'owner' is absent on purpose: a team has
 * exactly one owner, recorded on `teams.owner_id`, and it is the row that
 * `DELETE /teams/:id/members/:userId` refuses to remove. Letting an admin mint
 * a second 'owner' member row would make that guard ambiguous — two rows claim
 * the protection, one of them not backed by `teams.owner_id`.
 */
export const InviteRoleSchema = Type.Union([
  Type.Literal('admin'),
  Type.Literal('member'),
]);
export type InviteRole = Static<typeof InviteRoleSchema>;

export const TeamIdParamsSchema = Type.Object({ id: Uuid });

export const MemberParamsSchema = Type.Object({ id: Uuid, userId: Uuid });

export const WorkspaceAttachParamsSchema = Type.Object({
  id: Uuid,
  workspaceId: Uuid,
});

export const CreateTeamBodySchema = Type.Object({
  name: Type.String({ minLength: 3, maxLength: 50 }),
});
export type CreateTeamBody = Static<typeof CreateTeamBodySchema>;

export const PatchTeamBodySchema = Type.Object({
  name: Type.String({ minLength: 3, maxLength: 50 }),
});
export type PatchTeamBody = Static<typeof PatchTeamBodySchema>;

export const InviteBodySchema = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 255 }),
  role: Type.Optional(InviteRoleSchema),
});
export type InviteBody = Static<typeof InviteBodySchema>;

/**
 * A team as the caller sees it. `role` is the CALLER's role, not a property of
 * the team — it is what a client needs to decide whether to render the
 * rename/invite affordances at all.
 */
export const TeamSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  ownerId: Type.String(),
  role: TeamRoleSchema,
  createdAt: Type.Union([Type.String(), Type.Null()]),
  updatedAt: Type.Union([Type.String(), Type.Null()]),
});

export const TeamMemberSchema = Type.Object({
  userId: Type.String(),
  role: TeamRoleSchema,
  joinedAt: Type.Union([Type.String(), Type.Null()]),
  // Hydrated from `users` so a member list is readable without an N+1 from the
  // client. Nullable because the join is against a row a concurrent account
  // deletion could remove; a missing display field must not 500 a list.
  email: Type.Union([Type.String(), Type.Null()]),
  name: Type.Union([Type.String(), Type.Null()]),
  handle: Type.Union([Type.String(), Type.Null()]),
});

/**
 * Spelled out rather than `Type.Intersect([TeamSchema, …])`. The response
 * serializer is fast-json-stringify, and an `allOf` there is a compile step
 * nobody in this codebase relies on; the duplication is five lines and the
 * failure mode it avoids is a silently dropped `members` array.
 */
export const TeamDetailSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  ownerId: Type.String(),
  role: TeamRoleSchema,
  createdAt: Type.Union([Type.String(), Type.Null()]),
  updatedAt: Type.Union([Type.String(), Type.Null()]),
  members: Type.Array(TeamMemberSchema),
});

export const TeamListResponseSchema = Type.Object({
  teams: Type.Array(TeamSchema),
});

export const TeamResponseSchema = Type.Object({ team: TeamSchema });

export const TeamDetailResponseSchema = Type.Object({ team: TeamDetailSchema });

/**
 * The ONLY body `POST /teams/:id/members` ever returns, and the reason it says
 * nothing. See the route for the full argument: a distinct response for an
 * unregistered address turns the endpoint into a user-enumeration oracle for
 * anyone who can create a team — which is everyone.
 */
export const InviteResponseSchema = Type.Object({ message: Type.String() });

export const MessageResponseSchema = Type.Object({ message: Type.String() });

export const AttachResponseSchema = Type.Object({
  workspaceId: Type.String(),
  teamId: Type.String(),
});
