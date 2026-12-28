// Compaction on synthetic long sessions: persisted messages/parts, the `filterCompacted` view, events and the exact
// summary request the provider receives (system = compaction agent prompt, no tools, anchored template as last message).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentTable } from '../agents/index.js';
import { ConfigStore } from '../config/index.js';
import { EventBus, type BusEvent } from '../events/index.js';
import { newMessageId, newPartId } from '../ids/index.js';
import { filterCompacted, resolveModel, runStep, toModelMessages, type ModelInfo } from '../llm/index.js';
import { TEXTS } from '../prompts/index.js';
import {
  openStore,
  type AssistantMessage,
  type CompactionPart,
  type FilePart,
  type MessageWithParts,
  type Part,
  type Store,
  type TextPart,
  type ToolPart,
  type UserMessage,
} from '../store/index.js';
import {
  createCompaction,
  type Compaction,
  estimateTokens,
  selectTail,
  type CompactionStepInput,
  type CompactionStepResult,
} from './compaction.js';
import { createStoreSink } from './sink.js';
import {
  COMPACT_TOO_LARGE,
  COMPACT_TOO_LARGE_REPLAY,
  CONTINUE_TEXT,
  OVERFLOW_CONTINUE_PREFIX,
  buildSummaryPrompt,
} from './text.js';

const SEALED = {
  model: 'deepseek/deepseek-v4-pro',
  agent: {},
  provider: {
    deepseek: {
      npm: '@ai-sdk/openai-compatible',
      api: 'https://api.deepseek.com',
      env: ['DEEPSEEK_API_KEY'],
      models: { 'deepseek-v4-pro': { limit: { context: 131072, output: 16384 }, options: { reasoningEffort: 'low' }, cost: { input: 0.66, output: 1.98, cache_read: 0.022 } } },
    },
  },
};
const config = new ConfigStore({ dbPath: ':memory:', configContent: JSON.stringify(SEALED), enableExa: false, globalConfigDir: '/none' }, {}).get('/app');
const model: ModelInfo = resolveModel(config, { providerID: 'deepseek', modelID: 'deepseek-v4-pro' }, { DEEPSEEK_API_KEY: 'k' });
const agents = new AgentTable({
  config: { agent: {} },
  paths: { dataDir: '/data', tmpDir: '/tmp', toolOutputDir: '/data/tool-output', worktree: '/' },
  skillDirs: [],
});

// The anchored summary template of the previous harness, kept as an independent copy so drift in text.ts is caught.
const TEMPLATE = `Output exactly the Markdown structure shown inside <template> and keep the section order unchanged. Do not include the <template> tags in your response.
<template>
## Objective
- [one or two brief sentences describing what the user is trying to accomplish]

## Important Details
- [constraints/preferences, decisions and why, important facts/assumptions, exact context needed to continue, or "(none)"]

## Work State
### Completed
- [finished work, verified facts, or changes made; otherwise "(none)"]

### Active
- [current work, partial changes, or investigation state; otherwise "(none)"]

### Blocked
- [blockers, failing commands, or unknowns; otherwise "(none)"]

## Next Move
1. [immediate concrete action, or "(none)"]
2. [next action if known, or "(none)"]

## Relevant Files
- [file or directory path: why it matters, or "(none)"]
</template>

Rules:
- Keep every section, even when empty.
- Use terse bullets, not prose paragraphs.
- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers when known.
- Do not mention the summary process or that context was compacted.`;

let dir: string;
let store: Store;
let bus: EventBus;
let events: BusEvent[];
let sid: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'astra-compaction-'));
  store = openStore(join(dir, 'astra.db')).store;
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  sid = store.createSession({ directory: '/app', agent: 'build' }).id;
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const MODEL_REF = { providerID: 'deepseek', modelID: 'deepseek-v4-pro' };
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

function addUser(text: string, extra: Part[] = []): UserMessage {
  const info: UserMessage = { id: newMessageId(), sessionID: sid, role: 'user', time: { created: Date.now() }, agent: 'build', model: MODEL_REF };
  store.upsertMessage(info);
  store.upsertPart({ id: newPartId(), messageID: info.id, sessionID: sid, type: 'text', text });
  for (const part of extra) store.upsertPart({ ...part, id: newPartId(), messageID: info.id });
  return info;
}

