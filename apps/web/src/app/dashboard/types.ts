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

// ── Creating a workspace ─────────────────────────────────────────────
//
// `POST /workspaces` (T105). Authenticated, membership-scoped, and the route
// that replaced the dev-only `POST /dev/workspaces` this page used to call.
//
// It BLOCKS: it claims a container, stages the template and waits for the dev
// server to answer before it replies, which is one to four minutes. The dev
// route still exists — the end-to-end suite provisions its fixture through it —
// but nothing in the application calls it any more, so its response type is
// gone from here.

/** The six templates. Mirrored, with their copy, in components/dashboard/templates.ts. */
export type WorkspaceTemplateId =
  | 'web-blank'
  | 'web-dashboard'
  | 'web-crud-db'
  | 'web-experience'
  | 'mobile-expo'
  | 'mobile-backend';

export type WorkspaceTargetPlatform = 'web' | 'mobile' | 'both';

/**
 * The body, and the API's schema is `additionalProperties: false` — so an
 * optional field has to be ABSENT, not empty. `buildCreateRequest` is what
 * guarantees that, and its unit test is what keeps it true.
 *
 * `kind: 'import'` clones a public GitHub repository into the workspace instead
 * of staging a template. `brief` is OPTIONAL for it: with one, the first agent
 * turn runs against the existing code (the server prefixes it with what the
 * analysis found, so the agent extends rather than scaffolds); without one, the
 * workspace simply boots and waits.
 */
export interface CreateWorkspaceRequest {
  name?: string;
  kind: 'template' | 'brief' | 'import';
  template?: WorkspaceTemplateId;
  brief?: string;
  target?: WorkspaceTargetPlatform;
  teamId?: string;
  /** Required for `kind: 'import'`, and refused for every other kind. */
  source?: { url: string; branch?: string };
}

/** `workspaces.run_config` — the dev command and the container-internal ports. */
export interface WorkspaceRunConfig {
  devCommand: string | null;
  ports: Array<{
    name: string;
    port: number;
    visibility: 'private' | 'team' | 'public';
  }>;
}

export interface CreatedWorkspace {
  id: string;
  title: string;
  status: string;
  kind: string;
  template: string | null;
  engine: string | null;
  teamId: string | null;
  rootPath: string;
  runConfig: WorkspaceRunConfig;
  createdAt: string | null;
}

/**
 * The 202 from `POST /workspaces`.
 *
 * IT ARRIVES IN MILLISECONDS AND THE WORKSPACE IS NOT BUILT YET. The create
 * used to block for one to twelve minutes and answer 201 with a preview URL, a
 * port, the first run's id and the timings; none of that can be known now,
 * because none of it has happened when this is sent. What comes back is the
 * only thing that is true at that moment — the row, its thread, and where to
 * watch the rest.
 *
 * That is a strictly better trade for this page. The old response was one a
 * browser on this build host could not reliably receive at all: claiming a
 * container attaches a veth pair to the Docker bridge, Chromium's
 * network-change notifier fires, and the in-flight POST is cancelled with
 * `net::ERR_NETWORK_CHANGED` — three workspaces built for nobody, on three
 * clicks, before this changed.
 *
 * `previewUrl` and `previewUrlWithToken` are declared and always null. The
 * workbench mints its own preview token when the container is up; it never
 * needed one from here.
 */
export interface CreateWorkspaceResponse {
  workspace: CreatedWorkspace;
  /** Always null: no container has been claimed, so there is no lane. */
  previewUrl: null;
  /** Always null: there is no lane to sign a token against yet. */
  previewUrlWithToken: null;
  /**
   * Always present. The workspace is created with the thread its agent panel
   * opens, which for a brief workspace is the thread the first run will be in.
   */
  thread: { id: string };
  /** Always true on a 202. The workspace is `generating` until the boot lands. */
  provisioning: boolean;
  /** `/workspaces/:id/status` — what the workbench already polls. */
  statusUrl: string;
}
