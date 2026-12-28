import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AstraEnv } from '../config/index.js';
import { EventBus, type BusEvent } from '../events/index.js';
import { newMessageId, newPermissionId, newQuestionId } from '../ids/index.js';
import { openStore, type MessageWithParts, type Store } from '../store/index.js';
import { buildServer, resolveDirectory, type ServerOptions, type SessionRuntime } from './index.js';

let dir: string;
let apps: FastifyInstance[] = [];
let stores: Store[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'astra-server-'));
});

afterEach(async () => {
  for (const app of apps) await app.close();
  for (const store of stores) store.close();
  apps = [];
  stores = [];
  rmSync(dir, { recursive: true, force: true });
});

const baseEnv = (extra: Partial<AstraEnv> = {}): AstraEnv => ({
  dbPath: join(dir, 'engine', 'astra.db'),
  enableExa: false,
  globalConfigDir: join(dir, 'global'),
  ...extra,
});

function server(opts: ServerOptions = {}, env: Partial<AstraEnv> = {}): FastifyInstance {
  const app = buildServer({ env: baseEnv(env), processEnv: {}, ...opts });
  apps.push(app);
  return app;
}

function withStore(opts: ServerOptions = {}, env: Partial<AstraEnv> = {}): { app: FastifyInstance; store: Store } {
  const { store } = openStore(join(dir, 'test.db'));
  stores.push(store);
  return { app: server({ store, ...opts }, env), store };
}

