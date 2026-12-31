// The Vessel API's REAL turn driver and agent client (apps/api/src/services/controller) against this harness over a real
// socket, with a scripted provider. This is the swap's contract test: if the API and the harness stop agreeing about a
// route, an event or a credential, it fails here rather than in a container.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildOpencodeConfig } from '../../../apps/api/src/services/controller/opencode-config.js';
import { OpencodeClient } from '../../../apps/api/src/services/controller/opencode-client.js';
import { runAstraOverHttp } from '../../../apps/api/src/services/controller/session.js';
import { WRITE_PROGRESS_TOOLS } from '../../../apps/api/src/services/controller/turn-liveness.js';
import { agentPassword, configureAgentAuth } from '../../../apps/api/src/utils/agent-auth.util.js';
import { buildServer } from '../src/server/index.js';
import { chatSse, makeRig, sseResponse, tempDir, until, type ChatSpec, type Rig } from '../src/session/__fixtures__/rig.js';

// The API client hands its long-turn calls an Agent from the `undici` PACKAGE (6.x) as `dispatcher`. Node's built-in fetch
// only accepts that while it bundles undici 6 too (Node 20/22, what the API image runs); from Node 24 it rejects the old
// handler API ("invalid onError method") before a byte is sent. Route those calls through the package's own fetch so this
// test runs on any local Node. ponytail: drop once apps/api moves to undici >= 7 or stops passing a package dispatcher.
const undiciFetch = (createRequire(path.join(import.meta.dirname, '../../../apps/api/package.json'))('undici') as { fetch: typeof fetch }).fetch;
const nativeFetch = globalThis.fetch;
beforeAll(() => {
  vi.stubGlobal('fetch', ((input: Parameters<typeof fetch>[0], init?: RequestInit & { dispatcher?: unknown }) =>
    (init?.dispatcher ? undiciFetch : nativeFetch)(input, init)) as typeof fetch);
});
afterAll(() => vi.unstubAllGlobals());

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

