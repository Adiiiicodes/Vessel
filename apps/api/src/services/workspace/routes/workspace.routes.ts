// Workspace creation, lifecycle signals from the client, and the list of
// workspaces a caller can reach.
//
// A workspace sleeps on an idle timer, and the timer's only input was PROXY
// TRAFFIC — a preview request bumping `last_active_at`. That is a good signal
// for a preview being watched and a poor one for a workspace being WORKED IN:
// an editor tab with no preview open generates none of it, so a user typing in
// the IDE for twenty minutes looked exactly like an abandoned tab and the
// container was stopped underneath them.
//
// The heartbeat is the client saying "someone is here". The hub will drive it
// once it exists (M3); the endpoint is here now so the reaper's contract is
// settled before anything depends on it.
//
// T077 widened who "someone" may be. The gate was `projects.user_id = caller`;
// it is now the shared access rule in services/team/membership.ts — the owner,
// or a member of the team the workspace has been attached to. A workspace with
// `team_id IS NULL` (every workspace that existed before T077, and every one
// created since that has not been attached) resolves through the owner branch
// alone, so nothing about the old behaviour changed.
//
// T105 added `POST /` — the first authenticated route in this platform that
// brings a workspace into existence. See workspace.service.ts for what it does
// and why it blocks while it does it.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hasWorkspaceAccess } from '../../team/membership.js';
import { signPreviewToken } from '../../../utils/preview-token.util.js';
import { WorkspaceRepository } from '../workspace.repository.js';
import {
  WorkspaceCreateError,
  WorkspaceService,
  type FirstRunOutcome,
  type FirstRunStarter,
} from '../workspace.service.js';
import {
  CreateWorkspaceBodySchema,
  CreateWorkspaceResponseSchema,
  WorkspaceListResponseSchema,
  type CreateWorkspaceBody,
} from '../types/workspace.dto.js';

/**
 * The route pattern the brief path hands its first turn to
 * (docs/specs/stream-contract.md §5.2). Checked with `hasRoute` before the
 * hand-off so "T097 is not in this build" is answered by a boolean rather than
 * inferred from a 404 body — a 404 from that route also means "you may not see
 * this thread", and reporting a permissions failure as a deferred run would be
 * a lie the response could not be corrected from.
 */
const TURNS_ROUTE = '/threads/:id/turns';

/** How long a minted preview token is good for. Matches the dev route's hour. */
const PREVIEW_TOKEN_TTL_MS = 60 * 60 * 1000;

