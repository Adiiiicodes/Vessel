import type { ModelMessage } from 'ai';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeNow } from '../config/env.js';
import { buildSystemPrompt, environmentBlock, skillsBlock } from '../llm/system-prompt.js';
import type { LlmTool, ModelInfo } from '../llm/types.js';
import { resolveFeatures } from '../phase2/features.js';
import { install } from '../phase2/builtin/prefix.js';
import { openStore, type MessageWithParts, type Store } from '../store/index.js';
import { deltas, knownState, overlayKey } from './delta.js';
import { buildRow, frozenTools, notAvailable } from './frozen.js';
import { dropLastTrailing, insertBeforeReminders, persistedThisTurn, trailingReminders } from './messages.js';
import { parseSystem, withDate } from './system.js';

const model = { providerID: 'deepseek', id: 'v4', api: { id: 'deepseek-v4-pro', npm: 'x' } } as unknown as ModelInfo;
const SKILLS = (names: string[]): string => skillsBlock(['<available_skills>', ...names.flatMap((n) => ['  <skill>', `    <name>${n}</name>`, '  </skill>']), '</available_skills>'].join('\n'));

function system(o: { persona?: string; day?: string; files?: Record<string, string>; skills?: string[] } = {}): string {
  return buildSystemPrompt({
    model,
    agentPrompt: o.persona ?? 'You are the build persona.\nSecond line.',
    blocks: [
      environmentBlock({ model, directory: '/app', worktree: '/', isGit: false, now: new Date(`${o.day ?? '2026-03-01'}T12:00:00Z`) }),
      ...Object.entries(o.files ?? {}).map(([file, content]) => `Instructions from: ${file}\n${content}`),
      o.skills ? SKILLS(o.skills) : undefined,
    ],
  });
}

describe('parseSystem', () => {
  it('splits persona, date, instruction blocks (multi-line content) and skills out of the real assembler output', () => {
    const parsed = parseSystem(system({ files: { '/a/AGENTS.md': 'one\ntwo', '/b/DESIGN.md': 'x' }, skills: ['alpha', 'beta'] }));
    expect(parsed.persona).toBe('You are the build persona.\nSecond line.');
    expect(parsed.date).toBe(new Date('2026-03-01T12:00:00Z').toDateString());
    expect(parsed.instructions).toEqual([
      { path: '/a/AGENTS.md', content: 'one\ntwo' },
      { path: '/b/DESIGN.md', content: 'x' },
    ]);
    expect(parsed.skillNames).toEqual(['alpha', 'beta']);
  });

  it('a system without skills or instructions parses to empty lists; withDate swaps only the date line', () => {
    const s = system();
    expect(parseSystem(s)).toMatchObject({ instructions: [], skillNames: [] });
    const moved = withDate(s, 'Tue Mar 03 2026');
    expect(parseSystem(moved).date).toBe('Tue Mar 03 2026');
    expect(moved.replace('Tue Mar 03 2026', parseSystem(s).date)).toBe(s);
  });
});

describe('deltas', () => {
  const frozen = parseSystem(system({ files: { '/a/AGENTS.md': 'one' }, skills: ['alpha', 'beta'] }));
  const known = knownState(frozen, overlayKey(frozen, []), [], '');
  const base = { agent: 'build', frozen, known, frozenToolIds: ['read', 'write', 'invalid'], liveToolIds: ['read', 'write', 'invalid'], freezeDate: true, instructionDrift: 'reminder' as const };

  it('nothing changed: nothing to say', () => {
    expect(deltas({ ...base, live: frozen })).toEqual([]);
  });

  it('day, new and changed instruction files, persona suffix, narrower skills and hidden tools are each announced', () => {
    const live = parseSystem(system({ persona: 'You are the build persona.\nSecond line.\nYou own /app/website only.', day: '2026-03-04', files: { '/a/AGENTS.md': 'one!', '/b/CONTRACT.md': 'hero' }, skills: ['beta'] }));
    const out = deltas({ ...base, live, liveToolIds: ['read', 'invalid'] });
    expect(out).toHaveLength(4);
    expect(out[0]).toContain('Persona addition:\nYou own /app/website only.');
    expect(out[0]).toContain('Skills you may use in this mode: beta.');
    expect(out[0]).toContain('Tools not available in this mode: write.');
    expect(out[1]).toContain(`<env-update date="${live.date}">`);
    expect(out.slice(2).map((x) => /path="([^"]+)"/.exec(x)?.[1])).toEqual(['/a/AGENTS.md', '/b/CONTRACT.md']);
  });

  it('what a persisted marker announced is known: nothing is said twice, and a restart (history only) agrees', () => {
    const live = parseSystem(system({ day: '2026-03-04', files: { '/a/AGENTS.md': 'one', '/b/CONTRACT.md': 'hero' }, skills: ['alpha', 'beta'] }));
    const said = deltas({ ...base, live });
    const history: MessageWithParts[] = [
      { info: { id: 'msg_9', role: 'user' } as never, parts: [{ id: 'prt_1', messageID: 'msg_9', sessionID: 's', type: 'text', synthetic: true, text: said.join('\n') }] },
    ];
    expect(deltas({ ...base, live, known: knownState(frozen, overlayKey(frozen, []), history, 'msg_1') })).toEqual([]);
    // markers at or before the freeze anchor are stale (a re-freeze)
    expect(deltas({ ...base, live, known: knownState(frozen, overlayKey(frozen, []), history, 'msg_9') })).toHaveLength(2);
  });

  it('instructionDrift=ignore and freezeDate=false drop those pieces', () => {
    const live = parseSystem(system({ day: '2026-03-04', files: { '/a/AGENTS.md': 'changed' }, skills: ['alpha', 'beta'] }));
    expect(deltas({ ...base, live, instructionDrift: 'ignore', freezeDate: false })).toEqual([]);
  });
});

