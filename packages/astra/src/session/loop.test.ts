// Behaviour of the session loop over HTTP with a scripted provider: joining prompts, the append lock, abort, permission
// asks, retries, provider errors, wind-down, compaction, subagents, doom loop, dispose. The captured-scenario parity
// lives in parity.test.ts.
import { afterEach, describe, expect, it } from 'vitest';
import type { BusEvent } from '../events/index.js';
import { ascending } from '../ids/index.js';
import type { AssistantMessage, MessageWithParts, ToolPart } from '../store/index.js';
import { chatSse, errorResponse, makeRig, miniConfig, sseResponse, until, type ChatSpec, type Rig } from './__fixtures__/rig.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const text = (value: string): { type: 'text'; text: string }[] => [{ type: 'text', text: value }];
const defer = (): { promise: Promise<void>; release: () => void } => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
};
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const titleResponse = (): Response => sseResponse(chatSse({ text: 'A title' }));
const stepRequests = (r: Rig): Rig['requests'] => r.requests.filter((request) => request.body['tools'] !== undefined);
const ofType = <T extends BusEvent['type']>(r: Rig, type: T): BusEvent<T>[] => r.events.filter((e): e is BusEvent<T> => e.type === type);
const bash = (id: string, command: string): NonNullable<ChatSpec['tools']>[number] => ({ id, name: 'bash', args: { command, description: command } });
const infoOf = (message: MessageWithParts | undefined): AssistantMessage => message?.info as AssistantMessage;

/** A provider that answers step requests from a script in order (title calls answered separately). */
function scripted(steps: (ChatSpec | Response | (() => Promise<ChatSpec | Response>))[]): (body: Record<string, unknown>) => Promise<Response> {
  let index = 0;
  return async (body) => {
    if (isTitle(body)) return titleResponse();
    const next = steps[index++];
    if (next === undefined) throw new Error('provider script exhausted');
    const value = typeof next === 'function' ? await next() : next;
    return value instanceof Response ? value : sseResponse(chatSse(value));
  };
}

describe('joining and ordering', () => {
  it('a prompt to a busy session joins the run and both callers get the answer to the last message', async () => {
    const gate = defer();
    rig = await makeRig({
      config: miniConfig(),
      provider: scripted([async () => (await gate.promise, { text: 'first answer' }), { text: 'second answer' }]),
    });
    const session = await rig.createSession();
    const first = ascending('msg');
    const p1 = rig.prompt(session.id, { parts: text('one'), agent: 'build', messageID: first });
    await until(() => stepRequests(rig!).length === 1, 'the first provider request');
    const second = ascending('msg'); // the host makes its ids when it sends
    const p2 = rig.prompt(session.id, { parts: text('two'), agent: 'build', messageID: second });
    await until(() => rig!.ctx.store().listMessages(session.id).filter((m) => m.info.role === 'user').length === 2, 'the second user message');
    gate.release();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(infoOf(r1.json).id).toBe(infoOf(r2.json).id);
    expect(infoOf(r1.json).parentID).toBe(second);
    expect(stepRequests(rig)).toHaveLength(2);
    const roles = rig.ctx.store().listMessages(session.id).map((m) => `${m.info.role}:${m.info.id === first || m.info.id === second ? 'u' : 'a'}`);
    expect(roles).toEqual(['user:u', 'assistant:a', 'user:u', 'assistant:a']);
    // the busy session is idle again and its status key is gone
    expect((await rig.get('/session/status')).json).toEqual({});
  });

  it('serialises user message creation and is idempotent on the host message id', async () => {
    rig = await makeRig({ config: miniConfig(), provider: scripted([]) });
    const session = await rig.createSession();
    const ids = Array.from({ length: 5 }, () => ascending('msg'));
    const calls = [...ids, ids[2] as string, ids[2] as string].map((id) => rig!.prompt(session.id, { parts: text(`note ${id}`), noReply: true, agent: 'build', messageID: id }));
    const results = await Promise.all(calls);
    expect(results.every((r) => r.status === 200 && r.json?.info.role === 'user')).toBe(true);
    const stored = rig.ctx.store().listMessages(session.id);
    expect(stored.map((m) => m.info.id)).toEqual(ids);
    // no loop ran for noReply
    expect(rig.requests).toHaveLength(0);
    expect(stored.every((m) => m.parts.length === 1)).toBe(true);
  });

  it('wind-down: a noReply message added during a run changes the next iteration, not the current one', async () => {
    const gate = defer();
    rig = await makeRig({
      config: miniConfig(),
      provider: scripted([async () => (await gate.promise, { tools: [bash('call_1', 'echo step1')] }), { text: 'wrapping up' }]),
    });
    const session = await rig.createSession();
    const first = ascending('msg');
    const p1 = rig.prompt(session.id, { parts: text('do the work'), agent: 'build', messageID: first });
    await until(() => stepRequests(rig!).length === 1, 'the first provider request');
    const winddown = ascending('msg');
    const note = await rig.prompt(session.id, { parts: text('Platform instruction: finish now'), noReply: true, agent: 'build', messageID: winddown });
    expect(note.json?.info.role).toBe('user');
    gate.release();
    const done = await p1;
    expect(infoOf(done.json).parentID).toBe(winddown);
    expect(stepRequests(rig)).toHaveLength(2);
    expect(JSON.stringify(stepRequests(rig)[1]?.body['messages'])).toContain('Platform instruction: finish now');
    expect(JSON.stringify(stepRequests(rig)[0]?.body['messages'])).not.toContain('Platform instruction');
  });
});

