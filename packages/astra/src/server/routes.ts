// The 12 V1 endpoints core-services calls (01 section 1.1) plus `GET /session/:id/{message,children,todo}` for tooling.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import { ConfigInvalidError, validateConfig } from '../config/index.js';
import { ForkError } from '../fork/fork.js';
import { getLog } from '../log/logger.js';
import type { SessionInfo } from '../store/index.js';
import type { ServerContext } from './context.js';
import { resolveDirectory, type Instance } from './instance.js';
import { NotImplementedError } from './runtime.js';
import { createSessionSchema, forkSchema, joinSchema, permissionReplySchema, promptSchema } from './schemas.js';
import { openEventStream, StreamSet } from './sse.js';
import { registerVesselRoutes } from './vessel-routes.js';
import { registerWorkspaceRoutes } from './vessel-workspace-routes.js';

export const HEALTH_VERSION = 'local';

interface DirQuery {
  directory?: string;
  lastEventId?: string;
}

const sendJson = (reply: FastifyReply, status: number, body: unknown): FastifyReply =>
  reply.code(status).type('application/json').send(JSON.stringify(body));

const notFound = (reply: FastifyReply, message: string): FastifyReply =>
  sendJson(reply, 404, { name: 'NotFoundError', data: { message } });

const notImplemented = (reply: FastifyReply, error: NotImplementedError): FastifyReply =>
  sendJson(reply, 501, { name: 'NotImplementedError', data: { message: error.message } });

/** Zod parse; a failure is a bare 400 (the old decoder answered 400 for any bad body or param). */
function parseBody<T>(schema: ZodType<T>, body: unknown, reply: FastifyReply): T | undefined {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  void sendJson(reply, 400, { name: 'BadRequest', data: { message: result.error.issues[0]?.message ?? 'invalid request' } });
  return undefined;
}

function requestDirectory(request: FastifyRequest<{ Querystring: DirQuery }>): string {
  const header = request.headers['x-astra-directory'];
  return resolveDirectory(request.query.directory || (typeof header === 'string' ? header : undefined));
}

function configError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ConfigInvalidError) {
    return sendJson(reply, 400, { name: 'ConfigInvalidError', data: { path: error.source, message: error.message, issues: error.issues } });
  }
  throw error;
}

