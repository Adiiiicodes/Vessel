import { getEventListeners } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentTable } from '../agents/index.js';
import { EventBus, type BusEvent } from '../events/index.js';
import { newMessageId, newPartId } from '../ids/index.js';
import { makeHarness } from '../tools/__fixtures__/testkit.js';
import { createTaskTool } from '../tools/task.js';
import type { SubagentRequest } from '../tools/types.js';
import {
  openStore,
  type AssistantMessage,
  type MessageWithParts,
  type PermissionRule,
  type Store,
  type UserMessage,
} from '../store/index.js';
import { resolvePromptParts } from './prompt-parts.js';
import { createSubagentRunner, type SubagentCaller, type SubagentDeps, type SubagentPromptInput } from './runner.js';

const paths = { dataDir: '/data', tmpDir: '/tmp', toolOutputDir: '/data/tool-output', worktree: '/' };
const agentsDefault = new AgentTable({ config: { agent: {} }, paths, skillDirs: [] });
const agentsPinned = new AgentTable({ config: { agent: { explore: { model: 'anthropic/claude-sonnet-5-5' } } }, paths, skillDirs: [] });

let dir: string;
let store: Store;
let bus: EventBus;
let events: BusEvent[];
let parentId: string;
let callMessageId: string;

const PARENT_RULES: PermissionRule[] = [
  { permission: 'bash', pattern: 'rm *', action: 'deny' },
  { permission: 'edit', pattern: '*', action: 'allow' },
  { permission: 'external_directory', pattern: '/opt/*', action: 'allow' },
  { permission: 'read', pattern: '*.env', action: 'ask' },
];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'astra-subagent-'));
  store = openStore(path.join(dir, 'astra.db')).store;
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  parentId = store.createSession({ directory: '/app', agent: 'build', permission: PARENT_RULES }).id;
  callMessageId = addAssistant(parentId, { variant: 'high' }).id;
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function addAssistant(sessionID: string, extra: Partial<AssistantMessage> = {}): AssistantMessage {
  const user: UserMessage = { id: newMessageId(), sessionID, role: 'user', time: { created: 1 }, agent: 'build', model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' } };
  store.upsertMessage(user);
  const info: AssistantMessage = {
    id: newMessageId(),
    sessionID,
    role: 'assistant',
    time: { created: 1 },
    parentID: user.id,
    modelID: 'deepseek-v4-pro',
    providerID: 'deepseek',
    mode: 'build',
    agent: 'build',
    path: { cwd: '/app', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...extra,
  };
  store.upsertMessage(info);
  return info;
}

const reply = (...texts: string[]): MessageWithParts => ({
  info: addAssistant(parentId),
  parts: texts.map((text) => ({ id: newPartId(), messageID: 'm', sessionID: 's', type: 'text' as const, text })),
});

interface Calls {
  prompts: { sessionID: string; input: SubagentPromptInput; signal: AbortSignal }[];
  order: string[];
}

interface RequestOptions {
  subagentType?: string;
  taskId?: string;
  prompt?: string;
  description?: string;
}

interface Setup {
  run: ReturnType<typeof createSubagentRunner>;
  calls: Calls;
  sessions: { sessionId: string; model?: { providerID: string; modelID: string } }[];
  request(extra?: RequestOptions): SubagentRequest;
  caller(overrides?: Partial<SubagentCaller>): SubagentCaller;
}

function setup(
  runPrompt: SubagentDeps['runPrompt'],
  options: { agents?: AgentTable; depth?: number | undefined; stat?: SubagentDeps['fs']['stat'] } = {},
): Setup {
  const calls: Calls = { prompts: [], order: [] };
  const run = createSubagentRunner({
    store,
    bus,
    agents: options.agents ?? agentsDefault,
    config: { subagent_depth: options.depth },
    fs: { worktree: '/', stat: options.stat ?? (() => Promise.resolve(undefined)) },
    newMessageId,
    runPrompt: (sessionID, input, signal) => {
      calls.order.push('runPrompt');
      calls.prompts.push({ sessionID, input, signal });
      return runPrompt(sessionID, input, signal);
    },
  });
  const sessions: { sessionId: string; model?: { providerID: string; modelID: string } }[] = [];
  const request = (extra: RequestOptions = {}): SubagentRequest => ({
    description: extra.description ?? 'find the routes',
    prompt: extra.prompt ?? 'List every route handler.',
    subagentType: extra.subagentType ?? 'general',
    ...(extra.taskId ? { taskId: extra.taskId } : {}),
    onSession: (info: { sessionId: string; model?: { providerID: string; modelID: string } }) => {
      calls.order.push('onSession');
      sessions.push(info);
    },
  });
  const caller = (overrides: Partial<SubagentCaller> = {}): SubagentCaller => ({
    sessionID: parentId,
    messageID: callMessageId,
    abort: new AbortController().signal,
    ...overrides,
  });
  return { run, calls, sessions, request, caller };
}

describe('child session', () => {
  it('is created under the caller with the old title, agent and derived permissions, then run', async () => {
    const t = setup(() => Promise.resolve(reply('first', 'the result')));
    const result = await t.run(t.caller())(t.request());

    expect(result.text).toBe('the result');
    const child = store.getSession(result.sessionId)!;
    expect(child).toMatchObject({ parentID: parentId, agent: 'general', directory: '/app', title: 'find the routes (@general subagent)' });
    expect(child.model).toBeUndefined();
    // parent deny + external_directory rules carry over, `task` is denied (general has no task rule); general has its own todowrite rule
    expect(child.permission).toEqual([
      { permission: 'bash', pattern: 'rm *', action: 'deny' },
      { permission: 'external_directory', pattern: '/opt/*', action: 'allow' },
      { permission: 'task', pattern: '*', action: 'deny' },
    ]);
    expect(store.listChildren(parentId).map((s) => s.id)).toEqual([child.id]);
  });

  it('explore gets both todowrite and task denies', async () => {
    const t = setup(() => Promise.resolve(reply('ok')));
    const result = await t.run(t.caller())(t.request({ subagentType: 'explore' }));
    expect(store.getSession(result.sessionId)!.permission!.slice(-2)).toEqual([
      { permission: 'todowrite', pattern: '*', action: 'deny' },
      { permission: 'task', pattern: '*', action: 'deny' },
    ]);
    expect(store.getSession(result.sessionId)!.title).toBe('find the routes (@explore subagent)');
  });

  it('is announced with session.created carrying parentID (that is how the host adopts and meters it) before anything runs', async () => {
    const t = setup(() => Promise.resolve(reply('ok')));
    const result = await t.run(t.caller())(t.request());
    const created = events.filter((e) => e.type === 'session.created');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      properties: { sessionID: result.sessionId, info: { id: result.sessionId, parentID: parentId, agent: 'general' } },
      location: { directory: '/app' },
    });
    expect(t.calls.order).toEqual(['onSession', 'runPrompt']);
    expect(t.sessions).toEqual([{ sessionId: result.sessionId, model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' } }]);
  });
});

describe('child prompt', () => {
  it('uses the calling message model and variant, a fresh message id, the subagent agent and the prompt text', async () => {
    const t = setup(() => Promise.resolve(reply('ok')));
    const result = await t.run(t.caller())(t.request({ prompt: 'List every route handler.' }));
    const [call] = t.calls.prompts;
    expect(call?.sessionID).toBe(result.sessionId);
    expect(call?.input).toMatchObject({
      sessionID: result.sessionId,
      model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' },
      variant: 'high',
      agent: 'general',
      parts: [{ type: 'text', text: 'List every route handler.' }],
    });
    expect(call?.input.messageID.startsWith('msg_')).toBe(true);
  });

  it('a subagent that pins its own model uses it and drops the variant', async () => {
    const t = setup(() => Promise.resolve(reply('ok')), { agents: agentsPinned });
    const result = await t.run(t.caller())(t.request({ subagentType: 'explore' }));
    const input = t.calls.prompts[0]!.input;
    expect(input.model).toEqual({ providerID: 'anthropic', modelID: 'claude-sonnet-5-5' });
    expect('variant' in input).toBe(false);
    expect(t.sessions[0]?.model).toEqual({ providerID: 'anthropic', modelID: 'claude-sonnet-5-5' });
    expect(result.sessionId).toBeDefined();
  });

  it('returns the LAST text part of the final message, or "" when there is none', async () => {
    const some = setup(() => Promise.resolve(reply('a', 'b', 'c')));
    expect((await some.run(some.caller())(some.request())).text).toBe('c');
    const none = setup(() => Promise.resolve(reply()));
    expect((await none.run(none.caller())(none.request())).text).toBe('');
  });

  it('turns @mentions into file, directory and agent parts (relative paths resolve against the worktree)', async () => {
    const known = new Set([path.resolve('/', 'src/app.ts'), path.resolve('/', 'src')]);
    const t = setup(() => Promise.resolve(reply('ok')), {
      stat: (p) => Promise.resolve(known.has(p) ? { isDirectory: p === path.resolve('/', 'src') } : undefined),
    });
    await t.run(t.caller())(t.request({ prompt: 'Read @src/app.ts and @src then ask @explore, not @src/app.ts again or @nothing' }));
    expect(t.calls.prompts[0]!.input.parts).toEqual([
      { type: 'text', text: 'Read @src/app.ts and @src then ask @explore, not @src/app.ts again or @nothing' },
      { type: 'file', url: pathToFileURL(path.resolve('/', 'src/app.ts')).href, filename: 'src/app.ts', mime: 'text/plain' },
      { type: 'file', url: pathToFileURL(path.resolve('/', 'src')).href, filename: 'src', mime: 'application/x-directory' },
      { type: 'agent', name: 'explore' },
    ]);
  });
});

describe('failure texts', () => {
  it('a thrown error surfaces with its own message', async () => {
    const t = setup(() => Promise.reject(new Error('provider exploded')));
    await expect(t.run(t.caller())(t.request())).rejects.toThrow('provider exploded');
  });

  it('a non-error rejection is stringified', async () => {
    const t = setup(() => Promise.reject('plain text'));
    await expect(t.run(t.caller())(t.request())).rejects.toThrow('plain text');
  });

  it('an unknown agent type fails before any session exists', async () => {
    const t = setup(() => Promise.resolve(reply('ok')));
    await expect(t.run(t.caller())(t.request({ subagentType: 'ghost' }))).rejects.toThrow('Unknown agent type: ghost is not a valid agent type');
    expect(store.listChildren(parentId)).toEqual([]);
  });

  it('the calling message must be an assistant message', async () => {
    const t = setup(() => Promise.resolve(reply('ok')));
    const user = store.listMessages(parentId).find((m) => m.info.role === 'user')!;
    await expect(t.run(t.caller({ messageID: user.info.id }))(t.request())).rejects.toThrow('Not an assistant message');
    await expect(t.run(t.caller({ messageID: 'msg_missing' }))(t.request())).rejects.toThrow('Message not found');
  });
});

describe('abort propagation', () => {
  /** a child run that only ends when it is aborted, like a live loop */
  const hang: SubagentDeps['runPrompt'] = (_id, _input, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
    });

  it('aborting the caller aborts the child run and the tool reports a cancelled task', async () => {
    const parent = new AbortController();
    const t = setup(hang);
    const pending = t.run(t.caller({ abort: parent.signal }))(t.request());
    const rejection = expect(pending).rejects.toThrow('Task cancelled');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(t.calls.prompts[0]!.signal.aborted).toBe(false);
    parent.abort();
    await rejection;
    expect(t.calls.prompts[0]!.signal.aborted).toBe(true);
  });

  it('an already aborted caller never starts the child run', async () => {
    const parent = new AbortController();
    parent.abort();
    const t = setup(hang);
    await expect(t.run(t.caller({ abort: parent.signal }))(t.request())).rejects.toThrow('Task cancelled');
    expect(t.calls.prompts).toHaveLength(0);
  });

  it('a child that resolves with its interrupted message still returns its text', async () => {
    const parent = new AbortController();
    const t = setup((_id, _input, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(reply('partial work')), { once: true })));
    const pending = t.run(t.caller({ abort: parent.signal }))(t.request());
    await new Promise((resolve) => setTimeout(resolve, 10));
    parent.abort();
    await expect(pending).resolves.toMatchObject({ text: 'partial work' });
  });

  it('removes its abort listener from the caller signal when done, on success and on failure', async () => {
    const parent = new AbortController();
    const ok = setup(() => Promise.resolve(reply('ok')));
    await ok.run(ok.caller({ abort: parent.signal }))(ok.request());
    const bad = setup(() => Promise.reject(new Error('x')));
    await bad.run(bad.caller({ abort: parent.signal }))(bad.request()).catch(() => undefined);
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
  });
});

describe('resume', () => {
  it('reuses an existing session as is: no new session, no event, same id handed to the prompt', async () => {
    const first = setup(() => Promise.resolve(reply('one')));
    const { sessionId } = await first.run(first.caller())(first.request());
    const before = store.getSession(sessionId)!;
    events.length = 0;

    const again = setup(() => Promise.resolve(reply('two')));
    const result = await again.run(again.caller())(again.request({ taskId: sessionId, description: 'a different description' }));
    expect(result).toEqual({ sessionId, text: 'two' });
    expect(again.calls.prompts[0]!.sessionID).toBe(sessionId);
    expect(events.filter((e) => e.type === 'session.created')).toEqual([]);
    expect(store.listChildren(parentId)).toHaveLength(1);
    expect(store.getSession(sessionId)!.title).toBe(before.title);
    expect(store.getSession(sessionId)!.permission).toEqual(before.permission);
    expect(again.sessions[0]?.sessionId).toBe(sessionId);
  });

  it('an unknown task id starts a fresh session instead', async () => {
    const t = setup(() => Promise.resolve(reply('ok')));
    const result = await t.run(t.caller())(t.request({ taskId: 'ses_gone' }));
    expect(result.sessionId).not.toBe('ses_gone');
    expect(store.listChildren(parentId)).toHaveLength(1);
  });
});

describe('depth limit', () => {
  const callerInChild = (): { caller: SubagentCaller; childId: string } => {
    const child = store.createSession({ directory: '/app', parentID: parentId, agent: 'general' });
    return { caller: { sessionID: child.id, messageID: addAssistant(child.id).id, abort: new AbortController().signal }, childId: child.id };
  };

  it('defaults to 1: a subagent cannot spawn another', async () => {
    const t = setup(() => Promise.resolve(reply('ok')));
    const { caller } = callerInChild();
    await expect(t.run(caller)(t.request())).rejects.toThrow('Subagent depth limit reached (1). Increase "subagent_depth" to allow nested subagents.');
    expect(t.calls.prompts).toHaveLength(0);
  });

  it('subagent_depth 2 allows one more level and then stops', async () => {
    const t = setup(() => Promise.resolve(reply('ok')), { depth: 2 });
    const { caller, childId } = callerInChild();
    const grand = await t.run(caller)(t.request());
    expect(store.getSession(grand.sessionId)!.parentID).toBe(childId);
    const deeper: SubagentCaller = { sessionID: grand.sessionId, messageID: addAssistant(grand.sessionId).id, abort: caller.abort };
    await expect(t.run(deeper)(t.request())).rejects.toThrow('Subagent depth limit reached (2).');
  });
});

describe('with the task tool', () => {
  it('produces the <task> wrapper the tool renders', async () => {
    const t = setup(() => Promise.resolve(reply('found 3 routes')));
    const h = makeHarness({ runSubagent: (request) => t.run(t.caller())(request) });
    const tool = createTaskTool({ ...h.deps, hasAgent: (name) => agentsDefault.get(name) !== undefined });
    const result = await tool.run({ description: 'find the routes', prompt: 'p', subagent_type: 'general' }, h.ctx);
    const childId = store.listChildren(parentId)[0]!.id;
    expect(result.output).toBe(`<task id="${childId}" state="completed">\n<task_result>\nfound 3 routes\n</task_result>\n</task>`);
    expect(result.metadata).toMatchObject({ sessionId: childId, model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' } });
  });
});

describe('resolvePromptParts', () => {
  it('returns just the text when nothing is mentioned, ignoring emails and code spans', async () => {
    const parts = await resolvePromptParts('mail me@example.com or run `@scope/pkg`', { worktree: '/', stat: () => Promise.resolve(undefined), agent: () => undefined });
    expect(parts).toEqual([{ type: 'text', text: 'mail me@example.com or run `@scope/pkg`' }]);
  });

  it('a failing stat counts as a missing path', async () => {
    const parts = await resolvePromptParts('see @x.ts', { worktree: '/', stat: () => Promise.reject(new Error('EACCES')), agent: () => undefined });
    expect(parts).toHaveLength(1);
  });
});