describe('abort', () => {
  it('stops a run in the middle of a tool: abort error on the message, idle status, tool part settled', async () => {
    rig = await makeRig({ config: miniConfig(), provider: scripted([{ tools: [bash('call_1', 'sleep 30')] }]) });
    const session = await rig.createSession();
    const turn = rig.prompt(session.id, { parts: text('sleep'), agent: 'build' });
    await until(
      () => ofType(rig!, 'message.part.updated').some((e) => (e.properties.part as ToolPart).type === 'tool' && (e.properties.part as ToolPart).state.status === 'running'),
      'the tool to run',
    );
    expect((await rig.get('/session/status')).json).toEqual({ [session.id]: { type: 'busy' } });
    const started = Date.now();
    const abort = await rig.post(`/session/${session.id}/abort`);
    expect(abort.status).toBe(200);
    const res = await turn;
    expect(Date.now() - started).toBeLessThan(2900);
    expect(res.status).toBe(200);
    expect(infoOf(res.json).error).toEqual({ name: 'MessageAbortedError', data: { message: 'Aborted' } });
    const tool = res.json?.parts.find((p): p is ToolPart => p.type === 'tool');
    expect(tool?.state.status === 'completed' || tool?.state.status === 'error').toBe(true);
    expect((await rig.get('/session/status')).json).toEqual({});

    const types = rig.events.map((e) => e.type);
    const errorAt = types.indexOf('session.error');
    expect(errorAt).toBeGreaterThan(-1);
    // session.error first, then idle, then the tool part settles, then the message is stamped
    const idleAt = rig.events.findIndex((e, i) => i > errorAt && e.type === 'session.status' && (e.properties as { status: { type: string } }).status.type === 'idle');
    expect(idleAt).toBeGreaterThan(errorAt);
    // no step-finish: the aborted step never finished
    expect(res.json?.parts.some((p) => p.type === 'step-finish')).toBe(false);
  });

  it('abort on an idle or unknown runner just reports idle', async () => {
    rig = await makeRig({ config: miniConfig(), provider: scripted([]) });
    const session = await rig.createSession();
    const res = await rig.post(`/session/${session.id}/abort`);
    expect(res.status).toBe(200);
    expect(ofType(rig, 'session.idle')).toHaveLength(1);
  });

  it('a global dispose cancels the running turn and rejects its parked asks', async () => {
    rig = await makeRig({
      config: miniConfig({ permission: { bash: 'ask', edit: 'allow', external_directory: { '*': 'deny' } } }),
      provider: scripted([{ tools: [bash('call_1', 'echo hi')] }]),
    });
    const session = await rig.createSession();
    const turn = rig.prompt(session.id, { parts: text('go'), agent: 'build' });
    await until(() => ofType(rig!, 'permission.asked').length === 1, 'the permission ask');
    const dispose = await rig.post('/global/dispose');
    expect(dispose.status).toBe(200);
    const res = await turn;
    expect(res.status).toBe(200);
    expect(infoOf(res.json).error?.name).toBe('MessageAbortedError');
    expect(rig.ctx.instances.list()).toHaveLength(0);
  });
});

