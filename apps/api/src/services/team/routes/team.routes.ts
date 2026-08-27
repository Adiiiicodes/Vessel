// Team route handlers (T077) — mounted at /teams (see routes/index.ts).
//
// HTTP translation only: parse, delegate, serialize. Every "may they?" question
// is answered in TeamService, which is where the argument for each answer is
// written down.
//
// AUTH. Every route declares `preHandler: [fastify.authenticate]`. The global
// deny-by-default guard (plugins/route-guard.ts) already covers them — no
// /teams path is on its allow-list — but the explicit preHandler is what makes
// the route correct in isolation, including in the unit tests that mount this
// plugin without the guard.

import type { FastifyInstance } from 'fastify';
import { TeamRepository } from '../team.repository.js';
import { TeamService, INVITE_NEUTRAL_MESSAGE } from '../team.service.js';
import {
  TeamIdParamsSchema,
  MemberParamsSchema,
  WorkspaceAttachParamsSchema,
  CreateTeamBodySchema,
  PatchTeamBodySchema,
  InviteBodySchema,
  TeamListResponseSchema,
  TeamResponseSchema,
  TeamDetailResponseSchema,
  InviteResponseSchema,
  MessageResponseSchema,
  AttachResponseSchema,
} from '../types/team.dto.js';
import type { CreateTeamBody, PatchTeamBody, InviteBody } from '../types/team.dto.js';

export async function teamRoutes(fastify: FastifyInstance): Promise<void> {
  // Two of these routes carry no body (attach) or an optional one, and the
  // frontend's apiRequest sets `Content-Type: application/json` unconditionally
  // — which makes Fastify's built-in parser 400 an empty body. Same tolerant
  // parser project.routes.ts and dbviewer.routes.ts install, scoped to this
  // plugin only.
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (
      _req: { headers: Record<string, unknown> },
      body: Buffer,
      done: (err: Error | null, result?: unknown) => void,
    ) => {
      const str = body instanceof Buffer ? body.toString('utf8') : String(body ?? '');
      if (!str.trim()) {
        done(null, undefined);
        return;
      }
      try {
        done(null, JSON.parse(str));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  const svc = new TeamService(new TeamRepository(fastify.db), fastify.log);

  // ─── POST /teams ──────────────────────────────────────────────────────────
  // 201: this creates a resource. The creator becomes its owner — both on
  // `teams.owner_id` and as a `team_members` row — in one statement.
  fastify.post<{ Body: CreateTeamBody }>(
    '/',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: CreateTeamBodySchema,
        response: { 201: TeamResponseSchema },
      },
    },
    async (request, reply) => {
      const team = await svc.create(request.userId!, request.body.name);
      return reply.code(201).send({ team });
    },
  );

  // ─── GET /teams ───────────────────────────────────────────────────────────
  // Teams the caller is a MEMBER of, not teams they own — an admin or member of
  // somebody else's team must see it here or they have no way to reach it.
  fastify.get(
    '/',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: TeamListResponseSchema } },
    },
    async (request, reply) => {
      const teams = await svc.listForUser(request.userId!);
      return reply.send({ teams });
    },
  );

  // ─── GET /teams/:id ───────────────────────────────────────────────────────
  // Member-only. A NON-MEMBER GETS 404, NOT 403 — a 403 confirms the id names a
  // real team, and team ids would otherwise be enumerable by a stranger. The
  // source platform returned 403 here; this is a deliberate divergence and the
  // rest of this API (project routes) has always worked the 404 way.
  fastify.get<{ Params: { id: string } }>(
    '/:id',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: TeamIdParamsSchema,
        response: { 200: TeamDetailResponseSchema },
      },
    },
    async (request, reply) => {
      const team = await svc.getDetail(request.params.id, request.userId!);
      return reply.send({ team });
    },
  );

  // ─── PATCH /teams/:id ─────────────────────────────────────────────────────
  // Rename. Owner/admin only; a plain member gets 403 (they can already read the
  // team, so there is nothing left to conceal), a non-member gets 404.
  fastify.patch<{ Params: { id: string }; Body: PatchTeamBody }>(
    '/:id',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: TeamIdParamsSchema,
        body: PatchTeamBodySchema,
        response: { 200: TeamResponseSchema },
      },
    },
    async (request, reply) => {
      const team = await svc.rename(request.params.id, request.userId!, request.body.name);
      return reply.send({ team });
    },
  );

  // ─── POST /teams/:id/members ──────────────────────────────────────────────
  //
  // THE RESPONSE IS A CONSTANT. Same status, same body, whether the address
  // belongs to a registered user, to nobody at all, or to somebody who is
  // already in the team. Anyone can create a team, so a response that varied
  // with the lookup would be a user-enumeration oracle available to every
  // account on the platform. `svc.invite` returns void precisely so this handler
  // has nothing it could accidentally forward.
  //
  // 200, not 201/202: nothing addressable is created that the caller can then
  // GET, and the honest reading of the status is "your request was processed",
  // which is all this endpoint is willing to say.
  fastify.post<{ Params: { id: string }; Body: InviteBody }>(
    '/:id/members',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: TeamIdParamsSchema,
        body: InviteBodySchema,
        response: { 200: InviteResponseSchema },
      },
    },
    async (request, reply) => {
      await svc.invite(
        request.params.id,
        request.userId!,
        request.body.email,
        request.body.role ?? 'member',
      );
      return reply.send({ message: INVITE_NEUTRAL_MESSAGE });
    },
  );

  // ─── DELETE /teams/:id/members/:userId ────────────────────────────────────
  // Owner/admin removes anyone; any member removes themselves; NOBODY removes
  // the owner. See TeamService.removeMember for why the owner guard runs before
  // the permission check.
  fastify.delete<{ Params: { id: string; userId: string } }>(
    '/:id/members/:userId',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: MemberParamsSchema,
        response: { 200: MessageResponseSchema },
      },
    },
    async (request, reply) => {
      await svc.removeMember(request.params.id, request.userId!, request.params.userId);
      return reply.send({ message: 'Member removed' });
    },
  );

  // ─── POST /teams/:id/workspaces/:workspaceId ──────────────────────────────
  // Attach a workspace the caller OWNS to a team the caller is a MEMBER of.
  // This is the only operation that widens who can read a workspace, which is
  // why it takes the workspace owner's authority and not a team admin's.
  fastify.post<{ Params: { id: string; workspaceId: string } }>(
    '/:id/workspaces/:workspaceId',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: WorkspaceAttachParamsSchema,
        response: { 200: AttachResponseSchema },
      },
    },
    async (request, reply) => {
      const result = await svc.attachWorkspace(
        request.params.id,
        request.userId!,
        request.params.workspaceId,
      );
      return reply.send(result);
    },
  );
}
