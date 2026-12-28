// Routes the Vessel workbench needs that core-services never called, so the clean-room harness never had them.
// Kept in one file so a sync with the upstream harness touches `routes.ts` in two places only.
//
//   POST /session/:id/prompt_async   start a turn and answer at once (an IDE turn outlives the request that began it)
//   GET  /permission                 permission asks parked in this directory
//   GET  /question                   questions parked in this directory
//   POST /question/:requestID/reply  answer one (the upstream harness could only dismiss)
//   GET  /session/:id/diff           what the session changed, per file (src/snapshot)
//   POST /session/:id/revert         undo the files to how they were when a message arrived
//   POST /session/:id/unrevert       redo
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, type ZodType } from 'zod';
import { getLog } from '../log/logger.js';
import type { SessionInfo } from '../store/index.js';
import type { ServerContext } from './context.js';
import type { Instance } from './instance.js';
import { SnapshotError, snapshotsFor } from '../snapshot/index.js';
import { promptSchema } from './schemas.js';

interface DirQuery {
  directory?: string;
}

/** The helpers `routes.ts` already has; passed in rather than exported so that file's surface does not grow. */
export interface RouteKit {
  sessionFor(id: string, reply: FastifyReply): { session: SessionInfo; instance: Instance } | undefined;
  requestDirectory(request: FastifyRequest<{ Querystring: DirQuery }>): string;
  sendJson(reply: FastifyReply, status: number, body: unknown): FastifyReply;
  parseBody<T>(schema: ZodType<T>, body: unknown, reply: FastifyReply): T | undefined;
}

/** One `string[]` of chosen option labels per question, in the order the questions were asked. */
const questionReplySchema = z.object({ answers: z.array(z.array(z.string())) });
/** `partID` is accepted and ignored: undo is per turn here, not per part. */
const revertSchema = z.object({ messageID: z.string().startsWith('msg'), partID: z.string().optional() });

export function registerVesselRoutes(app: FastifyInstance, ctx: ServerContext, kit: RouteKit): void {
  const { sessionFor, requestDirectory, sendJson, parseBody } = kit;

  app.post<{ Params: { id: string } }>('/session/:id/prompt_async', (request, reply) => {
    const input = parseBody(promptSchema, request.body, reply);
    if (!input) return reply;
    const found = sessionFor(request.params.id, reply);
    if (!found) return reply;
    // Not awaited: the turn's outcome is on the event stream and in GET /session/:id/message. A failure the blocking
    // route would answer 500 for is logged and published, so a watcher is not left waiting on a turn that never began.
    ctx.runtime.prompt(found.instance, found.session, input).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      getLog().error('prompt.failed', `async prompt failed: ${message}`, { sessionID: found.session.id, ...getLog().errorFields(error) });
      ctx.bus.publish(found.instance.directory, 'session.error', { sessionID: found.session.id, error: { name: 'UnknownError', data: { message } } });
      found.instance.setStatus(found.session.id, { type: 'idle' });
    });
    return reply.code(204).send();
  });

  app.get<{ Querystring: DirQuery }>('/permission', (request, reply) => {
    const instance = ctx.instances.get(requestDirectory(request));
    return sendJson(
      reply,
      200,
      [...instance.pendingPermissions.values()].map((p) => ({
        id: p.id,
        sessionID: p.sessionID,
        permission: p['permission'],
        patterns: p['patterns'],
        metadata: p['metadata'],
        always: p['always'],
        ...(p['tool'] ? { tool: p['tool'] } : {}),
      })),
    );
  });

  app.get<{ Querystring: DirQuery }>('/question', (request, reply) => {
    const instance = ctx.instances.get(requestDirectory(request));
    return sendJson(
      reply,
      200,
      [...instance.pendingQuestions.values()].map((q) => ({ id: q.id, sessionID: q.sessionID, questions: q['questions'] ?? [], ...(q['tool'] ? { tool: q['tool'] } : {}) })),
    );
  });

  app.post<{ Params: { requestID: string }; Querystring: DirQuery }>('/question/:requestID/reply', async (request, reply) => {
    const body = parseBody(questionReplySchema, request.body, reply);
    if (!body) return reply;
    const { requestID } = request.params;
    if (!requestID.startsWith('que')) return sendJson(reply, 400, { name: 'BadRequest', data: { message: 'invalid question id' } });
    const instance = ctx.instances.get(requestDirectory(request));
    const pending = instance.pendingQuestions.get(requestID);
    if (!pending) return sendJson(reply, 404, { _tag: 'QuestionNotFoundError', requestID, message: `Question request not found: ${requestID}` });
    if (!ctx.runtime.replyQuestion) return sendJson(reply, 501, { name: 'NotImplementedError', data: { message: 'question reply is not implemented' } });
    await ctx.runtime.replyQuestion(instance, pending, body.answers);
    return sendJson(reply, 200, true);
  });
  // ---- snapshots: diff, undo, redo ----
  const snapshots = (instance: Instance): ReturnType<typeof snapshotsFor> => snapshotsFor(instance, ctx.env.dbPath);

  app.get<{ Params: { id: string }; Querystring: { messageID?: string } }>('/session/:id/diff', async (request, reply) => {
    const found = sessionFor(request.params.id, reply);
    if (!found) return reply;
    return sendJson(reply, 200, await snapshots(found.instance).diff(found.session.id, request.query.messageID || undefined));
  });

  /** Rewriting files under a running turn would race the turn's own writes: a busy session is refused, like the old harness. */
  const undoRedo = async (id: string, reply: FastifyReply, act: (found: { session: SessionInfo; instance: Instance }) => Promise<void>): Promise<FastifyReply> => {
    const found = sessionFor(id, reply);
    if (!found) return reply;
    if (found.instance.getStatus(found.session.id).type !== 'idle') {
      return sendJson(reply, 409, { name: 'SessionBusyError', data: { message: `Session ${found.session.id} is busy` } });
    }
    try {
      await act(found);
    } catch (error) {
      if (error instanceof SnapshotError) return sendJson(reply, error.status, { name: 'SnapshotError', data: { message: error.message } });
      throw error;
    }
    // the files changed underneath every open editor: say so the way a tool write does
    for (const entry of await snapshots(found.instance).diff(found.session.id)) ctx.bus.publish(found.instance.directory, 'file.edited', { file: path.join(found.instance.directory, entry.file) });
    return sendJson(reply, 200, ctx.store().requireSession(found.session.id));
  };

  app.post<{ Params: { id: string } }>('/session/:id/revert', (request, reply) => {
    const body = parseBody(revertSchema, request.body, reply);
    return body ? undoRedo(request.params.id, reply, (f) => snapshots(f.instance).revert(f.session.id, body.messageID)) : reply;
  });

  app.post<{ Params: { id: string } }>('/session/:id/unrevert', (request, reply) => undoRedo(request.params.id, reply, (f) => snapshots(f.instance).unrevert(f.session.id)));
}