describe('permissions over HTTP', () => {
  const asking = (): Record<string, unknown> => miniConfig({ permission: { bash: 'ask', edit: 'allow', external_directory: { '*': 'deny' } } });

  it('reject cascades to every pending ask of the session and ends the turn after the step', async () => {
    rig = await makeRig({ config: asking(), provider: scripted([{ tools: [bash('call_1', 'echo one'), bash('call_2', 'echo two')] }]) });
    const session = await rig.createSession();
    const turn = rig.prompt(session.id, { parts: text('two commands'), agent: 'build' });
    await until(() => ofType(rig!, 'permission.asked').length === 2, 'both permission asks');
    const [one, two] = ofType(rig, 'permission.asked').map((e) => e.properties);
    expect(one?.permission).toBe('bash');
    expect(one?.always).toEqual(['echo *']);
    expect(one?.tool?.callID).toMatch(/^call_/);
    expect((await rig.get('/session/status')).json).toEqual({ [session.id]: { type: 'busy' } });

    const reply = await rig.post(`/permission/${one?.id}/reply`, { reply: 'reject', message: 'not in this run' });
    expect(reply.status).toBe(200);
    const res = await turn;

    expect(res.status).toBe(200);
    expect(infoOf(res.json).finish).toBe('tool-calls');
    expect(stepRequests(rig)).toHaveLength(1);
    const errors = (res.json?.parts.filter((p): p is ToolPart => p.type === 'tool') ?? []).map((p) => (p.state.status === 'error' ? p.state.error : p.state.status));
    expect(errors).toEqual([
      'The user rejected permission to use this specific tool call with the following feedback: not in this run',
      'The user rejected permission to use this specific tool call.',
    ]);
    const replied = ofType(rig, 'permission.replied').map((e) => [e.properties.requestID, e.properties.reply]);
    expect(replied).toEqual([
      [one?.id, 'reject'],
      [two?.id, 'reject'],
    ]);
    // the cascaded id is gone: a late reply is the old 404
    const late = await rig.post(`/permission/${two?.id}/reply`, { reply: 'once' });
    expect(late.status).toBe(404);
    expect(JSON.parse(late.body)).toMatchObject({ _tag: 'PermissionNotFoundError', requestID: two?.id });
    expect((await rig.get('/session/status')).json).toEqual({});
  });

  it('once answers one ask, always is remembered in memory for the same pattern', async () => {
    rig = await makeRig({
      config: asking(),
      provider: scripted([{ tools: [bash('call_1', 'echo a')] }, { tools: [bash('call_2', 'echo b')] }, { text: 'done' }]),
    });
    const session = await rig.createSession();
    const turn = rig.prompt(session.id, { parts: text('run two'), agent: 'build' });
    await until(() => ofType(rig!, 'permission.asked').length === 1, 'the first ask');
    const first = ofType(rig, 'permission.asked')[0]?.properties;
    expect((await rig.post(`/permission/${first?.id}/reply`, { reply: 'always' })).status).toBe(200);
    const res = await turn;
    expect(infoOf(res.json).finish).toBe('stop');
    // `echo b` matched the remembered `echo *`: no second ask
    expect(ofType(rig, 'permission.asked')).toHaveLength(1);
    expect(stepRequests(rig)).toHaveLength(3);
    expect(await rig.post('/permission/per_nonexistent0000000000000/reply', { reply: 'once' })).toMatchObject({ status: 404 });
  });

  it('the doom loop ask has no tool reference and the old pattern and always lists', async () => {
    const same = bash('c', 'echo same');
    rig = await makeRig({
      config: miniConfig(),
      provider: scripted([{ tools: [{ ...same, id: 'call_1' }, { ...same, id: 'call_2' }, { ...same, id: 'call_3' }] }, { text: 'stopping' }]),
    });
    const session = await rig.createSession();
    const turn = rig.prompt(session.id, { parts: text('repeat'), agent: 'build' });
    await until(() => ofType(rig!, 'permission.asked').length === 1, 'the doom_loop ask');
    const ask = ofType(rig, 'permission.asked')[0]?.properties;
    expect(ask).toMatchObject({ permission: 'doom_loop', patterns: ['bash'], always: ['bash'], sessionID: session.id });
    expect(ask).not.toHaveProperty('tool');
    expect(ask?.metadata).toEqual({ tool: 'bash', input: { command: 'echo same', description: 'echo same' } });
    await rig.post(`/permission/${ask?.id}/reply`, { reply: 'once' });
    const res = await turn;
    expect(infoOf(res.json).finish).toBe('stop');
  });
});

