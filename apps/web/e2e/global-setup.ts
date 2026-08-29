/**
 * Two users, one team, one REAL workspace — built over public HTTP before a
 * browser opens.
 *
 * WHY THIS IS NOT IN A SPEC. Provisioning a workspace boots a container and
 * waits for `next dev` to compile: 135–235 seconds (T045, T046, T081, T088,
 * T093). Doing it inside a test would put that on every assertion's clock and
 * make a slow first compile look like a broken lock. It also has to happen
 * exactly once for a suite of eight spec files that must all land in the SAME
 * workspace — `POST /dev/workspaces` is rate limited at about four an hour, so
 * a workspace per spec is not merely slow, it is refused.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHO OWNS THE WORKSPACE, AND WHY IT IS THE OBSERVER
 *
 * The two roles are not symmetric, and one route decides it. `owner` is the
 * user `POST /dev/workspaces` is told to create the workspace for; `member` is
 * invited to the team afterwards. Everything the collaboration test asserts —
 * presence, locks, live edits, cursors, terminal output — travels over the hub,
 * which honours TEAM MEMBERSHIP (`CanAccessWorkspace` in
 * apps/hub/internal/store/pg/store.go, the Go copy of the API's
 * `workspaceAccessPredicate`). Either user can do any of it.
 *
 * The PREVIEW pane cannot. `GET /sandbox/preview-token/:id` and
 * `GET /sandbox/:id/readiness` gate on `project_containers.user_id ===
 * request.userId` — strict ownership, no membership branch — while its sibling
 * `GET /projects/:id/status`, which the same pane polls, went membership-scoped
 * in T077. So a team member's preview pane can read the container's status and
 * cannot mint the token that would let it show anything. That is a real defect
 * and it is written up in the log; `apps/api/src/services/sandbox/**` was
 * another agent's tree, so it is reported rather than edited.
 *
 * The suite therefore makes the OBSERVER the owner: every assertion stays at
 * full strength, and the gate is proved rather than assumed — `sandboxGate`
 * below records the actual status codes both users get from all three routes, so
 * the finding has evidence from the same run that the assertions do.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { API_BASE, STATE_PATH, type E2eState, type E2eUser } from './state';

/**
 * The edge serves a certificate from Caddy's own local CA. Playwright's browser
 * is told to ignore it in `playwright.config.ts`; this file is Node, and Node's
 * `fetch` has no per-request escape hatch for a self-signed chain. Scoped to
 * this process, which exists only to set up a test against localhost.
 */
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const PASSWORD = 'C0llab-e2e!2345';

/** `POST /dev/workspaces` boots a container and waits for `next dev`. */
const PROVISION_TIMEOUT_MS = 600_000;

interface Json {
  [k: string]: unknown;
}

