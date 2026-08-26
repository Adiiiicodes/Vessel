// `/projects/:id/admin/*` — the API the hosted admin runtime talks to.
//
// The path table, the request bodies and the response shapes are FIXED by the
// built frontend: `admin-runtime/src/lib/api/types.ts` is the contract and
// `http-client.ts` lists every path. Nothing here may drift from it.
//
// AUTHENTICATION accepts two kinds of bearer, deliberately:
//   • a platform access token — the dashboard uses it to ask "should I show the
//     Site admin button?" and to mint the handoff link;
//   • a scoped admin token (aud 'admin', scope project:<id>) — what the runtime
//     holds; it is useless on any other project and useless on every other route
//     in this API, because the platform's own `authenticate` rejects it.
//
// ERRORS are emitted as `{ code, message }` at the top level (what the runtime's
// http-client reads) AND nested under `error` (the platform's own shape), so both
// clients see a correct code. See the note in this plugin's error handler.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, UnauthorizedError } from '@vessel/shared';
import { verifyAccessToken } from '../../auth/utils/jwt.util.js';
import { AdminPanelService, type AdminContext } from '../admin-panel.service.js';
import {
  signAdminHandoffToken,
  signAdminSessionToken,
  verifyAdminToken,
} from '../admin-token.js';
import { buildAdminPanelUrl } from '../../../utils/preview-url.util.js';
import { CAP } from '../entitlement.js';
import { AdminDbService } from '../db/admin-db.service.js';
import type { RowRecord } from '../db/types.js';

/** Redis marker that burns a handoff token after its first exchange. */
const handoffUsedKey = (jti: string): string => `admin:handoff:used:${jti}`;

interface ProjectParams {
  id: string;
}