const json = <T>(body: string): T => JSON.parse(body) as T;

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  return `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
}

/** Read an SSE response until `done` is satisfied by the accumulated text (or time out). */
async function readUntil(res: Response, done: (text: string) => boolean, ms = 3000): Promise<string> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + ms;
  while (!done(text) && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 200))]);
    if (chunk.value) text += decoder.decode(chunk.value);
    else if (chunk.done && text.length > 0 && done(text)) break;
  }
  reader.releaseLock();
  return text;
}

const frames = (text: string): { id: string; type: string; properties: Record<string, unknown> }[] =>
  text
    .split('\n\n')
    .filter(Boolean)
    .map((f) => {
      expect(f.startsWith('data: ')).toBe(true);
      expect(f).not.toContain('event:');
      return JSON.parse(f.slice(6)) as { id: string; type: string; properties: Record<string, unknown> };
    });

describe('global and config routes', () => {
  it('answers health with healthy and a string version', async () => {
    const res = await server().inject({ url: '/global/health' });
    expect(res.statusCode).toBe(200);
    expect(json(res.body)).toEqual({ healthy: true, version: 'local' });
  });

  it('answers GET /config on a fresh boot quickly without touching the store', async () => {
    const app = server({}, { configContent: JSON.stringify({ model: 'deepseek/x' }) });
    const started = Date.now();
    const res = await app.inject({ url: '/config' });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(res.statusCode).toBe(200);
    expect(json<{ model: string }>(res.body).model).toBe('deepseek/x');
    expect(existsSync(join(dir, 'engine'))).toBe(false);
  });

  it('answers GET /config 400 for an invalid limit.output, while health stays 200', async () => {
    const bad = { provider: { deepseek: { models: { m: { limit: { context: 100, output: 'lots' } } } } } };
    const app = server({}, { configContent: JSON.stringify(bad) });
    const res = await app.inject({ url: '/config?directory=/app' });
    expect(res.statusCode).toBe(400);
    expect(json<{ name: string }>(res.body).name).toBe('ConfigInvalidError');
    expect((await app.inject({ url: '/global/health' })).statusCode).toBe(200);
  });

  it('PATCH /global/config registers a model; GET /config sees it after dispose', async () => {
    const app = server({}, { configContent: JSON.stringify({ model: 'a/b' }) });
    expect(json<{ provider?: unknown }>((await app.inject({ url: '/config' })).body).provider).toBeUndefined();
    const patch = { provider: { deepseek: { models: { v4: { limit: { context: 10, output: 5 } } } } } };
    const res = await app.inject({ method: 'PATCH', url: '/global/config', payload: patch });
    expect(res.statusCode).toBe(200);
    expect(json(res.body)).toMatchObject(patch);
    const disposed = await app.inject({ method: 'POST', url: '/global/dispose', headers: { 'content-type': 'application/json', accept: 'application/json' } });
    expect(disposed.statusCode).toBe(200);
    expect(json(disposed.body)).toBe(true);
    const cfg = json<{ provider: { deepseek: { models: Record<string, unknown> } } }>((await app.inject({ url: '/config' })).body);
    expect(cfg.provider.deepseek.models['v4']).toBeDefined();
  });

  it('PATCH /global/config rejects an invalid body with 400', async () => {
    const res = await server().inject({ method: 'PATCH', url: '/global/config', payload: { bogus: 1 } });
    expect(res.statusCode).toBe(400);
  });

  it('accepts an empty body with a JSON content-type and rejects malformed JSON', async () => {
    const app = server();
    const empty = await app.inject({ method: 'POST', url: '/global/dispose', headers: { 'content-type': 'application/json' } });
    expect(empty.statusCode).toBe(200);
    const broken = await app.inject({ method: 'PATCH', url: '/global/config', headers: { 'content-type': 'application/json' }, payload: '{nope' });
    expect(broken.statusCode).toBe(400);
  });
});

describe('session routes', () => {
  it('creates sessions from {} or an empty body and fetches them; unknown ids are 404', async () => {
    const { app } = withStore();
    const a = await app.inject({ method: 'POST', url: '/session?directory=/work/a', payload: '{}', headers: { 'content-type': 'application/json' } });
    const b = await app.inject({ method: 'POST', url: '/session?directory=/work/a', headers: { 'content-type': 'application/json' } });
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    const info = json<{ id: string; directory: string; projectID: string; title: string; version: string }>(a.body);
    expect(info.id).toMatch(/^ses_/);
    expect(info.directory).toBe(resolveDirectory('/work/a'));
    expect(info).toMatchObject({ projectID: 'global', version: 'local' });
    expect(info.title).toMatch(/^New session - /);

    // GET ignores ?directory (the host probes with /app while dual-lane sessions live elsewhere)
    const got = await app.inject({ url: `/session/${info.id}?directory=/somewhere/else` });
    expect(got.statusCode).toBe(200);
    expect(json<{ id: string }>(got.body).id).toBe(info.id);

    const missing = await app.inject({ url: '/session/ses_doesnotexist' });
    expect(missing.statusCode).toBe(404);
    expect(json(missing.body)).toEqual({ name: 'NotFoundError', data: { message: 'Session not found: ses_doesnotexist' } });
    expect((await app.inject({ url: '/session/bogus' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/session', payload: { parentID: 5 } })).statusCode).toBe(400);
  });

  it('publishes session.created located in the instance directory', async () => {
    const bus = new EventBus();
    const seen: BusEvent[] = [];
    bus.subscribe((e) => seen.push(e));
    const { app } = withStore({ bus });
    const res = await app.inject({ method: 'POST', url: '/session?directory=/work/a', payload: {} });
    const info = json<{ id: string }>(res.body);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'session.created', location: { directory: resolveDirectory('/work/a') } });
    expect(seen[0]?.properties).toMatchObject({ sessionID: info.id, info: { id: info.id } });
  });

  it('serves GET /session/status per directory with missing == idle', async () => {
    const { app } = withStore();
    expect(json((await app.inject({ url: '/session/status?directory=/d1' })).body)).toEqual({});
    app.astra.instances.get(resolveDirectory('/d1')).setStatus('ses_a', { type: 'busy' });
    app.astra.instances.get(resolveDirectory('/d1')).setStatus('ses_b', { type: 'retry', attempt: 1, message: 'x', next: 5 });
    expect(json((await app.inject({ url: '/session/status?directory=/d1' })).body)).toEqual({
      ses_a: { type: 'busy' },
      ses_b: { type: 'retry', attempt: 1, message: 'x', next: 5 },
    });
    expect(json((await app.inject({ url: '/session/status?directory=/d2' })).body)).toEqual({});
    app.astra.instances.get(resolveDirectory('/d1')).setStatus('ses_a', { type: 'idle' });
    expect(Object.keys(json((await app.inject({ url: '/session/status?directory=/d1' })).body))).toEqual(['ses_b']);
  });

  it('setStatus publishes status, then idle, in that order', () => {
    const bus = new EventBus();
    const types: string[] = [];
    bus.subscribe((e) => types.push(e.type));
    const { app } = withStore({ bus });
    const instance = app.astra.instances.get(resolveDirectory('/d'));
    instance.setStatus('ses_a', { type: 'busy' });
    instance.setStatus('ses_a', { type: 'idle' });
    expect(types).toEqual(['session.status', 'session.status', 'session.idle']);
  });
});

describe('prompt, abort, permission and question routes', () => {
  async function createSession(app: FastifyInstance, directory = '/work/a'): Promise<string> {
    const res = await app.inject({ method: 'POST', url: `/session?directory=${directory}`, payload: {} });
    return json<{ id: string }>(res.body).id;
  }
  const body = { parts: [{ type: 'text', text: 'hi' }] };

  it('delegates to a stub runtime that answers 501', async () => {
    const { app } = withStore();
    const id = await createSession(app);
    expect((await app.inject({ method: 'POST', url: `/session/${id}/message`, payload: body })).statusCode).toBe(501);
    expect((await app.inject({ method: 'POST', url: `/session/${id}/abort`, payload: {} })).statusCode).toBe(501);
  });

  it('validates the prompt body and session before running anything', async () => {
    const { app } = withStore();
    const id = await createSession(app);
    expect((await app.inject({ method: 'POST', url: `/session/${id}/message`, payload: { parts: [{ type: 'nope' }] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/session/${id}/message`, payload: { parts: [], messageID: 'x1' } })).statusCode).toBe(400);
    const missing = await app.inject({ method: 'POST', url: '/session/ses_nope/message', payload: body });
    expect(missing.statusCode).toBe(404);
  });

  it('runs the runtime in the stored directory, returns its message, and maps a thrown failure to the old 500 UnknownError defect body', async () => {
    const seen: { directory: string; text: string; messageID?: string | undefined }[] = [];
    let fail = false;
    const runtime: SessionRuntime = {
      prompt: (instance, session, input) => {
        if (fail) return Promise.reject(new Error('provider exploded'));
        seen.push({ directory: instance.directory, text: input.parts[0]?.type === 'text' ? input.parts[0].text : '', messageID: input.messageID });
        const message: MessageWithParts = {
          info: {
            id: newMessageId(), sessionID: session.id, role: 'assistant', parentID: input.messageID ?? 'msg_x', time: { created: 1 },
            modelID: 'm', providerID: 'p', mode: 'build', agent: 'build', path: { cwd: '/', root: '/' }, cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          },
          parts: [],
        };
        return Promise.resolve(message);
      },
      abort: () => Promise.resolve(),
      replyPermission: () => Promise.resolve(),
      rejectQuestion: () => Promise.resolve(),
      disposeInstance: () => Promise.resolve(),
    };
    const { app } = withStore({ runtime });
    const id = await createSession(app, '/work/a');
    const messageID = newMessageId();
    const ok = await app.inject({ method: 'POST', url: `/session/${id}/message?directory=/work/OTHER`, payload: { ...body, messageID } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toContain('application/json');
    expect(json<{ info: { role: string } }>(ok.body).info.role).toBe('assistant');
    expect(seen).toEqual([{ directory: resolveDirectory('/work/a'), text: 'hi', messageID }]);

    fail = true;
    const bad = await app.inject({ method: 'POST', url: `/session/${id}/message`, payload: body });
    expect(bad.statusCode).toBe(500);
    expect(json<{ name: string; data: { ref: string } }>(bad.body)).toMatchObject({ name: 'UnknownError', data: { ref: expect.stringMatching(/^err_[0-9a-f]{8}$/) as unknown } });

    expect((await app.inject({ method: 'POST', url: `/session/${id}/abort`, payload: {} })).body).toBe('true');
  });

  it('accepts prompts larger than the default 1 MiB body limit', async () => {
    const { app } = withStore({ runtime: { ...okRuntime() } });
    const id = await createSession(app);
    const big = { parts: [{ type: 'text', text: 'x'.repeat(3 * 1024 * 1024) }] };
    expect((await app.inject({ method: 'POST', url: `/session/${id}/message`, payload: big })).statusCode).toBe(200);
  });

  function okRuntime(): SessionRuntime {
    return {
      prompt: (_i, session) => Promise.resolve({ info: { id: 'msg_1', sessionID: session.id, role: 'user', time: { created: 1 }, agent: 'build', model: { providerID: 'p', modelID: 'm' } }, parts: [] }),
      abort: () => Promise.resolve(),
      replyPermission: () => Promise.resolve(),
      rejectQuestion: () => Promise.resolve(),
      disposeInstance: () => Promise.resolve(),
    };
  }

  it('answers 404 for unknown permission and question ids and settles known ones through the runtime', async () => {
    const calls: string[] = [];
    const runtime: SessionRuntime = {
      ...okRuntime(),
      replyPermission: (instance, request, reply) => {
        calls.push(`${request.id}:${reply.reply}`);
        instance.pendingPermissions.delete(request.id);
        return Promise.resolve();
      },
      rejectQuestion: (_instance, request) => {
        calls.push(`q:${request.id}`);
        return Promise.resolve();
      },
    };
    const { app } = withStore({ runtime });
    const per = newPermissionId();
    const que = newQuestionId();
    expect((await app.inject({ method: 'POST', url: `/permission/${per}/reply?directory=/d`, payload: { reply: 'once' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/question/${que}/reject?directory=/d`, payload: {} })).statusCode).toBe(404);

    app.astra.instances.get(resolveDirectory('/d')).pendingPermissions.set(per, { id: per, sessionID: 'ses_a' });
    app.astra.instances.get(resolveDirectory('/d')).pendingQuestions.set(que, { id: que, sessionID: 'ses_a' });
    // instances are per directory: another directory does not see the ask
    expect((await app.inject({ method: 'POST', url: `/permission/${per}/reply?directory=/other`, payload: { reply: 'once' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/permission/${per}/reply?directory=/d`, payload: { reply: 'maybe' } })).statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: `/permission/${per}/reply?directory=/d`, payload: { reply: 'reject', message: 'no' } });
    expect(ok.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/question/${que}/reject?directory=/d`, headers: { 'content-type': 'application/json' } })).statusCode).toBe(200);
    expect(calls).toEqual([`${per}:reject`, `q:${que}`]);
  });
});

describe('GET /event (real socket)', () => {
  it('sends server.connected first, filters by directory, drops locationless events, no event: lines', async () => {
    const { app } = withStore();
    const base = await listen(app);
    const res = await fetch(`${base}/event?directory=/work/a`);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const bus = app.astra.bus;
    const mine = resolveDirectory('/work/a');
    bus.publish(resolveDirectory('/work/b'), 'session.idle', { sessionID: 'ses_other' });
    bus.emit({ id: 'evt_nolocation', type: 'file.edited', properties: { file: '/x' } });
    bus.publish(mine, 'file.edited', { file: '/work/a/x.ts' });
    bus.publish(mine, 'session.idle', { sessionID: 'ses_mine' });
    const text = await readUntil(res, (t) => t.includes('ses_mine'));
    await res.body?.cancel();
    const got = frames(text);
    expect(got.map((f) => f.type)).toEqual(['server.connected', 'file.edited', 'session.idle']);
    expect(got[0]?.id).toMatch(/^evt_/);
    expect(got[1]?.properties).toEqual({ file: '/work/a/x.ts' });
    expect(text).not.toContain('ses_other');
  });

  it('does not replay events published before the connection', async () => {
    const { app } = withStore();
    const base = await listen(app);
    app.astra.bus.publish(resolveDirectory('/work/a'), 'session.idle', { sessionID: 'ses_early' });
    const res = await fetch(`${base}/event?directory=/work/a`);
    app.astra.bus.publish(resolveDirectory('/work/a'), 'session.idle', { sessionID: 'ses_late' });
    const text = await readUntil(res, (t) => t.includes('ses_late'));
    await res.body?.cancel();
    expect(text).not.toContain('ses_early');
  });

  it('emits heartbeats at the configured period', async () => {
    const { app } = withStore({ heartbeatMs: 40 });
    const base = await listen(app);
    const res = await fetch(`${base}/event`);
    const text = await readUntil(res, (t) => (t.match(/server\.heartbeat/g) ?? []).length >= 2);
    await res.body?.cancel();
    expect(frames(text).map((f) => f.type).slice(0, 3)).toEqual(['server.connected', 'server.heartbeat', 'server.heartbeat']);
  });

  it('POST /global/dispose sends server.instance.disposed and ends the stream', async () => {
    const { app } = withStore();
    const base = await listen(app);
    const res = await fetch(`${base}/event?directory=/work/a`);
    // make sure the stream is registered before disposing
    const first = await readUntil(res, (t) => t.includes('server.connected'));
    expect(first).toContain('server.connected');
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const disposeRes = await fetch(`${base}/global/dispose`, { method: 'POST', headers: { 'content-type': 'application/json' } });
    expect(disposeRes.status).toBe(200);
    let text = '';
    const decoder = new TextDecoder();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    const last = frames(text).at(-1);
    expect(last).toMatchObject({ type: 'server.instance.disposed', properties: { directory: resolveDirectory('/work/a') } });
  });

  it('dispose rejects pending asks via onDispose hooks and calls the runtime', async () => {
    const disposed: string[] = [];
    const runtime: SessionRuntime = {
      prompt: () => Promise.reject(new Error('unused')),
      abort: () => Promise.resolve(),
      replyPermission: () => Promise.resolve(),
      rejectQuestion: () => Promise.resolve(),
      disposeInstance: (instance) => {
        disposed.push(`runtime:${instance.directory}`);
        return Promise.resolve();
      },
    };
    const { app } = withStore({ runtime });
    const instance = app.astra.instances.get(resolveDirectory('/work/a'));
    instance.onDispose(() => {
      disposed.push('hook');
    });
    instance.pendingPermissions.set('per_1', { id: 'per_1', sessionID: 'ses_a' });
    await app.inject({ method: 'POST', url: '/global/dispose', payload: {} });
    expect(disposed).toEqual(['hook', `runtime:${resolveDirectory('/work/a')}`]);
    // a fresh instance is empty
    expect(app.astra.instances.get(resolveDirectory('/work/a')).pendingPermissions.size).toBe(0);
  });

  it('closes the server even while an SSE connection is open', async () => {
    const { store } = { store: openStore(join(dir, 'close.db')).store };
    stores.push(store);
    const app = buildServer({ env: baseEnv(), processEnv: {}, store });
    const base = await listen(app);
    const res = await fetch(`${base}/event`);
    await readUntil(res, (t) => t.includes('server.connected'));
    await expect(app.close()).resolves.toBeUndefined();
  });
});