async function call<T>(
  method: string,
  route: string,
  opts: { body?: unknown; token?: string; timeoutMs?: number } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${API_BASE}${route}`, {
    method,
    headers: {
      // ONLY when there is one. Fastify's JSON parser answers
      // `400 FST_ERR_CTP_EMPTY_JSON_BODY` to a request that declares this type
      // and then sends nothing, and the dev lifecycle routes — stop, resume,
      // delete — all take no body at all.
      ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 400) };
  }
  return { status: res.status, body: body as T };
}

/** Same, but only the status code is wanted — for probing an authorization gate. */
async function statusOf(route: string, token: string): Promise<number> {
  const { status } = await call('GET', route, { token });
  return status;
}

function must<T>(
  label: string,
  result: { status: number; body: T },
  ...ok: number[]
): T {
  if (!ok.includes(result.status)) {
    throw new Error(
      `${label} → HTTP ${result.status}: ${JSON.stringify(result.body).slice(0, 500)}`,
    );
  }
  return result.body;
}

async function register(tag: string, stamp: number, name: string): Promise<E2eUser> {
  const email = `t094-${tag}-${stamp}@vessel.test`;
  // `name` is required and `handle` is NOT accepted — authd derives the handle
  // from the email plus six characters of the new user id, and ignores one that
  // is sent. So the handle is read back off the response rather than chosen.
  const body = must<{ user: Json; tokens: { accessToken: string } }>(
    `register ${tag}`,
    await call('POST', '/auth/register', {
      body: { email, password: PASSWORD, name },
    }),
    201,
    200,
  );
  const user = body.user as { id: string; handle: string; name: string };
  return {
    email,
    password: PASSWORD,
    userId: user.id,
    handle: user.handle,
    name: user.name,
    accessToken: body.tokens.accessToken,
  };
}

async function login(user: E2eUser): Promise<E2eUser> {
  const body = must<{ tokens: { accessToken: string } }>(
    `login ${user.email}`,
    await call('POST', '/auth/login', {
      body: { email: user.email, password: user.password },
    }),
    200,
  );
  return { ...user, accessToken: body.tokens.accessToken };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Make sure the container is AWAKE before a browser opens it.
 *
 * The API's reaper stops a workspace nobody has heartbeated for a while, and
 * joining a stopped one makes the hub resume it (T073) while answering
 * `file:tree` and `terminal:create` with `workspace_not_running` in the
 * meantime. That is correct behaviour and it is a three-second race the
 * assertions have no business running inside — a suite that sometimes measures
 * a wake is a suite whose failures nobody trusts.
 *
 * So the harness asks, resumes if it has to, and waits for the API to say the
 * in-container agent is answering. On a freshly provisioned workspace this is
 * one request and returns immediately; it earns its keep on `VESSEL_E2E_REUSE`.
 */
async function waitUntilAwake(workspaceId: string, token: string): Promise<number> {
  const started = Date.now();
  for (;;) {
    const { status, body } = await call<{ ready: boolean; reason?: string }>(
      'GET',
      `/sandbox/${workspaceId}/readiness`,
      { token },
    );
    if (status === 200 && body.ready) return Date.now() - started;
    if (Date.now() - started > 300_000) {
      throw new Error(
        `workspace ${workspaceId} never became ready (HTTP ${status}, reason ${
          (body as { reason?: string }).reason ?? '—'
        })`,
      );
    }
    // `stopped` is the only reason worth acting on: `bridge_ip_unresolved` and
    // `agent_not_serving` mean it is already on its way up, and resuming over
    // a resume takes a Redis lock and answers RESUME_IN_PROGRESS.
    if (status === 200 && body.reason === 'stopped') {
      console.log(`[e2e] the workspace is asleep — resuming it`);
      await call('POST', `/dev/workspaces/${workspaceId}/resume`, {
        timeoutMs: PROVISION_TIMEOUT_MS,
      });
    }
    await sleep(3_000);
  }
}

/**
 * Reuse an earlier run's workspace when asked.
 *
 * Not a convenience: a run that has to boot a container costs three minutes
 * before the first assertion, and an edit-run loop over eight spec files is the
 * difference between iterating on the suite and waiting on it. Off by default —
 * a fresh workspace is what the committed suite does — and it re-logs-in rather
 * than trusting a stored access token, which lives an hour.
 */
async function reuse(): Promise<E2eState | null> {
  if (!process.env.VESSEL_E2E_REUSE || !existsSync(STATE_PATH)) return null;
  const state = JSON.parse(readFileSync(STATE_PATH, 'utf8')) as E2eState;
  const owner = await login(state.owner);
  const { status } = await call('GET', `/projects/${state.workspaceId}`, {
    token: owner.accessToken,
  });
  if (status !== 200) {
    console.log(`[e2e] stored workspace is gone (HTTP ${status}) — provisioning`);
    return null;
  }
  const next: E2eState = { ...state, owner, member: await login(state.member) };
  const wokeInMs = await waitUntilAwake(state.workspaceId, owner.accessToken);
  writeFileSync(STATE_PATH, JSON.stringify(next, null, 2));
  console.log(`[e2e] reusing workspace ${state.workspaceId} (awake in ${wokeInMs} ms)`);
  return next;
}

export default async function globalSetup(): Promise<void> {
  mkdirSync(path.dirname(STATE_PATH), { recursive: true });

  if (await reuse()) return;

  const stamp = Date.now();
  const started = Date.now();

  // 1 ── two accounts, through the public registration route.
  const owner = await register('owner', stamp, 'Olive Owner');
  const member = await register('member', stamp, 'Mira Member');
  console.log(`[e2e] owner ${owner.handle} · member ${member.handle}`);

  // 2 ── a real workspace, owned by a user that can log in. This is what T081's
  //      `ownerUserId` is for: before it, every dev workspace belonged to a
  //      fixed uuid with no password, so no browser could ever open one.
  //
  //      The TITLE is stored: `workspace.spec.ts` finds this workspace on the
  //      dashboard by the name the dashboard renders, which is the only way to
  //      assert "the card that opens it is the card for it".
  const title = `Vessel e2e ${stamp}`;
  console.log('[e2e] provisioning a workspace (this boots a container)…');
  const created = must<{
    workspaceId: string;
    ownerUserId: string;
    previewPort: number;
    timings: { totalMs: number };
  }>(
    'POST /dev/workspaces',
    await call('POST', '/dev/workspaces', {
      body: { template: 'web-blank', title, ownerUserId: owner.userId },
      timeoutMs: PROVISION_TIMEOUT_MS,
    }),
    200,
  );
  if (created.ownerUserId !== owner.userId) {
    throw new Error(
      `the workspace was created for ${created.ownerUserId}, not ${owner.userId}`,
    );
  }
  const provisionMs = Date.now() - started;
  // Belt and braces: `POST /dev/workspaces` returns once the dev server is
  // serving, so this is one request and a `ready: true`. It is here so that
  // BOTH paths into the specs have made the same promise.
  await waitUntilAwake(created.workspaceId, owner.accessToken);
  console.log(
    `[e2e] workspace ${created.workspaceId} in ${(created.timings.totalMs / 1000).toFixed(1)}s`,
  );

  // 3 ── a team, an invitation, and the workspace attached to it. All three are
  //      the owner's: `TeamService.attachWorkspace` is the workspace owner's
  //      act, and it is the ONE thing that widens a workspace's audience.
  const team = must<{ team: { id: string } }>(
    'POST /teams',
    await call('POST', '/teams', {
      body: { name: `T094 ${stamp}` },
      token: owner.accessToken,
    }),
    201,
    200,
  ).team;

  // The reply is a module-level constant whatever the address — an invitation
  // that answered differently for a registered address would be an "is this
  // email on the platform" oracle available to every account (T077). So the
  // membership is checked below rather than inferred from this 200.
  must(
    'POST /teams/:id/members',
    await call('POST', `/teams/${team.id}/members`, {
      body: { email: member.email },
      token: owner.accessToken,
    }),
    200,
  );

  must(
    'POST /teams/:id/workspaces/:wsId',
    await call('POST', `/teams/${team.id}/workspaces/${created.workspaceId}`, {
      token: owner.accessToken,
    }),
    200,
  );

  // 4 ── the member can actually read the workspace. Without this the first
  //      browser failure would be a socket that never joins, which looks like a
  //      hub problem and is an invitation problem.
  must(
    'member GET /projects/:id',
    await call('GET', `/projects/${created.workspaceId}`, {
      token: member.accessToken,
    }),
    200,
  );

  // 5 ── the sandbox authorization gate, both ways, recorded rather than
  //      assumed. See the header. These are reported in the log entry.
  const ws = created.workspaceId;
  const sandboxGate = {
    ownerPreviewToken: await statusOf(`/sandbox/preview-token/${ws}`, owner.accessToken),
    memberPreviewToken: await statusOf(`/sandbox/preview-token/${ws}`, member.accessToken),
    ownerReadiness: await statusOf(`/sandbox/${ws}/readiness`, owner.accessToken),
    memberReadiness: await statusOf(`/sandbox/${ws}/readiness`, member.accessToken),
    memberProjectStatus: await statusOf(`/projects/${ws}/status`, member.accessToken),
  };
  console.log(`[e2e] sandbox gate ${JSON.stringify(sandboxGate)}`);

  const state: E2eState = {
    workspaceId: ws,
    title,
    teamId: team.id,
    owner,
    member,
    previewPort: created.previewPort,
    provisionMs,
    sandboxGate,
  };
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}