describe('provider failures', () => {
  it.each([429, 500])('retries a %i on the same assistant message and publishes the retry status', async (status) => {
    let failed = false;
    rig = await makeRig({
      config: miniConfig(),
      provider: async (body) => {
        if (isTitle(body)) return titleResponse();
        if (!failed) {
          failed = true;
          return errorResponse(status, status === 429 ? 'Rate limit reached for requests' : 'upstream exploded');
        }
        return sseResponse(chatSse({ text: 'recovered' }));
      },
    });
    const session = await rig.createSession();
    const res = await rig.prompt(session.id, { parts: text('hi'), agent: 'build' });
    expect(res.status).toBe(200);
    expect(infoOf(res.json).error).toBeUndefined();
    expect(res.json?.parts.map((p) => p.type)).toEqual(['step-start', 'text', 'step-finish']);
    const retry = ofType(rig, 'session.status').map((e) => e.properties.status).filter((s) => s.type === 'retry');
    expect(retry).toHaveLength(1);
    expect(retry[0]).toMatchObject({ type: 'retry', attempt: 1 });
    expect((retry[0] as { message: string }).message).toMatch(status === 429 ? /Rate limit/ : /upstream exploded/);
    // one assistant message, retried in place
    expect(rig.ctx.store().listMessages(session.id).filter((m) => m.info.role === 'assistant')).toHaveLength(1);
    expect(stepRequests(rig)).toHaveLength(2);
  });

  it('an abort during the retry back-off ends the turn without an error (old harness: the interrupt was only handled inside an attempt)', async () => {
    rig = await makeRig({
      config: miniConfig(),
      provider: async (body) => (isTitle(body) ? titleResponse() : errorResponse(503, 'overloaded')),
      runtime: { sleep: (_ms, signal) => new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true })) },
    });
    const session = await rig.createSession();
    const turn = rig.prompt(session.id, { parts: text('hi'), agent: 'build' });
    await until(() => ofType(rig!, 'session.status').some((e) => e.properties.status.type === 'retry'), 'the retry status');
    expect((await rig.post(`/session/${session.id}/abort`)).status).toBe(200);
    const res = await turn;
    expect(res.status).toBe(200);
    expect(infoOf(res.json).error).toBeUndefined();
    expect(infoOf(res.json).time.completed).toBeDefined();
    expect(ofType(rig, 'session.error')).toHaveLength(0);
    expect((await rig.get('/session/status')).json).toEqual({});
  });

  it('serves the todo and children listings used by tooling', async () => {
    rig = await makeRig({ config: miniConfig(), provider: scripted([]) });
    const session = await rig.createSession();
    rig.ctx.store().setTodos(session.id, [{ content: 'a', status: 'pending', priority: 'high' }]);
    expect((await rig.get(`/session/${session.id}/todo`)).json).toEqual([{ content: 'a', status: 'pending', priority: 'high' }]);
    expect((await rig.get(`/session/${session.id}/children`)).json).toEqual([]);
  });

  it('a non-retryable provider error lands on the message and in session.error, the POST is still 200', async () => {
    rig = await makeRig({ config: miniConfig(), provider: async (body) => (isTitle(body) ? titleResponse() : errorResponse(400, 'unsupported parameter')) });
    const session = await rig.createSession();
    const res = await rig.prompt(session.id, { parts: text('hi'), agent: 'build' });
    expect(res.status).toBe(200);
    expect(infoOf(res.json).error).toMatchObject({ name: 'APIError', data: { statusCode: 400, isRetryable: false } });
    const errors = ofType(rig, 'session.error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.properties.sessionID).toBe(session.id);
    expect(ofType(rig, 'session.status').some((e) => e.properties.status.type === 'retry')).toBe(false);
    expect((await rig.get('/session/status')).json).toEqual({});
    // the failed turn left a finished message behind
    expect(infoOf(res.json).time.completed).toBeDefined();
  });

  it('a content-filter finish is an error of the turn; an empty answer just ends it', async () => {
    rig = await makeRig({
      config: miniConfig(),
      provider: scripted([{ finish: 'content_filter' }, {}]),
    });
    const session = await rig.createSession();
    const filtered = await rig.prompt(session.id, { parts: text('say something'), agent: 'build' });
    expect(infoOf(filtered.json).error).toEqual({ name: 'ContentFilterError', data: { message: "The response was blocked by the provider's content filter" } });
    expect(infoOf(filtered.json).finish).toBe('content-filter');
    expect(ofType(rig, 'session.error')).toHaveLength(1);
    const empty = await rig.prompt(session.id, { parts: text('again'), agent: 'build' });
    expect(infoOf(empty.json).finish).toBe('stop');
    expect(infoOf(empty.json).error).toBeUndefined();
    expect(empty.json?.parts.some((p) => p.type === 'text')).toBe(false);
  });

  it('an unknown agent is announced as session.error and the POST fails like a defect: 500 UnknownError', async () => {
    rig = await makeRig({ config: miniConfig(), provider: scripted([]) });
    const session = await rig.createSession();
    const res = await rig.prompt(session.id, { parts: text('hi'), agent: 'ghost' });
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body)).toMatchObject({
      name: 'UnknownError',
      data: { message: 'Unexpected server error. Check server logs for details.', ref: expect.stringMatching(/^err_[0-9a-f]{8}$/) as unknown },
    });
    expect(JSON.stringify(ofType(rig, 'session.error')[0]?.properties)).toContain('Agent not found: \\"ghost\\"');
  });
});

