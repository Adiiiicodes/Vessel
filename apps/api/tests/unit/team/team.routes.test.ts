// HTTP-level tests for the /teams surface (T077).
//
// The REPOSITORY is mocked and the SERVICE is real. That split is the point:
// every rule this file exists to pin — who gets 404 instead of 403, who may
// rename, who may never be removed, and what an invite is allowed to reveal —
// lives in TeamService, so mocking the service would leave these tests
// asserting that a mock returns what it was told to.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { AppError, createUserId } from '@vessel/shared';
import type { Pool } from 'pg';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const TEAM_ID = '33333333-3333-4333-8333-333333333333';
const WORKSPACE_ID = '44444444-4444-4444-8444-444444444444';

const repo = {
  createTeam: vi.fn(),
  findTeamsForUser: vi.fn(),
  findTeamForMember: vi.fn(),
  roleOf: vi.fn(),
  findMembers: vi.fn(),
  renameTeam: vi.fn(),
  addMember: vi.fn(),
  removeMember: vi.fn(),
  findUserIdByEmail: vi.fn(),
  attachWorkspace: vi.fn(),
};

vi.mock('../../../src/services/team/team.repository.js', () => ({
  TeamRepository: vi.fn().mockImplementation(() => repo),
}));

import { teamRoutes } from '../../../src/services/team/routes/team.routes.js';

const CREATED_AT = new Date('2026-08-27T12:00:00.000Z');

function teamRow(role: 'owner' | 'admin' | 'member'): Record<string, unknown> {
  return {
    id: TEAM_ID,
    name: 'Acme',
    owner_id: OWNER_ID,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    caller_role: role,
  };
}

/** Mirrors production's AppError -> JSON mapping (src/plugins/error-handler.ts). */
function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({
        error: { code: err.code, message: err.message },
      });
    }
    const withStatus = err as { statusCode?: number; code?: string; validation?: unknown };
    if (withStatus.validation) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: err.message } });
    }
    return reply
      .status(withStatus.statusCode ?? 500)
      .send({ error: { code: withStatus.code ?? 'INTERNAL_ERROR', message: err.message } });
  });
}

async function buildApp(callerId = OWNER_ID): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  installErrorHandler(app);
  app.decorate('db', {} as Pool);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.userId = createUserId(callerId);
  });
  await app.register(teamRoutes, { prefix: '/teams' });
  await app.ready();
  return app;
}

let app: FastifyInstance;

beforeEach(() => {
  for (const fn of Object.values(repo)) fn.mockReset();
});

afterEach(async () => {
  if (app) await app.close();
  vi.clearAllMocks();
});

describe('POST /teams', () => {
  it('creates the team and reports the creator as its owner', async () => {
    repo.createTeam.mockResolvedValue(teamRow('owner'));
    app = await buildApp();

    const res = await app.inject({ method: 'POST', url: '/teams', payload: { name: 'Acme' } });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      team: {
        id: TEAM_ID,
        name: 'Acme',
        ownerId: OWNER_ID,
        role: 'owner',
        createdAt: CREATED_AT.toISOString(),
        updatedAt: CREATED_AT.toISOString(),
      },
    });
    expect(repo.createTeam).toHaveBeenCalledWith('Acme', OWNER_ID);
  });

  it('rejects a name the schema does not allow, without touching the database', async () => {
    app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/teams', payload: { name: 'ab' } });

    expect(res.statusCode).toBe(400);
    expect(repo.createTeam).not.toHaveBeenCalled();
  });
});

describe('GET /teams/:id — a non-member gets 404, never 403', () => {
  it('404s, and does not read the member list', async () => {
    // 403 would confirm the id names a real team. Team ids are uuids, so this
    // is not a practical enumeration on its own — but the moment one leaks
    // (a URL in a screenshot, a support ticket), a 403 tells a stranger it is
    // still live and worth attacking. The source platform returned 403 here;
    // this divergence is deliberate and matches every other resource in the API.
    repo.findTeamForMember.mockResolvedValue(null);
    app = await buildApp(OTHER_ID);

    const res = await app.inject({ method: 'GET', url: `/teams/${TEAM_ID}` });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: { code: 'TEAM_NOT_FOUND', message: 'Team not found' },
    });
    expect(repo.findMembers).not.toHaveBeenCalled();
  });

  it('200s for a member, with the members hydrated', async () => {
    repo.findTeamForMember.mockResolvedValue(teamRow('member'));
    repo.findMembers.mockResolvedValue([
      {
        user_id: OWNER_ID,
        role: 'owner',
        created_at: CREATED_AT,
        email: 'a@example.com',
        name: 'A',
        handle: 'a',
      },
    ]);
    app = await buildApp(OTHER_ID);

    const res = await app.inject({ method: 'GET', url: `/teams/${TEAM_ID}` });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { team: { role: string; members: unknown[] } };
    expect(body.team.role).toBe('member');
    expect(body.team.members).toHaveLength(1);
  });

  it('400s on an id that is not a uuid, so Postgres never sees it', async () => {
    app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/teams/not-a-uuid' });

    expect(res.statusCode).toBe(400);
    expect(repo.findTeamForMember).not.toHaveBeenCalled();
  });
});

