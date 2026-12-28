// The read-only workspace surface the Vessel hub uses instead of a `docker exec` per request: directory listing, file
// read, a quick text search, and terminals. Shapes are the ones the hub already decodes (apps/hub/internal/fs/agent.go,
// internal/search, internal/pty/agent.go).
//
//   GET    /file?path=           one directory level: [{ name, path, absolute, type, ignored }]
//   GET    /file/content?path=   { type: 'text', content } | { type: 'binary', content: <base64>, encoding, mimeType }
//   GET    /find?pattern=        up to 10 ripgrep matches (the hub sends anything richer through its own exec path)
//   POST   /pty                  { command?, cwd?, title? } -> PtyInfo
//   GET    /pty                  PtyInfo[]
//   PUT    /pty/:id              { size: { cols, rows } }
//   DELETE /pty/:id
//   GET    /pty/:id/connect      WebSocket: output as text frames, input as text frames; `?cursor=-1` skips the replay
//   event  pty.exited            { id, exitCode } on GET /event
import { spawn } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PtyManager } from '../pty/index.js';
import type { ServerContext } from './context.js';
import type { Instance } from './instance.js';
import type { RouteKit } from './vessel-routes.js';

interface PathQuery {
  directory?: string;
  path?: string;
  pattern?: string;
  cursor?: string;
}

/** The hub caps what it will show at 1 MiB; refusing more here keeps a huge file out of a JSON body. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const FIND_LIMIT = 10;

const createPtySchema = z.object({ command: z.string().optional(), args: z.array(z.string()).optional(), cwd: z.string().optional(), title: z.string().optional(), env: z.record(z.string(), z.string()).optional() });
const updatePtySchema = z.object({ size: z.object({ cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) }).optional(), title: z.string().optional() });

/** `rel` resolved inside `directory`, or undefined when it escapes it. A symlink is not followed here; the read below is by path. */
function inside(directory: string, rel: string | undefined): string | undefined {
  const target = path.resolve(directory, rel && rel.length > 0 ? rel : '.');
  return target === directory || target.startsWith(directory + path.sep) ? target : undefined;
}

/** Text unless it has a NUL in its first 8 KiB or is not valid UTF-8 (what `file`, git and ripgrep all approximate). */
function looksBinary(buf: Buffer): boolean {
  if (buf.subarray(0, 8192).includes(0)) return true;
  return buf.toString('utf8').includes('�') && !buf.includes(Buffer.from('�'));
}

