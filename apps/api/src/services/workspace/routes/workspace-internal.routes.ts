// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL workspace lifecycle — the surface the Go realtime hub calls (T073).
//
// THE CLIENT CONTRACT. This block is the whole of it; the hub should need
// nothing else from this file.
//
//   Base path:   /internal/workspaces
//   Auth:        x-internal-token: <INTERNAL_SHARED_SECRET>   (timingSafeEqual)
//                — or, when INTERNAL_MTLS_ENABLED=true, Envoy's validated
//                  x-forwarded-client-cert. Both go through the SAME helper the
//                  figma internal proxy uses (validateIncomingInternal).
//                  NEVER a Bearer. A missing or wrong secret is 401.
//   Actor:       x-acting-user-id: <uuid>  on EVERY request.
//
//   GET  /internal/workspaces/:id/status     → 200 InternalWorkspaceStatus
//   POST /internal/workspaces/:id/status     → 200 InternalWorkspaceStatus
//   POST /internal/workspaces/:id/stop       → 200 InternalWorkspaceStopResult
//   POST /internal/workspaces/:id/resume     → 200 InternalWorkspaceResumeResult
//   POST /internal/workspaces/:id/heartbeat  → 204, no body
//
//   InternalWorkspaceStatus
//     { workspaceId, status, containerIp?, previewPort?, previewUrl?,
//       lastActiveAt }
//   InternalWorkspaceStopResult
//     { workspaceId, status, stoppedInMs }
//   InternalWorkspaceResumeResult
//     { workspaceId, status, previewPort, previewUrl?, alreadyRunning, wakeMs }
//
//   `status` is `project_containers.status` verbatim — provisioning | running |
//   resuming | stopped | failed | destroyed — plus `unassigned` for a workspace
//   that has never had a container. The hub already owns the mapping onto the
//   contract's WorkspaceState union (store/pg/store.go); it is deliberately NOT
//   duplicated here, so there is one translation and it lives with the wire
//   contract it serves.
//
//   Errors: 401 {"error":"Invalid internal credentials"} — secret missing/wrong.
//           400 {"error":"missing_acting_user"}          — no x-acting-user-id.
//           404 {"error":"not_found"}                    — the actor is neither
//                owner nor team member (or the workspace does not exist; the
//                two are deliberately indistinguishable).
//           500 {"error":"resume_failed", …}             — resume threw.
//
//   The POST routes take NO body. Send none, or send `{}` — an empty string
//   under `content-type: application/json` is a Fastify 400 before any handler
//   runs, which is a confusing way to learn that the body is unused.
//
// ─────────────────────────────────────────────────────────────────────────────
//
// WHY THIS EXISTS. Until now the hub had no service credential, so it beat the
// public `POST /workspaces/:id/heartbeat` with the BEARER TOKEN OF A USER in the
// room (T067, "the credential is a stopgap"). That has two real costs: the beat
// dies the moment that user's access token expires mid-session — the socket
// survives on the handshake's verification, the HTTP call does not — and every
// hub-originated request is attributed to a person who did not make it. This is
// the fix: the hub authenticates as a SERVICE and names its actor separately.
//
// WHY THE ACTOR IS STILL CHECKED. A trusted caller is not a reason to skip
// authorisation, it is a reason to be precise about whose authority is being
// used. The hub acts ON BEHALF OF a connected user, so it says which one, and
// this route runs the same T077 membership rule (`hasWorkspaceAccess`) the
// public routes run. The alternative — trust the hub to have checked — puts the
// access rule in two codebases in two languages, and the day they disagree the
// wrong one is the one nobody reads. 404, never 403, matching the public
// routes: a caller without access does not learn whether the id is real.
//
// WHY A HEADER AND NOT `{ userId }` IN THE BODY. Status is readable with GET,
// and a GET with a body is a thing no HTTP client agrees on. One transport for
// the actor across all five routes beats a body field that three of them can
// carry and one cannot.
//
// ONE DEVIATION, RECORDED RATHER THAN HIDDEN. services/team/membership.ts states
// that stop and resume stay OWNER-only on the public surface — they are cost
// decisions about someone else's resource. Here they are membership-scoped,
// because a hub command is issued from inside a workspace room by someone who
// passed that same membership check to enter it, and a collaborator who can edit
// the files but cannot wake the container they are editing them in is a
// half-open door. If that turns out to be too wide, this is the one line to
// narrow (swap `hasWorkspaceAccess` for an owner check on those two routes) and
// the public surface is unaffected either way.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { validateIncomingInternal } from '../../../utils/internal-http.util.js';
import { hasWorkspaceAccess } from '../../team/membership.js';
import type { ProjectContainerStatus } from '../../sandbox/sandbox.types.js';