describe('frozen tools', () => {
  const live = (ids: string[]): LlmTool[] => ids.map((id) => ({ id, description: `d ${id}`, jsonSchema: { type: 'object' }, execute: () => Promise.resolve(`ran ${id}`) }));

  it('freezes definitions only; executors come from the live tools, a frozen tool the agent lost refuses', async () => {
    const row = buildRow({ sessionID: 's', system: system(), tools: live(['write', 'read', 'invalid']), model: 'p/m', agent: 'build', anchor: '', now: 1 });
    expect((JSON.parse(row.toolsJson) as { id: string }[]).map((t) => t.id)).toEqual(['invalid', 'read', 'write']);
    expect(row.toolsJson).not.toContain('execute');
    const tools = frozenTools(row, live(['read', 'invalid']));
    expect(tools.map((t) => t.id)).toEqual(['invalid', 'read', 'write']);
    const ctx = { toolCallId: 'c', messages: [] };
    expect(await tools[1]?.execute?.({}, ctx)).toBe('ran read');
    await expect(tools[2]?.execute?.({}, ctx)).rejects.toThrow(notAvailable('write'));
  });
});

describe('message edits', () => {
  const R = '<system-reminder>build</system-reminder>';
  const msgs = (): ModelMessage[] => [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'build it' }, { type: 'text', text: R }] },
  ];

  it('inserts before the trailing reminders, never touches earlier messages, drops the in-memory duplicate', () => {
    const inserted = insertBeforeReminders(msgs(), 'OVERLAY', [R]);
    expect(inserted[2]?.content).toEqual([{ type: 'text', text: 'build it' }, { type: 'text', text: 'OVERLAY' }, { type: 'text', text: R }]);
    expect(inserted[0]?.content).toEqual(msgs()[0]?.content);
    expect(trailingReminders(inserted, [R])).toEqual([R]);
    expect(dropLastTrailing(inserted, [R], R)[2]?.content).toEqual([{ type: 'text', text: 'build it' }, { type: 'text', text: 'OVERLAY' }]);
    expect(dropLastTrailing(msgs(), [R], 'other')).toHaveLength(3);
  });

  it('persistedThisTurn counts only synthetic parts of the current turn (a hook-appended message is not a turn start)', () => {
    const part = (messageID: string, text: string, extra: object = {}): MessageWithParts['parts'][number] => ({ id: `prt_${messageID}`, messageID, sessionID: 's', type: 'text' as const, text, ...extra });
    const history: MessageWithParts[] = [
      { info: { id: 'msg_1', role: 'user' } as never, parts: [part('msg_1', 'turn one'), part('msg_1', R, { synthetic: true })] },
      { info: { id: 'msg_2', role: 'user' } as never, parts: [part('msg_2', 'turn two')] },
      { info: { id: 'msg_3', role: 'user' } as never, parts: [part('msg_3', 'nudge', { synthetic: true, metadata: { astra_hook: 'stuck' } })] },
    ];
    expect(persistedThisTurn(history, R)).toBe(false); // persisted in turn one only
    history[1]?.parts.push(part('msg_2', R, { synthetic: true }));
    expect(persistedThisTurn(history, R)).toBe(true);
  });
});