export function registerWorkspaceRoutes(app: FastifyInstance, ctx: ServerContext, kit: RouteKit, options: { rg?: string } = {}): void {
  const { requestDirectory, sendJson, parseBody } = kit;
  const badPath = (reply: FastifyReply): FastifyReply => sendJson(reply, 400, { name: 'BadRequest', data: { message: 'path escapes the directory' } });
  const notFound = (reply: FastifyReply, what: string): FastifyReply => sendJson(reply, 404, { name: 'NotFoundError', data: { message: `${what} not found` } });

  app.get<{ Querystring: PathQuery }>('/file', async (request, reply) => {
    const directory = requestDirectory(request);
    const target = inside(directory, request.query.path);
    if (!target) return badPath(reply);
    let names;
    try {
      names = await readdir(target, { withFileTypes: true });
    } catch {
      return notFound(reply, 'directory');
    }
    const entries = names
      .map((entry) => {
        const absolute = path.join(target, entry.name);
        const isDir = entry.isDirectory();
        const rel = path.relative(directory, absolute);
        return { name: entry.name, path: isDir ? rel + path.sep : rel, absolute, type: isDir ? 'directory' : 'file', ignored: false };
      })
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
    return sendJson(reply, 200, entries);
  });

  app.get<{ Querystring: PathQuery }>('/file/content', async (request, reply) => {
    const directory = requestDirectory(request);
    const target = inside(directory, request.query.path);
    if (!target || target === directory) return badPath(reply);
    let buf: Buffer;
    try {
      const info = await stat(target);
      if (!info.isFile()) return notFound(reply, 'file');
      if (info.size > MAX_FILE_BYTES) return sendJson(reply, 413, { name: 'TooLarge', data: { message: `file is ${info.size} bytes`, size: info.size } });
      buf = await readFile(target);
    } catch {
      return notFound(reply, 'file');
    }
    // The bytes as they are on disk. The old harness trimmed text here, which cost a file its leading whitespace and
    // its final newline, and is why the hub could never use this route for an editor buffer.
    if (looksBinary(buf)) return sendJson(reply, 200, { type: 'binary', content: buf.toString('base64'), encoding: 'base64', mimeType: 'application/octet-stream' });
    return sendJson(reply, 200, { type: 'text', content: buf.toString('utf8') });
  });

  app.get<{ Querystring: PathQuery }>('/find', (request, reply) => {
    const directory = requestDirectory(request);
    const pattern = request.query.pattern;
    if (!pattern) return sendJson(reply, 400, { name: 'BadRequest', data: { message: 'pattern is required' } });
    return new Promise<FastifyReply>((resolve) => {
      const matches: unknown[] = [];
      let pending = '';
      const child = spawn(options.rg ?? 'rg', ['--no-config', '--json', '--smart-case', '--glob=!**/.git/**', '--regexp', pattern, '.'], { cwd: directory, stdio: ['ignore', 'pipe', 'ignore'] });
      const done = (status: number, body: unknown): void => resolve(sendJson(reply, status, body));
      child.on('error', () => done(503, { name: 'Unavailable', data: { message: 'ripgrep is not available' } }));
      child.stdout.on('data', (chunk: Buffer) => {
        pending += chunk.toString('utf8');
        for (let nl = pending.indexOf('\n'); nl !== -1; nl = pending.indexOf('\n')) {
          const line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          try {
            const record = JSON.parse(line) as { type?: string; data?: unknown };
            if (record.type === 'match' && matches.length < FIND_LIMIT) matches.push(record.data);
          } catch {
            // not a record
          }
          if (matches.length >= FIND_LIMIT) child.kill();
        }
      });
      child.on('close', () => done(200, matches));
    });
  });

  // ---- terminals ----
  const ptys = (instance: Instance): PtyManager =>
    instance.state('vessel.ptys', () => {
      const manager = new PtyManager({ directory: instance.directory, onExit: (id, exitCode) => ctx.bus.publish(instance.directory, 'pty.exited', { id, exitCode }) });
      instance.onDispose(() => manager.dispose());
      return manager;
    });
  const instanceOf = (request: FastifyRequest<{ Querystring: PathQuery }>): Instance => ctx.instances.get(requestDirectory(request));

  app.get<{ Querystring: PathQuery }>('/pty', (request, reply) => sendJson(reply, 200, ptys(instanceOf(request)).list()));

  app.post<{ Querystring: PathQuery }>('/pty', (request, reply) => {
    const body = parseBody(createPtySchema, request.body ?? {}, reply);
    if (!body) return reply;
    const instance = instanceOf(request);
    const cwd = body.cwd ? inside(instance.directory, body.cwd) : instance.directory;
    if (!cwd) return badPath(reply);
    return sendJson(reply, 200, ptys(instance).create({ ...body, cwd } as Parameters<PtyManager['create']>[0]));
  });

  app.put<{ Params: { id: string }; Querystring: PathQuery }>('/pty/:id', (request, reply) => {
    const body = parseBody(updatePtySchema, request.body ?? {}, reply);
    if (!body) return reply;
    const manager = ptys(instanceOf(request));
    const info = manager.get(request.params.id);
    if (!info) return notFound(reply, 'pty');
    if (body.size) manager.resize(info.id, body.size.cols, body.size.rows);
    if (body.title) info.title = body.title;
    return sendJson(reply, 200, info);
  });

  app.delete<{ Params: { id: string }; Querystring: PathQuery }>('/pty/:id', (request, reply) =>
    ptys(instanceOf(request)).remove(request.params.id) ? sendJson(reply, 200, true) : notFound(reply, 'pty'),
  );

  // The WebSocket route has to be declared inside a plugin registered AFTER the websocket plugin, or Fastify treats it as
  // a plain GET. The server's auth hook and body parser are inherited, so the socket needs the same password as HTTP.
  void app.register(websocket, { options: { maxPayload: 1024 * 1024 } });
  void app.register((scope, _opts, registered) => {
    scope.get<{ Params: { id: string }; Querystring: PathQuery }>('/pty/:id/connect', { websocket: true }, (connection, request) => {
      const socket = connection.socket;
      const manager = ptys(instanceOf(request));
      const raw = request.query.cursor;
      const cursor = raw === undefined || raw === '' || Number.isNaN(Number(raw)) ? undefined : Number(raw);
      const attached = manager.attach(
        request.params.id,
        cursor,
        (chunk) => socket.send(chunk.toString('utf8')),
        () => socket.close(1000, 'pty exited'),
      );
      if (!attached) {
        socket.close(4404, 'pty not found');
        return;
      }
      if (attached.replay.length > 0) socket.send(attached.replay.toString('utf8'));
      // one binary control frame marks the end of the replay: 0x00 + JSON
      socket.send(Buffer.from(`\0${JSON.stringify({ cursor: attached.cursor })}`), { binary: true });
      socket.on('message', (data: Buffer) => void manager.write(request.params.id, data));
      socket.on('close', attached.detach);
      socket.on('error', attached.detach);
    });
    registered();
  });
}
