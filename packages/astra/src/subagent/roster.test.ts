// P3-D1 subagent roster: policy, slots, result-contract parsers, the runner's budgets (timeout, step limit, marker, telemetry, concurrency cap,
// depth) and the scenario over HTTP (scripted provider): reasoning effort reaches the child request only, the task tool description is the same
// in every parent request, the usage instruction is persisted once, and with the flag off nothing changes.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentTable } from '../agents/index.js';
import { EventBus, type BusEvent } from '../events/index.js';
import { newMessageId, newPartId } from '../ids/index.js';
import { ROSTER_KIND } from '../phase2/builtin/roster.js';
import { chatSse, makeRig, miniConfig, sseResponse, type Rig } from '../session/__fixtures__/rig.js';
import { openStore, type AssistantMessage, type MessageWithParts, type Store, type UserMessage } from '../store/index.js';
import type { SubagentRequest } from '../tools/types.js';
import { createSubagentRunner, type SubagentCaller } from './runner.js';
import { DEFAULT_BUDGETS, PARTIAL_PREFIX, Roster, parseOracle, parseReview, parseRosterPolicy } from './roster.js';

const never = new AbortController().signal;

describe('parseRosterPolicy', () => {
  it('defaults, and keeps only valid overrides', () => {
    const d = parseRosterPolicy(undefined);
    expect(d.maxConcurrent).toBe(3);
    expect(d.budgets).toEqual(DEFAULT_BUDGETS);
    const p = parseRosterPolicy({ maxConcurrent: 0, budgets: { oracle: { timeoutMs: 1000, maxOutputTokens: -5 }, critic: { timeoutMs: 5 }, bad: 3 } });
    expect(p.maxConcurrent).toBe(3);
    expect(p.budgets['oracle']).toEqual({ timeoutMs: 1000, maxOutputTokens: DEFAULT_BUDGETS['oracle']?.maxOutputTokens });
    expect(p.budgets['critic']?.timeoutMs).toBe(5);
    expect(p.budgets['bad']).toBeUndefined();
  });
});

describe('Roster slots', () => {
  it('hands the 4th acquire a slot only when one is released, per parent, and cancels waiters on abort', async () => {
    const r = new Roster();
    const held = await Promise.all([r.acquire('p', never), r.acquire('p', never), r.acquire('p', never)]);
    let fourth = false;
    const pending = r.acquire('p', never).then((release) => ((fourth = true), release));
    await Promise.resolve();
    expect(fourth).toBe(false);
    (await r.acquire('other', never))(); // another parent has its own slots
    held[0]?.();
    held[0]?.(); // idempotent
    const release4 = await pending;
    expect(fourth).toBe(true);
    const abort = new AbortController();
    const waiting = r.acquire('p', abort.signal);
    abort.abort();
    await expect(waiting).rejects.toThrow('Task cancelled');
    held[1]?.();
    held[2]?.();
    release4();
  });
});

describe('result contracts', () => {
  it('parses a reviewer FAIL with severities, unmet items and checked files', () => {
    const r = parseReview(
      ['VERDICT: FAIL', 'FINDINGS:', '- [blocker] app/page.tsx:12 - Hero is never imported - import it', '- [minor] lib/a.ts:3 - unused export - drop it', 'UNMET BRIEF ITEMS:', '- pricing page', 'CHECKED: app/page.tsx, lib/a.ts'].join('\n'),
    );
    expect(r.verdict).toBe('fail');
    expect(r.findings.map((f) => f.severity)).toEqual(['blocker', 'minor']);
    expect(r.findings[0]?.text).toContain('Hero is never imported');
    expect(r.unmet).toEqual(['pricing page']);
    expect(r.checked).toEqual(['app/page.tsx', 'lib/a.ts']);
  });

  it('PASS with "- none" has no findings; markdown headings are tolerated; no VERDICT is malformed', () => {
    const r = parseReview('**VERDICT:** PASS\n**FINDINGS:**\n- none\nUNMET BRIEF ITEMS:\n- none\nCHECKED: a.ts');
    expect(r).toMatchObject({ verdict: 'pass', findings: [], unmet: [], checked: ['a.ts'] });
    expect(parseReview('Looks fine to me.').verdict).toBe('malformed');
  });

  it('parses an oracle answer, and rejects one without a diagnosis or a plan', () => {
    const o = parseOracle(['DIAGNOSIS: the route handler returns before the db call resolves.', 'EVIDENCE:', '- api/route.ts:20 - missing await', 'FIX PLAN:', '1. add await at api/route.ts:20', '2. rerun the build', 'CONFIDENCE: high', 'IF WRONG: check the pool size'].join('\n'));
    expect(o).toMatchObject({ confidence: 'high', evidence: ['api/route.ts:20 - missing await'], plan: ['add await at api/route.ts:20', 'rerun the build'], ifWrong: 'check the pool size' });
    expect(o?.diagnosis).toContain('before the db call');
    expect(parseOracle('DIAGNOSIS: x')).toBeUndefined();
    expect(parseOracle('just try again')).toBeUndefined();
  });
});