describe('clock seam (ASTRA_FAKE_NOW, test only)', () => {
  it('unset: no seam; an ISO value: fixed clock; @file: re-read on every call, falling back to the real clock', () => {
    expect(fakeNow({})).toBeUndefined();
    expect(fakeNow({ ASTRA_FAKE_NOW: '2026-03-01T12:00:00Z' })?.().toISOString()).toBe('2026-03-01T12:00:00.000Z');
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'astra-now-')), 'now');
    const clock = fakeNow({ ASTRA_FAKE_NOW: `@${file}` });
    expect(Math.abs((clock?.().getTime() ?? 0) - Date.now())).toBeLessThan(5000); // missing file
    writeFileSync(file, '2026-03-03T12:00:00Z\n');
    expect(clock?.().toISOString()).toBe('2026-03-03T12:00:00.000Z');
    writeFileSync(file, '2026-03-05T12:00:00Z');
    expect(clock?.().toISOString()).toBe('2026-03-05T12:00:00.000Z');
    writeFileSync(file, 'garbage');
    expect(Math.abs((clock?.().getTime() ?? 0) - Date.now())).toBeLessThan(5000);
  });
});

describe('hook: what the model can still see', () => {
  const ON = { experimental: { astra: { cacheStable: { freezeSystem: true, freezeTools: true, freezeDate: true, persistReminders: true } } } };
  const persona = 'You are the build persona.';
  const frozenSystem = system({ persona, skills: ['alpha'] });
  const refineSystem = system({ persona: `${persona}\nYou refine.`, skills: ['alpha'] });

  function setup(compacted: boolean): { requestPrepare: (ctx: never, req: never) => { messages?: ModelMessage[] } | void; ctx: object; store: Store; sessionID: string } {
    const dirName = mkdtempSync(path.join(os.tmpdir(), 'astra-hook-'));
    const { store } = openStore(path.join(dirName, 'a.db'));
    const session = store.createSession({ directory: '/app' });
    const sessionID = session.id;
    const user = (id: string): MessageWithParts['info'] => ({ id, sessionID, role: 'user', time: { created: 1 }, agent: 'refine', model: { providerID: 'p', modelID: 'm' } });
    const assistant = (id: string, parentID: string, summary: boolean): MessageWithParts['info'] =>
      ({ id, sessionID, role: 'assistant', parentID, mode: 'x', agent: 'refine', path: { cwd: '/', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, modelID: 'm', providerID: 'p', time: { created: 1, completed: 2 }, finish: 'stop', ...(summary ? { summary: true } : {}) }) as never;
    const text = (messageID: string, id: string, body: string, synthetic = false): Parameters<Store['upsertPart']>[0] => ({ id, messageID, sessionID, type: 'text', text: body, ...(synthetic ? { synthetic: true } : {}) });
    const overlay = `<agent-overlay name="refine" key="${overlayKey(parseSystem(refineSystem), [])}">\nPersona addition:\nYou refine.\n</agent-overlay>`;
    store.setPrefix(buildRow({ sessionID, system: frozenSystem, tools: [], model: 'p/m', agent: 'build', anchor: 'msg_00', now: 1 }));
    store.upsertMessage(user('msg_01'));
    store.upsertPart(text('msg_01', 'prt_01', 'work'));
    store.upsertPart(text('msg_01', 'prt_02', overlay, true));
    store.upsertMessage(assistant('msg_02', 'msg_01', false));
    if (compacted) {
      store.upsertMessage(user('msg_03'));
      store.upsertPart({ id: 'prt_03', messageID: 'msg_03', sessionID, type: 'compaction', auto: true });
      store.upsertMessage(assistant('msg_04', 'msg_03', true));
      store.upsertPart(text('msg_04', 'prt_04', 'summary'));
    }
    store.upsertMessage(user('msg_05'));
    store.upsertPart(text('msg_05', 'prt_05', 'continue'));
    store.upsertMessage(assistant('msg_06', 'msg_05', false)); // the step's own, still empty
    let hooks: { requestPrepare?: (ctx: never, req: never) => { messages?: ModelMessage[] } | void } = {};
    install({ register: (_name: string, h: typeof hooks) => void (hooks = h) } as never, resolveFeatures(ON), () => undefined, {} as never);
    const ctx = { sessionID, agent: 'refine', model: { providerID: 'p', modelID: 'm' }, step: 5, store, messages: () => store.listMessages(sessionID), features: resolveFeatures(ON) };
    return { requestPrepare: hooks.requestPrepare as never, ctx, store, sessionID };
  }
  const req = (): object => ({ system: refineSystem, tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'continue' }] }] });

  it('an overlay that is still in the history is not announced again', () => {
    const { requestPrepare, ctx } = setup(false);
    expect(requestPrepare(ctx as never, req() as never)?.messages).toBeUndefined();
  });

  it('a compaction that hid the overlay makes the next turn start announce it again', () => {
    const { requestPrepare, ctx, store, sessionID } = setup(true);
    const out = requestPrepare(ctx as never, req() as never);
    expect(JSON.stringify(out?.messages)).toContain('<agent-overlay name=\\"refine\\"');
    expect(store.listMessages(sessionID).find((m) => m.info.id === 'msg_05')?.parts.some((p) => p.type === 'text' && p.text.includes('<agent-overlay'))).toBe(true);
  });
});