describe('PATCH /teams/:id — rename requires owner or admin', () => {
  it.each(['owner', 'admin'] as const)('lets an %s rename', async (role) => {
    repo.findTeamForMember.mockResolvedValue(teamRow(role));
    repo.renameTeam.mockResolvedValue({
      id: TEAM_ID,
      name: 'Renamed',
      owner_id: OWNER_ID,
      created_at: CREATED_AT,
      updated_at: CREATED_AT,
    });
    app = await buildApp();

    const res = await app.inject({
      method: 'PATCH',
      url: `/teams/${TEAM_ID}`,
      payload: { name: 'Renamed' },
    });

    expect(res.statusCode).toBe(200);
    expect((res.json() as { team: { name: string } }).team.name).toBe('Renamed');
    expect(repo.renameTeam).toHaveBeenCalledWith(TEAM_ID, 'Renamed');
  });

  it('403s a plain member, and does not write', async () => {
    // 403, not 404: a member can already READ the team, so concealing its
    // existence from them buys nothing and the honest answer is "not you".
    repo.findTeamForMember.mockResolvedValue(teamRow('member'));
    app = await buildApp(OTHER_ID);

    const res = await app.inject({
      method: 'PATCH',
      url: `/teams/${TEAM_ID}`,
      payload: { name: 'Renamed' },
    });

    expect(res.statusCode).toBe(403);
    expect((res.json() as { error: { code: string } }).error.code).toBe('TEAM_ADMIN_REQUIRED');
    expect(repo.renameTeam).not.toHaveBeenCalled();
  });

  it('404s a non-member, and does not write', async () => {
    repo.findTeamForMember.mockResolvedValue(null);
    app = await buildApp(OTHER_ID);

    const res = await app.inject({
      method: 'PATCH',
      url: `/teams/${TEAM_ID}`,
      payload: { name: 'Renamed' },
    });

    expect(res.statusCode).toBe(404);
    expect(repo.renameTeam).not.toHaveBeenCalled();
  });
});

describe('POST /teams/:id/members — the response never depends on the lookup', () => {
  const invite = (email: string): Promise<{ statusCode: number; body: string }> =>
    app
      .inject({ method: 'POST', url: `/teams/${TEAM_ID}/members`, payload: { email } })
      .then((r) => ({ statusCode: r.statusCode, body: r.body }));

  it('answers a registered address and an unregistered one IDENTICALLY', async () => {
    // The whole endpoint. Creating a team is free and unrestricted, so a
    // response that varied with the lookup would hand every account on the
    // platform a bulk "is <address> registered here" oracle: one team, then one
    // request per address. Compared as RAW BODY STRINGS, not parsed objects —
    // key order, whitespace and any future extra field are part of what must
    // not differ.
    repo.findTeamForMember.mockResolvedValue(teamRow('owner'));
    repo.addMember.mockResolvedValue(true);
    app = await buildApp();

    repo.findUserIdByEmail.mockResolvedValueOnce(OTHER_ID);
    const known = await invite('registered@example.com');

    repo.findUserIdByEmail.mockResolvedValueOnce(null);
    const unknown = await invite('nobody@example.com');

    expect(known.statusCode).toBe(200);
    expect(unknown.statusCode).toBe(known.statusCode);
    expect(unknown.body).toBe(known.body);
    expect(known.body).toBe(JSON.stringify({ message: 'Invitation processed' }));
  });

  it('answers the same again when the address is already a member', async () => {
    // The third case an earlier version got wrong: it 409'd here, which is a
    // different answer for a REGISTERED address and so leaks in the same way.
    repo.findTeamForMember.mockResolvedValue(teamRow('owner'));
    repo.findUserIdByEmail.mockResolvedValue(OWNER_ID);
    repo.addMember.mockResolvedValue(false); // ON CONFLICT DO NOTHING
    app = await buildApp();

    const res = await invite('owner@example.com');

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(JSON.stringify({ message: 'Invitation processed' }));
  });

  it('never looks the address up at all for a non-member caller', async () => {
    // The neutrality is worth nothing if the gate runs after the lookup: the
    // 404/200 split would itself become the oracle.
    repo.findTeamForMember.mockResolvedValue(null);
    app = await buildApp(OTHER_ID);

    const res = await invite('registered@example.com');

    expect(res.statusCode).toBe(404);
    expect(repo.findUserIdByEmail).not.toHaveBeenCalled();
  });

  it('refuses to grant the owner role through an invite', async () => {
    // A team has exactly one owner, on `teams.owner_id`, and it is the row the
    // remove guard protects. A second 'owner' member row would make that guard
    // ambiguous.
    repo.findTeamForMember.mockResolvedValue(teamRow('owner'));
    app = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: `/teams/${TEAM_ID}/members`,
      payload: { email: 'x@example.com', role: 'owner' },
    });

    expect(res.statusCode).toBe(400);
    expect(repo.addMember).not.toHaveBeenCalled();
  });
});

