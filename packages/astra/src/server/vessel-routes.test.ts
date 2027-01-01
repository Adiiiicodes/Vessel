// The routes Vessel's workbench needs on top of the core harness contract, driven through the real loop with a scripted provider.
import { afterEach, describe, expect, it } from 'vitest';
import type { MessageWithParts, ToolPart } from '../store/index.js';
import { chatSse, makeRig, miniConfig, sseResponse, until, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const text = (value: string): { type: 'text'; text: string }[] => [{ type: 'text', text: value }];
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
function scripted(steps: ChatSpec[]): (body: Record<string, unknown>) => Response {
  let index = 0;
  return (body) => {
    if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
    const next = steps[index++];
    if (!next) throw new Error('provider script exhausted');
    return sseResponse(chatSse(next));
  };
}
const QUESTIONS = [{ question: 'Which database?', header: 'Database', options: [{ label: 'Postgres', description: 'relational' }, { label: 'SQLite', description: 'a file' }] }];
/** the default sealed config hides `question` from every agent; Vessel has a person to ask */
const askingConfig = (): Record<string, unknown> => miniConfig({ permission: { edit: 'allow', bash: 'allow', question: 'allow', webfetch: 'deny', external_directory: { '*': 'deny' } } });

describe('POST /session/:id/prompt_async', () => {
  it('answers 204 at once and the turn still runs to idle; GET message?limit returns only the newest', async () => {
    rig = await makeRig({ config: miniConfig(), provider: scripted([{ text: 'first answer' }, { text: 'second answer' }]) });
    const session = await rig.createSession();
    await rig.prompt(session.id, { parts: text('one'), agent: 'build' });

    const started = await rig.post(`/session/${session.id}/prompt_async`, { parts: text('two'), agent: 'build' });
    expect(started.status).toBe(204);
    expect(started.body).toBe('');
    await until(() => rig!.events.filter((e) => e.type === 'session.idle').length >= 2, 'the async turn to go idle');

    const all = (await rig.get(`/session/${session.id}/message`)).json as MessageWithParts[];
    expect(all.map((m) => m.info.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    const last = (await rig.get(`/session/${session.id}/message?limit=1&directory=${encodeURIComponent(rig.dir)}`)).json as MessageWithParts[];
    expect(last).toHaveLength(1);
    expect(last[0]?.info.id).toBe(all[3]?.info.id);
    expect(JSON.stringify(last[0]?.parts)).toContain('second answer');
  });

  it('validates like the blocking route: bad body 400, unknown session 404', async () => {
    rig = await makeRig({ config: miniConfig(), provider: scripted([]) });
    const session = await rig.createSession();
    expect((await rig.post(`/session/${session.id}/prompt_async`, { nope: true })).status).toBe(400);
    expect((await rig.post('/session/ses_doesnotexist/prompt_async', { parts: text('x') })).status).toBe(404);
  });
});

describe('questions a person answers', () => {
  it('lists the parked question, takes the answer, and the model sees it', async () => {
    rig = await makeRig({
      config: askingConfig(),
      provider: scripted([{ tools: [{ id: 'call_q', name: 'question', args: { questions: QUESTIONS } }] }, { text: 'Using SQLite.' }]),
    });
    const session = await rig.createSession();
    expect((await rig.post(`/session/${session.id}/prompt_async`, { parts: text('set up storage'), agent: 'build' })).status).toBe(204);
    await until(() => rig!.events.some((e) => e.type === 'question.asked'), 'the question to be asked');

    const listed = (await rig.get('/question')).json as { id: string; sessionID: string; questions: unknown[] }[];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ sessionID: session.id, questions: QUESTIONS });
    const id = listed[0]!.id;

    expect((await rig.post(`/question/${id}/reply`, { answers: 'SQLite' })).status).toBe(400);
    expect((await rig.post('/question/que_unknown/reply', { answers: [['SQLite']] })).status).toBe(404);
    expect((await rig.post(`/question/${id}/reply`, { answers: [['SQLite']] })).status).toBe(200);

    await until(() => rig!.events.some((e) => e.type === 'session.idle'), 'the turn to finish');
    expect((await rig.get('/question')).json).toEqual([]);
    const replied = rig.events.find((e) => e.type === 'question.replied');
    expect(replied?.properties).toEqual({ sessionID: session.id, requestID: id, answers: [['SQLite']] });
    const tool = rig.ctx.store().listMessages(session.id).flatMap((m) => m.parts).find((p): p is ToolPart => p.type === 'tool');
    expect(tool?.state.status).toBe('completed');
    expect((tool?.state as { output?: string }).output).toContain('"Which database?"="SQLite"');
    // the second provider request carries the tool result back to the model
    expect(JSON.stringify(rig.requests.at(-1)?.body['messages'])).toContain('SQLite');
  });
});

describe('GET /permission', () => {
  it('lists a parked permission ask with what it is for, and empties once replied', async () => {
    rig = await makeRig({
      config: miniConfig({ permission: { edit: 'allow', bash: 'ask', webfetch: 'deny', external_directory: { '*': 'deny' } } }),
      provider: scripted([{ tools: [{ id: 'call_b', name: 'bash', args: { command: 'echo hi', description: 'say hi' } }] }, { text: 'done' }]),
    });
    const session = await rig.createSession();
    await rig.post(`/session/${session.id}/prompt_async`, { parts: text('say hi'), agent: 'build' });
    await until(() => rig!.events.some((e) => e.type === 'permission.asked'), 'the permission ask');

    const listed = (await rig.get('/permission')).json as { id: string; sessionID: string; permission: string; patterns: string[] }[];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ sessionID: session.id, permission: 'bash' });
    expect(listed[0]?.patterns.join(' ')).toContain('echo hi');
    // nothing internal (the ruleset, the abort signal) leaks into the listing
    expect(Object.keys(listed[0]!).sort()).toEqual(['always', 'id', 'metadata', 'patterns', 'permission', 'sessionID', 'tool']);

    expect((await rig.post(`/permission/${listed[0]!.id}/reply`, { reply: 'once' })).status).toBe(200);
    await until(() => rig!.events.some((e) => e.type === 'session.idle'), 'the turn to finish');
    expect((await rig.get('/permission')).json).toEqual([]);
  });
});

