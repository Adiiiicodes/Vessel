// The Vessel API's REAL turn driver and agent client (apps/api/src/services/controller) against this harness over a real
// socket, with a scripted provider. This is the swap's contract test: if the API and the harness stop agreeing about a
// route, an event or a credential, it fails here rather than in a container.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildOpencodeConfig } from '../../../apps/api/src/services/controller/opencode-config.js';
import { OpencodeClient } from '../../../apps/api/src/services/controller/opencode-client.js';
import { runAstraOverHttp } from '../../../apps/api/src/services/controller/session.js';
import { agentPassword, configureAgentAuth } from '../../../apps/api/src/utils/agent-auth.util.js';
import { buildServer } from '../src/server/index.js';
import { chatSse, makeRig, sseResponse, tempDir, until, type ChatSpec, type Rig } from '../src/session/__fixtures__/rig.js';

let rig: Rig | undefined;
afterEach(async () => {
  // the API client keeps sockets alive for reuse; a server that waited for them to idle out would hold each test for a minute
  rig?.app.server.closeAllConnections();
  await rig?.close();
  rig = undefined;
  configureAgentAuth('');
});

const MODEL = 'openrouter/deepseek/deepseek-chat';
const config = (): Record<string, unknown> => buildOpencodeConfig({ model: MODEL, smallModel: MODEL, plannerModel: undefined }, {}) as Record<string, unknown>;
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');

async function start(steps: (work: string) => ChatSpec[]): Promise<{ port: number; work: string }> {
  let index = 0;
  let script: ChatSpec[] = [];
  rig = await makeRig({
    config: config(),
    env: { OPENROUTER_API_KEY: 'sk-or-test' },
    provider: (body) => (isTitle(body) ? sseResponse(chatSse({ text: 'A title' })) : sseResponse(chatSse(script[index++] ?? { text: 'done' }))),
  });
  script = steps(rig.dir);
  await rig.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = rig.app.server.address();
  return { port: typeof addr === 'object' && addr ? addr.port : 0, work: rig.dir };
}

const spec = (port: number, work: string, prompt: string, extra: Record<string, unknown> = {}): Parameters<typeof runAstraOverHttp>[0] =>
  ({ host: '127.0.0.1', port, platform: 'web', projectId: 'ws-test', generationId: 'run-test', userId: 'user-test', prompt, directory: work, agent: 'build', ...extra }) as Parameters<typeof runAstraOverHttp>[0];