/** Shape check only — Postgres does the real parsing. */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The header naming the user the hub is acting for. Required on every route. */
export const HEADER_ACTING_USER = 'x-acting-user-id';

/**
 * `project_containers.status`, plus the one value that row's ABSENCE means.
 * A workspace with no container row is a normal state (it has never been
 * provisioned), not an error, and it must not be reported as `stopped` — the
 * hub would offer a resume for a filesystem that does not exist.
 */
export type InternalWorkspaceState = ProjectContainerStatus | 'unassigned';

export interface InternalWorkspaceStatus {
  workspaceId: string;
  status: InternalWorkspaceState;
  containerIp?: string;
  previewPort?: number;
  previewUrl?: string;
  /** ISO-8601, or null when there is no container row. */
  lastActiveAt: string | null;
}

export interface InternalWorkspaceStopResult {
  workspaceId: string;
  status: InternalWorkspaceState;
  stoppedInMs: number;
}

export interface InternalWorkspaceResumeResult {
  workspaceId: string;
  status: InternalWorkspaceState;
  previewPort: number;
  previewUrl?: string;
  alreadyRunning: boolean;
  wakeMs: number;
}

interface Params {
  id: string;
}

export async function workspaceInternalRoutes(fastify: FastifyInstance): Promise<void> {
  const internalAuth = fastify.config.internal;

  // The secret check is an onRequest hook, not a preHandler (which is where the
  // figma internal proxy puts its identical check). The difference matters for
  // exactly one case: body-schema validation runs BETWEEN the two, so a
  // preHandler guard answers a malformed request from an UNAUTHENTICATED caller
  // with a 400 that describes the schema. onRequest is the earliest hook that
  // can see headers, so here an unauthenticated caller learns only "401".
  fastify.addHook('onRequest', async (request, reply) => {
    const auth = validateIncomingInternal(request, internalAuth);
    if (!auth.ok) {
      request.log.warn(
        { op: 'workspace_internal_auth_rejected', reason: auth.reason, url: request.url },
        'auth_rejected',
      );
      return reply.status(401).send({ error: 'Invalid internal credentials' });
    }
    if (auth.subject) {
      request.log.debug({ op: 'workspace_internal_mtls_subject', subject: auth.subject }, 'mtls_subject');
    }
  });

  /**
   * The acting user, checked against the workspace. Returns null AFTER replying
   * — 400 when the hub forgot to name an actor, 404 when that actor cannot
   * reach this workspace. Callers must `return reply` on null and touch nothing.
   */
  async function resolveActor(
    request: FastifyRequest<{ Params: Params }>,
    reply: FastifyReply,
  ): Promise<string | null> {
    const raw = request.headers[HEADER_ACTING_USER];
    const userId = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (!userId) {
      await reply.status(400).send({ error: 'missing_acting_user' });
      return null;
    }
    const workspaceId = request.params.id;
    // Shape-checked before it reaches a `uuid` bind parameter: a non-uuid there
    // is a Postgres 22P02, which this route would have to report as a 500 —
    // "the caller sent nonsense" rendered as "the server is broken".
    if (!UUID_RE.test(userId) || !UUID_RE.test(workspaceId)) {
      await reply.status(404).send({ error: 'not_found' });
      return null;
    }
    if (!(await hasWorkspaceAccess(fastify.db, workspaceId, userId))) {
      request.log.warn(
        { op: 'workspace_internal_access_denied', workspaceId, userId },
        'access_denied',
      );
      await reply.status(404).send({ error: 'not_found' });
      return null;
    }
    return userId;
  }

  /**
   * The browser-facing preview URL, or undefined when this deployment has no
   * host suffix configured (the proxy does not bind at all without one, so a
   * URL built from an empty suffix would point at the API itself).
   */
  function previewUrlFor(workspaceId: string, previewPort: number | null): string | undefined {
    const { hostSuffix, publicScheme } = fastify.config.preview;
    if (!hostSuffix || !previewPort) return undefined;
    return `${publicScheme}://${previewPort}-${workspaceId}${hostSuffix}/`;
  }

  /**
   * The status payload, assembled from the two places container truth lives:
   * the `project_containers` ROW (status, port, activity clock — durable) and
   * the Redis ContainerState CACHE (the bridge IP, which does not survive a
   * restart and is rewritten on every one). Reading the row for the parts that
   * must be right and the cache only for the address it alone knows is what
   * keeps a stale cache from reporting a stopped container as running.
   */
  async function readStatus(workspaceId: string): Promise<InternalWorkspaceStatus> {
    const row = await fastify.containerService.getProjectContainerRow(workspaceId);
    const payload: InternalWorkspaceStatus = {
      workspaceId,
      status: row?.status ?? 'unassigned',
      lastActiveAt: row?.last_active_at ? new Date(row.last_active_at).toISOString() : null,
    };
    if (!row) return payload;

    // Best effort, and deliberately not fatal: a Redis hiccup costs the caller
    // the containerIp field, not the status it actually asked for.
    let containerIp: string | undefined;
    try {
      containerIp = (await fastify.containerService.getState(workspaceId))?.containerIp;
    } catch {
      containerIp = undefined;
    }
    if (containerIp) payload.containerIp = containerIp;

    if (row.preview_port) {
      payload.previewPort = row.preview_port;
      const url = previewUrlFor(workspaceId, row.preview_port);
      if (url) payload.previewUrl = url;
    }
    return payload;
  }

  // ── status ────────────────────────────────────────────────────────────────
  //
  // Registered on GET *and* POST at the same path. GET is what it is — a read —
  // and POST exists because the hub's command channel sends every lifecycle
  // verb the same way, and making one of the four different is how a client
  // ends up with two code paths for one call.
  const statusHandler = async (
    request: FastifyRequest<{ Params: Params }>,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    const actor = await resolveActor(request, reply);
    if (!actor) return reply;
    return reply.send(await readStatus(request.params.id));
  };

  fastify.get<{ Params: Params }>('/:id/status', statusHandler);
  fastify.post<{ Params: Params }>('/:id/status', statusHandler);

  // ── stop ──────────────────────────────────────────────────────────────────
  //
  // Idempotent by construction: `stopProjectContainer` returns silently when
  // there is no row or the container is not running, so a double-send is not an
  // error and does not need to be reported as one. The response carries the
  // status READ BACK afterwards rather than the literal 'stopped' this route
  // was aiming for — if the transition did not commit, the caller should hear
  // that from the database and not from this handler's optimism.
  fastify.post<{ Params: Params }>('/:id/stop', async (request, reply) => {
    const actor = await resolveActor(request, reply);
    if (!actor) return reply;

    const workspaceId = request.params.id;
    const startedAt = Date.now();
    await fastify.containerService.stopProjectContainer(workspaceId);
    const row = await fastify.containerService.getProjectContainerRow(workspaceId);
    const result: InternalWorkspaceStopResult = {
      workspaceId,
      status: row?.status ?? 'unassigned',
      stoppedInMs: Date.now() - startedAt,
    };
    request.log.info({ op: 'workspace_internal_stop', ...result, actor }, 'workspace_stopped');
    return reply.send(result);
  });

  // ── resume ────────────────────────────────────────────────────────────────
  //
  // The launch-and-return wake (T046): ResumeService restarts the workspace's
  // OWN container, waits for the dev server, and returns; it does not wait for
  // the app to be interesting. `alreadyRunning` comes from the FSM's
  // short-circuit, so a hub that resumes on every join can tell "I woke it" from
  // "it was already up" without racing another client's resume to find out.
  fastify.post<{ Params: Params }>('/:id/resume', async (request, reply) => {
    const actor = await resolveActor(request, reply);
    if (!actor) return reply;

    const workspaceId = request.params.id;
    const startedAt = Date.now();
    try {
      const resumed = await fastify.resumeService.resume(workspaceId);
      const row = await fastify.containerService.getProjectContainerRow(workspaceId);
      const result: InternalWorkspaceResumeResult = {
        workspaceId,
        status: row?.status ?? 'unassigned',
        previewPort: resumed.previewPort,
        alreadyRunning: resumed.alreadyRunning,
        wakeMs: Date.now() - startedAt,
      };
      const url = previewUrlFor(workspaceId, resumed.previewPort);
      if (url) result.previewUrl = url;
      request.log.info({ op: 'workspace_internal_resume', ...result, actor }, 'workspace_resumed');
      return reply.send(result);
    } catch (err) {
      request.log.error({ err, workspaceId, actor }, 'workspace_internal_resume_failed');
      return reply.status(500).send({
        error: 'resume_failed',
        workspaceId,
        wakeMs: Date.now() - startedAt,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // ── heartbeat ─────────────────────────────────────────────────────────────
  //
  // 204 and no body, exactly as the public route answers it, and through the
  // same throttled bump: the hub beats every 30 s per ROOM and the preview proxy
  // fires many times per page load, and they share ONE Redis SET-NX gate per
  // workspace (`preview:activity:{id}`) so those two liveness sources cost one
  // Postgres write per minute BETWEEN them rather than one each.
  fastify.post<{ Params: Params }>('/:id/heartbeat', async (request, reply) => {
    const actor = await resolveActor(request, reply);
    if (!actor) return reply;

    await fastify.containerService.touchActivityThrottled(request.params.id);
    return reply.status(204).send();
  });
}
