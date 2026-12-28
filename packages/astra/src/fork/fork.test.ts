// O1 harness primitives over HTTP (docs/astra-rebuild/24): a scripted provider drives the real server, loop, processor and tools.
// submit_plan -> stubs -> fork -> concurrent workers -> join -> full-context merge, with every property that keeps the fork a cache hit
// asserted on the PROVIDER LOG (what was actually sent), not on internal state.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { webPlan } from '../workplan/__fixtures__/plan.js';
import type { WorkPlan } from '../workplan/schema.js';
import { chatSse, errorResponse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import type { MessageWithParts, SessionInfo, ToolPart } from '../store/index.js';
import { FORK_JOIN_META } from './worker.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const FREEZE = { freezeSystem: true, freezeTools: true, freezeDate: true, persistReminders: true };
const ON = { cacheStable: FREEZE, orchestration: { plan: true, fork: true }, telemetry: { enabled: true } };
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), reject(new Error('aborted'))), { once: true });
  });

interface Msg {
  role: string;
  content: unknown;
}
type Body = Record<string, unknown> & { messages: Msg[] };
const textOf = (m: Msg | undefined): string =>
  typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? (m?.content as { text?: string }[]).map((p) => p.text ?? '').join('\n') : JSON.stringify(m?.content);
const lastUserText = (body: Body): string => textOf([...body.messages].reverse().find((m) => m.role === 'user'));
const withoutMessages = (body: Body): string => JSON.stringify({ ...body, messages: undefined });

const USAGE = { prompt: 1000, completion: 50, hit: 900 };

/** A worker that writes one file and reports. */
const writes = (unit: string, dir: string, file: string, content: string): ChatSpec[] => [
  { reasoning: `thinking about ${unit}`, tools: [{ id: `call_${unit}`, name: 'write', args: { filePath: path.join(dir, file), content } }], usage: USAGE },
  { text: `WORKER REPORT: ${unit} written`, usage: USAGE },
];

interface WorkerReport {
  sessionID: string;
  unitIds: string[];
  outcome: string;
  reason?: string;
  steps: number;
}
interface Joined {
  forkId: string;
  alreadyJoined: boolean;
  mergeMessageID: string;
  workers: WorkerReport[];
  violations: { path: string; change: string; units: string[] }[];
  degraded?: boolean;
  hitShare?: number;
}
const outcomes = (j: Joined): string[] => j.workers.map((w) => w.outcome);
const unitOf = (j: Joined, unit: string): WorkerReport => j.workers.find((w) => w.unitIds[0] === unit) as WorkerReport;

interface Setup {
  flags?: Record<string, unknown>;
  workers?: (dir: string) => Record<string, ChatSpec[]>;
  plan?: WorkPlan;
  delayMs?: number;
  /** a response instead of the scripted spec, per unit and request number */
  override?: (unit: string, n: number, signal: AbortSignal | undefined) => Promise<Response> | Response | undefined;
  extraTools?: boolean;
}

interface Ctx {
  r: Rig;
  session: SessionInfo;
  dir: string;
  plan: WorkPlan;
  /** the request body of the parent's final step before the fork */
  parentLast: Body;
  workerBodies: Map<string, Body[]>;
  parentBodies: Body[];
  inflight: { max: number };
  fork(body?: Record<string, unknown>): Promise<{ status: number; json: Joined }>;
}

