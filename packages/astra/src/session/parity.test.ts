// End-to-end parity with the old harness: the captured DeepSeek response streams (07-real-wire-captures.md) are replayed
// through the real server, session loop and tools, and what Astra answers and publishes is compared with what the
// old harness answered and published for the same seven scenarios (a text, b write+read, c edit, d bash, e truncation,
// f parallel writes, g glob+grep).
//
// Normalised (after parsing): ids by order of first appearance, epoch-ms numbers, ISO timestamps, the random session
// slug, and the temp workspace (`<tmp>/app` is `/app` in the captures). The tool-call arguments of the replayed
// streams are rewritten from `/app` to the temp workspace, nothing else in them.
//
// Left out of the event comparison and asserted separately (their position or content is racy or incidental in the
// old harness): `session.updated`, `session.diff` and the user `message.updated` (change-summary side call and title),
// the first-use init burst, heartbeats, and the repeated `running` frames a streaming tool publishes.
//
// Parallel tool calls: within one step the frames are compared call by call (`groupByCall`, the same rule as the rig's T4,
// packages/astra-parity/normalize/parallel-tools.ts). The old harness interleaves call 1's `completed` with call 2's
// `pending` by how long the tool takes against when the next call arrives (the captured write pair completes first, the
// captured glob + grep pair does not), so that order is not a protocol and replaying it needs timing tuning that is
// platform dependent (a Linux container with ripgrep failed the earlier 40 ms pacing). Each call's own sequence stays exact.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { BusEvent } from '../events/index.js';
import { newMessageId } from '../ids/index.js';
import { cleanTitle } from '../llm/index.js';
import { findRg, makeRig, sseResponse, until, type Rig } from './__fixtures__/rig.js';

const OUT = fileURLToPath(new URL('../../../astra-parity/capture/out/', import.meta.url));
const captured = existsSync(OUT);

interface Capture {
  request: { body: { tools?: unknown } };
  response: { body: string };
}
const NL = String.fromCharCode(10);
const SSE_SEPARATOR = '\n\n';
const read = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;

// ---- replay ----

/** Rewrite `/app` in the arguments of every streamed tool call; frame count and everything else stay as captured. */
function rewriteToolArguments(sse: string, to: string): string {
  const frames = sse.split('\n\n').filter((frame) => frame.startsWith('data: ') && !frame.includes('[DONE]'));
  type Fragment = { index: number; function?: { arguments?: string } };
  const parsed = frames.map((frame) => JSON.parse(frame.slice(6)) as { choices: { delta: { tool_calls?: Fragment[] } }[] });
  const joined = new Map<number, string>();
  for (const frame of parsed) {
    for (const call of frame.choices[0]?.delta.tool_calls ?? []) {
      if (call.function?.arguments !== undefined) joined.set(call.index, (joined.get(call.index) ?? '') + call.function.arguments);
    }
  }
  const emitted = new Set<number>();
  for (const frame of parsed) {
    for (const call of frame.choices[0]?.delta.tool_calls ?? []) {
      if (call.function?.arguments === undefined) continue;
      call.function.arguments = emitted.has(call.index) ? '' : (joined.get(call.index) ?? '').replaceAll('/app', to);
      emitted.add(call.index);
    }
  }
  return parsed.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
}

// ---- normalisation ----

class Normaliser {
  private readonly ids = new Map<string, string>();
  private readonly counts = new Map<string, number>();
  constructor(private readonly roots: string[]) {}