/** `onCall(n)` runs just before the provider answers the turn's n-th model call (0-based); a Response it returns is the answer. */
async function start(steps: (work: string) => ChatSpec[], onCall?: (call: number) => Response | void): Promise<{ port: number; work: string }> {
  let index = 0;
  let script: ChatSpec[] = [];
  rig = await makeRig({
    config: config(),
    env: { OPENROUTER_API_KEY: 'sk-or-test' },
    provider: (body) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      return onCall?.(index) ?? sseResponse(chatSse(script[index++] ?? { text: 'done' }));
    },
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
    // the driver relays text only for a message the harness has announced as the assistant's: the answer arrives, the prompt never does
    const logs = stream.filter((e) => e.name === 'log').map((e) => e.data['text']);
    expect(logs).toContain('I created hello.txt.');
    expect(logs).not.toContain('create hello.txt');
    // the session's size is the last metered call's prompt
    expect(result.contextTokens).toBe(1000);
    // a write arms the gate; this workspace declares no scripts, so the round reports nothing failing
    expect(result.verification.verify).toMatchObject({ runs: 1, passed: 1, failed: 0, failedChecks: [] });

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

  it("folds the verify gate's rounds into the result and shows each as a status frame", async () => {
    const { port, work } = await start((dir) => [
      { tools: [{ id: 'c1', name: 'write', args: { filePath: path.join(dir, 'a.ts'), content: 'BROKEN\n' } }] },
      { text: 'Wrote a.ts.' },
      { tools: [{ id: 'c2', name: 'write', args: { filePath: path.join(dir, 'a.ts'), content: 'fine\n' } }] },
      { text: 'Fixed a.ts.' },
    ]);
    // the sealed config's default checks are the workspace's own scripts; this one fails while a.ts says BROKEN
    writeFileSync(path.join(work, 'check.cjs'), "if (require('fs').readFileSync('a.ts', 'utf8').includes('BROKEN')) { console.log('a.ts(1,1): error TS9999: broken'); process.exit(1); }\n");
    writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'ws', private: true, scripts: { typecheck: 'node check.cjs' } }));
    const stream: { name: string; data: Record<string, unknown> }[] = [];
    const result = await runAstraOverHttp(spec(port, work, 'write a.ts', { onStream: (name: string, data: Record<string, unknown>) => stream.push({ name, data }) }));

    expect(result.errorMessage).toBeNull();
    expect(result.outcome).toBe('completed');
    expect(readFileSync(path.join(work, 'a.ts'), 'utf8')).toBe('fine\n');
    expect(result.verification.verify).toMatchObject({ runs: 2, passed: 1, failed: 1, giveUps: 0, failedChecks: ['typecheck'] });
    const statuses = stream.filter((e) => e.name === 'status').map((e) => e.data);
    // each round shows its start (so the panel is not silent for a build) and then its verdict
    expect(statuses).toHaveLength(4);
    for (const s of statuses) expect(s).toMatchObject({ phase: 'verifying' });
    expect(String(statuses[0]?.['text'])).toContain('running typecheck');
    expect(String(statuses[1]?.['text'])).toContain('typecheck failed');
    expect(String(statuses[2]?.['text'])).toContain('running typecheck');
    expect(String(statuses[3]?.['text'])).toContain('no problems found');
    // the compiler output went to the model, not to the panel
    expect(JSON.stringify(stream.filter((e) => e.name === 'status' || e.name === 'log'))).not.toContain('TS9999');
  });

  it('survives its event stream being cut mid-turn: resumes from the last event, nothing lost and nothing twice', async () => {
    const warned: string[] = [];
    const log = { info: () => {}, error: () => {}, warn: (_o: unknown, msg: string) => warned.push(msg) };
    // The API<->container connection drops after the first model call has been streamed and before the second is answered,
    // so the rest of the turn (the answer, its step-finish, the verify round, the idle) is published to nobody.
    const { port, work } = await start(
      (dir) => [
        { tools: [{ id: 'c1', name: 'write', args: { filePath: path.join(dir, 'hello.txt'), content: 'written by the agent\n' } }], usage: { prompt: 900, completion: 40 } },
        { text: 'I created hello.txt.', usage: { prompt: 1000, completion: 12 } },
      ],
      (call) => {
        if (call === 1) rig?.app.server.closeAllConnections();
      },
    );
    const stream: { name: string; data: Record<string, unknown> }[] = [];
    const result = await runAstraOverHttp(spec(port, work, 'create hello.txt', { log, onStream: (name: string, data: Record<string, unknown>) => stream.push({ name, data }) }));

    expect(warned).toContain('astra_sse_reconnecting');
    // the harness replayed from Last-Event-ID (sealed config: sse.replayEvents), so nothing had to be re-read
    expect(warned).not.toContain('astra_sse_gap_reconciled');
    expect(result.errorMessage).toBeNull();
    expect(result.outcome).toBe('completed');
    expect(result.sawTerminal).toBe(true);
    expect(result.text).toBe('I created hello.txt.');
    expect(stream.filter((e) => e.name === 'log' && e.data['text'] === 'I created hello.txt.')).toHaveLength(1);
    // both model calls metered, each once
    expect(result.calls.map((c) => c.tokens.input + c.tokens.cache.read)).toEqual([900, 1000]);
    expect(result.contextTokens).toBe(1000);
    expect(result.verification.verify).toMatchObject({ runs: 1, passed: 1 });
    expect(readFileSync(path.join(work, 'hello.txt'), 'utf8')).toBe('written by the agent\n');
  });

  it("a provider that rejects the key ends the turn as an authentication failure, in the platform's words", async () => {
    const { port, work } = await start(
      () => [],
      () => new Response(JSON.stringify({ error: { message: 'User not found.', code: 401 } }), { status: 401, headers: { 'content-type': 'application/json' } }),
    );
    const chunks: string[] = [];
    const result = await runAstraOverHttp(spec(port, work, 'say hi', { onChunk: (c: string) => chunks.push(c) }));

    expect(result.outcome).toBe('failed');
    expect(result.providerFailure).toMatchObject({ kind: 'authentication', code: 'provider_authentication', retryable: false });
    expect(result.timedOut).toBe(false);
    expect(result.abortUnconfirmed).toBe(false);
    expect(JSON.stringify(result) + chunks.join('')).not.toContain('User not found');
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

describe('write progress', () => {
  it("the driver's write-tool set covers every tool the harness counts as a writer", () => {
    // The gate's own list. A writer missing from the driver's set is a build that edits for ten minutes and is reaped for writing nothing.
    const source = readFileSync(path.join(import.meta.dirname, '../src/guard/verify.ts'), 'utf8');
    const writers = /const WRITERS = new Set\(\[([^\]]+)\]\)/.exec(source)?.[1]?.match(/[a-z_]+/g) ?? [];
    expect(writers.length).toBeGreaterThan(3);
    for (const tool of writers) expect(WRITE_PROGRESS_TOOLS.has(tool), tool).toBe(true);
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