describe("Vessel's turn driver on this harness", { timeout: 60_000 }, () => {
  it('runs a build turn to completion: text, tokens, the file on disk, the file event, the undo anchor', async () => {
    const { port, work } = await start((dir) => [
      { tools: [{ id: 'c1', name: 'write', args: { filePath: path.join(dir, 'hello.txt'), content: 'written by the agent\n' } }], usage: { prompt: 900, completion: 40 } },
      { text: 'I created hello.txt.', usage: { prompt: 1000, completion: 12 } },
    ]);
    const stream: { name: string; data: Record<string, unknown> }[] = [];
    const result = await runAstraOverHttp(spec(port, work, 'create hello.txt', { onStream: (name: string, data: Record<string, unknown>) => stream.push({ name, data }) }));

    expect(result.errorMessage).toBeNull();
    expect(result.outcome).toBe('completed');
    expect(result.connectFailed).toBe(false);
    expect(result.text).toContain('I created hello.txt.');
    expect(readFileSync(path.join(work, 'hello.txt'), 'utf8')).toBe('written by the agent\n');
    expect(result.sessionId).toMatch(/^ses/);
    expect(result.promptMessageId).toMatch(/^msg/);
    // metered from the harness's step-finish tokens: two model calls, both counted
    expect(result.tokens.input + result.tokens.output).toBeGreaterThan(1900);
    expect(result.calls.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(stream)).toContain('hello.txt');

    // undo and redo through the API's own client, anchored on the id the driver captured
    const client = new OpencodeClient({ baseUrl: `http://127.0.0.1:${port}`, directory: work });
    const diff = await client.sessionDiff(result.sessionId as string, result.promptMessageId as string);
    expect(diff.map((d) => `${d.status}:${d.file}`)).toEqual(['added:hello.txt']);
    expect(await client.revert(result.sessionId as string, result.promptMessageId as string)).toEqual({ ok: true, status: 200 });
    expect(existsSync(path.join(work, 'hello.txt'))).toBe(false);
    expect(await client.unrevert(result.sessionId as string)).toEqual({ ok: true, status: 200 });
    expect(existsSync(path.join(work, 'hello.txt'))).toBe(true);
    // the receipt read an async turn depends on
    const last = await client.listMessages(result.sessionId as string, 1);
    expect(last).toHaveLength(1);
    expect(JSON.stringify(last[0])).toContain('I created hello.txt.');
  });

  it('parks on a question a person must answer, and finishes once the API client answers it', async () => {
    const questions = [{ question: 'Which database?', header: 'Database', options: [{ label: 'Postgres', description: 'relational' }, { label: 'SQLite', description: 'a file' }] }];
    const { port, work } = await start(() => [{ tools: [{ id: 'q1', name: 'question', args: { questions } }] }, { text: 'Going with SQLite.' }]);
    const stream: { name: string; data: Record<string, unknown> }[] = [];
    const client = new OpencodeClient({ baseUrl: `http://127.0.0.1:${port}`, directory: work });

    const running = runAstraOverHttp(spec(port, work, 'pick a database', { questionMode: 'user', onStream: (name: string, data: Record<string, unknown>) => stream.push({ name, data }) }));
    await until(() => stream.some((e) => e.name === 'question_asked'), 'the driver to surface the question');
    const pending = await client.listQuestions();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.questions?.[0]?.question).toBe('Which database?');
    expect(await client.replyQuestion(pending[0]!.id, [['SQLite']])).toBe(true);

    const result = await running;
    expect(result.errorMessage).toBeNull();
    expect(result.outcome).toBe('completed');
    expect(result.text).toContain('Going with SQLite.');
    expect(stream.some((e) => e.name === 'question_resolved')).toBe(true);
    expect(await client.listQuestions()).toEqual([]);
  });

  it('a second turn resumes the same session, as a thread does', async () => {
    const { port, work } = await start(() => [{ text: 'first' }, { text: 'second' }]);
    const one = await runAstraOverHttp(spec(port, work, 'turn one'));
    const two = await runAstraOverHttp(spec(port, work, 'turn two', { resumeSessionId: one.sessionId as string, requireResume: true }));
    expect(two.outcome).toBe('completed');
    expect(two.resumedSession).toBe(true);
    expect(two.sessionId).toBe(one.sessionId);
    expect(two.text).toContain('second');
  });
});

describe('agent credentials', () => {
  it("the API client's derived password is the one this server checks; another workspace's is refused", async () => {
    const root = tempDir('astra-auth-');
    writeFileSync(path.join(root, 'x'), '');
    configureAgentAuth('test-secret');
    const app = buildServer({
      env: { dbPath: path.join(root, 'engine', 'astra.db'), enableExa: false, globalConfigDir: path.join(root, 'global') },
      processEnv: { ASTRA_SERVER_PASSWORD: agentPassword('ws-mine') as string },
    });
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const addr = app.server.address();
      const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      expect(await new OpencodeClient({ baseUrl, directory: root, workspaceId: 'ws-mine' }).ping()).toBe(true);
      expect(await new OpencodeClient({ baseUrl, directory: root, workspaceId: 'ws-other' }).ping()).toBe(false);
      expect(await new OpencodeClient({ baseUrl, directory: root }).ping()).toBe(false);
    } finally {
      await app.close();
    }
  });
});
