import { describe, expect, it } from 'vitest';
import type { MessageWithParts, Part } from '../store/model.js';
import { MAX_STEPS_PROMPT, applyReminders, filterCompacted, toModelMessages, withMaxStepsReminder, type ModelInfo } from './index.js';

const model = {
  providerID: 'deepseek',
  id: 'deepseek-v4-pro',
  api: { id: 'deepseek-v4-pro', npm: '@ai-sdk/openai-compatible' },
  capabilities: { temperature: false, reasoning: false, toolcall: true, input: { text: true, image: false, audio: false, video: false, pdf: false }, interleaved: { field: 'reasoning_content' } },
} as unknown as ModelInfo;

const S = 'ses_1';
const user = (id: string, parts: Part[] | string, extra: Record<string, unknown> = {}): MessageWithParts => ({
  info: { id, sessionID: S, role: 'user', time: { created: 1 }, agent: 'build', model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' }, ...extra } as MessageWithParts['info'],
  parts: typeof parts === 'string' ? [{ id: `${id}_p`, sessionID: S, messageID: id, type: 'text', text: parts }] : parts,
});
const assistant = (id: string, parentID: string, parts: Part[], extra: Record<string, unknown> = {}): MessageWithParts => ({
  info: {
    id, sessionID: S, role: 'assistant', time: { created: 2 }, parentID, modelID: 'deepseek-v4-pro', providerID: 'deepseek', mode: 'build', agent: 'build',
    path: { cwd: '/app', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: 'stop', ...extra,
  } as MessageWithParts['info'],
  parts,
});
const text = (messageID: string, value: string, extra: Record<string, unknown> = {}): Part => ({ id: `${messageID}_t`, sessionID: S, messageID, type: 'text', text: value, ...extra }) as Part;
const stepStart = (messageID: string): Part => ({ id: `${messageID}_s`, sessionID: S, messageID, type: 'step-start' });
const tool = (messageID: string, callID: string, state: Record<string, unknown>, name = 'read'): Part =>
  ({ id: `${messageID}_${callID}`, sessionID: S, messageID, type: 'tool', callID, tool: name, state }) as Part;

describe('toModelMessages', () => {
  it('gives every assistant message reasoning_content and compact tool arguments in wire order', async () => {
    const msgs = [
      user('msg_1', 'go'),
      assistant('msg_2', 'msg_1', [
        stepStart('msg_2'),
        { id: 'r', sessionID: S, messageID: 'msg_2', type: 'reasoning', text: 'thinking', time: { start: 1 } },
        tool('msg_2', 'call_1', { status: 'completed', input: { filePath: '/a', offset: 1 }, output: 'ok', title: 't', metadata: {}, time: { start: 1, end: 2 } }),
      ]),
    ];
    const out = await toModelMessages(msgs, model);
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(JSON.stringify(out[1])).toContain('"type":"reasoning","text":"thinking"');
    expect(JSON.stringify(out[2])).toContain('"value":"ok"');
  });

  it('drops ignored user text, keeps synthetic text, skips failed assistants and keeps aborted ones with output', async () => {
    const msgs = [
      user('msg_1', [text('msg_1', 'visible'), text('msg_1', 'hidden', { ignored: true, id: 'x' }), text('msg_1', 'reminder', { synthetic: true, id: 'y' })]),
      assistant('msg_2', 'msg_1', [stepStart('msg_2'), text('msg_2', 'partial')], { error: { name: 'APIError', data: { message: 'x', isRetryable: false } } }),
      assistant('msg_3', 'msg_1', [stepStart('msg_3'), text('msg_3', 'cut off')], { error: { name: 'MessageAbortedError', data: { message: 'a' } } }),
    ];
    const out = await toModelMessages(msgs, model);
    expect(JSON.stringify(out)).toBe(
      JSON.stringify([
        { role: 'user', content: [{ type: 'text', text: 'visible' }, { type: 'text', text: 'reminder' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'cut off' }] },
      ]),
    );
  });

  it('turns interrupted tool calls into an error result and honours compacted output', async () => {
    const msgs = [
      user('msg_1', 'go'),
      assistant('msg_2', 'msg_1', [
        stepStart('msg_2'),
        tool('msg_2', 'call_1', { status: 'running', input: { a: 1 }, time: { start: 1 } }),
        tool('msg_2', 'call_2', { status: 'completed', input: { b: 2 }, output: 'big output', title: 't', metadata: {}, time: { start: 1, end: 2, compacted: 3 } }),
        tool('msg_2', 'call_3', { status: 'error', input: {}, error: 'Tool execution aborted', metadata: { interrupted: true }, time: { start: 1, end: 2 } }),
      ]),
    ];
    const json = JSON.stringify(await toModelMessages(msgs, model));
    expect(json).toContain('[Tool execution was interrupted]');
    expect(json).toContain('[Old tool result content cleared]');
    expect(json).toContain('Tool execution aborted');
    expect(json).not.toContain('big output');
  });

  it('replays text of a different model without provider metadata and reasoning as text', async () => {
    const other = assistant('msg_2', 'msg_1', [stepStart('msg_2'), { id: 'r', sessionID: S, messageID: 'msg_2', type: 'reasoning', text: 'why', time: { start: 1 } }, text('msg_2', 'a', { metadata: { openai: { itemId: 'x' } } })], { providerID: 'openai', modelID: 'gpt' });
    const json = JSON.stringify(await toModelMessages([user('msg_1', 'go'), other], model));
    expect(json).toContain('"text":"why"');
    expect(json).not.toContain('itemId');
  });

  it('truncates tool output and strips media for compaction input', async () => {
    const msgs = [
      user('msg_1', [text('msg_1', 'look'), { id: 'f', sessionID: S, messageID: 'msg_1', type: 'file', mime: 'image/png', filename: 'a.png', url: 'data:image/png;base64,AAAA' }]),
      assistant('msg_2', 'msg_1', [stepStart('msg_2'), tool('msg_2', 'c', { status: 'completed', input: {}, output: 'x'.repeat(50), title: 't', metadata: {}, time: { start: 1, end: 2 } })]),
    ];
    const json = JSON.stringify(await toModelMessages(msgs, model, { stripMedia: true, toolOutputMaxChars: 10 }));
    expect(json).toContain('[Attached image/png: a.png]');
    expect(json).toContain('[Tool output truncated for compaction: omitted 40 chars]');
  });

  it('maps compaction and subtask user parts to fixed sentences', async () => {
    const msgs = [user('msg_1', [{ id: 'c', sessionID: S, messageID: 'msg_1', type: 'compaction', auto: true }, { id: 's', sessionID: S, messageID: 'msg_1', type: 'subtask', prompt: 'p', description: 'd', agent: 'explore' }])];
    const out = await toModelMessages(msgs, model);
    expect(out[0]).toEqual({ role: 'user', content: [{ type: 'text', text: 'What did we do so far?' }, { type: 'text', text: 'The following tool was executed by the user' }] });
  });
});

describe('filterCompacted', () => {
  const compactionUser = (id: string, tail?: string): MessageWithParts =>
    user(id, [{ id: `${id}_c`, sessionID: S, messageID: id, type: 'compaction', auto: true, ...(tail ? { tail_start_id: tail } : {}) } as Part]);
  const summary = (id: string, parent: string): MessageWithParts => assistant(id, parent, [text(id, 'summary')], { summary: true });

  it('returns everything when nothing was compacted', () => {
    const msgs = [user('msg_1', 'a'), assistant('msg_2', 'msg_1', [text('msg_2', 'b')])];
    expect(filterCompacted(msgs).map((m) => m.info.id)).toEqual(['msg_1', 'msg_2']);
  });

  it('hides messages before a finished compaction without a tail', () => {
    const msgs = [user('msg_1', 'old'), assistant('msg_2', 'msg_1', [text('msg_2', 'x')]), compactionUser('msg_3'), summary('msg_4', 'msg_3'), user('msg_5', 'continue')];
    expect(filterCompacted(msgs).map((m) => m.info.id)).toEqual(['msg_3', 'msg_4', 'msg_5']);
  });

  it('reorders to [compaction, summary, retained tail, rest] when a tail is kept', () => {
    const msgs = [user('msg_1', 'old'), user('msg_2', 'kept'), assistant('msg_3', 'msg_2', [text('msg_3', 'kept answer')]), compactionUser('msg_4', 'msg_2'), summary('msg_5', 'msg_4'), user('msg_6', 'continue')];
    expect(filterCompacted(msgs).map((m) => m.info.id)).toEqual(['msg_4', 'msg_5', 'msg_2', 'msg_3', 'msg_6']);
  });

  it('ignores a compaction whose summary never finished', () => {
    const msgs = [user('msg_1', 'a'), compactionUser('msg_2'), assistant('msg_3', 'msg_2', [text('msg_3', 'part')], { summary: true, finish: undefined })];
    expect(filterCompacted(msgs).map((m) => m.info.id)).toEqual(['msg_1', 'msg_2', 'msg_3']);
  });
});

describe('in-memory reminders', () => {
  it('appends plan/build switch text to the last user message only, in place (the title call shares the history)', () => {
    const planAssistant = assistant('msg_2', 'msg_1', [text('msg_2', 'plan')], { agent: 'plan' });
    const original = [user('msg_1', 'a'), planAssistant, user('msg_3', 'now build')];
    const out = applyReminders(original, { agent: 'build' });
    expect(out[2]!.parts).toHaveLength(2);
    expect(out[2]!.parts[1]).toMatchObject({ type: 'text', synthetic: true });
    expect(original[2]!.parts).toHaveLength(2);
    expect(original[0]!.parts).toHaveLength(1);
    expect(applyReminders(original, { agent: 'explore' })).toBe(original);
    expect(applyReminders([user('msg_9', 'x')], { agent: 'plan' })[0]!.parts).toHaveLength(2);
  });

  it('appends the max-steps assistant message without touching the input', () => {
    const base = [{ role: 'user' as const, content: 'x' }];
    const out = withMaxStepsReminder(base);
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual({ role: 'assistant', content: MAX_STEPS_PROMPT });
    expect(base).toHaveLength(1);
    expect(MAX_STEPS_PROMPT.startsWith('CRITICAL - MAXIMUM STEPS REACHED')).toBe(true);
  });
});