export async function adminPanelRoutes(fastify: FastifyInstance): Promise<void> {
  // The frontend's apiRequest always sets Content-Type: application/json, even on
  // requests with no body; Fastify's built-in parser 400s that. Tolerated here
  // only, exactly as dbviewer.routes.ts and project.routes.ts do.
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

  // The runtime reads `code` and `message` from the TOP level of an error body
  // (admin-runtime/src/lib/api/http-client.ts), while core-services' global
  // handler nests them under `error`. Emitting BOTH keeps this API's contract
  // without changing the platform-wide shape for every other route.
  fastify.setErrorHandler((err, request, reply) => {
    const status = err instanceof AppError ? err.statusCode : ((err as { statusCode?: number }).statusCode ?? 500);
    const code =
      err instanceof AppError ? err.code : ((err as { code?: string }).code ?? 'INTERNAL_ERROR');
    const message = status >= 500 ? 'An unexpected error occurred' : err.message;
    if (status >= 500) request.log.error({ err }, 'admin_panel_error');
    else request.log.warn({ err, code }, 'admin_panel_rejected');
    return reply.status(status).send({ code, message, error: { code, message } });
  });

  const service = new AdminPanelService({
    db: fastify.db,
    neon: fastify.config.neon,
    preview: {
      hostSuffix: fastify.config.preview.hostSuffix,
      publicScheme: fastify.config.preview.publicScheme,
    },
    planFeatures: fastify.planFeatures,
    log: fastify.log,
  });
  // Own connection pair (NeonDsnResolver + PgPoolManager) for the DB-management
  // surface — the same classes `service` above uses, constructed independently,
  // exactly as `AdminPanelService` and `DbViewerService` already each construct
  // their own rather than sharing a singleton. See admin-db.service.ts's header.
  const dbService = new AdminDbService(fastify.config.neon, fastify.log);
  fastify.addHook('onClose', async () => {
    await service.close();
    await dbService.close();
  });

  const runtimeKey = fastify.config.adminPanel.runtimeKey.trim();

  /**
   * Optional shared secret distinguishing the hosted runtime from a random client.
   * Defence in depth, never the authentication itself: it is only enforced when
   * configured AND presented, so the dashboard (which carries a platform token and
   * no key) keeps working.
   */
  const assertRuntimeKey = (request: FastifyRequest): void => {
    if (!runtimeKey) return;
    const presented = request.headers['x-admin-runtime-key'];
    if (presented !== undefined && presented !== runtimeKey) {
      throw new UnauthorizedError('Invalid admin runtime key');
    }
  };

  /**
   * Identity for one admin request: a platform access token OR an admin token
   * scoped to THIS project. A revoked platform token is rejected the same way the
   * auth plugin rejects it.
   */
  const identify = async (request: FastifyRequest, projectId: string): Promise<string> => {
    assertRuntimeKey(request);
    const header = request.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing or invalid authorization header');
    }
    const token = header.slice(7);

    try {
      const admin = await verifyAdminToken(token, 'admin', projectId);
      return admin.sub;
    } catch {
      /* not an admin token — try the platform token below */
    }
    try {
      const payload = await verifyAccessToken(token);
      if (payload.jti && (await fastify.redis.get(`revoked:${payload.jti}`))) {
        throw new UnauthorizedError('Token has been revoked');
      }
      return payload.sub;
    } catch (err) {
      if (err instanceof UnauthorizedError) throw err;
      throw new UnauthorizedError('Invalid or expired token');
    }
  };

  /** The whole gate: identity → ownership (404) → plan (403). */
  const gate = async (request: FastifyRequest<{ Params: ProjectParams }>): Promise<AdminContext> => {
    const projectId = request.params.id;
    const userId = await identify(request, projectId);
    return service.authorize(projectId, userId);
  };

  /**
   * The DB-management gate: the base gate, PLUS `db.manage`. `capabilitiesForPlan`
   * only grants that capability to a project that actually has its own database
   * (entitlement.ts's header explains why), so its absence here — for any caller
   * that already cleared the base gate, i.e. a paid tier — means exactly one
   * thing: no database. 404, per the spec ("projects without a DB: /admin/db/*
   * returns 404 NOT_FOUND"), never the 403 a missing capability would otherwise
   * suggest.
   */
  const dbGate = async (request: FastifyRequest<{ Params: ProjectParams }>): Promise<AdminContext> => {
    const ctx = await gate(request);
    if (!ctx.capabilities.includes(CAP.DB_MANAGE)) {
      throw new AppError('This app has no database, so it has no database to manage', {
        code: 'NOT_FOUND',
        statusCode: 404,
      });
    }
    return ctx;
  };

  /** Coerce a request-body field to a plain JSON object, or 400 VALIDATION_FAILED. */
  const asRecord = (value: unknown, field: string): RowRecord => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new AppError(`Field "${field}" must be a JSON object of column values`, {
        code: 'VALIDATION_FAILED',
        statusCode: 400,
      });
    }
    return value as RowRecord;
  };

  // ─── POST /projects/:id/admin/session ────────────────────────────────────
  // Mints the single-use handoff link the dashboard opens. Platform token only —
  // an admin token cannot mint another one.
  fastify.post<{ Params: ProjectParams }>('/:id/admin/session', async (request, reply) => {
    const ctx = await gate(request);
    if (!(await service.isProvisioned(ctx))) {
      // Fail fast, before a handoff link is even minted — the alternative is the
      // dashboard opening the runtime and the user staring at its "Not found".
      throw new AppError('This project was not generated with an admin panel', {
        code: 'NOT_PROVISIONED',
        statusCode: 409,
        details: { projectId: ctx.projectId },
      });
    }
    const handoff = signAdminHandoffToken(ctx.userId, ctx.projectId);
    // STABLE per-project host (`admin-<id>.<preview-suffix>`) when the preview
    // wildcard is configured — this is what the user can bookmark. The handoff
    // rides it as `?token=`; the runtime burns the token and strips it from the
    // URL, leaving exactly `panelUrl` in the address bar.
    const panelUrl = buildAdminPanelUrl(
      ctx.projectId,
      fastify.config.preview,
      fastify.config.adminPanel.runtimeUrl,
    );
    const sharedBase = fastify.config.adminPanel.runtimeUrl.replace(/\/+$/, '');
    const sharedPath = `/p/${encodeURIComponent(ctx.projectId)}`;
    // `url` is the ONE-SHOT link the dashboard navigates to and MUST keep its
    // existing shape for older frontends. It now prefers the per-project host so
    // a user who bookmarks straight from the address bar gets the stable URL.
    const target = panelUrl ?? `${sharedBase}${sharedPath}`;
    return reply.send({
      url: `${target}${target.includes('?') ? '&' : '?'}token=${encodeURIComponent(handoff.token)}`,
      // The bookmarkable address, token-free. Null when neither a preview suffix
      // nor ADMIN_RUNTIME_URL is configured (local dev) — the dashboard then just
      // doesn't offer a "copy link".
      panelUrl,
      expiresAt: handoff.expiresAt,
      project: ctx.project,
      tier: ctx.plan.tier,
    });
  });

  // ─── POST /projects/:id/admin/auth/verify ────────────────────────────────
  // The runtime exchanges the handoff token for a scoped session token. The
  // handoff is burned here, so a link that leaks into a log or a history entry is
  // already spent.
  fastify.post<{ Params: ProjectParams; Body: { token?: unknown } }>(
    '/:id/admin/auth/verify',
    async (request, reply) => {
      assertRuntimeKey(request);
      const projectId = request.params.id;
      const body = (request.body ?? {}) as { token?: unknown };
      const raw = typeof body.token === 'string' ? body.token : '';
      if (!raw) throw new UnauthorizedError('Missing handoff token');

      let userId: string;
      try {
        const handoff = await verifyAdminToken(raw, 'admin-handoff', projectId);
        const burnt = await fastify.redis.set(
          handoffUsedKey(handoff.jti),
          '1',
          'EX',
          Math.max(fastify.config.adminPanel.handoffTtlS * 2, 120),
          'NX',
        );
        if (burnt === null) throw new UnauthorizedError('This link has already been used');
        userId = handoff.sub;
      } catch (err) {
        if (err instanceof UnauthorizedError) throw err;
        // Not a handoff token. A platform access token is accepted so the
        // dashboard can open the panel directly, and a still-valid admin token
        // simply re-verifies (the runtime re-checks on every render).
        userId = await identify(request, projectId);
      }

      const ctx = await service.authorize(projectId, userId);
      const session = signAdminSessionToken(ctx.userId, ctx.projectId, ctx.plan.tier);
      return reply.send({
        ok: true,
        tier: ctx.plan.tier,
        userId: ctx.userId,
        project: ctx.project,
        session: { token: session.token, expiresAt: session.expiresAt },
      });
    },
  );

  // ─── GET /projects/:id/admin/entitlement ─────────────────────────────────
  fastify.get<{ Params: ProjectParams }>('/:id/admin/entitlement', async (request, reply) => {
    const ctx = await gate(request);
    // `enabled` is the plan gate (unchanged); `provisioned` is the NEW, separate
    // signal — false means this specific project was generated without an admin
    // panel, so the dashboard should show/disable the button accordingly instead
    // of sending the user into a dead end.
    const provisioned = await service.isProvisioned(ctx);
    return reply.send({
      enabled: true,
      provisioned,
      tier: ctx.plan.tier,
      capabilities: ctx.capabilities,
      project: ctx.project,
      // The stable, bookmarkable panel address. Surfaced here — not only on the
      // mint — so the dashboard can SHOW and copy the URL without spending a
      // single-use handoff just to learn it. Null when unprovisioned or when no
      // preview suffix / runtime URL is configured.
      panelUrl: provisioned
        ? buildAdminPanelUrl(
            ctx.projectId,
            fastify.config.preview,
            fastify.config.adminPanel.runtimeUrl,
          )
        : null,
    });
  });

  // ─── GET /projects/:id/admin/manifest ────────────────────────────────────
  fastify.get<{ Params: ProjectParams }>('/:id/admin/manifest', async (request, reply) => {
    const ctx = await gate(request);
    return reply.send(await service.getManifest(ctx));
  });

  // ─── GET /projects/:id/admin/content ─────────────────────────────────────
  fastify.get<{ Params: ProjectParams }>('/:id/admin/content', async (request, reply) => {
    const ctx = await gate(request);
    return reply.send(await service.getContent(ctx));
  });

  // ─── PUT /projects/:id/admin/content ─────────────────────────────────────
  fastify.put<{ Params: ProjectParams; Body: { changes?: unknown } }>(
    '/:id/admin/content',
    async (request, reply) => {
      const ctx = await gate(request);
      const body = (request.body ?? {}) as { changes?: unknown };
      const result = await service.saveDraft(ctx, body.changes);
      return reply.send({ ok: true, draft: result.draft, updatedAt: result.updatedAt });
    },
  );

  // ─── POST /projects/:id/admin/publish ────────────────────────────────────
  fastify.post<{ Params: ProjectParams; Body: { label?: unknown } }>(
    '/:id/admin/publish',
    async (request, reply) => {
      const ctx = await gate(request);
      const body = (request.body ?? {}) as { label?: unknown };
      return reply.send({ ok: true, version: await service.publish(ctx, body.label) });
    },
  );

  // ─── GET /projects/:id/admin/versions ────────────────────────────────────
  fastify.get<{ Params: ProjectParams }>('/:id/admin/versions', async (request, reply) => {
    const ctx = await gate(request);
    return reply.send(await service.listVersions(ctx));
  });

  // ─── POST /projects/:id/admin/rollback ───────────────────────────────────
  fastify.post<{ Params: ProjectParams; Body: { version?: unknown } }>(
    '/:id/admin/rollback',
    async (request, reply) => {
      const ctx = await gate(request);
      const body = (request.body ?? {}) as { version?: unknown };
      const result = await service.rollback(ctx, body.version);
      return reply.send({ ok: true, liveVersion: result.liveVersion, draft: result.draft });
    },
  );

  // ─── Database management ──────────────────────────────────────────────────
  // Browse and CRUD every table in the app's OWN database via schema
  // introspection — gated on `db.manage` (see `dbGate` above), never charged a
  // credit. See services/admin-panel/db/ for the introspection/identifier/query
  // layers this thinly wraps.

  // ─── GET /projects/:id/admin/db/schema ────────────────────────────────────
  fastify.get<{ Params: ProjectParams }>('/:id/admin/db/schema', async (request, reply) => {
    const ctx = await dbGate(request);
    return reply.send(await dbService.getSchema(ctx.projectId));
  });

  // ─── GET /projects/:id/admin/db/tables/:table/rows ────────────────────────
  fastify.get<{
    Params: ProjectParams & { table: string };
    Querystring: { limit?: string; offset?: string; sort?: string; dir?: string; q?: string };
  }>('/:id/admin/db/tables/:table/rows', async (request, reply) => {
    const ctx = await dbGate(request);
    const result = await dbService.getRows(ctx.projectId, request.params.table, request.query);
    return reply.send(result);
  });

  // ─── POST /projects/:id/admin/db/tables/:table/rows ───────────────────────
  // Insert a row. Body: { values: { column: value, ... } }
  fastify.post<{
    Params: ProjectParams & { table: string };
    Body: { values?: unknown };
  }>('/:id/admin/db/tables/:table/rows', async (request, reply) => {
    const ctx = await dbGate(request);
    const body = (request.body ?? {}) as { values?: unknown };
    const values = asRecord(body.values, 'values');
    const result = await dbService.insertRow(ctx.projectId, request.params.table, values);
    return reply.send({ ok: true, row: result.row });
  });

  // ─── PATCH /projects/:id/admin/db/tables/:table/rows ──────────────────────
  // Update a row by primary key. Body: { pk: { pkcol: value }, values: { col: value } }
  fastify.patch<{
    Params: ProjectParams & { table: string };
    Body: { pk?: unknown; values?: unknown };
  }>('/:id/admin/db/tables/:table/rows', async (request, reply) => {
    const ctx = await dbGate(request);
    const body = (request.body ?? {}) as { pk?: unknown; values?: unknown };
    const pk = asRecord(body.pk, 'pk');
    const values = asRecord(body.values, 'values');
    const result = await dbService.updateRow(ctx.projectId, request.params.table, pk, values);
    return reply.send({ ok: true, row: result.row });
  });

  // ─── DELETE /projects/:id/admin/db/tables/:table/rows ─────────────────────
  // Delete a row by primary key. Body: { pk: { pkcol: value } }
  fastify.delete<{
    Params: ProjectParams & { table: string };
    Body: { pk?: unknown };
  }>('/:id/admin/db/tables/:table/rows', async (request, reply) => {
    const ctx = await dbGate(request);
    const body = (request.body ?? {}) as { pk?: unknown };
    const pk = asRecord(body.pk, 'pk');
    await dbService.deleteRow(ctx.projectId, request.params.table, pk);
    return reply.send({ ok: true });
  });
}