describe('compaction and subagents', () => {
  it('compacts when a step leaves no room, then continues the turn from the summary', async () => {
    const config = miniConfig();
    (config['provider'] as { deepseek: { models: { 'deepseek-v4-pro': { limit: unknown } } } }).deepseek.models['deepseek-v4-pro'].limit = { context: 3000, output: 500 };
    let calls = 0;
    rig = await makeRig({
      config,
      provider: async (body) => {
        if (isTitle(body)) return titleResponse();
        calls++;
        if (calls === 1) return sseResponse(chatSse({ text: 'a long answer', usage: { prompt: 2600, completion: 20 } }));
        // the summary request has no tools
        if (!body['tools']) return sseResponse(chatSse({ text: 'SUMMARY OF THE WORK', usage: { prompt: 300, completion: 10 } }));
        return sseResponse(chatSse({ text: 'all done', usage: { prompt: 400, completion: 5 } }));
      },
    });
    const session = await rig.createSession();
    const res = await rig.prompt(session.id, { parts: text('big task'), agent: 'build' });
    expect(res.status).toBe(200);
    expect(res.json?.parts.find((p) => p.type === 'text')).toMatchObject({ text: 'all done' });
    expect(calls).toBe(3);
    expect(ofType(rig, 'session.compacted')).toHaveLength(1);
    const stored = rig.ctx.store().listMessages(session.id);
    const summary = stored.find((m) => m.info.role === 'assistant' && m.info.summary === true);
    expect(summary?.info).toMatchObject({ mode: 'compaction', agent: 'compaction' });
    expect(summary?.parts.map((p) => p.type)).toEqual(['step-start', 'text', 'step-finish']);
    expect(stored.some((m) => m.parts.some((p) => p.type === 'compaction'))).toBe(true);
    // the final request sees the summary instead of the long history
    const last = stepRequests(rig).at(-1);
    expect(JSON.stringify(last?.body['messages'])).toContain('SUMMARY OF THE WORK');
  });

  it('the task tool runs a child session through the same loop and returns its last text', async () => {
    let parentID = '';
    const queues: Record<string, ChatSpec[]> = {};
    rig = await makeRig({
      config: miniConfig(),
      provider: async (body, init) => {
        if (isTitle(body)) return titleResponse();
        const sid = new Headers(init.headers as HeadersInit).get('x-session-id') ?? '';
        const queue = (queues[sid] ??= sid === parentID
          ? [{ tools: [{ id: 'call_t', name: 'task', args: { description: 'look around', prompt: 'say hi', subagent_type: 'general' } }] }, { text: 'parent done' }]
          : [{ text: 'child says hi' }]);
        const next = queue.shift();
        if (!next) throw new Error('provider script exhausted');
        return sseResponse(chatSse(next));
      },
    });
    const session = await rig.createSession();
    parentID = session.id;
    const res = await rig.prompt(session.id, { parts: text('delegate'), agent: 'build' });
    expect(res.status).toBe(200);
    expect(res.json?.parts.find((p) => p.type === 'text')).toMatchObject({ text: 'parent done' });

    const children = rig.ctx.store().listChildren(session.id);
    expect(children).toHaveLength(1);
    const child = children[0]!;
    expect(child.title).toBe('look around (@general subagent)');
    const created = ofType(rig, 'session.created').find((e) => e.properties.info.parentID === session.id);
    expect(created?.properties.sessionID).toBe(child.id);
    const tool = rig.ctx.store().listMessages(session.id).flatMap((m) => m.parts).find((p): p is ToolPart => p.type === 'tool' && p.tool === 'task');
    expect(tool?.state.status).toBe('completed');
    expect(tool?.state.status === 'completed' ? tool.state.output : '').toContain('child says hi');
    expect(tool?.state.status === 'completed' ? tool.state.output : '').toContain(`<task id="${child.id}" state="completed">`);
    // the child's step ran in the child session: its step-finish is published under the child id
    const finishes = ofType(rig, 'message.part.updated').filter((e) => e.properties.part.type === 'step-finish');
    expect(finishes.map((e) => e.properties.sessionID).sort()).toEqual([child.id, session.id, session.id].sort());
    expect(rig.ctx.store().listMessages(child.id).some((m) => m.info.role === 'assistant')).toBe(true);
  });
});

