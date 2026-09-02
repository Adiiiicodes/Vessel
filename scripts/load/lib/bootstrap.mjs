// Users, one team, and the workspaces the socket phases join.
//
// EVERYTHING HERE IS A PUBLIC ROUTE, for the same reason `apps/web/e2e/state.ts`
// says it: a load test that reaches around the API — signing its own tokens,
// inserting its own rows — measures a system nobody can actually get into. The
// only routes used are `POST /auth/register`, `POST /auth/login`, `POST /teams`,
// `POST /teams/:id/members`, `POST /workspaces`, `GET /workspaces` and
// `DELETE /projects/:id`.
//
// WHY A TEAM. The hub's access rule (`apps/hub/internal/store/pg/store.go`,
// `CanAccessWorkspace`) is "the owner, OR a member of the team the workspace is
// attached to". Two hundred sockets have to be spread across ~10 users and a
// handful of workspaces, and without a team each user could only ever join the
// workspaces they personally created — which would pin the socket distribution
// to the workspace distribution and make the two phases impossible to vary
// independently. One team, ten members, every workspace created with `teamId`
// set, and any user may join any room.
//
// WHY THE CREATES ARE SPREAD ACROSS USERS. `CREATE_LIMIT_MAX` is 5 per user per
// hour and it is a **hardcoded constant** in
// `apps/api/src/services/workspace/workspace.service.ts` — not read from the
// environment, so there is nothing to raise. Ten users is a budget of 50
// workspaces an hour, and the ramp assigns each create to the user with the most
// budget left, which keeps the ceiling a property of the machine rather than of
// the limiter.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { sleep } from './http.mjs';

/** Outside the repository: it holds working passwords. Same rule as the e2e state file. */
export const USER_STATE_PATH = path.join(os.tmpdir(), 'vessel-load-users.json');

const REGISTER_BATCH = 4; // POST /auth/register is 5/min per IP; stay under it.
const REGISTER_PAUSE_MS = 63_000;

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(USER_STATE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function saveState(state) {
  fs.writeFileSync(USER_STATE_PATH, JSON.stringify(state, null, 2), { mode: 0o600 });
}

/**
 * A pool of registered users, cached between runs.
 *
 * Cached because registration is the slowest part of the bootstrap (five a
 * minute) and because a re-run that registers ten more accounts leaves ten more
 * rows in `users` for every attempt at a ramp. The cache is keyed on nothing —
 * if the file is there and has enough users, they are reused.
 */
export async function ensureUsers(http, count, log) {
  const state = loadState();
  if (state?.users?.length >= count) {
    log(`users: reusing ${count} cached accounts from ${USER_STATE_PATH}`);
    const users = state.users.slice(0, count);
    // A CACHED TOKEN IS TRIED BEFORE A LOGIN IS SPENT. `JWT_ACCESS_EXPIRY`
    // defaults to seven days (docs/specs/auth.md §1) and a ramp is an hour, so
    // the token from the previous run is almost always still good — and
    // `POST /auth/login` is 10/min per IP, which is 65 seconds of pacing this
    // skips every time the driver is re-run against the same pool.
    const probes = await Promise.all(
      users.map((u) => (u.accessToken ? http.call('GET', '/workspaces', { token: u.accessToken }) : Promise.resolve({ status: 0 }))),
    );
    if (probes.every((r) => r.status === 200)) {
      log('users: cached access tokens still valid, skipping login');
      return users;
    }
    await loginAll(http, users, log);
    return users;
  }

  const users = state?.users ?? [];
  const stamp = Date.now().toString(36);
  log(`users: registering ${count - users.length} new accounts (${REGISTER_BATCH} per minute)`);

  let sinceBatch = 0;
  while (users.length < count) {
    if (sinceBatch === REGISTER_BATCH) {
      log(`users: register window full, pausing ${REGISTER_PAUSE_MS / 1000}s`);
      await sleep(REGISTER_PAUSE_MS);
      sinceBatch = 0;
    }
    const i = users.length;
    const email = `load-${stamp}-${i}@vessel.test`;
    const password = `Ld${crypto.randomBytes(12).toString('base64url')}!9`;
    const r = await http.call('POST', '/auth/register', {
      body: { email, password, name: `Load User ${i}` },
    });
    sinceBatch += 1;
    if (r.status === 429) {
      log(`users: 429 on register, backing off 63s`);
      await sleep(REGISTER_PAUSE_MS);
      sinceBatch = 0;
      continue;
    }
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`register ${email} → HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
    }
    const u = r.body.user ?? r.body;
    users.push({
      email,
      password,
      userId: u.id,
      handle: u.handle ?? null,
      name: u.name ?? `Load User ${i}`,
      accessToken: r.body?.tokens?.accessToken ?? null,
    });
    saveState({ ...(state ?? {}), users });
  }

  saveState({ ...(loadState() ?? {}), users });
  await loginAll(http, users, log);
  return users;
}

/**
 * A fresh access token per user.
 *
 * `POST /auth/login` is 10/min per IP, so this paces itself at one every 6.5
 * seconds rather than trusting the shared bucket in PacedHttp: the shared bucket
 * knows the global 100/min limit, not this route's own counter.
 */
export async function loginAll(http, users, log) {
  for (const u of users) {
    for (let attempt = 0; ; attempt += 1) {
      const r = await http.call('POST', '/auth/login', {
        body: { email: u.email, password: u.password },
      });
      if (r.status === 200) {
        u.accessToken = r.body.tokens.accessToken;
        break;
      }
      if (r.status === 429 && attempt < 4) {
        await sleep(20_000);
        continue;
      }
      throw new Error(`login ${u.email} → HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
    }
    await sleep(6_500);
  }
  const st = loadState() ?? {};
  saveState({ ...st, users });
  log(`users: ${users.length} logged in`);
}