describe('DELETE /teams/:id/members/:userId — the owner is never removable', () => {
  it('refuses when an admin targets the owner', async () => {
    repo.findTeamForMember.mockResolvedValue(teamRow('admin'));
    repo.roleOf.mockResolvedValue('owner');
    app = await buildApp(OTHER_ID);

    const res = await app.inject({
      method: 'DELETE',
      url: `/teams/${TEAM_ID}/members/${OWNER_ID}`,
    });

    expect(res.statusCode).toBe(403);
    expect((res.json() as { error: { code: string } }).error.code).toBe(
      'TEAM_OWNER_NOT_REMOVABLE',
    );
    expect(repo.removeMember).not.toHaveBeenCalled();
  });

  it('refuses when the OWNER targets themselves', async () => {
    // The case an "owners can do anything" reading would allow. Every read gate
    // goes through `team_members`, so an owner who left would lose access to a
    // team that still names them as its owner and that no endpoint can repair.
    // Ownership transfer is a separate operation this task does not add; until
    // it exists, leaving is not something an owner can do.
    repo.findTeamForMember.mockResolvedValue(teamRow('owner'));
    repo.roleOf.mockResolvedValue('owner');
    app = await buildApp(OWNER_ID);

    const res = await app.inject({
      method: 'DELETE',
      url: `/teams/${TEAM_ID}/members/${OWNER_ID}`,
    });

    expect(res.statusCode).toBe(403);
    expect(repo.removeMember).not.toHaveBeenCalled();
  });

  it('lets a plain member remove THEMSELVES', async () => {
    // "Leave team" must not require an admin to be available.
    repo.findTeamForMember.mockResolvedValue(teamRow('member'));
    repo.roleOf.mockResolvedValue('member');
    repo.removeMember.mockResolvedValue(true);
    app = await buildApp(OTHER_ID);

    const res = await app.inject({
      method: 'DELETE',
      url: `/teams/${TEAM_ID}/members/${OTHER_ID}`,
    });

    expect(res.statusCode).toBe(200);
    expect(repo.removeMember).toHaveBeenCalledWith(TEAM_ID, OTHER_ID);
  });

  it('refuses a plain member removing SOMEBODY ELSE', async () => {
    repo.findTeamForMember.mockResolvedValue(teamRow('member'));
    repo.roleOf.mockResolvedValue('member');
    app = await buildApp(OTHER_ID);

    const res = await app.inject({
      method: 'DELETE',
      url: `/teams/${TEAM_ID}/members/${OWNER_ID.replace('1111', '9999')}`,
    });

    expect(res.statusCode).toBe(403);
    expect(repo.removeMember).not.toHaveBeenCalled();
  });
});

describe('POST /teams/:id/workspaces/:workspaceId', () => {
  it('attaches a workspace the caller owns to a team they are in', async () => {
    repo.findTeamForMember.mockResolvedValue(teamRow('owner'));
    repo.attachWorkspace.mockResolvedValue({ id: WORKSPACE_ID, team_id: TEAM_ID });
    app = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: `/teams/${TEAM_ID}/workspaces/${WORKSPACE_ID}`,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ workspaceId: WORKSPACE_ID, teamId: TEAM_ID });
    expect(repo.attachWorkspace).toHaveBeenCalledWith(TEAM_ID, WORKSPACE_ID, OWNER_ID);
  });

  it('404s when the workspace is not the caller’s', async () => {
    // Attaching is the one act that widens who can read a workspace, so it
    // takes the WORKSPACE OWNER's authority — a team admin must not be able to
    // pull a colleague's private work into a team by id.
    repo.findTeamForMember.mockResolvedValue(teamRow('owner'));
    repo.attachWorkspace.mockResolvedValue(null);
    app = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: `/teams/${TEAM_ID}/workspaces/${WORKSPACE_ID}`,
    });

    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: { code: string } }).error.code).toBe('PROJECT_NOT_FOUND');
  });

  it('404s when the caller is not in the team, without touching the workspace', async () => {
    repo.findTeamForMember.mockResolvedValue(null);
    app = await buildApp(OTHER_ID);

    const res = await app.inject({
      method: 'POST',
      url: `/teams/${TEAM_ID}/workspaces/${WORKSPACE_ID}`,
    });

    expect(res.statusCode).toBe(404);
    expect(repo.attachWorkspace).not.toHaveBeenCalled();
  });
});
