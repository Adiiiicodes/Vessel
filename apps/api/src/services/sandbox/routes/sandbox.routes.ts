// Sandbox management routes
// GET  /sandbox/containers            — list all containers (internal)
// GET  /sandbox/containers/:projectId — get container state
// DEL  /sandbox/containers/:projectId — stop container
// GET  /sandbox/containers/:projectId/logs — get buffered build logs
// GET  /sandbox/preview/:projectId    — get preview info + presigned download URL (requires preview token)
// WS   /sandbox/ws/logs/:projectId   — stream live, per-source-tagged dev-server logs (requires preview token)
// ALL  /sandbox/proxy/:projectId/*   — proxy user browser traffic to the container

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
// Side-effect import to trigger @fastify/websocket module augmentation (adds 'websocket' to RouteShorthandOptions)
import '@fastify/websocket';
import type { SocketStream } from '@fastify/websocket';
import type { ContainerState, BuildProgress, ProjectContainerRow } from '../sandbox.types.js';
import { signPreviewToken, verifyPreviewToken, previewCookieName } from '../../../utils/preview-token.util.js';
import { buildProxyHeaders } from '../utils/proxy-headers.util.js';
import { tailDevLogs } from '../dev-log-tailer.js';
import { previewReadinessKey, type PreviewReadinessPayload } from '../preview-readiness.js';

/**
 * Pick the upstream container port for a given proxy subpath.
 *
 * Requests under `api/` go to the backend container port when one is bound
 * (split-stack projects with techStack.backend ∈ {typescript, python,
 * javascript}). Everything else — and `api/` requests when no backend port
 * is bound — go to the frontend container port. That second branch is
 * intentional: it makes Next.js-fullstack projects (no separate backend
 * process, backendPort absent) route `/api/*` to the Next.js dev server
 * which handles route handlers in-process.
 */
export function resolveUpstreamPort(state: ContainerState, subpath: string): number {
  if (subpath.startsWith('api/') && state.backendPort) {
    return state.backendPort;
  }
  // Non-null asserted because the caller already gated on state.port being set.
  return state.port as number;
}

/** Shape as stored. Every field is optional here on purpose: this is parsed
 *  from Redis, which may hold a payload written by an older deploy. */
type ReadinessPayloadFromRedis = Partial<PreviewReadinessPayload>;

/**
 * Build the 503 body for /sandbox/proxy when the sandbox isn't ready. Pulls the
 * readiness payload published by the dev-server boot path and the preview
 * registration callback (see sandbox/preview-readiness.ts) so the client sees
 * the actual reason instead of a bare "Preview not ready".
 *
 * This docblock used to cite `ContainerService` and a
 * docs/contracts/preview-readiness.contract.md that does not exist. Neither ever
 * wrote the key, which is why the body said state 'unknown' for every web
 * preview (defect #3, fixed in T029).
 */
async function buildNotReadyResponse(
  fastify: FastifyInstance,
  projectId: string,
): Promise<{
  error: string;
  state: string;
  reason: string | null;
  devLogTail: string | null;
  strategy: string | null;
}> {
  let parsed: ReadinessPayloadFromRedis | null = null;
  try {
    const raw = await fastify.redis.get(previewReadinessKey(projectId));
    if (raw) parsed = JSON.parse(raw) as ReadinessPayloadFromRedis;
  } catch {
    // GET or JSON parse failure — treat as unknown.
  }
  return {
    error: 'Preview not ready',
    state: parsed?.state ?? 'unknown',
    reason: parsed?.reason ?? null,
    devLogTail: parsed?.devLogTail ?? null,
    strategy: parsed?.strategyLabel ?? null,
  };
}

