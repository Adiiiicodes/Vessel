/**
 * The shapes `/teams`, `/workspaces` and `/dev/workspaces` ACTUALLY send.
 *
 * The previous version of this file described a REST API that no longer exists:
 * `Team.teamId` where the API sends `id`, `{projects: […]}` where it sends
 * `{items, nextCursor}`, a `Project.container` object with `hostPort` and
 * `imageName` that nothing has served since T059. Every field below was read off
 * a live response and cross-checked against the TypeBox schema that serializes
 * it — `services/team/types/team.dto.ts` and
 * `services/workspace/types/workspace.dto.ts` — because fast-json-stringify
 * silently DROPS anything those schemas do not declare, which makes the schema,
 * not the handler, the authority on what arrives.
 */

// ── Teams ────────────────────────────────────────────────────────────
//
// GET  /teams        → {teams: Team[]}
// POST /teams        → 201 {team: Team}
// GET  /teams/:id    → {team: TeamDetail}
// PATCH /teams/:id   → {team: Team}

/** In descending authority. `owner` is `teams.owner_id` and cannot be removed. */
export type TeamRole = 'owner' | 'admin' | 'member';

/** The roles an invitation may grant — never `owner`; a team has exactly one. */
export type InviteRole = 'admin' | 'member';

export interface Team {
  id: string;
  name: string;
  ownerId: string;
  /**
   * The CALLER's role, not a property of the team. It is what decides whether
   * the rename and invite affordances are rendered at all.
   */
  role: TeamRole;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface TeamMember {
  userId: string;
  role: TeamRole;
  joinedAt: string | null;
  /** Hydrated from `users`; null when that join found nothing. */
  email: string | null;
  name: string | null;
  handle: string | null;
}

/** `GET /teams/:id` only. The list route does NOT carry members. */
export interface TeamDetail extends Team {
  members: TeamMember[];
}

export interface TeamsResponse {
  teams: Team[];
}

export interface TeamResponse {
  team: Team;
}

export interface TeamDetailResponse {
  team: TeamDetail;
}

/**
 * `POST /teams/:id/members` returns THIS AND NOTHING ELSE — the same message
 * whether the address belongs to a registered user, to nobody, or to somebody
 * already in the team. Anyone can create a team, so a response that varied with
 * the lookup would be a user-enumeration oracle available to every account.
 *
 * The consequence for this page: an invitation cannot be optimistically added
 * to the member list, because the response does not say whether anybody joined.
 * The old dashboard read `response.member.userId` off this body and rendered
 * `undefined`.
 */
export interface InviteResponse {
  message: string;
}

export interface MessageResponse {
  message: string;
}

// ── Workspaces ───────────────────────────────────────────────────────
//
// GET /workspaces → WorkspaceSummary[]   ← a BARE ARRAY, not {workspaces: […]}

/** A workspace's generation status. `Type.String()` on the wire — see the DTO. */
export type WorkspaceStatus =
  | 'generating'
  | 'ready'
  | 'ready_with_warnings'
  | 'failed';

/**
 * WHY the caller can see it: `owner` = `projects.user_id` is them, `team` = they
 * reach it through a team the workspace is attached to. The destructive
 * affordances are owner-only, so the distinction has to survive to the UI.
 */
export type WorkspaceAccess = 'owner' | 'team';

export interface WorkspaceSummary {
  id: string;
  title: string;
  status: string;
  /** Null for a personal workspace that has not been attached to a team. */
  teamId: string | null;
  access: WorkspaceAccess;
  lastActivityAt: string | null;
  createdAt: string | null;
}

/** `POST /teams/:id/workspaces/:workspaceId` — attach, by the workspace's owner. */
export interface AttachResponse {
  workspaceId: string;
  teamId: string;
}

// ── The development provisioning route ───────────────────────────────

/**
 * `POST /dev/workspaces {template, title, ownerUserId}`.
 *
 * Unauthenticated by design and registered by `app.ts` only when NODE_ENV is
 * not production, which is why the button that calls it is behind IS_DEV_ENV.
 * It boots a real container and waits for the dev server to compile, so the
 * request runs for one to three minutes.
 */
export interface DevWorkspaceResponse {
  workspaceId: string;
  ownerUserId: string;
  previewPort: number;
  timings: { totalMs: number };
}