export function registerRoutes(app: FastifyInstance, ctx: ServerContext, streams: StreamSet): void {
  /** Session routes run in the session's STORED directory, ignoring `?directory=` (01 section 4.2). */
  const sessionFor = (id: string, reply: FastifyReply): { session: SessionInfo; instance: Instance } | undefined => {
    if (!id.startsWith('ses')) {
      void sendJson(reply, 400, { name: 'BadRequest', data: { message: 'invalid session id' } });
      return undefined;
    }
    const session = ctx.store().getSession(id);
    if (!session) {
      void notFound(reply, `Session not found: ${id}`);
      return undefined;
    }
    return { session, instance: ctx.instances.get(session.directory) };
  };

  // ---- global ----
  app.get('/global/health', (_request, reply) => sendJson(reply, 200, { healthy: true, version: HEALTH_VERSION }));

  app.patch('/global/config', (request, reply) => {
    let patch: Record<string, unknown>;
    try {
      patch = validateConfig(request.body ?? {}, 'PATCH /global/config');
    } catch (error) {
      return configError(reply, error);
    }
    let result: { info: Record<string, unknown>; changed: boolean };
    // dispose.scoped: instances are not disposed by a config change, so pin what each one has now (see Instance.pinnedConfig).
    if (ctx.features.dispose.scoped) {
      for (const instance of ctx.instances.list()) {
        try {
          instance.pinnedConfig ??= ctx.config.get(instance.directory);
        } catch {
          // an invalid config has nothing to pin
        }
      }
    }
    try {
      result = ctx.config.updateGlobal(patch);
    } catch (error) {
      return configError(reply, error);
    }
    // Dispose runs after the response, like the old harness forking it; a changed config invalidates every instance.
    if (result.changed && !ctx.features.dispose.scoped) setImmediate(() => void ctx.instances.disposeAll().catch(() => undefined));
    return sendJson(reply, 200, result.info);
  });

  app.post<{ Querystring: DirQuery }>('/global/dispose', async (request, reply) => {
    // dispose.scoped: `?directory=` disposes that instance only; no parameter keeps the old contract (everything).
    if (ctx.features.dispose.scoped && request.query.directory) await ctx.instances.dispose(resolveDirectory(request.query.directory));
    else await ctx.instances.disposeAll();
    return sendJson(reply, 200, true);
  });

  // ---- instance config ----
  app.get<{ Querystring: DirQuery }>('/config', (request, reply) => {
    const directory = requestDirectory(request);
    ctx.instances.get(directory);
    try {
      return sendJson(reply, 200, ctx.instances.get(directory).pinnedConfig ?? ctx.config.get(directory));
    } catch (error) {
      return configError(reply, error);
    }
  });

  // ---- sessions ----
  app.post<{ Querystring: DirQuery }>('/session', (request, reply) => {
    const body = parseBody(createSessionSchema, request.body ?? {}, reply);
    if (!body) return reply;
    const instance = ctx.instances.get(requestDirectory(request));
    const input: Parameters<ReturnType<ServerContext['store']>['createSession']>[0] = { directory: instance.directory };
    if (body.parentID !== undefined) input.parentID = body.parentID;
    if (body.title !== undefined) input.title = body.title;
    if (body.agent !== undefined) input.agent = body.agent;
    if (body.model !== undefined) {
      input.model = { id: body.model.id, providerID: body.model.providerID, ...(body.model.variant !== undefined ? { variant: body.model.variant } : {}) };
    }
    if (body.metadata !== undefined) input.metadata = body.metadata;
    if (body.permission !== undefined) input.permission = body.permission;
    const info = ctx.store().createSession(input);
    ctx.bus.publish(instance.directory, 'session.created', { sessionID: info.id, info });
    return sendJson(reply, 200, info);
  });

  app.get<{ Querystring: DirQuery }>('/session/status', (request, reply) => {
    const instance = ctx.instances.get(requestDirectory(request));
    return sendJson(reply, 200, Object.fromEntries(instance.status));
  });

  app.get<{ Params: { id: string } }>('/session/:id', (request, reply) => {
    const found = sessionFor(request.params.id, reply);
    return found ? sendJson(reply, 200, found.session) : reply;
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/session/:id/message', (request, reply) => {
    const found = sessionFor(request.params.id, reply);
    if (!found) return reply;
    const all = ctx.store().listMessages(found.session.id);
    // vessel: `?limit=N` returns the N most recent (the host reads a finished turn's receipt this way)
    const limit = Number(request.query.limit);
    return sendJson(reply, 200, Number.isInteger(limit) && limit > 0 ? all.slice(-limit) : all);
  });

  app.get<{ Params: { id: string } }>('/session/:id/children', (request, reply) => {
    const found = sessionFor(request.params.id, reply);
    return found ? sendJson(reply, 200, ctx.store().listChildren(found.session.id).reverse()) /* oldest first, like the old listing */ : reply;
  });

  app.get<{ Params: { id: string } }>('/session/:id/todo', (request, reply) => {
    const found = sessionFor(request.params.id, reply);
    return found ? sendJson(reply, 200, ctx.store().getTodos(found.session.id)) : reply;
  });

  app.post<{ Params: { id: string } }>('/session/:id/message', async (request, reply) => {
    const input = parseBody(promptSchema, request.body, reply);
    if (!input) return reply;
    const found = sessionFor(request.params.id, reply);
    if (!found) return reply;
    try {
      // No abort signal is wired to the request: a client disconnect must not stop the run.
      const message = await ctx.runtime.prompt(found.instance, found.session, input);
      return sendJson(reply, 200, message);
    } catch (error) {
      if (error instanceof NotImplementedError) return notImplemented(reply, error);
      // The old harness answers a failed prompt (unknown agent or model, a crash in the loop) as a defect: 500 with
      // this body (golden agent-not-found / unknown-model). Provider failures never get here: they live on the message.
      getLog().error('prompt.failed', `prompt failed: ${error instanceof Error ? error.message : String(error)}`, { sessionID: found.session.id, ...getLog().errorFields(error) });
      return sendJson(reply, 500, {
        name: 'UnknownError',
        data: { message: 'Unexpected server error. Check server logs for details.', ref: `err_${randomBytes(4).toString('hex')}` },
      });
    }
  });

  // ---- parallel orchestration (docs/astra-rebuild/24); each answers 404 while its flag is off ----
  const orchestrate = async (id: string, reply: FastifyReply, run: (o: NonNullable<ServerContext['runtime']['orchestration']>, found: { session: SessionInfo; instance: Instance }) => unknown): Promise<FastifyReply> => {
    const found = sessionFor(id, reply);
    if (!found) return reply;
    const o = ctx.runtime.orchestration;
    if (!o) return notImplemented(reply, new NotImplementedError('orchestration'));
    try {
      return sendJson(reply, 200, await run(o, found));
    } catch (error) {
      if (!(error instanceof ForkError)) {
        getLog().error('orchestration.failed', `orchestration failed: ${error instanceof Error ? error.message : String(error)}`, { sessionID: id, ...getLog().errorFields(error) });
        throw error;
      }
      const name = error.status === 404 ? 'NotFoundError' : error.status === 422 ? 'UnprocessableError' : 'ConflictError';
      return sendJson(reply, error.status, { name, data: { code: error.code, message: error.message, ...(error.details && typeof error.details === 'object' ? error.details : {}) } });
    }
  };

  app.put<{ Params: { id: string } }>('/session/:id/workplan', (request, reply) => orchestrate(request.params.id, reply, (o, f) => o.putWorkplan(f.instance, f.session, request.body ?? {})));

  app.post<{ Params: { id: string } }>('/session/:id/fork', (request, reply) => {
    const body = parseBody(forkSchema, request.body ?? {}, reply);
    return body ? orchestrate(request.params.id, reply, (o, f) => o.fork(f.instance, f.session, body)) : reply;
  });

  app.post<{ Params: { id: string } }>('/session/:id/fork/run', (request, reply) => {
    const body = parseBody(forkSchema, request.body ?? {}, reply);
    return body ? orchestrate(request.params.id, reply, (o, f) => o.forkRun(f.instance, f.session, body)) : reply;
  });

  app.post<{ Params: { id: string } }>('/session/:id/fork/join', (request, reply) => {
    const body = parseBody(joinSchema, request.body, reply);
    return body ? orchestrate(request.params.id, reply, (o, f) => o.forkJoin(f.instance, f.session, body.forkId)) : reply;
  });

  app.post<{ Params: { id: string }; Querystring: DirQuery }>('/session/:id/abort', async (request, reply) => {
    const id = request.params.id;
    if (!id.startsWith('ses')) return sendJson(reply, 400, { name: 'BadRequest', data: { message: 'invalid session id' } });
    const session = ctx.store().getSession(id);
    const instance = ctx.instances.get(session?.directory ?? requestDirectory(request));
    try {
      await ctx.runtime.abort(instance, id);
      return sendJson(reply, 200, true);
    } catch (error) {
      if (error instanceof NotImplementedError) return notImplemented(reply, error);
      throw error;
    }
  });

  // ---- permissions and questions (unknown id => 404 in THIS directory's instance) ----
  app.post<{ Params: { requestID: string }; Querystring: DirQuery }>('/permission/:requestID/reply', async (request, reply) => {
    const body = parseBody(permissionReplySchema, request.body, reply);
    if (!body) return reply;
    const { requestID } = request.params;
    if (!requestID.startsWith('per')) return sendJson(reply, 400, { name: 'BadRequest', data: { message: 'invalid permission id' } });
    const instance = ctx.instances.get(requestDirectory(request));
    const pending = instance.pendingPermissions.get(requestID);
    if (!pending) {
      return sendJson(reply, 404, { _tag: 'PermissionNotFoundError', requestID, message: `Permission request not found: ${requestID}` });
    }
    try {
      await ctx.runtime.replyPermission(instance, pending, body);
      return sendJson(reply, 200, true);
    } catch (error) {
      if (error instanceof NotImplementedError) return notImplemented(reply, error);
      throw error;
    }
  });

  app.post<{ Params: { requestID: string }; Querystring: DirQuery }>('/question/:requestID/reject', async (request, reply) => {
    const { requestID } = request.params;
    if (!requestID.startsWith('que')) return sendJson(reply, 400, { name: 'BadRequest', data: { message: 'invalid question id' } });
    const instance = ctx.instances.get(requestDirectory(request));
    const pending = instance.pendingQuestions.get(requestID);
    if (!pending) {
      return sendJson(reply, 404, { _tag: 'QuestionNotFoundError', requestID, message: `Question request not found: ${requestID}` });
    }
    try {
      await ctx.runtime.rejectQuestion(instance, pending);
      return sendJson(reply, 200, true);
    } catch (error) {
      if (error instanceof NotImplementedError) return notImplemented(reply, error);
      throw error;
    }
  });

  registerVesselRoutes(app, ctx, { sessionFor, requestDirectory, sendJson, parseBody });
  registerWorkspaceRoutes(app, ctx, { sessionFor, requestDirectory, sendJson, parseBody });

  // ---- events ----
  app.get<{ Querystring: DirQuery }>('/event', (request, reply) => {
    const header = request.headers['last-event-id'];
    openEventStream(ctx, streams, ctx.instances.get(requestDirectory(request)), reply, (typeof header === 'string' ? header : undefined) || request.query.lastEventId);
  });
}