  private text(value: string): string {
    if (this.roots.includes(value)) return '/';
    let out = value;
    for (const root of this.roots) out = out.replaceAll(root, '');
    // paths of the temp workspace come back with the platform's separators
    out = out.replace(/\\app(?!\w)/g, '/app');
    out = out.replace(/\/app(?:[\\/][^\s"'<>|*?]*)?/g, (m) => m.replaceAll('\\', '/'));
    out = out.replace(/(^|[\s"])app\\[^\s"']*/g, (m) => m.replaceAll('\\', '/'));
    out = out.replace(/\b(ses|msg|prt|per|evt|que)_[0-9a-f]{12}[0-9A-Za-z]{14}\b/g, (id, prefix: string) => {
      let mapped = this.ids.get(id);
      if (!mapped) {
        const n = (this.counts.get(prefix) ?? 0) + 1;
        this.counts.set(prefix, n);
        mapped = `<${prefix}:${n}>`;
        this.ids.set(id, mapped);
      }
      return mapped;
    });
    return out.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<iso>');
  }

  walk(value: unknown, key?: string): unknown {
    if (typeof value === 'string') {
      if (key === 'slug') return '<slug>';
      // session info `path` is the directory relative to the worktree (the captures ran in /app with worktree /)
      if (key === 'path' && /[\\/]app$/.test(value)) return 'app';
      return this.text(value);
    }
    if (typeof value === 'number') return value >= 1e12 && value < 3e12 ? '<ms>' : value;
    if (Array.isArray(value)) return value.map((v) => this.walk(v));
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [this.text(k), this.walk(v, k)]),
      );
    }
    return value;
  }
}

interface Frame {
  type: string;
  properties: Record<string, unknown>;
}

const SKIPPED = new Set([
  'server.connected',
  'server.heartbeat',
  'plugin.added',
  'catalog.updated',
  'reference.updated',
  'integration.updated',
  'session.updated',
  'session.diff',
]);


interface ToolPartLike { type?: string; callID?: string; messageID?: string; state?: { input?: { filePath?: unknown } } }
const partOf = (f: Frame): ToolPartLike | undefined => (f.type === 'message.part.updated' ? (f.properties['part'] as ToolPartLike) : undefined);

/** Frames of every step with >= 2 tool calls grouped call by call (mirror of packages/astra-parity/normalize/parallel-tools.ts). */
function groupByCall(frames: Frame[]): { frames: Frame[]; parallelSteps: number } {
  const out: Frame[] = [];
  let parallelSteps = 0;
  const marker = (f: Frame, kind: string): string | undefined => (partOf(f)?.type === kind ? (partOf(f)?.messageID ?? '') : undefined);
  for (let i = 0; i < frames.length; i++) {
    const id = marker(frames[i]!, 'step-start');
    if (id === undefined) {
      out.push(frames[i]!);
      continue;
    }
    let j = i + 1;
    while (j < frames.length && marker(frames[j]!, 'step-finish') !== id) j++;
    const step = frames.slice(i, j);
    const order: string[] = [];
    const byFile = new Map<string, string | null>();
    for (const f of step) {
      const p = partOf(f);
      if (p?.type !== 'tool' || typeof p.callID !== 'string') continue;
      if (!order.includes(p.callID)) order.push(p.callID);
      const file = p.state?.input?.filePath;
      if (typeof file === 'string') byFile.set(file, byFile.has(file) && byFile.get(file) !== p.callID ? null : p.callID);
    }
    if (order.length < 2) out.push(...step);
    else {
      parallelSteps++;
      const owner = (f: Frame): string | undefined => {
        const p = partOf(f);
        if (p) return p.type === 'tool' ? p.callID : undefined;
        const file = f.properties['file'];
        return (f.type === 'file.edited' || f.type === 'file.watcher.updated') && typeof file === 'string' ? (byFile.get(file) ?? undefined) : undefined;
      };
      const groups = new Map<string, Frame[]>(order.map((c) => [c, []]));
      const before: Frame[] = [];
      const after: Frame[] = [];
      let seen = false;
      for (const f of step) {
        const o = owner(f);
        if (o === undefined) (seen ? after : before).push(f);
        else {
          seen = true;
          groups.get(o)!.push(f);
        }
      }
      out.push(...before, ...order.flatMap((c) => groups.get(c)!), ...after);
    }
    i = j - 1;
  }
  return { frames: out, parallelSteps };
}

/** The deterministic part of an event stream (see the file comment). */
function canonical(frames: Frame[]): Frame[] {
  const out: Frame[] = [];
  const lastRunning = new Set<string>();
  for (const frame of frames) {
    if (SKIPPED.has(frame.type)) continue;
    if (frame.type === 'message.updated' && (frame.properties['info'] as { role?: string }).role === 'user') continue;
    if (frame.type === 'message.part.updated') {
      const part = frame.properties['part'] as { type: string; tool?: string; callID?: string; state?: { status: string; output?: string } };
      // rg lists files in directory order, which differs between the capture's filesystem and this one
      if (part.tool === 'glob' && part.state?.output) part.state.output = part.state.output.split(NL).sort().join(NL);
      if (part.type === 'tool') {
        const key = part.callID ?? '';
        if (part.state?.status === 'running') {
          if (lastRunning.has(key)) continue;
          lastRunning.add(key);
          // whether a streaming tool's first metadata lands before or after the `tool-call` event is a race
          delete (part.state as { metadata?: unknown }).metadata;
        } else lastRunning.delete(key);
      }
    }
    out.push({ type: frame.type, properties: frame.properties });
  }
  return groupByCall(out).frames;
}

function capturedEvents(file: string): Frame[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse((JSON.parse(line) as { frame: string }).frame.slice(6)) as Frame);
}

const live = (events: BusEvent[]): Frame[] => events.map((e) => ({ type: e.type, properties: e.properties as unknown as Record<string, unknown> }));

// ---- scenarios ----

interface Group {
  variant: 'main' | 'trunc' | 'extra';
  scenarios: string[];
}
const GROUPS: Group[] = [
  { variant: 'main', scenarios: ['a-text', 'b-tool-write-read', 'c-edit', 'd-bash'] },
  { variant: 'trunc', scenarios: ['e-truncation'] },
  { variant: 'extra', scenarios: ['f-parallel-tools', 'g-glob-grep'] },
];

const rg = findRg();

describe.skipIf(!captured)('captured old-harness scenarios replayed through Astra', () => {
  for (const group of GROUPS) {
    describe(`session of ${group.scenarios.join(' > ')}`, () => {
      let rig: Rig;
      let session: string;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let step = 0;
      let steps: string[] = [];
      let titleBody = '';
      const unlock = (): void => release();

      afterAll(async () => {
        unlock();
        await rig?.close();
      });

      for (const [index, name] of group.scenarios.entries()) {
        const skip = name === 'g-glob-grep' && !rg;
        it.skipIf(skip)(
          `${name}: POST response and event stream equal the capture`,
          async () => {
            const dir = `${OUT}${name}/`;
            const files = Array.from({ length: 12 }, (_, i) => `${dir}${String(i + 1).padStart(3, '0')}.json`).filter((f) => existsSync(f));
            const calls = files.map((f) => read<Capture>(f));
            if (index === 0) {
              rig = await makeRig({
                config: JSON.parse(readFileSync(`${OUT}_config/sealed-config.${group.variant}.json`, 'utf8')) as Record<string, unknown>,
                provider: async (body) => {
                  if (!body['tools']) {
                    await gate;
                    return sseResponse(titleBody);
                  }
                  const next = steps[step++];
                  if (next === undefined) throw new Error('provider script exhausted');
                  return sseResponse(next);
                },
              });
            }
            const toDir = rig.dir.replaceAll('\\', '/');
            const title = calls.find((c) => !c.request.body.tools);
            if (title) titleBody = title.response.body;
            steps = calls.filter((c) => c.request.body.tools).map((c) => rewriteToolArguments(c.response.body, toDir));
            step = 0;

            const collector = rig.collect();
            if (index === 0) session = (await rig.createSession()).id;
            const request = read<{ body: Record<string, unknown> }>(`${dir}harness-request.json`).body;
            const response = await rig.prompt(session, { ...request, messageID: newMessageId() });
            collector.stop();
            expect(response.status).toBe(200);

            const roots = [rig.root, rig.root.replaceAll('\\', '/')];
            const expectedResponse = read<{ raw: unknown }>(`${dir}harness-response.json`).raw;
            const same = (a: unknown, b: unknown): void =>
              expect(new Normaliser(roots).walk(a)).toEqual(new Normaliser(roots).walk(b));
            same(response.json, expectedResponse);

            // Ids are numbered by first appearance across the whole compared stream: one Normaliser for each side.
            const expectedEvents = capturedEvents(`${dir}harness-events.jsonl`);
            const actualEvents = live(collector.events);
            if (name === 'f-parallel-tools' || name === 'g-glob-grep') {
              // the grouping rule must have something to group in both the capture and the replay, or this test pins nothing
              expect(groupByCall(expectedEvents).parallelSteps).toBeGreaterThanOrEqual(1);
              expect(groupByCall(actualEvents.map((e) => ({ type: e.type, properties: e.properties as unknown as Record<string, unknown> }))).parallelSteps).toBeGreaterThanOrEqual(1);
            }
            const wanted = canonical(expectedEvents);
            const got = canonical(actualEvents);
            const a = new Normaliser(roots);
            const b = new Normaliser(roots);
            const gotNorm = got.map((f) => a.walk(f));
            const wantedNorm = wanted.map((f) => b.walk(f));
            const at = gotNorm.findIndex((f, i) => JSON.stringify(f) !== JSON.stringify(wantedNorm[i]));
            if (at !== -1 || gotNorm.length !== wantedNorm.length) {
              const i = at === -1 ? Math.min(gotNorm.length, wantedNorm.length) : at;
              throw new Error(
                `event ${i} of ${gotNorm.length} (captured ${wantedNorm.length}) differs
  actual:   ${JSON.stringify(gotNorm[i]).slice(0, 1200)}
  captured: ${JSON.stringify(wantedNorm[i]).slice(0, 1200)}`,
              );
            }

            // the racy/incidental events, asserted on their own
            const triples = actualEvents.filter((e) => e.type === 'session.diff').length;
            const assistantSteps = new Set(
              actualEvents.filter((e) => e.type === 'message.updated' && (e.properties as { info: { role: string } }).info.role === 'assistant')
                .map((e) => (e.properties as { info: { id: string } }).info.id),
            ).size;
            expect(triples).toBe(assistantSteps + 1);
            const users = actualEvents.filter((e) => e.type === 'message.updated' && (e.properties as { info: { role: string; summary?: unknown } }).info.role === 'user');
            expect(users.some((e) => (e.properties as { info: { summary?: unknown } }).info.summary !== undefined)).toBe(true);

            if (title) {
              unlock();
              const text = title.response.body
                .split(SSE_SEPARATOR)
                .filter((f) => f.startsWith('data: {'))
                .map((f) => (JSON.parse(f.slice(6)) as { choices: { delta: { content?: string | null } }[] }).choices[0]?.delta.content ?? '')
                .join('');
              const expectedTitle = cleanTitle(text);
              expect(expectedTitle).toBeTruthy();
              await until(() => rig.ctx.store().getSession(session)?.title === expectedTitle, 'the generated session title');
            }
          },
          60_000,
        );
      }
    });
  }
});