describe('diff, undo, redo', () => {
  const write = (id: string, file: string, content: string): NonNullable<ChatSpec['tools']>[number] => ({ id, name: 'write', args: { filePath: file, content } });

  it('undoes a turn to the files it found, redoes it, and reports what moved either side', async () => {
    const { readFileSync, writeFileSync, existsSync } = await import('node:fs');
    const path = await import('node:path');
    const dir = '/placeholder'; // real paths are set once the rig has made its work directory

    let step = 0;
    const turns: ChatSpec[] = [
      { tools: [write('c1', path.join(dir, 'keep.txt'), 'changed by turn one\n'), write('c2', path.join(dir, 'new.txt'), 'made by turn one\n')] },
      { text: 'turn one done' },
      { tools: [write('c3', path.join(dir, 'later.txt'), 'made by turn two\n')] },
      { text: 'turn two done' },
    ];
    rig = await makeRig({ config: miniConfig(), provider: (body) => (isTitle(body) ? sseResponse(chatSse({ text: 'T' })) : sseResponse(chatSse(turns[step++] as ChatSpec))) });
    const work = rig.dir;
    writeFileSync(path.join(work, 'keep.txt'), 'original\n');
    writeFileSync(path.join(work, '.gitignore'), 'ignored.log\n');
    for (const t of turns) for (const tool of t.tools ?? []) (tool.args as { filePath: string }).filePath = path.join(work, path.basename((tool.args as { filePath: string }).filePath));

    const session = await rig.createSession();
    const one = await rig.prompt(session.id, { parts: text('turn one'), agent: 'build' });
    expect(one.status).toBe(200);
    const firstUser = rig.ctx.store().listMessages(session.id).find((m) => m.info.role === 'user')!.info.id;
    writeFileSync(path.join(work, 'ignored.log'), 'noise the user never wrote\n');
    await rig.prompt(session.id, { parts: text('turn two'), agent: 'build' });
    expect(readFileSync(path.join(work, 'keep.txt'), 'utf8')).toBe('changed by turn one\n');

    // what the session changed since turn one arrived
    const before = (await rig.get(`/session/${session.id}/diff?messageID=${firstUser}`)).json as { file: string; status: string; additions: number; deletions: number; patch: string }[];
    expect(before.map((d) => `${d.status}:${d.file}`).sort()).toEqual(['added:later.txt', 'added:new.txt', 'modified:keep.txt']);
    const keep = before.find((d) => d.file === 'keep.txt')!;
    expect([keep.additions, keep.deletions]).toEqual([1, 1]);
    expect(keep.patch).toContain('-original');
    expect(keep.patch).toContain('+changed by turn one');

    // undo turn one (and everything after it)
    expect((await rig.post(`/session/${session.id}/revert`, { messageID: 'msg_unknown' })).status).toBe(404);
    expect((await rig.post(`/session/${session.id}/revert`, { nope: 1 })).status).toBe(400);
    expect((await rig.post(`/session/${session.id}/revert`, { messageID: firstUser })).status).toBe(200);
    expect(readFileSync(path.join(work, 'keep.txt'), 'utf8')).toBe('original\n');
    expect(existsSync(path.join(work, 'new.txt'))).toBe(false);
    expect(existsSync(path.join(work, 'later.txt'))).toBe(false);
    expect(existsSync(path.join(work, 'ignored.log'))).toBe(true); // ignored files are not the session's to undo
    // the same list is still reported while reverted: it is what the undo took away
    const during = (await rig.get(`/session/${session.id}/diff?messageID=${firstUser}`)).json as { file: string }[];
    expect(during.map((d) => d.file).sort()).toEqual(['keep.txt', 'later.txt', 'new.txt']);
    expect(rig.events.filter((e) => e.type === 'file.edited').map((e) => path.basename((e.properties as { file: string }).file))).toEqual(expect.arrayContaining(['keep.txt', 'new.txt', 'later.txt']));

    // redo
    expect((await rig.post(`/session/${session.id}/unrevert`)).status).toBe(200);
    expect(readFileSync(path.join(work, 'keep.txt'), 'utf8')).toBe('changed by turn one\n');
    expect(readFileSync(path.join(work, 'new.txt'), 'utf8')).toBe('made by turn one\n');
    expect(readFileSync(path.join(work, 'later.txt'), 'utf8')).toBe('made by turn two\n');
    expect((await rig.post(`/session/${session.id}/unrevert`)).status).toBe(409); // nothing left to redo
  });

  it('a new turn after an undo drops the undone turns from the conversation', async () => {
    const { writeFileSync } = await import('node:fs');
    const path = await import('node:path');
    let step = 0;
    let work = '';
    const turns = (): ChatSpec[] => [{ tools: [write('c1', path.join(work, 'a.txt'), 'A\n')] }, { text: 'made a' }, { text: 'fresh start' }];
    rig = await makeRig({ config: miniConfig(), provider: (body) => (isTitle(body) ? sseResponse(chatSse({ text: 'T' })) : sseResponse(chatSse(turns()[step++] as ChatSpec))) });
    work = rig.dir;
    writeFileSync(path.join(work, 'seed.txt'), 'seed\n');
    const session = await rig.createSession();
    await rig.prompt(session.id, { parts: text('make a'), agent: 'build' });
    const firstUser = rig.ctx.store().listMessages(session.id)[0]!.info.id;
    expect((await rig.post(`/session/${session.id}/revert`, { messageID: firstUser })).status).toBe(200);

    await rig.prompt(session.id, { parts: text('do something else'), agent: 'build' });
    const kept = rig.ctx.store().listMessages(session.id);
    expect(kept.map((m) => m.info.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(kept)).not.toContain('make a');
    expect(rig.events.filter((e) => e.type === 'message.removed').length).toBeGreaterThanOrEqual(2);
    // the model was not shown the undone turn
    expect(JSON.stringify(rig.requests.at(-1)?.body['messages'])).not.toContain('made a');
    expect((await rig.post(`/session/${session.id}/unrevert`)).status).toBe(409);
  });

  it('refuses to undo a busy session', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    rig = await makeRig({ config: miniConfig(), provider: async (body) => (isTitle(body) ? sseResponse(chatSse({ text: 'T' })) : (await gate, sseResponse(chatSse({ text: 'ok' })))) });
    const session = await rig.createSession();
    const running = rig.prompt(session.id, { parts: text('go'), agent: 'build' });
    await until(() => rig!.requests.some((r) => r.body['tools'] !== undefined), 'the provider call');
    const user = rig.ctx.store().listMessages(session.id)[0]!.info.id;
    expect((await rig.post(`/session/${session.id}/revert`, { messageID: user })).status).toBe(409);
    release();
    await running;
  });
});
