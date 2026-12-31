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
// brings a workspace into existence. It blocked for as long as the boot took;
// T108 made it answer at once and provision behind the response. See
// workspace.service.ts (`begin`) for the argument, and the route below for the
// two things that had to move to make it safe.

import { injectAsUser } from '../../../utils/inject-auth.util.js';
import { neonConfigured } from '../template-catalog.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hasWorkspaceAccess } from '../../team/membership.js';
import { WorkspaceRepository } from '../workspace.repository.js';
import {
  WorkspaceCreateError,
  WorkspaceService,
  type FirstRunOutcome,
  type FirstRunStarter,
} from '../workspace.service.js';
import {
  CreateWorkspaceAcceptedResponseSchema,
  CreateWorkspaceBodySchema,
  WorkspaceAnalysisResponseSchema,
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

export async function workspaceRoutes(fastify: FastifyInstance): Promise<void> {
  const repo = new WorkspaceRepository(fastify.db);
  const service = new WorkspaceService({
    db: fastify.db,
    redis: fastify.redis,
    log: fastify.log,
    pipeline: fastify.sandboxPipeline,
    // Mirrors NeonClient.provisionForApp: without a key and a project or org, it hands back a stub DSN.
    databaseAvailable:
      neonConfigured(fastify.config?.neon),
  });

  /**
   * Hand the brief to the ordinary turns route, as the caller.
   *
   * `inject` and not `fetch`: the turn has to run as the user who asked for the
   * workspace — that is what `hasWorkspaceAccess` inside the turns handler
   * checks. It carries `injectAsUser(userId)`, an in-process credential, not the
   * caller's Bearer: that token can expire during the boot. Going through the real routing stack means
   * the first turn goes through the SAME guard, the same schema and the same
   * `runThreadTurn` as every later turn, without this module importing a line
   * of T097's internals or opening a second, unauthenticated way in.
   */
  const firstRunStarter =
    (userId: string): FirstRunStarter =>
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
            // As the user, by an in-process credential: their own Bearer can
            // expire during a boot that takes minutes (a 401 here meant the
            // brief silently never started).
            ...injectAsUser(userId),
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
  // 202, IN MILLISECONDS. The row is written, its id goes back, and the claim,
  // the stage and the first `next dev` compile happen with nobody waiting.
  //
  // It used to be a 201 that took one to twelve minutes, on the argument that
  // the whole result of a create is a preview that answers. The argument was
  // wrong in a way only a live run shows: a request that long is a request a
  // client LOSES, and losing it does not cancel anything. T105 measured three
  // browser creates cancelled at four seconds with `ERR_NETWORK_CHANGED` and
  // two more killed by a bare 502 when the API container was replaced under
  // them — five workspaces built, five containers held, five ids nobody was
  // ever told. The interstitial the workbench already renders while a container
  // wakes is the same interstitial a fresh workspace needs, so there was never
  // anything for the client to be protected from.
  //
  // TWO THINGS MOVE ACROSS THE RESPONSE and both are captured before it is
  // sent. The user id, because Fastify may recycle `request` once the reply is
  // flushed and the first turn has to be injected as the caller (see
  // `firstRunStarter`); and the logger, taken off `fastify` rather
  // than `request`, because a request-scoped logger outliving its request is
  // exactly the kind of thing that works until it does not.
  //
  // THE BACKGROUND PROMISE IS VOIDED AND ALWAYS CAUGHT. `provision` marks the
  // row `failed` with a reason before it rethrows, so by the time the rejection
  // reaches this handler the durable record is already correct and there is
  // nothing left to do with it but log it — but an uncaught rejection here
  // would be an unhandled rejection on the event loop, which in this process is
  // fatal.
  fastify.post<{ Body: CreateWorkspaceBody }>(
    '/',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: CreateWorkspaceBodySchema,
        response: { 202: CreateWorkspaceAcceptedResponseSchema },
      },
    },
    async (request, reply) => {
      const userId = request.userId!;
      const body = request.body;
      try {
        const begun = await service.begin({
          userId,
          kind: body.kind,
          name: body.name,
          template: body.template,
          brief: body.brief,
          target: body.target,
          teamId: body.teamId ?? null,
          source: body.source,
        });

        void service
          .provision(begun, {
            userId,
            // A brief, or an import that came with one. `provision` decides
            // whether there is a prompt at all; this only decides whether it has
            // anything to start it WITH: the caller's id, captured above the response.
            ...(begun.plan.brief ? { startFirstRun: firstRunStarter(userId) } : {}),
          })
          .then((result) => {
            fastify.log.info(
              {
                workspaceId: begun.workspace.id,
                firstRun: result.firstRun,
                database: result.database,
                totalMs: result.timings.totalMs,
              },
              'workspace_background_provision_done',
            );
          })
          .catch((err: unknown) => {
            // Already recorded on the row by `provision`. Logged here so the
            // reason is in the API's own log next to the request that asked
            // for it, and swallowed here so it is not an unhandled rejection.
            fastify.log.error(
              { err, workspaceId: begun.workspace.id },
              'workspace_background_provision_failed',
            );
          });

        return reply.code(202).send({
          workspace: begun.workspace,
          // Both null, and both DECLARED. See the schema: no container has been
          // claimed yet, so there is no port to build a lane out of and no lane
          // to sign a preview token against.
          previewUrl: null,
          previewUrlWithToken: null,
          thread: begun.thread,
          provisioning: true,
          statusUrl: `/workspaces/${begun.workspace.id}/status`,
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

  // ─── GET /workspaces/:id/analysis ────────────────────────────────────────
  //
  // What one read of an imported repository found. Written once, by the
  // provision that produced it; served whole here.
  //
  // 404 FOR A WORKSPACE THAT HAS NO ANALYSIS, which covers three genuinely
  // different situations — the caller may not see this workspace, it was not
  // imported, or it was imported by a build that predates this column — and
  // collapsing them is the right answer for the first of the three. Whether a
  // workspace exists is not something a caller without access learns by posting
  // ids at this route, which is the rule every sibling gate in this service
  // follows. The other two are distinguishable from `GET /workspaces/:id`
  // anyway: it reports the kind.
  //
  // An EMPTY analysis is never invented. "We looked and found nothing" and "no
  // one has looked" are different facts and a client that cannot tell them apart
  // will render the first as the second.
  fastify.get<{ Params: { id: string } }>(
    '/:id/analysis',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: WorkspaceAnalysisResponseSchema } },
    },
    async (request, reply) => {
      const workspaceId = request.params.id;
      if (!(await hasWorkspaceAccess(fastify.db, workspaceId, request.userId!))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const { rows } = await fastify.db.query<{ import_analysis: unknown }>(
        `SELECT import_analysis FROM workspaces WHERE id = $1`,
        [workspaceId],
      );
      const analysis = rows[0]?.import_analysis;
      if (!analysis) {
        return reply.code(404).send({
          error: 'no_analysis',
          message: 'This workspace was not imported from a repository.',
        });
      }
      return reply.send({ workspaceId, ...(analysis as Record<string, unknown>) });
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
