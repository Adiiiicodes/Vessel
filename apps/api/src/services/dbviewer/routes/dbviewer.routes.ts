// Database-tab route handlers — live read + inline edit of a project's OWN
// Neon-branch data. Mounted under the /projects prefix (see index.ts), so the
// full paths are /projects/:id/database[...].
//
// SECURITY: every route is scoped to the authenticated project OWNER using the
// exact same ownership gate as project.routes.ts (ProjectsRepository
// .findByIdForUser → 404, never 403, so ids can't be probed). Identifier safety
// + parameterization live in the service/query-builder layers.

import type { FastifyInstance } from 'fastify';
import { AppError } from '@vessel/shared';
import { ProjectsRepository } from '../../project/project.repository.js';
import { DbViewerService } from '../dbviewer.service.js';
import type { RowRecord } from '../types.js';

/** Coerce a request-body field to a plain JSON object, or 400. */
function asRecord(value: unknown, field: string): RowRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(`Field "${field}" must be a JSON object of column values`, {
      code: 'INVALID_BODY',
      statusCode: 400,
    });
  }
  return value as RowRecord;
}

function parseIntOr(value: unknown, fallback: number): number {
  const n = typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isFinite(n) ? n : fallback;
}

export async function dbViewerRoutes(fastify: FastifyInstance): Promise<void> {
  // The frontend's apiRequest always sets Content-Type: application/json, even
  // on requests that carry no body (e.g. the GET reads). Fastify's built-in JSON
  // parser 400s an empty body under that content type — tolerate it, scoped to
  // this plugin only (mirrors project.routes.ts).
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (_req: { headers: Record<string, unknown> }, body: Buffer, done: (err: Error | null, result?: unknown) => void) => {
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

  const repo = new ProjectsRepository(fastify.db);
  const svc = new DbViewerService(fastify.config.neon, fastify.log);
  fastify.addHook('onClose', async () => {
    await svc.close();
  });

  // Ownership gate — replicated from project.routes.ts. 404 (not 403) so a
  // caller can't probe which project ids exist.
  const assertOwner = async (projectId: string, userId: string): Promise<void> => {
    const project = await repo.findByIdForUser(projectId, userId);
    if (!project) {
      throw new AppError('Project not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    }
  };

  // ─── GET /projects/:id/database ──────────────────────────────────────────
  // Cheap tab-gating signal: does this project have its own branch DB?
  fastify.get<{ Params: { id: string } }>(
    '/:id/database',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      await assertOwner(request.params.id, request.userId!);
      const hasDatabase = await svc.hasDatabase(request.params.id);
      return reply.send({ hasDatabase });
    },
  );

  // ─── GET /projects/:id/database/tables ───────────────────────────────────
  fastify.get<{ Params: { id: string } }>(
    '/:id/database/tables',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      await assertOwner(request.params.id, request.userId!);
      const result = await svc.listTables(request.params.id);
      return reply.send(result);
    },
  );

  // ─── GET /projects/:id/database/tables/:table/rows ───────────────────────
  fastify.get<{
    Params: { id: string; table: string };
    Querystring: { limit?: string; offset?: string };
  }>(
    '/:id/database/tables/:table/rows',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      await assertOwner(request.params.id, request.userId!);
      const limit = parseIntOr(request.query.limit, 50);
      const offset = parseIntOr(request.query.offset, 0);
      const result = await svc.getRows(request.params.id, request.params.table, limit, offset);
      return reply.send(result);
    },
  );

  // ─── POST /projects/:id/database/tables/:table/rows ──────────────────────
  // Insert a row. Body: { values: { column: value, ... } }
  fastify.post<{
    Params: { id: string; table: string };
    Body: { values?: unknown };
  }>(
    '/:id/database/tables/:table/rows',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      await assertOwner(request.params.id, request.userId!);
      const body = (request.body ?? {}) as { values?: unknown };
      const values = asRecord(body.values, 'values');
      const result = await svc.insertRow(request.params.id, request.params.table, values);
      return reply.status(201).send(result);
    },
  );

  // ─── PATCH /projects/:id/database/tables/:table/rows ─────────────────────
  // Update a row by primary key. Body: { pk: { pkcol: value }, values: { col: value } }
  fastify.patch<{
    Params: { id: string; table: string };
    Body: { pk?: unknown; values?: unknown };
  }>(
    '/:id/database/tables/:table/rows',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      await assertOwner(request.params.id, request.userId!);
      const body = (request.body ?? {}) as { pk?: unknown; values?: unknown };
      const pk = asRecord(body.pk, 'pk');
      const values = asRecord(body.values, 'values');
      const result = await svc.updateRow(request.params.id, request.params.table, pk, values);
      return reply.send(result);
    },
  );

  // ─── DELETE /projects/:id/database/tables/:table/rows ────────────────────
  // Delete a row by primary key. Body: { pk: { pkcol: value } }
  fastify.delete<{
    Params: { id: string; table: string };
    Body: { pk?: unknown };
  }>(
    '/:id/database/tables/:table/rows',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      await assertOwner(request.params.id, request.userId!);
      const body = (request.body ?? {}) as { pk?: unknown };
      const pk = asRecord(body.pk, 'pk');
      const result = await svc.deleteRow(request.params.id, request.params.table, pk);
      return reply.send(result);
    },
  );
}