export async function sandboxRoutes(fastify: FastifyInstance): Promise<void> {
  // Returns the preview token from cookie, or from the query string only in
  // non-production environments (?preview_token is logged by proxies and
  // leaks to Referer headers, so it is blocked in production).
  function resolvePreviewToken(req: FastifyRequest, projectId: string): string | undefined {
    return (
      req.cookies?.[previewCookieName(projectId)] ??
      (fastify.config.server.env !== 'production'
        ? (req.query as Record<string, string>)?.['preview_token']
        : undefined)
    );
  }

  /**
   * Authorize a /sandbox/files/:projectId/* request.
   *
   * Two paths, in order:
   *   1. Preview token (cookie or ?preview_token=... in non-production) — for
   *      iframe consumers that can't easily attach an Authorization header.
   *   2. JWT Bearer + project_containers.user_id match — for in-app fetches
   *      like the Code panel, where the preview cookie may not be set or
   *      may be blocked by the browser.
   *
   * Returns the row on success; on failure, sends a reply and returns null
   * (caller MUST early-return). Ownership mismatch returns 404 (same shape
   * as no-row) to avoid leaking project existence to non-owners.
   */
  async function authorizeFileRequest(
    request: FastifyRequest<{ Params: { projectId: string }; Querystring?: { preview_token?: string } }>,
    reply: FastifyReply,
  ): Promise<ProjectContainerRow | null> {
    const { projectId } = request.params;

    const previewToken = resolvePreviewToken(request, projectId);

    if (previewToken) {
      const { valid } = verifyPreviewToken(
        previewToken,
        projectId,
        fastify.config.docker.previewTokenSecret,
      );
      if (valid) {
        const row = await fastify.containerService.getProjectContainerRow(projectId);
        if (!row) {
          void reply.status(404).send({ error: 'No sandbox container exists for this project yet' });
          return null;
        }
        return row;
      }
      // Invalid preview token → fall through to JWT path so a stale cookie
      // doesn't permanently lock a logged-in user out of their own project.
    }

    try {
      await fastify.authenticate(request, reply);
    } catch {
      void reply.status(401).send({ error: 'Authentication required' });
      return null;
    }
    if (!request.userId) {
      void reply.status(401).send({ error: 'Authentication required' });
      return null;
    }

    const row = await fastify.containerService.getProjectContainerRow(projectId);
    if (!row || row.user_id !== request.userId) {
      void reply.status(404).send({ error: 'No sandbox container exists for this project yet' });
      return null;
    }
    return row;
  }

  // A read against `readContent` failed for a legitimate, in-container reason
  // (bad path / missing file) — NOT because the container is gone. We must NOT
  // resume+retry those, or a typo'd path would needlessly relaunch a container.
  function isFilesBusinessError(err: unknown): boolean {
    const kind = (err as { kind?: string })?.kind;
    return kind === 'invalid_path' || kind === 'not_found' || kind === 'container_error';
  }

  /**
   * Run a Files operation against the project's live container, self-healing a
   * container that vanished while the DB row still says 'running'.
   *
   * Two recovery triggers:
   *   1. Up front — a 'stopped'/'failed' row is resumed before we touch Docker
   *      (the original auto-resume behaviour).
   *   2. Reactive — if the op throws an infrastructure error (a `docker exec`
   *      into a container that was reaped externally while the row stayed
   *      'running': the "code vanished after reload, no container, dev server
   *      down" bug), resume ONCE and retry against the fresh container.
   *      ResumeService already revives a 'running'-but-dead row — its health
   *      probe fails, it marks the row failed and relaunches a warm container —
   *      so this brings the preview back instead of surfacing an empty tree/504.
   *
   * Business errors (bad path, file not found) are rethrown untouched. Resume
   * errors (RESUME_IN_PROGRESS, etc.) propagate for the caller to map to HTTP.
   */
  async function runWithLiveContainer<T>(
    projectId: string,
    row: ProjectContainerRow,
    op: (containerId: string) => Promise<T>,
  ): Promise<T> {
    let current = row;
    const resumeAndRefetch = async (): Promise<void> => {
      try {
        await fastify.resumeService.resume(projectId);
      } catch (e) {
        // Re-tag resume failures so the caller maps them to 503 (resume in
        // progress / transient) rather than the 504 used for a pure read failure
        // — preserving the pre-self-heal status contract.
        throw {
          kind: 'resume_failed',
          code: (e as { code?: string })?.code,
          message: (e as { message?: string })?.message,
        };
      }
      const fresh = await fastify.containerService.getProjectContainerRow(projectId);
      if (fresh) current = fresh;
    };

    if (current.status === 'stopped' || current.status === 'failed') {
      await resumeAndRefetch();
    }

    try {
      return await op(current.container_id);
    } catch (err) {
      if (isFilesBusinessError(err)) throw err;
      fastify.log.warn(
        { err, projectId, containerId: current.container_id },
        'files_op_failed_self_healing_container',
      );
      await resumeAndRefetch();
      return await op(current.container_id);
    }
  }

  // ── GET /containers (internal) ───────────────────────────────────────────────
  fastify.get('/containers', async (request: FastifyRequest, reply: FastifyReply) => {
    const secret = request.headers['x-internal-secret'];
    if (secret !== fastify.config.internal.sharedSecret) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }

    const keys = await fastify.redis.keys('container:*');
    if (keys.length === 0) return reply.send([]);

    const rawValues = await fastify.redis.mget(...keys);
    // Parse each value defensively: one corrupt/legacy Redis entry must not 500
    // the whole list and hide every healthy container. Drop bad entries and log
    // them (with the key) so the corruption is observable instead of silent.
    const containers: ContainerState[] = [];
    rawValues.forEach((v, i) => {
      if (v === null) return;
      try {
        containers.push(JSON.parse(v) as ContainerState);
      } catch (err) {
        fastify.log.warn({ err, key: keys[i] }, 'container_state_parse_failed');
      }
    });

    return reply.send(containers);
  });

  // ── GET /containers/:projectId ───────────────────────────────────────────────
  fastify.get(
    '/containers/:projectId',
    async (
      request: FastifyRequest<{ Params: { projectId: string } }>,
      reply: FastifyReply,
    ) => {
      if (request.headers['x-internal-secret'] !== fastify.config.internal.sharedSecret) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const { projectId } = request.params;
      const state = await fastify.containerService.getState(projectId);
      if (!state) {
        return reply.status(404).send({ error: `No container state found for project ${projectId}` });
      }
      return reply.send(state);
    },
  );

  // ── DELETE /containers/:projectId ────────────────────────────────────────────
  fastify.delete(
    '/containers/:projectId',
    async (
      request: FastifyRequest<{ Params: { projectId: string } }>,
      reply: FastifyReply,
    ) => {
      if (request.headers['x-internal-secret'] !== fastify.config.internal.sharedSecret) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const { projectId } = request.params;
      const state = await fastify.containerService.getState(projectId);
      if (!state) {
        return reply.status(404).send({ error: `No container state found for project ${projectId}` });
      }
      try {
        await fastify.containerService.stopContainer(projectId);
      } catch (err) {
        fastify.log.warn({ err, projectId }, 'stop_container_failed');
        return reply.status(500).send({ error: 'Failed to stop container' });
      }
      return reply.status(204).send();
    },
  );

  // ── GET /containers/:projectId/logs ──────────────────────────────────────────
  fastify.get(
    '/containers/:projectId/logs',
    async (
      request: FastifyRequest<{ Params: { projectId: string } }>,
      reply: FastifyReply,
    ) => {
      if (request.headers['x-internal-secret'] !== fastify.config.internal.sharedSecret) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const { projectId } = request.params;
      const raw = await fastify.redis.lrange(`log:${projectId}`, 0, -1);
      // Parse each log entry defensively: a single corrupt/legacy line must not
      // 500 the logs endpoint and hide the rest of the build output. Drop bad
      // entries and log them so the skip is observable.
      const lines: BuildProgress[] = [];
      for (const v of raw) {
        try {
          lines.push(JSON.parse(v) as BuildProgress);
        } catch (err) {
          fastify.log.warn({ err, projectId }, 'build_log_parse_failed');
        }
      }
      return reply.send({ projectId, lines });
    },
  );

  // ── GET /preview/:projectId ──────────────────────────────────────────────────
  // Auth: signed preview-token bound to projectId, accepted via cookie or query.
  // Same mechanism as /proxy/:projectId/* — token is HMAC-SHA256 over
  // (projectId, userId, expiresAt) and rejected on project mismatch / expiry / bad sig.
  fastify.get(
    '/preview/:projectId',
    async (
      request: FastifyRequest<{ Params: { projectId: string } }>,
      reply: FastifyReply,
    ) => {
      const { projectId } = request.params;

      const token = resolvePreviewToken(request, projectId);

      if (!token) {
        return reply.status(401).send({ error: 'Missing preview token' });
      }

      const { valid } = verifyPreviewToken(token, projectId, fastify.config.docker.previewTokenSecret);
      if (!valid) {
        return reply.status(403).send({ error: 'Invalid or expired preview token' });
      }

      const state = await fastify.containerService.getState(projectId);
      if (!state) {
        return reply.status(404).send({ error: 'Container not found' });
      }

      // BUG A fix: a MinIO presigned URL embeds MINIO_ENDPOINT (a loopback
      // address) — handing that to the browser in prod 500s the download with
      // ERR_CONNECTION_REFUSED. Only presign when the active backend is
      // reachable from a real browser (Supabase). On MinIO, leave
      // `downloadUrl` unset; the FE falls back to streaming the zip through
      // GET /sandbox/download/:projectId (below), same pattern as the APK
      // download route.
      let downloadUrl: string | undefined;
      if (state.zipKey && fastify.config.artifactBackend !== 'minio') {
        try {
          downloadUrl = await fastify.storageService.getPresignedDownloadUrl(state.zipKey);
        } catch (err) {
          fastify.log.warn({ err, projectId }, 'Failed to generate presigned URL');
        }
      }

      return reply.send({
        projectId,
        previewUrl: state.previewUrl,
        port: state.port,
        status: state.status,
        zipKey: state.zipKey,
        downloadUrl,
      });
    },
  );

  // ── GET /download/:projectId ─────────────────────────────────────────────────
  // STREAMS the project's stored zip artifact through the authenticated API
  // rather than a presigned object-store URL — the counterpart to
  // /preview/:projectId omitting `downloadUrl` on the MinIO backend (see BUG A
  // above). Auth: Bearer JWT + ownership check, same shape as the APK
  // download route (/projects/:id/apk/download). Works regardless of
  // ARTIFACT_BACKEND, but the FE only calls it when the preview response had
  // no presigned `downloadUrl`.
  fastify.get<{ Params: { projectId: string } }>(
    '/download/:projectId',
    { preHandler: [fastify.authenticate] },
    async (
      request: FastifyRequest<{ Params: { projectId: string } }>,
      reply: FastifyReply,
    ) => {
      const { projectId } = request.params;
      const userId = request.userId!;

      const row = await fastify.containerService.getProjectContainerRow(projectId);
      if (!row || row.user_id !== userId) {
        return reply.status(404).send({ error: 'No sandbox container exists for this project yet' });
      }

      const state = await fastify.containerService.getState(projectId);
      if (!state?.zipKey) {
        return reply.status(404).send({ error: 'No artifact available for this project yet' });
      }

      const titleRow = await fastify.db.query<{ title: string | null }>(
        'SELECT title FROM workspaces WHERE id = $1 AND user_id = $2',
        [projectId, userId],
      );
      const safeName =
        (titleRow.rows[0]?.title ?? 'project').replace(/[^a-z0-9_\-. ]/gi, '-').trim() || 'project';

      try {
        const { body, contentLength } = await fastify.storageService.getArtifactStream(state.zipKey);
        void reply.header('Content-Type', 'application/zip');
        void reply.header('Content-Disposition', `attachment; filename="${safeName}.zip"`);
        if (contentLength != null) {
          void reply.header('Content-Length', String(contentLength));
        }
        return reply.send(body);
      } catch (err) {
        fastify.log.warn({ err, projectId }, 'artifact_download_stream_failed');
        return reply.status(502).send({ error: 'Failed to read artifact' });
      }
    },
  );

  // ── GET /preview-token/:projectId ───────────────────────────────────────────
  // Issues a fresh preview cookie for an authenticated project owner.
  // Called by the frontend before loading the preview iframe so that users
  // can view previews in new sessions or after the cookie has expired,
  // without needing to re-run generation.
  fastify.get<{ Params: { projectId: string } }>(
    '/preview-token/:projectId',
    async (
      request: FastifyRequest<{ Params: { projectId: string } }>,
      reply: FastifyReply,
    ) => {
      const { projectId } = request.params;

      try {
        await fastify.authenticate(request, reply);
      } catch {
        return reply.status(401).send({ error: 'Authentication required' });
      }
      if (!request.userId) {
        return reply.status(401).send({ error: 'Authentication required' });
      }

      const row = await fastify.containerService.getProjectContainerRow(projectId);
      if (!row || row.user_id !== request.userId) {
        return reply.status(404).send({ error: 'No sandbox container exists for this project' });
      }

      const ttlSeconds = fastify.config.docker.containerTtlMinutes * 60;
      const tokenExpiresAt = Date.now() + ttlSeconds * 1000;
      const token = signPreviewToken(
        projectId,
        request.userId,
        tokenExpiresAt,
        fastify.config.docker.previewTokenSecret,
      );

      // Best-effort cookie — works when the app shares the microdolphin.com
      // registrable domain. When the app is on a DIFFERENT domain (e.g. Vercel),
      // this Domain=.microdolphin.com cookie is third-party and the browser
      // blocks/partitions it, so the body token below is the path that actually
      // works (client appends ?preview_token= to the iframe URL).
      void reply.setCookie(previewCookieName(projectId), token, {
        domain: '.microdolphin.com',
        path: '/',
        maxAge: ttlSeconds,
        httpOnly: true,
        secure: true,
        sameSite: 'none',
      });

      // Return the signed token (project-bound, expiring HMAC — NOT the user
      // session) so the client can carry it in the preview iframe URL, which
      // sidesteps the cross-registrable-domain third-party-cookie block.
      return reply.status(200).send({ token, ttlSeconds, expiresAt: tokenExpiresAt });
    },
  );

  // ── WS /ws/logs/:projectId ───────────────────────────────────────────────────
  // Auth: signed preview-token bound to projectId, accepted via cookie or query.
  // Same mechanism as /proxy/:projectId/* — token is HMAC-SHA256 over
  // (projectId, userId, expiresAt) and rejected on project mismatch / expiry / bad sig.
  // On auth failure, the socket is closed with code 1008 (policy violation) BEFORE
  // any buffered log is drained or live stream is opened.
  fastify.get(
    '/ws/logs/:projectId',
    { websocket: true },
    async (
      connection: SocketStream,
      request: FastifyRequest<{ Params: { projectId: string } }>,
    ) => {
      const { projectId } = request.params;
      const ws = connection.socket;

      // Auth gate — must run before any redis read or stream open
      const token = resolvePreviewToken(request, projectId);

      if (!token) {
        ws.close(1008, 'Missing preview token');
        return;
      }
      const { valid } = verifyPreviewToken(token, projectId, fastify.config.docker.previewTokenSecret);
      if (!valid) {
        ws.close(1008, 'Invalid preview token');
        return;
      }

      // Drain buffered build-progress logs first — legacy generation-time
      // events published to `log:<projectId>`. Nothing currently publishes to
      // that key (kept for backward compatibility / future use); harmless
      // no-op today.
      try {
        const buffered = await fastify.redis.lrange(`log:${projectId}`, 0, -1);
        for (const raw of buffered) {
          if (ws.readyState === ws.OPEN) {
            ws.send(raw);
          }
        }
      } catch (err) {
        fastify.log.warn({ err, projectId }, 'Failed to read buffered logs');
      }

      const state = await fastify.containerService.getState(projectId);
      if (!state?.containerId) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: 'Container not found', timestamp: Date.now() }));
          ws.close();
        }
        return;
      }

      // Stream live dev-server logs — tails the app's own log FILES
      // (.dev.log / server/.backend.log / mobile-app/.expo-web.log) inside the
      // container rather than the container's own stdout/stderr, which the
      // generated app's dev server never writes to (see dev-log-tailer.ts for
      // why the old raw-docker-stdout feed here was always empty). Each line
      // is tagged with its source (web/backend/app) so the FE can filter.
      let closed = false;
      const abortController = new AbortController();
      ws.on('close', () => {
        closed = true;
        abortController.abort();
      });
      ws.on('error', () => {
        closed = true;
        abortController.abort();
      });

      try {
        for await (const event of tailDevLogs(fastify.docker, state.containerId, abortController.signal, fastify.log)) {
          if (closed || ws.readyState !== ws.OPEN) break;
          const frame = event.kind === 'sources' ? { frame: 'sources' as const, sources: event.sources } : event.line;
          ws.send(JSON.stringify(frame));
        }
      } catch (err) {
        fastify.log.warn({ err, projectId }, 'Error streaming dev-server logs via WebSocket');
      } finally {
        abortController.abort();
        if (ws.readyState === ws.OPEN) {
          ws.close();
        }
      }
    },
  );

  // ── GET /sandbox/:projectId/readiness ────────────────────────────────────────
  // Single-shot readiness probe. Always 200 with a `{ready, reason?}` body.
  // Frontend polls this to drive the iframe-ready UI; returns immediately
  // when the row status is stopped/destroyed (no /health probe) so the
  // client can call POST /resume explicitly.
  fastify.get<{ Params: { projectId: string } }>(
    '/:projectId/readiness',
    async (request, reply) => {
      const { projectId } = request.params;
      try {
        await fastify.authenticate(request, reply);
      } catch {
        return reply.status(401).send({ error: 'Authentication required' });
      }
      if (!request.userId) return reply.status(401).send({ error: 'Authentication required' });

      const row = await fastify.containerService.getProjectContainerRow(projectId);
      if (!row || row.user_id !== request.userId) {
        return reply.status(404).send({ error: 'No sandbox container exists for this project' });
      }
      const snap = await fastify.readinessService.checkReady(projectId);
      return reply.status(200).send(snap);
    },
  );

  // ── POST /sandbox/:projectId/resume ──────────────────────────────────────────
  // Idempotent resume. Status codes mirror the contract in resume.service.ts:
  //   200 — running (alreadyRunning or freshly resumed)
  //   202 — RESUME_IN_PROGRESS (poll)
  //   409 — CONTAINER_NOT_RESUMABLE
  //   503 — transient (RESUME_LOCK_BUSY, READINESS_TIMEOUT)
  fastify.post<{ Params: { projectId: string } }>(
    '/:projectId/resume',
    async (request, reply) => {
      const { projectId } = request.params;
      try {
        await fastify.authenticate(request, reply);
      } catch {
        return reply.status(401).send({ error: 'Authentication required' });
      }
      if (!request.userId) return reply.status(401).send({ error: 'Authentication required' });

      // Ownership gate
      const row = await fastify.containerService.getProjectContainerRow(projectId);
      if (!row || row.user_id !== request.userId) {
        return reply.status(404).send({ error: 'No sandbox container exists for this project' });
      }
      try {
        const result = await fastify.resumeService.resume(projectId);
        return reply.status(200).send(result);
      } catch (err) {
        const e = err as { code?: string; statusCode?: number; message?: string };
        return reply
          .status(e.statusCode ?? 500)
          .send({ error: { code: e.code ?? 'INTERNAL', message: e.message ?? 'resume failed' } });
      }
    },
  );

  // ── GET /files/:projectId/tree ───────────────────────────────────────────────
  // Auth: preview-token cookie/query OR JWT Bearer with matching user_id.
  // Auto-resumes a stopped container; returns 503 if resume fails; 404 if no row.
  fastify.get(
    '/files/:projectId/tree',
    async (
      request: FastifyRequest<{ Params: { projectId: string }; Querystring?: { preview_token?: string } }>,
      reply: FastifyReply,
    ) => {
      const { projectId } = request.params;

      const row = await authorizeFileRequest(request, reply);
      if (!row) return;

      try {
        // Auto-resumes a 'stopped'/'failed' row up front AND self-heals a
        // 'running' row whose container was reaped out from under it (resume +
        // retry), so a reload always lands on a live container with the code.
        const result = await runWithLiveContainer(projectId, row, (cid) =>
          fastify.filesService.listTree(cid),
        );
        await fastify.containerService.touchActivity(projectId);
        return reply.send(result);
      } catch (err) {
        const e = err as { kind?: string; code?: string };
        if (e.code === 'RESUME_IN_PROGRESS') {
          return reply.status(503).header('retry-after', '2').send({ error: 'Container is resuming; retry shortly' });
        }
        if (e.kind === 'resume_failed') {
          fastify.log.warn({ err, projectId }, 'files_tree_resume_failed');
          return reply.status(503).send({ error: 'Container resume failed' });
        }
        fastify.log.warn({ err, projectId }, 'files_tree_read_failed');
        return reply.status(504).send({ error: 'Tree read failed' });
      }
    },
  );

  // ── GET /files/:projectId/content ────────────────────────────────────────────
  // Auth: same gate as /files/.../tree (preview-token OR JWT-with-ownership).
  // ?path=<relative> required. FilesService validates the path; we map its error
  // shape onto HTTP statuses.
  fastify.get(
    '/files/:projectId/content',
    async (
      request: FastifyRequest<{ Params: { projectId: string }; Querystring: { path?: string; preview_token?: string } }>,
      reply: FastifyReply,
    ) => {
      const { projectId } = request.params;

      const row = await authorizeFileRequest(request, reply);
      if (!row) return;

      const relPath = request.query?.path;
      if (!relPath) {
        return reply.status(400).send({ error: 'Missing path query parameter' });
      }

      try {
        // Same self-heal as the tree route: resume a stopped/failed row up
        // front, and revive a 'running'-but-dead container on read failure.
        const result = await runWithLiveContainer(projectId, row, (cid) =>
          fastify.filesService.readContent(cid, relPath),
        );
        await fastify.containerService.touchActivity(projectId);
        return reply.send(result);
      } catch (err) {
        const e = err as { kind?: string; reason?: string; code?: string };
        if (e.code === 'RESUME_IN_PROGRESS') {
          return reply.status(503).header('retry-after', '2').send({ error: 'Container is resuming; retry shortly' });
        }
        if (e.kind === 'resume_failed') {
          fastify.log.warn({ err, projectId }, 'files_content_resume_failed');
          return reply.status(503).send({ error: 'Container resume failed' });
        }
        if (e.kind === 'invalid_path') {
          return reply.status(400).send({ error: 'Invalid file path', reason: e.reason });
        }
        if (e.kind === 'not_found') {
          return reply.status(404).send({ error: 'File not found' });
        }
        fastify.log.warn({ err, projectId, relPath }, 'files_content_read_failed');
        return reply.status(504).send({ error: 'Read failed' });
      }
    },
  );

  // ── GET /files/:projectId/archive ────────────────────────────────────────────
  // Auth: same gate as /files/.../tree (preview-token OR JWT-with-ownership).
  // Streams a gzipped tar of the live container's /app (excluding node_modules,
  // VCS, and build output) — every file, no size cap, unlike /content. Works
  // for a stopped/failed container (runWithLiveContainer resumes it first), so
  // the generated code is downloadable even when a pipeline failed and no
  // artifact was ever uploaded to storage.
  fastify.get(
    '/files/:projectId/archive',
    async (
      request: FastifyRequest<{ Params: { projectId: string }; Querystring?: { preview_token?: string } }>,
      reply: FastifyReply,
    ) => {
      const { projectId } = request.params;

      const row = await authorizeFileRequest(request, reply);
      if (!row) return;

      try {
        const stream = await runWithLiveContainer(projectId, row, (cid) =>
          fastify.filesService.streamArchive(cid),
        );
        await fastify.containerService.touchActivity(projectId);
        // The stream is produced AFTER any resume/self-heal, so an error mapped
        // below only fires before bytes start flowing — a mid-stream failure is
        // handled by Fastify aborting the response.
        return reply
          .header('content-type', 'application/gzip')
          .header('content-disposition', `attachment; filename="project-${projectId}.tar.gz"`)
          .header('cache-control', 'no-store')
          .send(stream);
      } catch (err) {
        const e = err as { kind?: string; code?: string };
        if (e.code === 'RESUME_IN_PROGRESS') {
          return reply.status(503).header('retry-after', '2').send({ error: 'Container is resuming; retry shortly' });
        }
        if (e.kind === 'resume_failed') {
          fastify.log.warn({ err, projectId }, 'files_archive_resume_failed');
          return reply.status(503).send({ error: 'Container resume failed' });
        }
        fastify.log.warn({ err, projectId }, 'files_archive_read_failed');
        return reply.status(504).send({ error: 'Archive failed' });
      }
    },
  );

  // ── GET /proxy/:projectId/* — HTTP GET proxy + WebSocket proxy for Vite HMR ──
  // @fastify/websocket merges both into one GET route:
  //   - WS upgrade requests  → wsHandler (Vite HMR bidirectional relay)
  //   - Regular GET requests → handler (HTTP proxy)
  // Using wsHandler (not websocket:true) so the HTTP handler is preserved.
  fastify.route({
    method: 'GET',
    url: '/proxy/:projectId/*',
    wsHandler: async (
      connection: SocketStream,
      request: FastifyRequest<{ Params: { projectId: string; '*': string } }>,
    ) => {
      const { projectId } = request.params;

      const token = resolvePreviewToken(request, projectId);

      if (!token) {
        connection.socket.close(1008, 'Missing preview token');
        return;
      }
      const { valid } = verifyPreviewToken(token, projectId, fastify.config.docker.previewTokenSecret);
      if (!valid) {
        connection.socket.close(1008, 'Invalid preview token');
        return;
      }

      const state = await fastify.containerService.getState(projectId);
      if (!state || state.status !== 'running' || !state.port) {
        connection.socket.close(1011, 'Preview not ready');
        return;
      }

      const subpath = request.params['*'] ?? '';
      const upstreamPort = resolveUpstreamPort(state, subpath);
      const { default: WebSocket } = await import('ws');
      // ADR-0001: the container's address on the sandbox network. `localhost`
      // was right only while the API was a host process reaching a published
      // port; from inside the API container it is the API itself. The fallback
      // covers the Docker Desktop escape hatch, where loopback IS correct.
      const upstreamHost = state.containerIp ?? 'localhost';
      const upstream = new WebSocket(`ws://${upstreamHost}:${upstreamPort}/${subpath}`);
      const client = connection.socket;

      upstream.on('open', () => {
        client.on('message', (data) => upstream.readyState === WebSocket.OPEN && upstream.send(data));
        upstream.on('message', (data) => client.readyState === client.OPEN && client.send(data as Buffer));
      });

      const cleanup = (): void => {
        if (upstream.readyState === WebSocket.OPEN) upstream.close();
        if (client.readyState === client.OPEN) client.close();
      };
      client.on('close', cleanup);
      upstream.on('close', cleanup);
      upstream.on('error', () => cleanup());
    },
    handler: async (
      request: FastifyRequest<{ Params: { projectId: string; '*': string } }>,
      reply: FastifyReply,
    ) => {
      const { projectId } = request.params;

      const token = resolvePreviewToken(request, projectId);

      if (!token) {
        return reply.status(401).send({ error: 'Missing preview token' });
      }

      const { valid } = verifyPreviewToken(token, projectId, fastify.config.docker.previewTokenSecret);
      if (!valid) {
        return reply.status(403).send({ error: 'Invalid or expired preview token' });
      }

      const state = await fastify.containerService.getState(projectId);

      if (!state || state.status !== 'running' || !state.port) {
        return reply.status(503).send(await buildNotReadyResponse(fastify, projectId));
      }

      const subpath = request.params['*'] ?? '';
      const upstreamPort = resolveUpstreamPort(state, subpath);
      // Forward all query params except preview_token (auth artifact, not app data)
      const forwardedQuery = Object.fromEntries(
        Object.entries(request.query as Record<string, string>).filter(([k]) => k !== 'preview_token'),
      );
      const qs = new URLSearchParams(forwardedQuery).toString();
      const targetUrl = `http://${state.containerIp ?? 'localhost'}:${upstreamPort}/${subpath}${qs ? `?${qs}` : ''}`;

      const { default: http } = await import('node:http');

      await new Promise<void>((resolve, reject) => {
        const upstream = http.request(
          targetUrl,
          {
            method: request.method,
            headers: buildProxyHeaders(
              request.headers as Record<string, string | string[] | undefined>,
              `${state.containerIp ?? 'localhost'}:${upstreamPort}`,
            ),
          },
          (upRes) => {
            const filteredHeaders = { ...upRes.headers };

            // Strip frame-blocking headers so the app renders inside our iframe
            delete filteredHeaders['x-frame-options'];

            // Override / append frame-ancestors CSP to allow only our main app
            const frameDirective = "frame-ancestors https://app.microdolphin.com 'self'";
            const existingCsp = (filteredHeaders['content-security-policy'] as string) ?? '';
            if (existingCsp) {
              filteredHeaders['content-security-policy'] = existingCsp.includes('frame-ancestors')
                ? existingCsp.replace(/frame-ancestors[^;]*(;|$)/, `${frameDirective}$1`)
                : `${existingCsp}; ${frameDirective}`;
            } else {
              filteredHeaders['content-security-policy'] = frameDirective;
            }

            reply.raw.writeHead(upRes.statusCode ?? 200, filteredHeaders);
            upRes.pipe(reply.raw);
            upRes.on('end', resolve);
            upRes.on('error', reject);
          },
        );

        upstream.on('error', (err) => {
          fastify.log.warn({ err, projectId, targetUrl }, 'proxy_upstream_error');
          if (!reply.raw.headersSent) {
            void reply.status(502).send({ error: 'Upstream error' });
          }
          reject(err);
        });

        if (request.raw.readable) {
          request.raw.pipe(upstream);
        } else {
          upstream.end();
        }
      }).catch(() => { /* already replied */ });
    },
  });

  // ── POST/PUT/PATCH/DELETE/HEAD/OPTIONS /proxy/:projectId/* ───────────────────
  // Non-GET methods share the same auth + proxy logic (no WS needed).
  fastify.route({
    method: ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
    url: '/proxy/:projectId/*',
    handler: async (
      request: FastifyRequest<{ Params: { projectId: string; '*': string } }>,
      reply: FastifyReply,
    ) => {
      const { projectId } = request.params;

      const token = resolvePreviewToken(request, projectId);

      if (!token) {
        return reply.status(401).send({ error: 'Missing preview token' });
      }

      const { valid } = verifyPreviewToken(token, projectId, fastify.config.docker.previewTokenSecret);
      if (!valid) {
        return reply.status(403).send({ error: 'Invalid or expired preview token' });
      }

      const state = await fastify.containerService.getState(projectId);
      if (!state || state.status !== 'running' || !state.port) {
        return reply.status(503).send(await buildNotReadyResponse(fastify, projectId));
      }

      const subpath = request.params['*'] ?? '';
      const upstreamPort = resolveUpstreamPort(state, subpath);
      const forwardedQuery = Object.fromEntries(
        Object.entries(request.query as Record<string, string>).filter(([k]) => k !== 'preview_token'),
      );
      const qs = new URLSearchParams(forwardedQuery).toString();
      const targetUrl = `http://${state.containerIp ?? 'localhost'}:${upstreamPort}/${subpath}${qs ? `?${qs}` : ''}`;

      const { default: http } = await import('node:http');

      await new Promise<void>((resolve, reject) => {
        const upstream = http.request(
          targetUrl,
          {
            method: request.method,
            headers: buildProxyHeaders(
              request.headers as Record<string, string | string[] | undefined>,
              `${state.containerIp ?? 'localhost'}:${upstreamPort}`,
            ),
          },
          (upRes) => {
            const filteredHeaders = { ...upRes.headers };
            delete filteredHeaders['x-frame-options'];
            const frameDirective = "frame-ancestors https://app.microdolphin.com 'self'";
            const existingCsp = (filteredHeaders['content-security-policy'] as string) ?? '';
            filteredHeaders['content-security-policy'] = existingCsp
              ? existingCsp.includes('frame-ancestors')
                ? existingCsp.replace(/frame-ancestors[^;]*(;|$)/, `${frameDirective}$1`)
                : `${existingCsp}; ${frameDirective}`
              : frameDirective;
            reply.raw.writeHead(upRes.statusCode ?? 200, filteredHeaders);
            upRes.pipe(reply.raw);
            upRes.on('end', resolve);
            upRes.on('error', reject);
          },
        );
        upstream.on('error', (err) => {
          fastify.log.warn({ err, projectId, targetUrl }, 'proxy_upstream_error');
          if (!reply.raw.headersSent) void reply.status(502).send({ error: 'Upstream error' });
          reject(err);
        });
        if (request.raw.readable) {
          request.raw.pipe(upstream);
        } else {
          upstream.end();
        }
      }).catch(() => { /* already replied */ });
    },
  });
}