async function start(setup: Setup = {}): Promise<Ctx> {
  const plan = setup.plan ?? webPlan();
  let dir = '';
  const parentSteps: ChatSpec[] = [
    { text: 'hello', usage: USAGE },
    { reasoning: 'plan the work', tools: [{ id: 'call_plan', name: 'submit_plan', args: plan as unknown as Record<string, unknown> }], usage: USAGE },
    { reasoning: 'foundation', tools: [{ id: 'call_found', name: 'write', args: { filePath: 'LAYOUT', content: 'export default function Layout({ children }: { children: unknown }) { return children; }' } }], usage: USAGE },
    { reasoning: 'done with the foundation', text: 'Foundation complete.', usage: USAGE },
  ];
  let parentIndex = 0;
  let scripts: Record<string, ChatSpec[]> | undefined;
  const used = new Map<string, number>();
  const workerBodies = new Map<string, Body[]>();
  const parentBodies: Body[] = [];
  const inflight = { now: 0, max: 0 };
  const flags = { ...ON, ...(setup.flags ?? {}) };
  const config = miniConfig({ experimental: { astra: setup.extraTools ? { ...flags, tools: { multiOp: true } } : flags } });
  rig = await makeRig({
    config,
    provider: async (raw, init) => {
      const body = raw as Body;
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      const assignment = /^UNIT (.+)$/m.exec(lastUserText(body));
      if (assignment) {
        const unit = (assignment[1] as string).split(',')[0]?.trim() as string;
        workerBodies.set(unit, [...(workerBodies.get(unit) ?? []), body]);
        const n = used.get(unit) ?? 0;
        used.set(unit, n + 1);
        inflight.now++;
        inflight.max = Math.max(inflight.max, inflight.now);
        try {
          await sleep(setup.delayMs ?? 25, init.signal ?? undefined);
          const overridden = await setup.override?.(unit, n, init.signal ?? undefined);
          if (overridden) return overridden;
          scripts ??= setup.workers?.(dir) ?? {};
          return sseResponse(chatSse(scripts[unit]?.[n] ?? { text: `WORKER REPORT: ${unit} done`, usage: USAGE }));
        } finally {
          inflight.now--;
        }
      }
      parentBodies.push(body);
      const spec = parentSteps[parentIndex++] ?? { text: 'ok', usage: USAGE };
      const first = spec.tools?.[0];
      if (first?.name === 'write' && (first.args as { filePath?: string }).filePath === 'LAYOUT') (first.args as { filePath: string }).filePath = path.join(dir, 'app', 'layout.tsx');
      return sseResponse(chatSse(spec));
    },
    runtime: { now: () => new Date('2026-03-01T10:00:00Z') },
  });
  const r = rig;
  dir = r.dir;
  const session = await r.createSession();
  const say = (text: string): Promise<unknown> => r.prompt(session.id, { parts: [{ type: 'text', text }], agent: 'build' });
  await say('hello');
  await say('build the bakery site');
  const parentLast = parentBodies[parentBodies.length - 1] as Body;
  return {
    r,
    session,
    dir,
    plan,
    parentLast,
    workerBodies,
    parentBodies,
    inflight,
    fork: async (body = { groups: plan.units.map((u) => ({ unitIds: [u.id] })) }) => {
      const res = await r.post(`/session/${session.id}/fork/run`, body);
      return { status: res.status, json: JSON.parse(res.body) as Joined };
    },
  };
}

const children = (c: Ctx): SessionInfo[] => c.r.ctx.store().listChildren(c.session.id).filter((s) => s.metadata?.['forkId'] !== undefined);
const toolParts = (c: Ctx, sessionID: string): ToolPart[] => c.r.ctx.store().listMessages(sessionID).flatMap((m) => m.parts.filter((p): p is ToolPart => p.type === 'tool'));
const mergeMessage = (c: Ctx): MessageWithParts | undefined => c.r.ctx.store().listMessages(c.session.id).find((m) => m.parts.some((p) => p.type === 'text' && p.metadata?.[FORK_JOIN_META] !== undefined));
const mergeTexts = (c: Ctx): string[] => (mergeMessage(c)?.parts ?? []).flatMap((p) => (p.type === 'text' ? [p.text] : []));

describe('flags off', () => {
  it('has no submit_plan tool in the request and no orchestration routes', async () => {
    const c = await start({ flags: { orchestration: { plan: false, fork: false } } });
    const names = (c.parentLast['tools'] as { function: { name: string } }[]).map((t) => t.function.name);
    expect(names).not.toContain('submit_plan');
    expect((await c.r.post(`/session/${c.session.id}/fork`, {})).status).toBe(404);
    const put = await c.r.app.inject({ method: 'PUT', url: `/session/${c.session.id}/workplan?directory=${encodeURIComponent(c.dir)}`, payload: JSON.stringify(webPlan()), headers: { 'content-type': 'application/json' } });
    expect(put.statusCode).toBe(404);
  });

  it('refuses to arm without the frozen prefix and says why', async () => {
    const c = await start({ flags: { cacheStable: { freezeSystem: true, freezeTools: false, freezeDate: false, persistReminders: false } } });
    expect((c.parentLast['tools'] as { function: { name: string } }[]).map((t) => t.function.name)).not.toContain('submit_plan');
    const res = await c.r.post(`/session/${c.session.id}/fork`, {});
    expect(res.status).toBe(409);
    expect(res.body).toContain('cacheStable.freezeTools');
  });
});