// ---- the runner's budgets --------------------------------------------------------------------------------------------

let dir: string;
let store: Store;
let bus: EventBus;
let events: BusEvent[];
let parentId: string;
let callMessageId: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'astra-roster-'));
  store = openStore(path.join(dir, 'astra.db')).store;
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  parentId = store.createSession({ directory: '/app', agent: 'build', permission: [] }).id;
  callMessageId = addAssistant(parentId).id;
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function addAssistant(sessionID: string, text?: string): AssistantMessage {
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
  };
  store.upsertMessage(info);
  if (text !== undefined) store.upsertPart({ id: newPartId(), messageID: info.id, sessionID, type: 'text', text });
  return info;
}

const reply = (sessionID: string, text: string): MessageWithParts => ({
  info: addAssistant(sessionID),
  parts: [{ id: newPartId(), messageID: 'm', sessionID, type: 'text' as const, text }],
});

const agents = new AgentTable({
  config: { agent: { reviewer: { mode: 'subagent', steps: 2, permission: { read: 'allow' } }, oracle: { mode: 'subagent', steps: 5 } } },
  paths: { dataDir: '/data', tmpDir: '/tmp', toolOutputDir: '/data/tool-output', worktree: '/' },
  skillDirs: [],
});

function runner(roster: Roster | undefined, runPrompt: Parameters<typeof createSubagentRunner>[0]['runPrompt']): ReturnType<typeof createSubagentRunner> {
  return createSubagentRunner({
    store,
    bus,
    agents,
    config: {},
    fs: { worktree: '/', stat: () => Promise.resolve(undefined) },
    newMessageId,
    runPrompt,
    ...(roster ? { roster } : {}),
  });
}
const caller = (sessionID = parentId, messageID = callMessageId): SubagentCaller => ({ sessionID, messageID, abort: new AbortController().signal });
const request = (subagentType: string, prompt = 'check it'): SubagentRequest => ({ description: 'review', prompt, subagentType, onSession: () => undefined });
const finished = (): Record<string, unknown>[] => events.filter((e) => (e.type as string) === 'astra.subagent.finished').map((e) => e.properties as Record<string, unknown>);