export async function workspaceRoutes(fastify: FastifyInstance): Promise<void> {
  const repo = new WorkspaceRepository(fastify.db);
  const service = new WorkspaceService({
    db: fastify.db,
    redis: fastify.redis,
    log: fastify.log,
    pipeline: fastify.sandboxPipeline,
  });

  /**
   * Hand the brief to the ordinary turns route, as the caller.
   *
   * `inject` and not `fetch`: the turn has to run as the user who asked for the
   * workspace — that is what `hasWorkspaceAccess` inside the turns handler
   * checks — and the only credential this process holds for them is the Bearer
   * on the request in hand. Forwarding it through the real routing stack means
   * the first turn goes through the SAME guard, the same schema and the same
   * `runThreadTurn` as every later turn, without this module importing a line
   * of T097's internals or opening a second, unauthenticated way in.
   */
  const firstRunStarter =
    (authorization: string | undefined): FirstRunStarter =>
    async ({ threadId, prompt }): Promise<FirstRunOutcome> => {
      if (!fastify.hasRoute({ method: 'POST', url: TURNS_ROUTE })) {
        return { status: 'deferred', detail: `${TURNS_ROUTE} is not registered` };
      }
      try {
        const res = await fastify.inject({
          method: 'POST',
          url: `/threads/${threadId}/turns`,
          headers: {
            'content-type': 'application/json',
            ...(authorization ? { authorization } : {}),
          },
          payload: { prompt, intent: 'build' },
        });
        if (res.statusCode === 202) {
          const body = res.json<{ runId?: string }>();
          if (body?.runId) return { status: 'started', runId: body.runId };
          return { status: 'failed', detail: '202 with no runId' };
        }
        return {
          status: 'failed',
          detail: `${res.statusCode} ${res.body.slice(0, 200)}`,
        };
      } catch (err) {
        return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
      }
    };

  // ─── POST /workspaces ────────────────────────────────────────────────────
  //
  // 201, AND IT TAKES MINUTES. Every other creating route in this service
  // answers immediately and lets a client watch the work; this one blocks,
  // deliberately, because its whole result is a preview that answers. A 201
  // sent while the dev server is still compiling would hand back a URL that
  // 503s, which is the state the proxy's interstitial exists to paper over on a
  // WAKE and is not an honest answer on a CREATE. `.agent/memory.md` has the
  // measured numbers: ~1.6 s of platform work and two to three minutes of
  // `next dev`'s first compile.
  fastify.post<{ Body: CreateWorkspaceBody }>(
    '/',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: CreateWorkspaceBodySchema,
        response: { 201: CreateWorkspaceResponseSchema },
      },
    },
    async (request, reply) => {
      const userId = request.userId!;
      const body = request.body;
      try {
        const result = await service.create({
          userId,
          kind: body.kind,
          name: body.name,
          template: body.template,
          brief: body.brief,
          target: body.target,
          teamId: body.teamId ?? null,
          ...(body.kind === 'brief'
            ? { startFirstRun: firstRunStarter(request.headers.authorization) }
            : {}),
        });

        // THE PREVIEW LANE IS PRIVATE, so the bare URL answers 401 and a client
        // that only got that would report a broken workspace. Mint a token with
        // the same signer the generation routes use rather than widening the
        // lane — the point of a create that goes through the real substrate is
        // to go through the controls, not around them.
        const suffix = fastify.config.preview.hostSuffix;
        const secret = fastify.config.docker.previewTokenSecret;
        const base = suffix
          ? `https://${result.previewPort}-${result.workspace.id}${suffix}/`
          : null;
        const previewToken = secret
          ? signPreviewToken(
              result.workspace.id,
              userId,
              Date.now() + PREVIEW_TOKEN_TTL_MS,
              secret,
            )
          : null;

        return reply.code(201).send({
          workspace: result.workspace,
          previewUrl: base,
          previewUrlWithToken:
            base && previewToken ? `${base}?preview_token=${previewToken}` : base,
          previewPort: result.previewPort,
          thread: result.thread,
          run: result.run,
          firstRun: result.firstRun,
          database: result.database,
          timings: result.timings,
        });
      } catch (err) {
        if (err instanceof WorkspaceCreateError) {
          if (err.retryAfterSeconds) {
            void reply.header('Retry-After', String(err.retryAfterSeconds));
          }
          return reply.code(err.statusCode).send({
            error: err.code,
            message: err.message,
            ...(err.workspaceId ? { workspaceId: err.workspaceId } : {}),
          });
        }
        request.log.error({ err, userId }, 'workspace_create_failed');
        return reply.code(500).send({
          error: 'workspace_create_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  // ─── GET /workspaces ─────────────────────────────────────────────────────
  //
  // What can I reach? Owned workspaces and team-shared ones in one list, each
  // tagged with WHICH of the two it is (`access`), because the answer changes
  // what a client should offer to do with it.
  //
  // This is not a replacement for `GET /projects` — that one paginates, filters
  // and joins container state, and remains what a dashboard grows against. This
  // is the flat "what do I have access to" question, which the project list
  // could not answer at all before teams existed.
  fastify.get(
    '/',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: WorkspaceListResponseSchema } },
    },
    async (request, reply) => {
      const workspaces = await repo.listAccessible(request.userId!);
      return reply.send(workspaces);
    },
  );

  // ─── POST /workspaces/:id/heartbeat ──────────────────────────────────────
  //
  // 204, no body: this is a signal, not a query. A client sending one every
  // 30 s should not be made to parse a response, and there is nothing useful to
  // say — "your workspace is still awake" is exactly the state the caller just
  // asserted.
  fastify.post<{ Params: { id: string } }>(
    '/:id/heartbeat',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const workspaceId = request.params.id;

      // A heartbeat KEEPS A CONTAINER ALIVE, which costs memory and blocks the
      // reaper. Without this check any authenticated user could hold any
      // workspace awake indefinitely by id — a cheap resource-exhaustion
      // primitive against someone else's account. 404 rather than 403, matching
      // the sibling project routes: whether a workspace exists is not something
      // a caller without access learns.
      //
      // Membership, not ownership (T077): keeping a SHARED workspace from being
      // reaped while a teammate is working in it is the entire purpose of the
      // signal, and an owner-only gate would put a collaborator's container to
      // sleep under them. The people who can send it are exactly the people who
      // can open it.
      if (!(await hasWorkspaceAccess(fastify.db, workspaceId, request.userId!))) {
        return reply.code(404).send({ error: 'not_found' });
      }

      // THROTTLED, and the throttle is the point (T047 asks for one write per
      // minute per workspace). `touchActivityThrottled` is the same Redis
      // SET-NX-EX gate the preview proxy already uses for its own far noisier
      // traffic, so heartbeats and preview requests share one budget per
      // workspace rather than each getting their own — two sources of liveness
      // for one clock. It also means two teammates beating on the same
      // workspace cost one write per minute between them, not one each.
      //
      // Best-effort by construction: a Redis or Postgres hiccup skips this tick.
      // The cost of a missed heartbeat is one idle-window's worth of clock, and
      // the reaper's window is minutes; the cost of failing the request would be
      // a client retry loop against a struggling database.
      await fastify.containerService.touchActivityThrottled(workspaceId);
      return reply.code(204).send();
    },
  );
}