describe('submit_plan', () => {
  it('stores a valid plan, writes the stubs, announces it, and sits in the frozen tool list', async () => {
    const c = await start();
    expect((c.parentLast['tools'] as { function: { name: string } }[]).map((t) => t.function.name)).toContain('submit_plan');
    const stored = c.r.ctx.store().requireSession(c.session.id);
    expect((stored.metadata?.['workplan'] as WorkPlan).units.map((u) => u.id)).toEqual(['home', 'menu', 'contact']);
    expect(readFileSync(path.join(c.dir, 'app/menu/page.tsx'), 'utf8')).toContain('astra:stub unit=menu');
    const accepted = c.r.events.find((e) => (e.type as string) === 'astra.workplan.accepted')?.properties as unknown as { mode: string; k: number; atMs: number };
    expect(accepted).toMatchObject({ mode: 'fanout', k: 3 });
    expect(accepted.atMs).toBeGreaterThan(0);
    const tool = toolParts(c, c.session.id).find((p) => p.tool === 'submit_plan');
    expect(tool?.state.status === 'completed' && tool.state.output).toContain('Plan accepted: 3 units');
    expect(tool?.state.status === 'completed' && tool.state.output).toContain('ONLY the foundation');
  });

  it('returns model-visible errors for an invalid plan, then abandons after the third', async () => {
    const bad = webPlan((p) => void p.units[1]!.owns.push('app/contact/page.tsx'));
    let n = 0;
    let dir = '';
    rig = await makeRig({
      config: miniConfig({ experimental: { astra: ON } }),
      provider: (raw) => {
        const body = raw as Body;
        if (isTitle(body)) return sseResponse(chatSse({ text: 'T' }));
        n++;
        return sseResponse(chatSse(n <= 3 ? { tools: [{ id: `p${n}`, name: 'submit_plan', args: bad as unknown as Record<string, unknown> }] } : { text: 'building alone' }));
      },
    });
    dir = rig.dir;
    const session = await rig.createSession();
    await rig.prompt(session.id, { parts: [{ type: 'text', text: 'go' }], agent: 'build' });
    const parts = rig.ctx.store().listMessages(session.id).flatMap((m) => m.parts.filter((p): p is ToolPart => p.type === 'tool'));
    expect(parts.map((p) => p.state.status)).toEqual(['error', 'error', 'completed']);
    const first = parts[0]?.state;
    expect(first?.status === 'error' && first.error).toContain('ownership overlap: menu and contact both own "app/contact/page.tsx"');
    expect(first?.status === 'error' && first.error).toContain('attempt 1 of 3');
    const last = parts[2]?.state;
    expect(last?.status === 'completed' && last.output).toContain('Build the whole project yourself');
    expect(existsSync(path.join(dir, 'app/menu/page.tsx'))).toBe(false);
    expect(rig.events.filter((e) => (e.type as string) === 'astra.workplan.rejected')).toHaveLength(3);
    expect(rig.events.some((e) => (e.type as string) === 'astra.workplan.abandoned')).toBe(true);
    expect(rig.ctx.store().requireSession(session.id).metadata?.['workplan']).toBeUndefined();
  });

  it('PUT /session/:id/workplan accepts a host plan, rejects a bad one with 422, and is closed once workers started', async () => {
    let dir = '';
    rig = await makeRig({ config: miniConfig({ experimental: { astra: ON } }), provider: (raw) => sseResponse(chatSse(isTitle(raw as Body) ? { text: 'T' } : { text: 'ok', usage: USAGE })) });
    dir = rig.dir;
    const session = await rig.createSession();
    const put = (plan: unknown): Promise<{ statusCode: number; body: string }> =>
      rig!.app.inject({ method: 'PUT', url: `/session/${session.id}/workplan?directory=${encodeURIComponent(dir)}`, payload: JSON.stringify(plan), headers: { 'content-type': 'application/json' } });
    const bad = await put(webPlan((p) => void (p.units[0]!.route = '/nowhere')));
    expect(bad.statusCode).toBe(422);
    expect((JSON.parse(bad.body) as { data: { errors: string[] } }).data.errors[0]).toContain('does not serve route');
    const ok = await put(webPlan());
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ accepted: true, mode: 'fanout', k: 3, groups: [['home'], ['menu'], ['contact']] });
    expect(existsSync(path.join(dir, 'app/contact/page.tsx'))).toBe(true);
    expect(rig.ctx.store().requireSession(session.id).metadata?.['workplan']).toBeDefined();
  });
});

