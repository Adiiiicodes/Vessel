// Store publishing routes.
//
// Two plugins register at two prefixes (see ./index.ts):
//   /store     — account-level connection management + the public privacy policy
//   /projects  — everything scoped to one project
//
// Every authenticated route is guarded by BOTH `fastify.authenticate` and
// `fastify.requirePlanFeature('has_store_publishing')`: publishing is a paid
// feature, and per ADR-0007 the enforcement is server-side on every call, not a
// hidden button. The frontend keys off the 403 `PLAN_FEATURE_REQUIRED` code to
// unmount the panel — the same contract the admin panel already uses.
//
// Owner checks live inside StorePublishingService, which resolves the project
// against `projects` before doing anything.

import type { FastifyInstance } from 'fastify';
import { AppError } from '@vessel/shared';
import type { StorePublishingService } from '../store-publishing.service.js';
import type { StorePlatform, StoreTrack } from '../store-publishing.types.js';

const VALID_TRACKS: StoreTrack[] = ['internal', 'alpha', 'beta', 'production'];

function parsePlatform(value: string): StorePlatform {
  if (value === 'play' || value === 'appstore') return value;
  throw new AppError(`Unknown store "${value}"`, {
    code: 'STORE_PLATFORM_UNKNOWN',
    statusCode: 400,
  });
}

function parseTrack(value: unknown): StoreTrack | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && (VALID_TRACKS as string[]).includes(value)) {
    return value as StoreTrack;
  }
  throw new AppError(`Track must be one of: ${VALID_TRACKS.join(', ')}`, {
    code: 'STORE_TRACK_INVALID',
    statusCode: 400,
  });
}

/**
 * Tolerate a body-less POST. The FE's apiRequest always sends
 * `Content-Type: application/json`, and the default parser 400s an empty body
 * with that header — the same workaround project.routes.ts and
 * apk-build.routes.ts already apply in their own plugin scope.
 */
function tolerateEmptyJsonBody(fastify: FastifyInstance): void {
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
}

// ─── /store ──────────────────────────────────────────────────────────────────

export function storeAccountRoutes(
  fastify: FastifyInstance,
  service: StorePublishingService,
): void {
  tolerateEmptyJsonBody(fastify);

  const guarded = {
    preHandler: [fastify.authenticate, fastify.requirePlanFeature('has_store_publishing')],
  };

  // GET /store/connections/:platform
  fastify.get<{ Params: { platform: string } }>(
    '/connections/:platform',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      return reply.send(await service.getConnection(request.userId!, platform));
    },
  );

  // POST /store/connections/:platform — upload the service-account JSON.
  fastify.post<{ Params: { platform: string }; Body: { credentials?: string } }>(
    '/connections/:platform',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      const credentials = request.body?.credentials;
      if (typeof credentials !== 'string' || !credentials.trim()) {
        throw new AppError('Upload the service-account JSON key file', {
          code: 'STORE_CREDENTIALS_MISSING',
          statusCode: 400,
        });
      }
      const result = await service.connect(request.userId!, platform, credentials);
      return reply.status(201).send(result);
    },
  );

  // PATCH /store/connections/:platform — the account facts the API cannot expose.
  fastify.patch<{
    Params: { platform: string };
    Body: { accountType?: string; accountCreatedAt?: string | null };
  }>('/connections/:platform', guarded, async (request, reply) => {
    const platform = parsePlatform(request.params.platform);
    const accountType = request.body?.accountType;
    if (accountType !== 'personal' && accountType !== 'organization') {
      throw new AppError('accountType must be "personal" or "organization"', {
        code: 'STORE_ACCOUNT_TYPE_INVALID',
        statusCode: 400,
      });
    }
    return reply.send(
      await service.setAccountDetails(request.userId!, platform, {
        accountType,
        accountCreatedAt: request.body?.accountCreatedAt ?? null,
      }),
    );
  });

  // DELETE /store/connections/:platform
  fastify.delete<{ Params: { platform: string } }>(
    '/connections/:platform',
    guarded,
    async (request, reply) => {
      await service.disconnect(request.userId!, parsePlatform(request.params.platform));
      return reply.status(204).send();
    },
  );

  // GET /store/p/:projectId/privacy — PUBLIC, deliberately unauthenticated.
  //
  // Play requires a live, publicly accessible, non-PDF privacy policy URL: no
  // login wall, no geo-block. A reviewer (and any user) must be able to open this
  // in a browser with no credentials, so this route has no auth preHandler by
  // design. It exposes only the generated policy text — never project data.
  fastify.get<{ Params: { projectId: string } }>(
    '/p/:projectId/privacy',
    async (request, reply) => {
      const html = await service.renderPrivacyPolicy(request.params.projectId);
      void reply.header('Content-Type', 'text/html; charset=utf-8');
      void reply.header('Cache-Control', 'public, max-age=300');
      return reply.send(html);
    },
  );
}