describe('over a real socket', () => {
  it('streams the turn on GET /event as `data:` frames while the blocking POST is open', async () => {
    rig = await makeRig({ config: miniConfig(), provider: scripted([{ text: 'hello there' }]) });
    await rig.app.listen({ port: 0, host: '127.0.0.1' });
    const address = rig.app.server.address();
    const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    const q = `directory=${encodeURIComponent(rig.dir)}`;

    const stream = await fetch(`${base}/event?${q}`);
    expect(stream.headers.get('content-type')).toBe('text/event-stream');
    const frames: { type: string; properties: Record<string, unknown> }[] = [];
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pump = (async (): Promise<void> => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        for (let at = buffer.indexOf('\n\n'); at !== -1; at = buffer.indexOf('\n\n')) {
          const raw = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          expect(raw.startsWith('data: ')).toBe(true);
          frames.push(JSON.parse(raw.slice(6)) as (typeof frames)[number]);
        }
      }
    })();

    const created = (await (await fetch(`${base}/session?${q}`, { method: 'POST', body: '{}' })).json()) as { id: string };
    const res = await fetch(`${base}/session/${created.id}/message?${q}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parts: text('hi'), agent: 'build' }),
    });
    expect(res.status).toBe(200);
    const answer = (await res.json()) as MessageWithParts;
    expect(answer.parts.find((p) => p.type === 'text')).toMatchObject({ text: 'hello there' });
    await until(() => frames.some((f) => f.type === 'session.idle'), 'session.idle on the stream');
    expect(frames[0]?.type).toBe('server.connected');
    const types = frames.map((f) => f.type);
    expect(types).toContain('message.part.delta');
    expect(types.indexOf('session.created')).toBeLessThan(types.indexOf('session.status'));
    await reader.cancel();
    await pump.catch(() => undefined);
  });
});