describe('runner budgets', () => {
  it('without a roster nothing is added: plain text, no event, no timer', async () => {
    const run = runner(undefined, (sessionID) => Promise.resolve(reply(sessionID, 'plain')));
    expect((await run(caller())(request('reviewer'))).text).toBe('plain');
    expect(finished()).toEqual([]);
  });

  it('a clean child returns its text unchanged and one telemetry record: kind child, agent, steps, cost, served model', async () => {
    const roster = new Roster();
    const run = runner(roster, (sessionID) => {
      roster.noteStep(sessionID, { costUsd: 0.01, servedModel: 'deepseek-v4-pro-0801', finish: 'stop' });
      return Promise.resolve(reply(sessionID, 'VERDICT: PASS'));
    });
    const result = await run(caller())(request('reviewer'));
    expect(result.text).toBe('VERDICT: PASS');
    expect(finished()).toEqual([
      expect.objectContaining({ sessionID: parentId, childSessionID: result.sessionId, kind: 'child', agent: 'reviewer', steps: 1, costUsd: 0.01, servedModel: 'deepseek-v4-pro-0801', outcome: 'ok' }),
    ]);
  });

  it('step limit: the answer comes back behind a partial marker', async () => {
    const roster = new Roster();
    const run = runner(roster, (sessionID) => {
      for (let i = 0; i < 2; i++) roster.noteStep(sessionID, { costUsd: 0.001, finish: i === 1 ? 'stop' : 'tool-calls' });
      return Promise.resolve(reply(sessionID, 'summary so far'));
    });
    const result = await run(caller())(request('reviewer'));
    expect(result.text.startsWith(PARTIAL_PREFIX)).toBe(true);
    expect(result.text).toContain('step limit 2 reached');
    expect(result.text.endsWith('summary so far')).toBe(true);
    expect(finished()[0]).toMatchObject({ outcome: 'partial', reason: 'step limit 2 reached', steps: 2 });
  });

  it('output token limit (finish length on the last step) is marked too', async () => {
    const roster = new Roster();
    const run = runner(roster, (sessionID) => {
      roster.noteStep(sessionID, { costUsd: 0, finish: 'length' });
      return Promise.resolve(reply(sessionID, 'cut off mid sen'));
    });
    expect((await run(caller())(request('oracle'))).text).toContain('output token limit reached');
  });

  it('a child that outlives its wall clock is aborted and the caller gets its partial text, never a hang (also when the child ignores the abort)', async () => {
    const roster = new Roster(parseRosterPolicy({ budgets: { reviewer: { timeoutMs: 30 } } }));
    let aborted = false;
    const run = runner(roster, (sessionID, _input, signal) => {
      addAssistant(sessionID, 'half a review');
      signal.addEventListener('abort', () => (aborted = true));
      return new Promise<MessageWithParts>(() => undefined); // never settles, even after the abort
    });
    const result = await run(caller())(request('reviewer'));
    expect(aborted).toBe(true);
    expect(result.text).toContain('timeout after 0s');
    expect(result.text.endsWith('half a review')).toBe(true);
    expect(finished()[0]).toMatchObject({ outcome: 'partial', agent: 'reviewer' });
  });

  it('a child that rejects with AbortError after the timeout is also a partial result, not an error', async () => {
    const roster = new Roster(parseRosterPolicy({ budgets: { oracle: { timeoutMs: 20 } } }));
    const run = runner(roster, (_sessionID, _input, signal) => new Promise<MessageWithParts>((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))));
    const result = await run(caller())(request('oracle'));
    expect(result.text.startsWith(PARTIAL_PREFIX)).toBe(true);
  });

  it('a parent abort is still a cancellation, not a partial result', async () => {
    const roster = new Roster();
    const abort = new AbortController();
    const run = runner(roster, (_sessionID, _input, signal) => new Promise<MessageWithParts>((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))));
    const pending = run({ ...caller(), abort: abort.signal })(request('reviewer'));
    setTimeout(() => abort.abort(), 10);
    await expect(pending).rejects.toThrow('Task cancelled');
  });

  it('depth limit 1: a child session cannot start a child; the reviewer child has task denied', async () => {
    const roster = new Roster();
    const run = runner(roster, (sessionID) => Promise.resolve(reply(sessionID, 'ok')));
    const result = await run(caller())(request('reviewer'));
    const child = store.getSession(result.sessionId)!;
    expect(child.permission).toContainEqual({ permission: 'task', pattern: '*', action: 'deny' });
    const childCall = addAssistant(child.id);
    await expect(run(caller(child.id, childCall.id))(request('reviewer'))).rejects.toThrow('Subagent depth limit reached (1)');
  });

  it('caps parallel children per parent at 3: with 4 task calls the 4th starts only after one finishes', async () => {
    const roster = new Roster();
    const gates: (() => void)[] = [];
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const run = runner(roster, (sessionID) => {
      started.push(sessionID);
      active++;
      peak = Math.max(peak, active);
      return new Promise<MessageWithParts>((resolve) =>
        gates.push(() => {
          active--;
          resolve(reply(sessionID, 'done'));
        }),
      );
    });
    const calls = [1, 2, 3, 4].map(() => run(caller())(request('oracle')));
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toHaveLength(3);
    gates[0]?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toHaveLength(4);
    gates.slice(1).forEach((open) => open());
    await Promise.all(calls);
    expect(peak).toBe(3);
  });
});

// ---- the scenario over HTTP ------------------------------------------------------------------------------------------

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
// a child's requests carry the parent's session id (llm/request.ts)
const isChildInit = (init: RequestInit): boolean => new Headers(init.headers as HeadersInit).has('x-parent-session-id');

function rosterAgentsConfig(): Record<string, unknown> {
  const readOnly = { read: 'allow', edit: 'deny', bash: 'deny', task: 'deny', todowrite: 'deny' };
  return {
    reviewer: { mode: 'subagent', description: 'Fresh-context reviewer.', prompt: 'You review.', steps: 6, options: { reasoningEffort: 'low' }, permission: readOnly },
    oracle: { mode: 'subagent', description: 'Second opinion.', prompt: 'You diagnose.', steps: 6, options: { reasoningEffort: 'high' }, permission: readOnly },
  };
}

