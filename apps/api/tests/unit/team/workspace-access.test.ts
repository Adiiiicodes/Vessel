// The membership access rule, and the two surfaces that read it (T077).
//
// `workspaceAccessPredicate` is the single definition of who may read a
// workspace, interpolated into four different queries. It is pinned here as a
// LITERAL STRING rather than rebuilt from its parts: a test that reconstructs
// the predicate passes whatever the predicate says, which is exactly the
// failure it exists to catch.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { AppError, createUserId } from '@vessel/shared';
import type { Pool } from 'pg';

import {
  workspaceAccessPredicate,
  hasWorkspaceAccess,
  assertWorkspaceAccess,
} from '../../../src/services/team/membership.js';
import { workspaceRoutes } from '../../../src/services/workspace/routes/workspace.routes.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const TEAM_ID = '33333333-3333-4333-8333-333333333333';

type QueryCall = { sql: string; params: unknown[] };

function fakeDb(rows: unknown[], calls: QueryCall[] = []): Pool {
  return {
    query: vi.fn().mockImplementation((sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return Promise.resolve({ rows, rowCount: rows.length });
    }),
  } as unknown as Pool;
}

describe('workspaceAccessPredicate', () => {
  it('is exactly the owner-OR-team-member rule', () => {
    expect(workspaceAccessPredicate('p', '$1')).toBe(
      '(p.user_id = $1 OR (p.team_id IS NOT NULL AND EXISTS (' +
        'SELECT 1 FROM team_members tm WHERE tm.team_id = p.team_id AND tm.user_id = $1)))',
    );
  });

  it('short-circuits on team_id IS NOT NULL', () => {
    // Not decoration. A workspace that has never joined a team is the common
    // case by a wide margin, and this is what keeps the EXISTS subquery — and
    // therefore the team_members index — off that path entirely. It is also the
    // clause that makes the pre-T077 behaviour provably unchanged for those
    // rows: with team_id NULL, the predicate reduces to `p.user_id = $1`.
    expect(workspaceAccessPredicate()).toContain('team_id IS NOT NULL AND EXISTS');
  });
});

describe('hasWorkspaceAccess', () => {
  it('binds the user as $1 and the workspace as $2 — in that order', () => {
    // The parameters are deliberately NOT in path order, because the predicate
    // uses $1 twice and would otherwise have to be renumbered per call site.
    // Swapping them compares a project id against user ids and denies
    // everything, silently: every route would 404 and nothing would log an
    // error. Pinned so a future edit to the argument list fails here.
    const calls: QueryCall[] = [];
    const db = fakeDb([{ one: 1 }], calls);

    return hasWorkspaceAccess(db, WORKSPACE_ID, USER_ID).then((ok) => {
      expect(ok).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.params).toEqual([USER_ID, WORKSPACE_ID]);
      expect(calls[0]!.sql).toContain('team_members');
    });
  });

  it('is false when the query matches nothing', async () => {
    expect(await hasWorkspaceAccess(fakeDb([]), WORKSPACE_ID, USER_ID)).toBe(false);
  });
});

describe('assertWorkspaceAccess', () => {
  it('throws a 404, not a 403', async () => {
    // Everything in this API reports "not found" for a resource the caller may
    // not have. A 403 would confirm the workspace exists.
    await expect(assertWorkspaceAccess(fakeDb([]), WORKSPACE_ID, USER_ID)).rejects.toMatchObject({
      statusCode: 404,
      code: 'PROJECT_NOT_FOUND',
    });
  });

  it('resolves silently when access is granted', async () => {
    await expect(
      assertWorkspaceAccess(fakeDb([{ one: 1 }]), WORKSPACE_ID, USER_ID),
    ).resolves.toBeUndefined();
  });
});

// ─── The routes that consume the rule ────────────────────────────────────────

const touchActivityThrottled = vi.fn();

async function buildApp(rows: unknown[]): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message } });
    }
    throw err;
  });
  app.decorate('db', fakeDb(rows));
  app.decorate('containerService', { touchActivityThrottled } as never);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.userId = createUserId(USER_ID);
  });
  await app.register(workspaceRoutes, { prefix: '/workspaces' });
  await app.ready();
  return app;
}

let app: FastifyInstance;

beforeEach(() => {
  touchActivityThrottled.mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  if (app) await app.close();
  vi.clearAllMocks();
});

describe('GET /workspaces', () => {
  it('returns a BARE ARRAY, tagging each row with how the caller reaches it', async () => {
    app = await buildApp([
      {
        id: WORKSPACE_ID,
        title: 'mine',
        status: 'ready',
        team_id: null,
        is_owner: true,
        last_activity_at: new Date('2026-08-27T12:00:00.000Z'),
        created_at: new Date('2026-08-27T11:00:00.000Z'),
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        title: 'shared with me',
        status: 'ready',
        team_id: TEAM_ID,
        is_owner: false,
        last_activity_at: null,
        created_at: null,
      },
    ]);

    const res = await app.inject({ method: 'GET', url: '/workspaces' });

    expect(res.statusCode).toBe(200);
    const body = res.json() as Array<{ access: string; teamId: string | null }>;
    // A bare array, not `{workspaces: [...]}` — the acceptance check reads it
    // with `jq 'length'`.
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(2);
    // `access` is the distinction a client needs: the destructive affordances
    // (delete, rename, stop) are owner-only, so a 'team' row must render
    // differently from an owned one.
    expect(body[0]!.access).toBe('owner');
    expect(body[0]!.teamId).toBeNull();
    expect(body[1]!.access).toBe('team');
    expect(body[1]!.teamId).toBe(TEAM_ID);
  });

  it('is an empty array, not a 404, when the caller can reach nothing', async () => {
    app = await buildApp([]);
    const res = await app.inject({ method: 'GET', url: '/workspaces' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });
});

describe('POST /workspaces/:id/heartbeat — now membership, not ownership', () => {
  it('204s for a caller the access query matches', async () => {
    // The query matching is the whole gate; whether it matched because the
    // caller OWNS the workspace or because they are in its team is a question
    // this route deliberately does not ask. Keeping a shared workspace from
    // being reaped while a teammate works in it is the point of the signal.
    app = await buildApp([{ one: 1 }]);
    const res = await app.inject({ method: 'POST', url: `/workspaces/${WORKSPACE_ID}/heartbeat` });

    expect(res.statusCode).toBe(204);
    expect(touchActivityThrottled).toHaveBeenCalledWith(WORKSPACE_ID);
  });

  it('404s a caller with neither ownership nor membership, and touches nothing', async () => {
    app = await buildApp([]);
    const res = await app.inject({ method: 'POST', url: `/workspaces/${WORKSPACE_ID}/heartbeat` });

    expect(res.statusCode).toBe(404);
    expect(touchActivityThrottled).not.toHaveBeenCalled();
  });
});