/** One team owned by users[0] with everybody else invited into it. */
export async function ensureTeam(http, users, log) {
  const state = loadState() ?? {};
  const owner = users[0];

  if (state.teamId) {
    const r = await http.call('GET', `/teams/${state.teamId}`, { token: owner.accessToken });
    if (r.status === 200) {
      log(`team: reusing ${state.teamId}`);
      return state.teamId;
    }
  }

  const created = await http.need('POST', '/teams', {
    token: owner.accessToken,
    body: { name: `load-${Date.now().toString(36)}` },
  });
  const teamId = created.body.team.id;
  for (const u of users.slice(1)) {
    await http.need('POST', `/teams/${teamId}/members`, {
      token: owner.accessToken,
      body: { email: u.email, role: 'member' },
    });
  }
  saveState({ ...(loadState() ?? {}), teamId });
  log(`team: ${teamId} with ${users.length} members`);
  return teamId;
}

/**
 * `POST /workspaces` — the real route: 202 and a background provision.
 *
 * The caller is chosen by the ramp, not here, because the per-user hourly budget
 * is the thing being spread.
 */
export async function createWorkspace(http, user, teamId, name) {
  const r = await http.call('POST', '/workspaces', {
    token: user.accessToken,
    body: { kind: 'template', template: 'web-blank', name, teamId },
  });
  if (r.status === 429) {
    return { ok: false, reason: 'rate_limited', retryAfter: r.headers?.get('retry-after'), body: r.body };
  }
  if (r.status !== 202) {
    return { ok: false, reason: `http_${r.status}`, body: r.body };
  }
  return {
    ok: true,
    workspaceId: r.body.workspace.id,
    threadId: r.body.thread?.id ?? null,
    acceptedMs: r.ms,
    by: user.userId,
  };
}

/** The whole accessible list in one request — cheaper than polling each id. */
export async function listWorkspaces(http, user) {
  const r = await http.call('GET', '/workspaces', { token: user.accessToken });
  if (r.status !== 200) return null;
  return r.body;
}

const READY = new Set(['ready', 'ready_with_warnings']);

/**
 * Wait for a set of ids to leave `generating`.
 *
 * One `GET /workspaces` per poll covers every id at once, which matters: at 5 s
 * per workspace per poll the ramp would spend its whole HTTP budget watching
 * paint dry.
 */
export async function waitReady(http, user, ids, { timeoutMs = 600_000, intervalMs = 6_000, log = () => {} } = {}) {
  const pending = new Set(ids);
  const results = new Map();
  const startedAt = Date.now();
  while (pending.size > 0 && Date.now() - startedAt < timeoutMs) {
    await sleep(intervalMs);
    const list = await listWorkspaces(http, user);
    if (!list) continue;
    for (const w of list) {
      if (!pending.has(w.id)) continue;
      if (READY.has(w.status)) {
        results.set(w.id, { status: w.status, ms: Date.now() - startedAt });
        pending.delete(w.id);
        log(`workspace ${w.id} → ${w.status} in ${Math.round((Date.now() - startedAt) / 1000)}s`);
      } else if (w.status === 'failed') {
        results.set(w.id, { status: 'failed', ms: Date.now() - startedAt });
        pending.delete(w.id);
        log(`workspace ${w.id} → FAILED after ${Math.round((Date.now() - startedAt) / 1000)}s`);
      }
    }
  }
  for (const id of pending) results.set(id, { status: 'timeout', ms: Date.now() - startedAt });
  return results;
}

/**
 * `DELETE /projects/:id` — the owner-authenticated route that removes the row,
 * destroys the container and drops the `vsl-ws-<id>` volume
 * (`ProjectsService.deleteProject`). `DELETE /dev/workspaces/:id` only removes
 * the container and would leave the row behind.
 */
export async function deleteWorkspace(http, user, workspaceId) {
  const r = await http.call('DELETE', `/projects/${workspaceId}`, { token: user.accessToken, timeoutMs: 120_000 });
  return { ok: r.status === 204 || r.status === 200, status: r.status, body: r.body };
}

/**
 * When a token stops being accepted, read off the token itself.
 *
 * `docs/specs/auth.md` says `JWT_ACCESS_EXPIRY` defaults to seven days; THIS
 * DEPLOYMENT ISSUES ONE-HOUR ACCESS TOKENS — the cached pool from a run ten
 * hours earlier came back `TokenExpiredError … expiredAt 05:43:22Z` in the API
 * log. A full ramp is longer than an hour, so a driver that logs in once and
 * assumes it is set will lose every create and every new socket somewhere in
 * the middle of phase B, and report it as the platform failing.
 *
 * The payload is base64url and unverified on purpose: this is our own token and
 * the only thing being read is `exp`, to decide whether to spend a login.
 */
export function tokenExpiresAt(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

/** Re-login the whole pool when any token is within `marginMs` of expiring. */
export async function refreshTokens(http, users, log, marginMs = 15 * 60_000) {
  const soonest = Math.min(...users.map((u) => tokenExpiresAt(u.accessToken)));
  if (soonest - Date.now() > marginMs) return false;
  log(`users: tokens expire in ${Math.round((soonest - Date.now()) / 60_000)} min, re-logging in`);
  await loginAll(http, users, log);
  return true;
}