async function scenario(o: { declare: boolean; flags?: Record<string, unknown>; calls?: string[] }): Promise<Rig> {
  const base = miniConfig();
  (base['provider'] as { deepseek: { models: Record<string, { options: unknown }> } }).deepseek.models['deepseek-v4-pro']!.options = { reasoningEffort: 'medium' };
  const config = miniConfig({
    permission: { edit: 'allow', bash: 'allow', webfetch: 'deny', external_directory: { '*': 'deny' } },
    provider: base['provider'],
    agent: { build: { mode: 'primary', model: 'deepseek/deepseek-v4-pro', prompt: 'You are a test persona.' }, ...(o.declare ? rosterAgentsConfig() : {}) },
    experimental: { astra: { telemetry: { enabled: true }, ...(o.flags ?? {}) } },
  });
  const calls = o.calls ?? ['reviewer', 'oracle'];
  let parentStep = 0;
  let active = 0;
  let peak = 0;
  rig = await makeRig({
    config,
    provider: async (body, init) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      if (isChildInit(init)) {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 40));
        active--;
        return sseResponse(chatSse({ text: 'VERDICT: PASS\nFINDINGS:\n- none' }));
      }
      const step = parentStep++;
      if (step === 0) {
        return sseResponse(chatSse({ tools: [{ id: 'call_r', name: 'read', args: { filePath: path.join(rig?.dir ?? '', 'x.txt') } }] }));
      }
      if (step === 1) {
        return sseResponse(chatSse({ tools: calls.map((agent, i) => ({ id: `call_t${i}`, name: 'task', args: { description: `ask ${agent}`, prompt: `CHILD-TASK ${i}`, subagent_type: agent } })) }));
      }
      return sseResponse(chatSse({ text: 'parent done' }));
    },
  });
  (rig as Rig & { peak?: () => number }).peak = () => peak;
  const session = await rig.createSession();
  const res = await rig.prompt(session.id, { parts: [{ type: 'text', text: 'build it' }], agent: 'build' });
  expect(res.status).toBe(200);
  return rig;
}

const norm = (value: unknown): string => JSON.stringify(value).replace(/astra-e2e-[A-Za-z0-9]+/g, 'astra-e2e-X').replace(/ses_[A-Za-z0-9]+/g, 'ses_X');
const peakOf = (r: Rig): number => (r as Rig & { peak: () => number }).peak();
const parentReqs = (r: Rig): Record<string, unknown>[] => r.requests.filter((q) => !isTitle(q.body) && !('x-parent-session-id' in q.headers)).map((q) => q.body);
const childReqs = (r: Rig): Record<string, unknown>[] => r.requests.filter((q) => 'x-parent-session-id' in q.headers).map((q) => q.body);
const toolsJson = (body: Record<string, unknown>): string => JSON.stringify(body['tools']);
const taskDescription = (body: Record<string, unknown>): string =>
  String((body['tools'] as { function: { name: string; description: string } }[]).find((t) => t.function.name === 'task')?.function.description);
const storedKinds = (r: Rig): string[] =>
  r.ctx.store().listSessions().flatMap((s) => r.ctx.store().listMessages(s.id)).flatMap((m) => m.parts).flatMap((p) => (p.type === 'text' && typeof p.metadata?.['astra_hook'] === 'string' ? [String(p.metadata['astra_hook'])] : []));