function addAssistant(parentID: string, parts: Part[], finish = 'stop', tokens = zero): AssistantMessage {
  const info: AssistantMessage = {
    id: newMessageId(),
    sessionID: sid,
    role: 'assistant',
    time: { created: Date.now(), completed: Date.now() },
    parentID,
    modelID: MODEL_REF.modelID,
    providerID: MODEL_REF.providerID,
    mode: 'build',
    agent: 'build',
    path: { cwd: '/app', root: '/' },
    cost: 0,
    tokens,
    finish,
  };
  store.upsertMessage(info);
  for (const part of parts) store.upsertPart({ ...part, messageID: info.id });
  return info;
}

const text = (t: string): TextPart => ({ id: newPartId(), messageID: '', sessionID: sid, type: 'text', text: t });
const tool = (name: string, output: string): ToolPart => ({
  id: newPartId(),
  messageID: '',
  sessionID: sid,
  type: 'tool',
  callID: `call_${newPartId()}`,
  tool: name,
  state: { status: 'completed', input: { command: name }, output, title: name, metadata: {}, time: { start: 1, end: 2 } },
});

/** one user turn: the question, a tool step with a big output, a final answer. Returns the ids. */
function addTurn(n: number, outputChars = 9000): { user: string; messages: string[] } {
  const user = addUser(`Question ${n}: please inspect the project and report`);
  const step = addAssistant(user.id, [tool('bash', `out-${n}-` + 'x'.repeat(outputChars))], 'tool-calls');
  const answer = addAssistant(user.id, [text(`Answer ${n}: done`)]);
  return { user: user.id, messages: [user.id, step.id, answer.id] };
}

const view = (): MessageWithParts[] => filterCompacted(store.listMessages(sid));

interface Sent {
  body: { model: string; messages: { role: string; content: unknown }[]; tools?: unknown; max_tokens?: number; stream?: boolean };
}

/** The runtime's processor, reduced to what compaction needs: runs the step against a fake provider and persists the parts. */
function fakeProcessor(summary: string, sent: Sent[], result: CompactionStepResult['result'] = 'continue') {
  const sink = createStoreSink(store, bus, '/app');
  return async (input: CompactionStepInput): Promise<CompactionStepResult> => {
    const fakeFetch: typeof fetch = (_url, init) => {
      sent.push({ body: JSON.parse(String(init?.body)) as Sent['body'] });
      const chunk = (delta: unknown, finish: string | null = null, usage: unknown = null): string =>
        `data: ${JSON.stringify({ id: 'cmpl-1', object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4-pro', choices: [{ index: 0, delta, finish_reason: finish }], usage })}\n\n`;
      const body =
        chunk({ role: 'assistant', content: '' }) +
        chunk({ content: summary }) +
        chunk({ content: '' }, 'stop', { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_cache_hit_tokens: 200 }) +
        'data: [DONE]\n\n';
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    };
    let out = '';
    const message = { ...input.assistantMessage };
    const step = await runStep(
      {
        model: input.model,
        sessionID: message.sessionID,
        agent: { name: 'compaction', ...(input.agent.prompt ? { prompt: input.agent.prompt } : {}) },
        user: { id: input.user.id },
        system: input.agent.prompt ?? '',
        messages: input.messages,
        tools: [],
        signal: input.signal ?? new AbortController().signal,
        fetch: fakeFetch,
      },
      (e) => {
        if (e.type === 'text-delta') out += e.text;
      },
    );
    await sink.updatePart({ id: newPartId(), messageID: message.id, sessionID: message.sessionID, type: 'step-start' });
    await sink.updatePart({ id: newPartId(), messageID: message.id, sessionID: message.sessionID, type: 'text', text: out, time: { start: 1, end: 2 } });
    await sink.updatePart({ id: newPartId(), messageID: message.id, sessionID: message.sessionID, type: 'step-finish', reason: step.reason, cost: step.cost, tokens: step.tokens });
    message.finish = step.reason;
    message.tokens = step.tokens;
    message.cost = step.cost;
    message.time = { ...message.time, completed: Date.now() };
    await sink.updateMessage(message);
    return { result, message };
  };
}