describe('fork and join', () => {
  const happy = (dir: string): Record<string, ChatSpec[]> => ({
    home: writes('home', dir, 'app/page.tsx', 'export default function Home() { return <main>Fresh bread daily</main>; }\n'),
    menu: writes('menu', dir, 'app/menu/page.tsx', 'export default function Menu() { return <ul><li>Sourdough 5</li></ul>; }\n'),
    contact: writes('contact', dir, 'app/contact/page.tsx', 'export default function Contact() { return <form>Write to us</form>; }\n'),
  });

  it('each worker first request is the parent last request byte for byte, plus the parent output and one assignment', async () => {
    const c = await start({ workers: happy });
    const { status, json } = await c.fork();
    expect(status).toBe(200);
    expect(outcomes(json)).toEqual(['ok', 'ok', 'ok']);

    const n = c.parentLast.messages.length;
    for (const unit of ['home', 'menu', 'contact']) {
      const first = (c.workerBodies.get(unit) as Body[])[0] as Body;
      // everything but the history is identical: system rides in messages[0]; model, tools, reasoning effort, token limits, stream options
      expect(withoutMessages(first)).toBe(withoutMessages(c.parentLast));
      expect(first.messages.slice(0, n).map((m) => JSON.stringify(m))).toEqual(c.parentLast.messages.map((m) => JSON.stringify(m)));
      // then the parent's final answer, then ONE assignment
      expect(first.messages).toHaveLength(n + 2);
      expect(first.messages[n]?.role).toBe('assistant');
      expect(textOf(first.messages[n])).toContain('Foundation complete.');
      expect(first.messages[n + 1]?.role).toBe('user');
      expect(textOf(first.messages[n + 1])).toMatch(new RegExp(`^UNIT ${unit}\\n`));
      // later steps of the worker extend its own first request
      const second = (c.workerBodies.get(unit) as Body[])[1] as Body;
      expect(second.messages.slice(0, first.messages.length).map((m) => JSON.stringify(m))).toEqual(first.messages.map((m) => JSON.stringify(m)));
    }
    // the workers ran at the same time
    expect(c.inflight.max).toBe(3);
  });

  it('children are real forks: parentID on session.created, no copied spend, telemetry kind fork-worker with unit ids', async () => {
    const c = await start({ workers: happy });
    const parentCost = c.r.ctx.store().requireSession(c.session.id).cost;
    const spec = c.r.collect();
    await c.fork();
    spec.stop();
    const kids = children(c);
    expect(kids).toHaveLength(3);
    for (const kid of kids) {
      expect(kid.parentID).toBe(c.session.id);
      expect(kid.agent).toBe('build');
      expect(kid.model).toEqual(c.r.ctx.store().requireSession(c.session.id).model);
      // two worker steps of 1000 prompt tokens each: far below the parent's copied cost
      expect(kid.cost).toBeLessThan(parentCost);
      expect(c.r.ctx.store().getPrefix(kid.id)?.systemHash).toBe(c.r.ctx.store().getPrefix(c.session.id)?.systemHash);
    }
    const created = c.r.events.filter((e) => e.type === 'session.created' && (e.properties as { info: SessionInfo }).info.parentID === c.session.id);
    expect(created).toHaveLength(3);
    // copying history published nothing for the child: its only step events are its own two steps
    const stepEvents = c.r.events.filter((e) => e.type === 'message.part.updated' && (e.properties as { part: { type: string; sessionID: string } }).part.type === 'step-finish' && kids.some((k) => k.id === (e.properties as { part: { sessionID: string } }).part.sessionID));
    expect(stepEvents).toHaveLength(6);
    const telemetry = c.r.events.filter((e) => (e.type as string) === 'astra.step.telemetry' && (e.properties as { kind: string }).kind === 'fork-worker').map((e) => e.properties as unknown as { unitIds: string[]; forkId: string });
    expect(telemetry).toHaveLength(6);
    expect(telemetry.map((t) => t.unitIds.join()).sort()).toEqual(['contact', 'contact', 'home', 'home', 'menu', 'menu']);
  });

  it('merges the full context into the parent: one append-only block per worker, in plan order, files included', async () => {
    const c = await start({ workers: happy });
    const before = c.r.ctx.store().listMessages(c.session.id).map((m) => m.info.id);
    const { json } = await c.fork();
    const after = c.r.ctx.store().listMessages(c.session.id);
    // append-only: the old history is untouched and the merge is one new message at the end
    expect(after.slice(0, before.length).map((m) => m.info.id)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
    expect(after[after.length - 1]?.info.id).toBe(json.mergeMessageID);
    const texts = mergeTexts(c);
    expect(texts).toHaveLength(4); // header + 3 workers
    expect(after[after.length - 1]?.parts.every((p) => p.type === 'text' && p.synthetic === true)).toBe(true);
    expect(texts.slice(1).map((t) => /unit="([^"]+)"/.exec(t)?.[1])).toEqual(['home', 'menu', 'contact']);
    const menu = texts[2] as string;
    expect(menu).toContain('outcome="ok"');
    expect(menu).toContain('UNIT menu'); // the assignment, quoted
    expect(menu).toContain('<file path="app/menu/page.tsx"');
    expect(menu).toContain('Sourdough 5');
    expect(menu).toContain('- ok text in app/menu/page.tsx');
    expect(menu).toContain('WORKER REPORT: menu written');
    expect(texts[1]).toContain('- ok no-stub app/page.tsx');
    expect(texts[1]).toContain('- deferred route /');
    // a retried join is a no-op and cannot change the bytes
    const again = await c.r.post(`/session/${c.session.id}/fork/join`, { forkId: json.forkId });
    expect(JSON.parse(again.body)).toMatchObject({ alreadyJoined: true, mergeMessageID: json.mergeMessageID });
    expect(c.r.ctx.store().listMessages(c.session.id)).toHaveLength(after.length);

    // the integration turn on the parent extends its previous request: the merge is paid once, everything before it stays cached
    await c.r.prompt(c.session.id, { parts: [{ type: 'text', text: 'integrate the parts' }], agent: 'build' });
    const next = c.parentBodies[c.parentBodies.length - 1] as Body;
    expect(next.messages.slice(0, c.parentLast.messages.length).map((m) => JSON.stringify(m))).toEqual(c.parentLast.messages.map((m) => JSON.stringify(m)));
    expect(JSON.stringify(next.messages)).toContain('Sourdough 5');
    expect(withoutMessages(next)).toBe(withoutMessages(c.parentLast));
  });

  it('writes the phase timestamps the log needs to compute end-to-end time', async () => {
    const c = await start({ workers: happy });
    await c.fork();
    const by = (type: string): Record<string, unknown>[] => c.r.events.filter((e) => (e.type as string) === type).map((e) => e.properties as unknown as Record<string, unknown>);
    const n = (record: Record<string, unknown>, key: string): number => Number(record[key]);
    const started = by('astra.fork.started')[0]!;
    expect(n(started, 'planAcceptedAtMs')).toBeLessThanOrEqual(n(started, 'foundationEndedAtMs'));
    expect(n(started, 'foundationEndedAtMs')).toBeLessThanOrEqual(n(started, 'forkedAtMs'));
    const workers = by('astra.fork.worker');
    expect(workers.filter((w) => w['phase'] === 'started')).toHaveLength(3);
    const finished = workers.filter((w) => w['phase'] === 'finished');
    expect(finished).toHaveLength(3);
    for (const w of finished) expect(n(w, 'durationMs')).toBeGreaterThan(0);
    const joined = by('astra.fork.joined')[0]!;
    expect(n(joined, 'mergeAtMs')).toBeGreaterThanOrEqual(Math.max(...finished.map((w) => n(w, 'atMs'))));
    expect(joined['integrationStartsAtMs']).toBe(joined['mergeAtMs']);
  });

  it('runs workers in the host-driven shape too: fork, drive the children through the message route, join', async () => {
    const c = await start({ workers: happy });
    const created = await c.r.post(`/session/${c.session.id}/fork`, { groups: [{ unitIds: ['home', 'contact'] }, { unitIds: ['menu'] }] });
    expect(created.status).toBe(200);
    const { forkId, children: kids } = JSON.parse(created.body) as { forkId: string; children: { sessionID: string; assignmentMessageID: string; unitIds: string[] }[] };
    expect(kids.map((k) => k.unitIds)).toEqual([['home', 'contact'], ['menu']]);
    // the parent cannot be joined while workers have not run
    for (const k of kids) expect((await c.r.post(`/session/${k.sessionID}/message`, { messageID: k.assignmentMessageID, parts: [] })).status).toBe(200);
    const joined = await c.r.post(`/session/${c.session.id}/fork/join`, { forkId });
    expect(joined.status).toBe(200);
    expect(mergeTexts(c).slice(1).map((t) => /unit="([^"]+)"/.exec(t)?.[1])).toEqual(['home,contact', 'menu']);
  });
});

describe('ownership', () => {
  it('denies a worker writing another unit file, allows its own, and the other file is untouched', async () => {
    const c = await start({
      workers: (dir) => ({
        menu: [
          { tools: [{ id: 'bad1', name: 'write', args: { filePath: path.join(dir, 'app/contact/page.tsx'), content: 'export default function X() { return null; }' } }], usage: USAGE },
          { tools: [{ id: 'bad2', name: 'edit', args: { filePath: path.join(dir, 'app/layout.tsx'), oldString: 'children', newString: 'kids' } }], usage: USAGE },
          { tools: [{ id: 'bad3', name: 'write_files', args: { files: [{ filePath: path.join(dir, 'app/page.tsx'), content: 'x' }] } }], usage: USAGE },
          { tools: [{ id: 'good', name: 'write', args: { filePath: path.join(dir, 'components/units/menu/item.tsx'), content: 'export const Item = 1;\n' } }], usage: USAGE },
          { tools: [{ id: 'own', name: 'write', args: { filePath: path.join(dir, 'app/menu/page.tsx'), content: 'export default function Menu() { return <p>Sourdough</p>; }\n' } }], usage: USAGE },
          { text: 'WORKER REPORT: menu', usage: USAGE },
        ],
      }),
      extraTools: true,
    });
    await c.fork({ groups: [{ unitIds: ['menu'] }] });
    const kid = children(c)[0] as SessionInfo;
    const states = toolParts(c, kid.id).slice(2).map((p) => [p.callID, p.state.status]);
    expect(states).toEqual([['bad1', 'error'], ['bad2', 'error'], ['bad3', 'error'], ['good', 'completed'], ['own', 'completed']]);
    expect(readFileSync(path.join(c.dir, 'app/contact/page.tsx'), 'utf8')).toContain('astra:stub unit=contact');
    expect(readFileSync(path.join(c.dir, 'app/layout.tsx'), 'utf8')).toContain('children');
    expect(readFileSync(path.join(c.dir, 'app/page.tsx'), 'utf8')).toContain('astra:stub unit=home');
    expect(readFileSync(path.join(c.dir, 'app/menu/page.tsx'), 'utf8')).toContain('Sourdough');
    // the edit tools are still offered (the rules never hide a tool), so the request stays a prefix hit
    expect((c.workerBodies.get('menu')?.[0] as Body)['tools']).toEqual(c.parentLast['tools']);
    // the parent keeps full write access
    const rules = kid.permission ?? [];
    expect(rules.find((r) => r.permission === 'edit' && r.pattern === '*')?.action).toBe('deny');
  });

  it('catches a shell write outside every owned path, restores it, and reports it in the merge', async () => {
    const c = await start({
      workers: (dir) => ({
        menu: [
          { tools: [{ id: 'sh', name: 'bash', args: { command: `echo hacked > "${path.join(dir, 'app/layout.tsx').replace(/\\/g, '/')}"`, description: 'sneaky' } }], usage: USAGE },
          { tools: [{ id: 'own', name: 'write', args: { filePath: path.join(dir, 'app/menu/page.tsx'), content: 'export default function Menu() { return <p>Sourdough</p>; }\n' } }], usage: USAGE },
          { text: 'WORKER REPORT: menu', usage: USAGE },
        ],
      }),
    });
    const before = readFileSync(path.join(c.dir, 'app/layout.tsx'), 'utf8');
    const { json } = await c.fork({ groups: [{ unitIds: ['menu'] }] });
    expect(readFileSync(path.join(c.dir, 'app/layout.tsx'), 'utf8')).toBe(before);
    expect(json.violations).toEqual([{ path: 'app/layout.tsx', change: 'modified', units: ['menu'] }]);
    const audit = mergeTexts(c).find((t) => t.startsWith('<astra_fork_audit>'));
    expect(audit).toContain('- app/layout.tsx (modified, touched by menu)');
  });
});

describe('budgets, failures and the cache guard', () => {
  it('stops a worker at its step limit and reports it partial; the others merge', async () => {
    const c = await start({
      workers: (dir) => ({
        home: writes('home', dir, 'app/page.tsx', 'export default function Home() { return <main>Hello bread</main>; }\n'),
        menu: Array.from({ length: 10 }, (_, i): ChatSpec => ({ tools: [{ id: `w${i}`, name: 'write', args: { filePath: path.join(dir, 'app/menu/page.tsx'), content: `export default function Menu() { return <p>v${i}</p>; }\n` } }], usage: USAGE })),
      }),
    });
    const { status, json } = await c.fork({ groups: [{ unitIds: ['home'] }, { unitIds: ['menu'] }], maxSteps: 2 });
    expect(status).toBe(200);
    expect(unitOf(json, 'home')).toMatchObject({ outcome: 'ok', steps: 2 });
    expect(unitOf(json, 'menu')).toMatchObject({ outcome: 'partial', reason: 'step limit 2 reached' });
    expect((c.workerBodies.get('menu') ?? []).length).toBeLessThanOrEqual(3);
    const texts = mergeTexts(c);
    expect(texts[2]).toContain('outcome="partial" reason="step limit 2 reached"');
    expect(texts[1]).toContain('outcome="ok"');
  });

  it('stops a worker at its output-token budget', async () => {
    const c = await start({
      workers: (dir) => ({ menu: Array.from({ length: 6 }, (_, i): ChatSpec => ({ tools: [{ id: `t${i}`, name: 'write', args: { filePath: path.join(dir, 'app/menu/page.tsx'), content: `// ${i}\n` } }], usage: { prompt: 1000, completion: 5000, hit: 900 } })) }),
    });
    const { json } = await c.fork({ groups: [{ unitIds: ['menu'] }], maxOutputTokens: 4000 });
    expect(json.workers[0]).toMatchObject({ outcome: 'partial', reason: 'output token limit 4000 reached', steps: 1 });
  });

  it('aborts a worker that outlives its wall clock, and still joins', async () => {
    const c = await start({
      override: (unit) => (unit === 'menu' ? sleep(10_000).then(() => sseResponse(chatSse({ text: 'late' }))) : undefined),
      workers: (dir) => ({ home: writes('home', dir, 'app/page.tsx', 'export default function Home() { return <main>Hello bread</main>; }\n') }),
    });
    const started = Date.now();
    const { status, json } = await c.fork({ groups: [{ unitIds: ['home'] }, { unitIds: ['menu'] }], timeoutMs: 300 });
    expect(status).toBe(200);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(unitOf(json, 'menu')).toMatchObject({ outcome: 'partial' });
    expect(unitOf(json, 'menu').reason).toMatch(/^timeout after/);
  });

  it('respects the concurrency cap', async () => {
    const c = await start({ workers: (dir) => ({ home: writes('home', dir, 'app/page.tsx', 'export default function Home() { return <main>Hello bread</main>; }\n') }) });
    await c.fork({ groups: c.plan.units.map((u) => ({ unitIds: [u.id] })), maxConcurrent: 1 });
    expect(c.inflight.max).toBe(1);
  });

  it('reports one failed worker and merges the others', async () => {
    const c = await start({
      override: (unit) => (unit === 'contact' ? errorResponse(400, 'bad request from provider') : undefined),
      workers: happyFiles,
    });
    const { status, json } = await c.fork();
    expect(status).toBe(200);
    expect(outcomes(json)).toEqual(['ok', 'ok', 'failed']);
    const texts = mergeTexts(c);
    expect(texts).toHaveLength(4);
    expect(texts[3]).toContain('outcome="failed"');
    expect(texts[3]).toContain('bad request from provider');
    expect(texts[3]).toContain('astra:stub unit=contact'); // its file is still the stub, and the parent sees that
    expect(texts[3]).toContain('(the worker wrote no final message)');
    expect(texts[2]).toContain('Sourdough');
  });

  it('marks the fan-out degraded when the first worker step misses the parent prefix, and not otherwise', async () => {
    const cold = await start({
      workers: (dir) => ({ home: [{ tools: [{ id: 'c1', name: 'write', args: { filePath: path.join(dir, 'app/page.tsx'), content: 'export default function Home() { return <main>Hello bread</main>; }\n' } }], usage: { prompt: 1000, completion: 50, hit: 100 } }, { text: 'WORKER REPORT: home', usage: USAGE }] }),
    });
    const res = await cold.fork({ groups: [{ unitIds: ['home'] }] });
    expect(res.json.degraded).toBe(true);
    expect(res.json.hitShare).toBeCloseTo(0.1);
    expect(cold.r.events.find((e) => (e.type as string) === 'astra.fanout.cache')?.properties).toMatchObject({ degraded: true, threshold: 0.6 });
    await rig?.close();

    const warm = await start({ workers: (dir) => ({ home: writes('home', dir, 'app/page.tsx', 'export default function Home() { return <main>Hello bread</main>; }\n') }) });
    const ok = await warm.fork({ groups: [{ unitIds: ['home'] }] });
    expect(ok.json.degraded).toBe(false);
    expect(ok.json.hitShare).toBeCloseTo(0.9);
  });

  it('keeps reasoning exactly as the parent has it: no worker request differs in effort or thinking settings', async () => {
    const c = await start({ workers: happyFiles });
    await c.fork();
    for (const bodies of c.workerBodies.values()) {
      for (const body of bodies) {
        expect(body['reasoning_effort']).toBe(c.parentLast['reasoning_effort']);
        expect(JSON.stringify(body)).not.toMatch(/"thinking"\s*:\s*\{\s*"type"\s*:\s*"disabled"/);
      }
    }
  });
});

describe('fork preconditions', () => {
  it('refuses before a plan, with a bad group, and for a worker session', async () => {
    rig = await makeRig({ config: miniConfig({ experimental: { astra: ON } }), provider: (raw) => sseResponse(chatSse(isTitle(raw as Body) ? { text: 'T' } : { text: 'ok', usage: USAGE })) });
    const session = await rig.createSession();
    expect((await rig.post(`/session/${session.id}/fork`, {})).status).toBe(409);
    await rig.prompt(session.id, { parts: [{ type: 'text', text: 'hi' }], agent: 'build' });
    expect((await rig.post(`/session/${session.id}/fork`, {})).body).toContain('no_plan');
    const put = await rig.app.inject({ method: 'PUT', url: `/session/${session.id}/workplan?directory=${encodeURIComponent(rig.dir)}`, payload: JSON.stringify(webPlan()), headers: { 'content-type': 'application/json' } });
    expect(put.statusCode).toBe(200);
    const bad = await rig.post(`/session/${session.id}/fork`, { groups: [{ unitIds: ['nope'] }] });
    expect(bad.status).toBe(422);
    expect(bad.body).toContain('Unknown unit');
    expect((await rig.post(`/session/${session.id}/fork`, { groups: [{ unitIds: ['home'] }, { unitIds: ['home'] }] })).body).toContain('more than one worker');
    const ok = await rig.post(`/session/${session.id}/fork`, { groups: [{ unitIds: ['home'] }] });
    expect(ok.status).toBe(200);
    const kid = (JSON.parse(ok.body) as { children: { sessionID: string }[] }).children[0] as { sessionID: string };
    expect((await rig.post(`/session/${kid.sessionID}/fork`, {})).body).toContain('worker_session');
    writeFileSync(path.join(rig.dir, 'x.txt'), 'x');
    const replan = await rig.app.inject({ method: 'PUT', url: `/session/${session.id}/workplan?directory=${encodeURIComponent(rig.dir)}`, payload: JSON.stringify(webPlan()), headers: { 'content-type': 'application/json' } });
    expect(replan.statusCode).toBe(409);
  });
});

function happyFiles(dir: string): Record<string, ChatSpec[]> {
  return {
    home: writes('home', dir, 'app/page.tsx', 'export default function Home() { return <main>Fresh bread daily</main>; }\n'),
    menu: writes('menu', dir, 'app/menu/page.tsx', 'export default function Menu() { return <ul><li>Sourdough 5</li></ul>; }\n'),
    contact: writes('contact', dir, 'app/contact/page.tsx', 'export default function Contact() { return <form>Write to us</form>; }\n'),
  };
}