describe('scenario roster over HTTP', () => {
  it('flag on: effort and output cap reach the child requests only; the parent keeps its effort', async () => {
    const r = await scenario({ declare: true, flags: { agents: { roster: true } } });
    const parent = parentReqs(r);
    expect(parent.length).toBeGreaterThanOrEqual(3);
    for (const body of parent) expect(body['reasoning_effort']).toBe('medium');
    const kids = childReqs(r);
    expect(kids).toHaveLength(2);
    expect(kids.map((b) => b['reasoning_effort']).sort()).toEqual(['high', 'low']);
    // each child's step is capped by its roster budget; the parent keeps the model's own limit
    expect(kids.map((b) => b['max_tokens']).sort()).toEqual([10_000, 16_000]);
    for (const body of parent) expect(body['max_tokens']).not.toBe(10_000);
    expect(parent.every((b) => b['max_tokens'] === parent[0]?.['max_tokens'])).toBe(true);
  });

  it('flag on: the task tool lists the roster and its description (so the whole tools array) is identical in every parent request', async () => {
    const r = await scenario({ declare: true, flags: { agents: { roster: true } } });
    const parent = parentReqs(r);
    const description = taskDescription(parent[0] ?? {});
    expect(description).toContain('- reviewer: Fresh-context reviewer.');
    expect(description).toContain('- oracle: Second opinion.');
    for (const body of parent) expect(toolsJson(body)).toBe(toolsJson(parent[0] ?? {}));
    // the children cannot start children: no task tool in their requests
    for (const body of childReqs(r)) expect(toolsJson(body)).not.toContain('"name":"task"');
  });

  it('flag on: one telemetry record per child, and the usage instruction is persisted once and only extends the history', async () => {
    const r = await scenario({ declare: true, flags: { agents: { roster: true } } });
    const done = r.events.filter((e) => (e.type as string) === 'astra.subagent.finished').map((e) => e.properties as Record<string, unknown>);
    expect(done.map((p) => p['agent']).sort()).toEqual(['oracle', 'reviewer']);
    for (const p of done) expect(p).toMatchObject({ kind: 'child', steps: 1, outcome: 'ok', servedModel: 'deepseek-v4-pro' });
    expect(storedKinds(r).filter((k) => k === ROSTER_KIND)).toHaveLength(1);
    const parent = parentReqs(r);
    const text = (b: Record<string, unknown>): string => JSON.stringify(b['messages']);
    expect(text(parent[0] ?? {})).not.toContain('Before you finish a large build');
    expect(text(parent[1] ?? {})).toContain('Before you finish a large build');
    expect(text(parent.at(-1) ?? {}).split('Before you finish a large build')).toHaveLength(2);
    for (let i = 1; i < parent.length; i++) {
      const prev = parent[i - 1]?.['messages'] as unknown[];
      const next = parent[i]?.['messages'] as unknown[];
      expect(prev.every((m, j) => JSON.stringify(m) === JSON.stringify(next[j]))).toBe(true);
    }
  });

  it('composes with cacheStable and the batching nudge: both messages are persisted once and every request still extends the one before', async () => {
    const flags = { agents: { roster: true }, prompt: { batchNudge: true }, cacheStable: { freezeSystem: true, freezeTools: true, freezeDate: true, persistReminders: true } };
    const r = await scenario({ declare: true, flags });
    const kinds = storedKinds(r);
    expect(kinds.filter((k) => k === ROSTER_KIND)).toHaveLength(1);
    expect(kinds.filter((k) => k === 'batching')).toHaveLength(1);
    const parent = parentReqs(r);
    for (let i = 1; i < parent.length; i++) {
      const prev = parent[i - 1]?.['messages'] as unknown[];
      const next = parent[i]?.['messages'] as unknown[];
      expect(prev.every((m, j) => JSON.stringify(m) === JSON.stringify(next[j])), `request ${i} extends request ${i - 1}`).toBe(true);
      expect(toolsJson(parent[i] ?? {})).toBe(toolsJson(parent[0] ?? {}));
    }
    expect(JSON.stringify(parent.at(-1)?.['messages'])).toContain('Before you finish a large build');
  });

  it('flag on, 4 parallel task calls in one step: at most 3 children run at once and all four answer', async () => {
    const r = await scenario({ declare: true, flags: { agents: { roster: true } }, calls: ['reviewer', 'oracle', 'reviewer', 'oracle'] });
    expect(childReqs(r)).toHaveLength(4);
    expect(peakOf(r)).toBe(3);
  });

  it('flag off: no limit, no instruction, no telemetry record, and request bodies equal a run that never mentions the flag', async () => {
    const off = await scenario({ declare: false, flags: { agents: { roster: false } }, calls: ['explore'] });
    const offBodies = norm(parentReqs(off));
    expect(storedKinds(off)).not.toContain(ROSTER_KIND);
    expect(off.events.some((e) => (e.type as string) === 'astra.subagent.finished')).toBe(false);
    expect(childReqs(off).every((b) => b['max_tokens'] !== 6_000)).toBe(true);
    await off.close();
    rig = undefined;
    const plain = await scenario({ declare: false, calls: ['explore'] });
    expect(norm(parentReqs(plain))).toBe(offBodies);
  });
});