function makeCompaction(process: (input: CompactionStepInput) => Promise<CompactionStepResult>, overrides: { tail_turns?: number } = {}): Compaction {
  return createCompaction({
    sink: createStoreSink(store, bus, '/app'),
    bus,
    directory: '/app',
    worktree: '/',
    compaction: { auto: true, ...overrides },
    agent: (name) => agents.get(name),
    resolveModel: () => model,
    process,
  });
}

const types = (): string[] => events.map((e) => e.type);

describe('create', () => {
  it('persists a user message with one compaction part and announces it', async () => {
    const compaction = makeCompaction(() => Promise.reject(new Error('unused')));
    const message = await compaction.create({ sessionID: sid, agent: 'build', model: { ...MODEL_REF, variant: 'high' }, auto: true });
    const [stored] = store.listMessages(sid);
    expect(stored?.info).toMatchObject({ id: message.id, role: 'user', agent: 'build', model: { ...MODEL_REF, variant: 'high' } });
    expect(stored?.parts).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(stored?.parts[0]))).toEqual({ id: stored?.parts[0]?.id, messageID: message.id, sessionID: sid, type: 'compaction', auto: true });
    expect(types()).toEqual(['message.updated', 'message.part.updated']);
  });

  it('records overflow only when asked', async () => {
    const compaction = makeCompaction(() => Promise.reject(new Error('unused')));
    const message = await compaction.create({ sessionID: sid, agent: 'build', model: MODEL_REF, auto: true, overflow: true });
    expect(store.getMessage(sid, message.id)?.parts[0]).toMatchObject({ type: 'compaction', overflow: true });
  });
});