// ─── /projects/:id/store/:platform ───────────────────────────────────────────

export function storeProjectRoutes(
  fastify: FastifyInstance,
  service: StorePublishingService,
): void {
  tolerateEmptyJsonBody(fastify);

  const guarded = {
    preHandler: [fastify.authenticate, fastify.requirePlanFeature('has_store_publishing')],
  };

  type ProjectParams = { id: string; platform: string };

  // GET /projects/:id/store/:platform — everything the publish panel needs.
  fastify.get<{ Params: ProjectParams }>(
    '/:id/store/:platform',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      return reply.send(await service.getStatus(request.params.id, request.userId!, platform));
    },
  );

  // POST /projects/:id/store/:platform/setup
  fastify.post<{ Params: ProjectParams; Body: { packageName?: string } }>(
    '/:id/store/:platform/setup',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      const packageName = request.body?.packageName;
      const result = await service.setupApp(
        request.params.id,
        request.userId!,
        platform,
        packageName === undefined ? {} : { packageName },
      );
      return reply.status(201).send(result);
    },
  );

  // POST /projects/:id/store/:platform/verify — did the manual console step land?
  fastify.post<{ Params: ProjectParams }>(
    '/:id/store/:platform/verify',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      return reply.send(await service.verifySetup(request.params.id, request.userId!, platform));
    },
  );

  // GET /projects/:id/store/:platform/listing
  fastify.get<{ Params: ProjectParams }>(
    '/:id/store/:platform/listing',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      return reply.send(await service.getListing(request.params.id, request.userId!, platform));
    },
  );

  // PUT /projects/:id/store/:platform/listing
  fastify.put<{
    Params: ProjectParams;
    Body: {
      title?: string;
      shortDescription?: string;
      fullDescription?: string;
      contactEmail?: string;
      category?: string;
      iconKey?: string;
      featureGraphicKey?: string;
      screenshotKeys?: string[];
    };
  }>('/:id/store/:platform/listing', guarded, async (request, reply) => {
    const platform = parsePlatform(request.params.platform);
    return reply.send(
      await service.saveListing(request.params.id, request.userId!, platform, request.body ?? {}),
    );
  });

  // GET /projects/:id/store/:platform/audit — run the pre-submission checks.
  fastify.get<{ Params: ProjectParams }>(
    '/:id/store/:platform/audit',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      return reply.send(await service.runAudit(request.params.id, request.userId!, platform));
    },
  );

  // POST /projects/:id/store/:platform/submit
  fastify.post<{ Params: ProjectParams; Body: { track?: string } }>(
    '/:id/store/:platform/submit',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      const track = parseTrack(request.body?.track);
      const result = await service.submit(
        request.params.id,
        request.userId!,
        platform,
        track === undefined ? {} : { track },
      );
      return reply.status(202).send(result);
    },
  );

  // POST /projects/:id/store/:platform/promote
  fastify.post<{ Params: ProjectParams; Body: { track?: string } }>(
    '/:id/store/:platform/promote',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      const track = parseTrack(request.body?.track);
      if (!track) {
        throw new AppError('Specify the track to promote to', {
          code: 'STORE_TRACK_REQUIRED',
          statusCode: 400,
        });
      }
      return reply.send(
        await service.promote(request.params.id, request.userId!, platform, track),
      );
    },
  );

  // GET /projects/:id/store/:platform/submissions
  fastify.get<{ Params: ProjectParams }>(
    '/:id/store/:platform/submissions',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      return reply.send(
        await service.listSubmissions(request.params.id, request.userId!, platform),
      );
    },
  );

  // GET /projects/:id/store/:platform/logs — tail the live build output.
  fastify.get<{ Params: ProjectParams }>(
    '/:id/store/:platform/logs',
    guarded,
    async (request, reply) => {
      const platform = parsePlatform(request.params.platform);
      return reply.send(await service.getLogs(request.params.id, request.userId!, platform));
    },
  );
}
