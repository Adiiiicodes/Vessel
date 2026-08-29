// APK build routes — mounted under /projects (a second plugin at the same
// prefix as the project routes; the paths below don't collide with existing
// /projects endpoints).
//
//   POST /projects/:id/apk           → start a build          (202)
//   GET  /projects/:id/apk           → poll status            (200)
//   GET  /projects/:id/apk/download  → presigned apk URL      (200 JSON)
//   GET  /projects/:id/apk/logs      → tail live build output (200)
//
// All routes are authenticated and owner-checked inside ApkBuildService (which
// verifies the project belongs to the caller before doing anything). Thrown
// AppErrors carry their real status + code and surface through the app-wide
// error handler.

import type { FastifyInstance } from 'fastify';
import { ApkBuildService } from '../apk-build.service.js';
import { ApkStorage } from '../apk-storage.js';
import { ApkBuildRepository } from '../apk-build.repository.js';
import { loadApkBuildConfig } from '../apk-build.types.js';

export interface ApkBuildRoutesOptions {
  /**
   * Run the startup reconcile that fails builds a restart stranded in
   * 'building'. FALSE on the deprecated `/projects` alias: the plugin is
   * registered twice for the same handlers, and this is the one thing in it that
   * happens because of the registration rather than because of a request.
   */
  readonly reconcile?: boolean;
}

export async function apkBuildRoutes(
  fastify: FastifyInstance,
  opts: ApkBuildRoutesOptions = {},
): Promise<void> {
  // The FE's apiRequest sends `Content-Type: application/json` even on the
  // body-less POST below; the default parser rejects an empty body with that
  // header (400). Tolerate empty bodies in this plugin scope, exactly like
  // project.routes.ts does.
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

  const config = loadApkBuildConfig();
  const storage = new ApkStorage(fastify.s3, fastify.minioS3, fastify.config);
  const repo = new ApkBuildRepository(fastify.db);
  const service = new ApkBuildService(
    fastify.docker,
    storage,
    repo,
    fastify.db,
    fastify.redis,
    config,
    fastify.log,
  );

  // Best-effort startup reconcile: fail builds stranded 'building' by a restart
  // so the FE stops polling them forever. Runs once when routes register.
  if (opts.reconcile !== false) {
    void service.reconcileStuckBuilds().catch((err: unknown) => {
      fastify.log.warn({ err }, 'apk_reconcile_stuck_failed');
    });
  }

  // ─── POST /projects/:id/apk ────────────────────────────────────────────────
  fastify.post<{ Params: { id: string } }>(
    '/:id/apk',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const result = await service.startBuild(request.params.id, request.userId!);
      return reply.status(202).send(result);
    },
  );

  // ─── GET /projects/:id/apk ─────────────────────────────────────────────────
  fastify.get<{ Params: { id: string } }>(
    '/:id/apk',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const state = await service.getStatus(request.params.id, request.userId!);
      return reply.send(state);
    },
  );

  // ─── GET /projects/:id/apk/download ────────────────────────────────────────
  // STREAMS the apk bytes through the authenticated API (Bearer-checked) rather
  // than returning a presigned object-store URL. A MinIO presigned URL embeds
  // MINIO_ENDPOINT (a loopback address), so it connection-refuses from any
  // browser not on the backend host; piping through the API means the browser
  // only ever talks to the reachable API. The FE fetches this with the Bearer
  // header → Blob → object-URL download (mirrors downloadContainerArchive).
  fastify.get<{ Params: { id: string } }>(
    '/:id/apk/download',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const { body, contentLength, filename } = await service.getDownloadFile(
        request.params.id,
        request.userId!,
      );
      void reply.header('Content-Type', 'application/vnd.android.package-archive');
      void reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      if (contentLength != null) {
        void reply.header('Content-Length', String(contentLength));
      }
      return reply.send(body);
    },
  );

  // ─── GET /projects/:id/apk/logs ────────────────────────────────────────────
  fastify.get<{ Params: { id: string } }>(
    '/:id/apk/logs',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const result = await service.getLogs(request.params.id, request.userId!);
      return reply.send(result);
    },
  );
}