describe('process', () => {
  it('summarises the head, keeps the last two turns, then continues', async () => {
    const turns = [1, 2, 3, 4, 5].map((n) => addTurn(n));
    const sent: Sent[] = [];
    const compaction = makeCompaction(fakeProcessor('## Objective\n- the summary', sent));
    const request = await compaction.create({ sessionID: sid, agent: 'build', model: MODEL_REF, auto: true });
    events.length = 0;

    const controller = new AbortController();
    const result = await compaction.process({ parentID: request.id, messages: view(), sessionID: sid, auto: true, signal: controller.signal });
    expect(result).toBe('continue');

    // --- the summary request
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body;
    expect(body.stream).toBe(true);
    expect(body.tools).toBeUndefined();
    expect(body.max_tokens).toBe(16384);
    expect(body.messages[0]).toEqual({ role: 'system', content: TEXTS['agents/compaction.txt'] });
    const last = body.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(last.content).toBe(`Create a new anchored summary from the conversation history.\n\n${TEMPLATE}`);
    expect(last.content).toBe(buildSummaryPrompt({ context: [] }));
    const wire = JSON.stringify(body.messages);
    // head = turns 1..3 only, tool outputs cut to 2000 chars with the marker
    for (const n of [1, 2, 3]) expect(wire).toContain(`Question ${n}:`);
    for (const n of [4, 5]) expect(wire).not.toContain(`Question ${n}:`);
    expect(wire).toContain('[Tool output truncated for compaction: omitted');
    expect(wire).not.toContain('x'.repeat(2001));
    expect(wire).not.toContain('What did we do so far?');

    // --- persisted: [...history, compaction user, summary assistant, continue user]
    const all = store.listMessages(sid);
    const [compUser, summary, cont] = all.slice(-3) as [MessageWithParts, MessageWithParts, MessageWithParts];
    expect(compUser.info.id).toBe(request.id);
    const compPart = compUser.parts[0] as CompactionPart;
    expect(compPart).toMatchObject({ type: 'compaction', auto: true, tail_start_id: turns[3]!.user });

    expect(summary.info).toMatchObject({
      role: 'assistant',
      parentID: request.id,
      mode: 'compaction',
      agent: 'compaction',
      summary: true,
      finish: 'stop',
      modelID: 'deepseek-v4-pro',
      providerID: 'deepseek',
      path: { cwd: '/app', root: '/' },
    });
    expect((summary.info as AssistantMessage).error).toBeUndefined();
    expect(summary.parts.map((p) => p.type)).toEqual(['step-start', 'text', 'step-finish']);
    expect((summary.parts[1] as TextPart).text).toBe('## Objective\n- the summary');

    expect(cont.info).toMatchObject({ role: 'user', agent: 'build', model: MODEL_REF });
    expect(cont.parts).toHaveLength(1);
    expect(cont.parts[0]).toMatchObject({ type: 'text', synthetic: true, text: CONTINUE_TEXT, metadata: { compaction_continue: true } });
    expect((cont.parts[0] as TextPart).time?.start).toBe((cont.parts[0] as TextPart).time?.end);

    // --- what the model sees afterwards: summary first, then the kept turns, then the continue message
    expect(view().map((m) => m.info.id)).toEqual([request.id, summary.info.id, ...turns[3]!.messages, ...turns[4]!.messages, cont.info.id]);

    // --- events
    expect(types()).toEqual([
      'message.updated', // summary assistant created
      'message.part.updated', // step-start
      'message.part.updated', // text
      'message.part.updated', // step-finish
      'message.updated', // summary assistant finished
      'message.part.updated', // compaction part: tail_start_id
      'message.updated', // continue user message
      'message.part.updated', // continue text
      'session.compacted',
    ]);
    expect(events.at(-1)?.properties).toEqual({ sessionID: sid });
    expect(events.at(-1)?.location).toEqual({ directory: '/app' });
  });

  it('a second compaction anchors on the first summary and hides the first marker pair', async () => {
    [1, 2, 3, 4, 5].forEach((n) => addTurn(n));
    const sent: Sent[] = [];
    const first = makeCompaction(fakeProcessor('FIRST SUMMARY', sent));
    const r1 = await first.create({ sessionID: sid, agent: 'build', model: MODEL_REF, auto: true });
    await first.process({ parentID: r1.id, messages: view(), sessionID: sid, auto: true });
    const turn6 = addTurn(6);
    const turn7 = addTurn(7);

    const second = makeCompaction(fakeProcessor('SECOND SUMMARY', sent));
    const r2 = await second.create({ sessionID: sid, agent: 'build', model: MODEL_REF, auto: true });
    await second.process({ parentID: r2.id, messages: view(), sessionID: sid, auto: true });

    const body = sent[1]!.body;
    const prompt = body.messages.at(-1)!.content as string;
    expect(prompt).toBe(buildSummaryPrompt({ previousSummary: 'FIRST SUMMARY', context: [] }));
    expect(prompt.startsWith('Update the anchored summary below using the conversation history above.\nPreserve still-true details')).toBe(true);
    expect(prompt).toContain('<previous-summary>\nFIRST SUMMARY\n</previous-summary>');
    const wire = JSON.stringify(body.messages.slice(0, -1));
    // the first marker and its summary are not replayed as history; the turns kept by round one are now head
    expect(wire).not.toContain('What did we do so far?');
    expect(wire).not.toContain('FIRST SUMMARY');
    expect(wire).toContain('Question 4:');
    expect(wire).toContain('Question 5:');
    expect(wire).toContain(CONTINUE_TEXT);
    expect(wire).not.toContain('Question 6:');
    expect(wire).not.toContain('Question 7:');

    const ids = view().map((m) => m.info.id);
    expect(ids[0]).toBe(r2.id);
    expect(ids).toContain(turn6.user);
    expect(ids).toContain(turn7.user);
    expect(ids).not.toContain(r1.id);
  });

  it('keeps nothing as tail when the last turn alone is bigger than the budget and cannot be split', async () => {
    addTurn(1);
    const big = addUser('Question 2: huge');
    addAssistant(big.id, [text('y'.repeat(60_000))]);
    const sent: Sent[] = [];
    const compaction = makeCompaction(fakeProcessor('S', sent));
    const request = await compaction.create({ sessionID: sid, agent: 'build', model: MODEL_REF, auto: true });
    await compaction.process({ parentID: request.id, messages: view(), sessionID: sid, auto: true });
    // the turn does not fit and has a single assistant message: no tail, so everything is summarised
    expect((store.getMessage(sid, request.id)?.parts[0] as CompactionPart).tail_start_id).toBeUndefined();
    expect(JSON.stringify(sent[0]!.body.messages)).toContain('Question 2: huge');
  });

  it('gives up with ContextOverflowError when the summary request itself overflows', async () => {
    [1, 2, 3].forEach((n) => addTurn(n));
    const compaction = makeCompaction(async (input) => ({ result: 'compact', message: input.assistantMessage }));
    const request = await compaction.create({ sessionID: sid, agent: 'build', model: MODEL_REF, auto: true });
    events.length = 0;
    const result = await compaction.process({ parentID: request.id, messages: view(), sessionID: sid, auto: true });
    expect(result).toBe('stop');
    const all = store.listMessages(sid);
    const summary = all.at(-1)!.info as AssistantMessage;
    expect(summary).toMatchObject({ summary: true, finish: 'error', error: { name: 'ContextOverflowError', data: { message: COMPACT_TOO_LARGE } } });
    // no tail written, no continue message, no session.compacted
    expect((all.at(-2)?.parts[0] as CompactionPart).tail_start_id).toBeUndefined();
    expect(types()).toEqual(['message.updated', 'message.updated']);
    // a failed summary never hides history
    expect(view().some((m) => m.info.id === all[0]!.info.id)).toBe(true);
  });

  it('stops without a continue message or event when the summary step stopped on an error', async () => {
    [1, 2, 3, 4].forEach((n) => addTurn(n));
    const compaction = makeCompaction(async (input) => ({
      result: 'stop',
      message: { ...input.assistantMessage, finish: 'error', error: { name: 'UnknownError', data: { message: 'boom' } } },
    }));
    const request = await compaction.create({ sessionID: sid, agent: 'build', model: MODEL_REF, auto: true });
    const before = store.listMessages(sid).length;
    const result = await compaction.process({ parentID: request.id, messages: view(), sessionID: sid, auto: true });
    expect(result).toBe('stop');
    expect(store.listMessages(sid).length).toBe(before + 1); // only the summary assistant
    expect(types()).not.toContain('session.compacted');
  });

  it('after an overflow it summarises what came before the oversized request and replays that request without media', async () => {
    addTurn(1);
    addTurn(2);
    const image: FilePart = { id: newPartId(), messageID: '', sessionID: sid, type: 'file', mime: 'image/png', filename: 'shot.png', url: 'data:image/png;base64,AAAA' };
    const oversized = addUser('Look at this screenshot', [image]);
    const sent: Sent[] = [];
    const compaction = makeCompaction(fakeProcessor('S', sent));
    const request = await compaction.create({ sessionID: sid, agent: 'build', model: MODEL_REF, auto: true, overflow: true });
    const result = await compaction.process({ parentID: request.id, messages: view(), sessionID: sid, auto: true, overflow: true });
    expect(result).toBe('continue');

    expect(JSON.stringify(sent[0]!.body.messages)).not.toContain('Look at this screenshot');
    const all = store.listMessages(sid);
    const replay = all.at(-1)!;
    expect(replay.info).toMatchObject({ role: 'user', agent: 'build', model: MODEL_REF });
    expect(replay.info.id).not.toBe(oversized.id);
    expect(replay.parts.map((p) => p.type)).toEqual(['text', 'text']);
    expect(replay.parts.map((p) => (p as TextPart).text)).toEqual(['Look at this screenshot', '[Attached image/png: shot.png]']);
    // no synthetic continue message in the replay case
    expect(JSON.stringify(all)).not.toContain(CONTINUE_TEXT);
    expect(types()).toContain('session.compacted');
  });

  it('adds the media explanation to the continue text when an overflow had nothing to replay', async () => {
    const only = addUser('Look at this screenshot');
    addAssistant(only.id, [text('ok')]);
    const compaction = makeCompaction(fakeProcessor('S', []));
    const request = await compaction.create({ sessionID: sid, agent: 'build', model: MODEL_REF, auto: true, overflow: true });
    // history holds just one real user message: nothing precedes it, so there is nothing to replay separately
    await compaction.process({ parentID: request.id, messages: view(), sessionID: sid, auto: true, overflow: true });
    const cont = store.listMessages(sid).at(-1)!;
    expect((cont.parts[0] as TextPart).text).toBe(OVERFLOW_CONTINUE_PREFIX + CONTINUE_TEXT);
    expect(OVERFLOW_CONTINUE_PREFIX.endsWith('\n\n')).toBe(true);
    expect(COMPACT_TOO_LARGE_REPLAY).toContain('too large to compact');
  });

  it('refuses a parent that is not a user message', async () => {
    const turn = addTurn(1);
    const compaction = makeCompaction(fakeProcessor('S', []));
    await expect(compaction.process({ parentID: turn.messages[1]!, messages: view(), sessionID: sid, auto: true })).rejects.toThrow(
      'Compaction parent must be a user message',
    );
  });
});

describe('selectTail', () => {
  const sizeOf = async (messages: MessageWithParts[]): Promise<number> => estimateTokens(JSON.stringify(await toModelMessages(messages, model)));

  it('keeps the last two turns when they fit 8000 tokens', async () => {
    const turns = [1, 2, 3, 4].map((n) => addTurn(n));
    const sel = await selectTail({ messages: store.listMessages(sid), model });
    expect(sel.tail_start_id).toBe(turns[2]!.user);
    expect(sel.head.map((m) => m.info.id)).toEqual([...turns[0]!.messages, ...turns[1]!.messages]);
  });

  it('when the older of the two turns does not fit whole, only its fitting suffix is kept', async () => {
    const turns = [1, 2, 3].map((n) => addTurn(n, 20_000));
    const sel = await selectTail({ messages: store.listMessages(sid), model });
    // turn 3 (~5000 tokens) fits, turn 2 would exceed the rest of the budget: its final answer (small) still fits
    expect(sel.tail_start_id).toBe(turns[1]!.messages[2]);
    expect(sel.head.map((m) => m.info.id)).toEqual([...turns[0]!.messages, turns[1]!.user, turns[1]!.messages[1]]);
  });

  it('cuts an oversized newest turn down to the suffix of its messages that fits', async () => {
    addTurn(1);
    const user = addUser('Question 2');
    const steps = Array.from({ length: 8 }, () => addAssistant(user.id, [tool('bash', 'z'.repeat(5000))], 'tool-calls'));
    const all = store.listMessages(sid);
    const sel = await selectTail({ messages: all, model });
    const startIndex = all.findIndex((m) => m.info.id === sel.tail_start_id);
    expect(steps.map((s) => s.id)).toContain(sel.tail_start_id);
    expect(await sizeOf(all.slice(startIndex))).toBeLessThanOrEqual(8000);
    expect(await sizeOf(all.slice(startIndex - 1))).toBeGreaterThan(8000);
  });

  it('keeps nothing when the tail would start at the first message', async () => {
    addTurn(1);
    const sel = await selectTail({ messages: store.listMessages(sid), model });
    expect(sel.tail_start_id).toBeUndefined();
    expect(sel.head).toHaveLength(3);
  });

  it('honours tail_turns and preserve_recent_tokens', async () => {
    const turns = [1, 2, 3, 4].map((n) => addTurn(n));
    const all = store.listMessages(sid);
    expect((await selectTail({ messages: all, model, compaction: { tail_turns: 0 } })).tail_start_id).toBeUndefined();
    expect((await selectTail({ messages: all, model, compaction: { tail_turns: 1 } })).tail_start_id).toBe(turns[3]!.user);
    expect((await selectTail({ messages: all, model, compaction: { tail_turns: 3 } })).tail_start_id).toBe(turns[1]!.user);
    expect((await selectTail({ messages: all, model, compaction: { preserve_recent_tokens: 10 } })).tail_start_id).toBeUndefined();
  });
});

describe('estimateTokens', () => {
  it('is chars / 4 rounded', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcdef')).toBe(2);
    expect(estimateTokens('abcde')).toBe(1);
  });
});
