// B1-D: `sse.replayEvents` (ring + Last-Event-ID resume) and `dispose.scoped`, 09-phase2-design.md 3.9.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventBus } from '../events/index.js';
import { buildServer, resolveDirectory } from './index.js';

let dir: string;
let apps: FastifyInstance[] = [];
let aborts: AbortController[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'astra-replay-'));
});
afterEach(async () => {
  for (const abort of aborts) abort.abort();
  for (const app of apps) await app.close();
  apps = [];
  aborts = [];
  rmSync(dir, { recursive: true, force: true });
});

async function boot(features: string, bus = new EventBus()): Promise<{ app: FastifyInstance; base: string; bus: EventBus }> {
  const app = buildServer({
    env: { dbPath: join(dir, 'e.db'), enableExa: false, globalConfigDir: join(dir, 'global') },
    processEnv: features ? { ASTRA_FEATURES: features } : {},
    bus,
    heartbeatMs: 60_000,
  });
  apps.push(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  return { app, base: `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`, bus };
}

interface Frame {
  sseId: string | undefined;
  type: string;
  properties: Record<string, unknown>;
}

interface Conn {
  frames: Frame[];
  abort: () => void;
  ended: () => boolean;
  waitFor: (until: number | ((f: Frame[]) => boolean)) => Promise<void>;
}

/** A live `/event` connection that accumulates parsed frames; `abort()` drops the socket like a network reset. */
async function connect(base: string, query = '', headers: Record<string, string> = {}): Promise<Conn> {
  const abort = new AbortController();
  aborts.push(abort);
  const res = await fetch(`${base}/event${query}`, { headers, signal: abort.signal });
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = '';
  let done = false;
  const frames: Frame[] = [];
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
        const parts = text.split('\n\n');
        text = parts.pop() ?? '';
        for (const part of parts) {
          const lines = part.split('\n');
          const idLine = lines.find((l) => l.startsWith('id: '));
          const dataLine = lines.find((l) => l.startsWith('data: '));
          const wire = JSON.parse((dataLine ?? '').slice(6)) as { type: string; properties: Record<string, unknown> };
          frames.push({ sseId: idLine?.slice(4), type: wire.type, properties: wire.properties });
        }
      }
    } catch {
      // aborted
    }
    done = true;
  })();
  const waitFor = async (until: number | ((f: Frame[]) => boolean)): Promise<void> => {
    const deadline = Date.now() + 3000;
    const ok = (): boolean => (typeof until === 'number' ? frames.length >= until : until(frames));
    while (!ok() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(ok()).toBe(true);
  };
  return { frames, abort: () => abort.abort(), ended: () => done, waitFor };
}

const idle = (n: number): { sessionID: string } => ({ sessionID: `ses_${n}` });
const sessionIds = (frames: Frame[]): unknown[] => frames.filter((f) => f.type === 'session.idle').map((f) => f.properties['sessionID']);

describe('sse.replayEvents', () => {
  it('off: no id: line, Last-Event-ID is ignored, server.connected has no resume fields', async () => {
    const { base, bus } = await boot('');
    const dirA = resolveDirectory('/work/a');
    const first = await connect(base, '?directory=/work/a');
    await first.waitFor(1);
    const e1 = bus.publish(dirA, 'session.idle', idle(1));
    await first.waitFor(2);
    expect(first.frames.every((f) => f.sseId === undefined)).toBe(true);
    first.abort();
    bus.publish(dirA, 'session.idle', idle(2));
    const second = await connect(base, '?directory=/work/a', { 'Last-Event-ID': e1.id });
    await second.waitFor(1);
    expect(second.frames[0]).toMatchObject({ type: 'server.connected', properties: {} });
    expect(sessionIds(second.frames)).toEqual([]);
  });

  it('astra.file.writing is delivered live without an id: line and never makes a reconnect a gap or a replay', async () => {
    const { base, bus } = await boot('sse.replayEvents=3');
    const dirA = resolveDirectory('/work/a');
    const live = await connect(base, '?directory=/work/a');
    await live.waitFor(1);
    const real = bus.publish(dirA, 'session.idle', idle(1));
    for (let seq = 1; seq <= 8; seq++) bus.publish(dirA, 'astra.file.writing', { sessionID: 'ses_1', callID: 'c', tool: 'write', index: 0, phase: 'delta', seq, field: 'content', offset: seq - 1, text: 'x' });
    await live.waitFor(10);
    const writing = live.frames.filter((f) => f.type === 'astra.file.writing');
    expect(writing).toHaveLength(8);
    expect(writing.every((f) => f.sseId === undefined)).toBe(true);
    expect(live.frames.find((f) => f.type === 'session.idle')?.sseId).toBe(real.id);
    live.abort();
    // reconnect from the last REAL id: the 8 frames did not evict it, and none of them is replayed
    const resumed = await connect(base, '?directory=/work/a', { 'last-event-id': real.id });
    await resumed.waitFor(1);
    expect(resumed.frames[0]).toMatchObject({ type: 'server.connected', properties: { resumed: true, from: real.id } });
    expect(resumed.frames.filter((f) => f.type === 'astra.file.writing')).toHaveLength(0);
  });

  it('sse-drop: after a mid-turn drop, Last-Event-ID resumes every missed frame once, in order, then live', async () => {
    const { base, bus } = await boot('sse.replayEvents=100');
    const dirA = resolveDirectory('/work/a');
    const dirB = resolveDirectory('/work/b');
    const live = await connect(base, '?directory=/work/a');
    await live.waitFor(1);
    expect(live.frames[0]?.sseId).toBeUndefined(); // connected is per connection: it must not move the client's last id
    for (let n = 1; n <= 5; n++) bus.publish(dirA, 'session.idle', idle(n));
    await live.waitFor(6);
    const lastSeen = live.frames.at(-1)?.sseId;
    expect(live.frames.slice(1).every((f) => f.sseId?.startsWith('evt_'))).toBe(true);
    live.abort();
    // the turn goes on while the client is away (and an unrelated directory is noisy)
    for (let n = 6; n <= 9; n++) bus.publish(dirA, 'session.idle', idle(n));
    bus.publish(dirB, 'session.idle', idle(99));

    const resumed = await connect(base, '?directory=/work/a', { 'last-event-id': lastSeen as string });
    await resumed.waitFor(5);
    bus.publish(dirA, 'session.idle', idle(10));
    await resumed.waitFor(6);
    expect(resumed.frames[0]).toMatchObject({ type: 'server.connected', properties: { resumed: true, from: lastSeen } });
    expect(sessionIds(resumed.frames)).toEqual(['ses_6', 'ses_7', 'ses_8', 'ses_9', 'ses_10']);
    // together with the first connection: every frame exactly once
    expect([...sessionIds(live.frames), ...sessionIds(resumed.frames)]).toEqual(Array.from({ length: 10 }, (_, i) => `ses_${i + 1}`));

    // the query parameter works like the header
    const viaQuery = await connect(base, `?directory=/work/a&lastEventId=${lastSeen as string}`);
    await viaQuery.waitFor(6);
    expect(sessionIds(viaQuery.frames)).toEqual(['ses_6', 'ses_7', 'ses_8', 'ses_9', 'ses_10']);
  });

  it('answers resumed:false, gap:true when the id fell out of the ring, and replays nothing', async () => {
    const { base, bus } = await boot('sse.replayEvents=3');
    const dirA = resolveDirectory('/work/a');
    const first = bus.publish(dirA, 'session.idle', idle(1));
    for (let n = 2; n <= 6; n++) bus.publish(dirA, 'session.idle', idle(n));
    const gap = await connect(base, '?directory=/work/a', { 'last-event-id': first.id });
    await gap.waitFor(1);
    bus.publish(dirA, 'session.idle', idle(7));
    await gap.waitFor(2);
    expect(gap.frames[0]).toMatchObject({ type: 'server.connected', properties: { resumed: false, gap: true } });
    expect(sessionIds(gap.frames)).toEqual(['ses_7']);
    // an unknown id is a gap too
    const unknown = await connect(base, '?directory=/work/a', { 'last-event-id': 'evt_nope' });
    await unknown.waitFor(1);
    expect(unknown.frames[0]?.properties).toEqual({ resumed: false, gap: true });
  });

  it('bounds the ring per directory, keeps the newest frames, and is empty when off', () => {
    const bus = new EventBus();
    bus.setReplay(3);
    const ids = Array.from({ length: 8 }, (_, n) => bus.publish('/a', 'session.idle', idle(n)).id);
    bus.publish('/b', 'session.idle', idle(0));
    bus.emit({ id: 'evt_nolocation', type: 'file.edited', properties: { file: '/x' } });
    // the ring holds ids[5..7]: resuming from its oldest entry works, from one older it is a gap (the anchor is gone)
    expect(bus.replaySince('/a', ids[5] as string)?.map((f) => f.id)).toEqual(ids.slice(6));
    expect(bus.replaySince('/a', ids[4] as string)).toBeUndefined();
    expect(bus.replaySince('/a', ids[7] as string)).toEqual([]);
    bus.setReplay(0);
    expect(bus.replaySince('/a', ids[7] as string)).toBeUndefined();
  });

  it('snapshots frames at publish time (later mutation of a part does not rewrite history)', async () => {
    const { base, bus } = await boot('sse.replayEvents=10');
    const dirA = resolveDirectory('/work/a');
    const anchor = bus.publish(dirA, 'session.idle', idle(0));
    const props = { file: 'before' };
    bus.publish(dirA, 'file.edited', props);
    props.file = 'after';
    const resumed = await connect(base, '?directory=/work/a', { 'last-event-id': anchor.id });
    await resumed.waitFor(2);
    expect(resumed.frames[1]?.properties).toEqual({ file: 'before' });
  });

  it('a replayed server.instance.disposed ends the resumed stream', async () => {
    const { app, base, bus } = await boot('sse.replayEvents=10');
    const dirA = resolveDirectory('/work/a');
    const anchor = bus.publish(dirA, 'session.idle', idle(0));
    app.astra.instances.get(dirA);
    await app.astra.instances.dispose(dirA);
    const resumed = await connect(base, '?directory=/work/a', { 'last-event-id': anchor.id });
    await resumed.waitFor((f) => f.some((x) => x.type === 'server.instance.disposed'));
    await resumed.waitFor(() => resumed.ended());
  });
});

describe('dispose.scoped', () => {
  const patch = { provider: { deepseek: { models: { v4: { limit: { context: 10, output: 5 } } } } } };
  const post = (base: string, query = ''): Promise<Response> => fetch(`${base}/global/dispose${query}`, { method: 'POST', headers: { 'content-type': 'application/json' } });
  const register = (base: string): Promise<Response> =>
    fetch(`${base}/global/config`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  const models = async (base: string, directory: string): Promise<Record<string, unknown> | undefined> => {
    const cfg = (await (await fetch(`${base}/config?directory=${directory}`)).json()) as { provider?: { deepseek?: { models: Record<string, unknown> } } };
    return cfg.provider?.deepseek?.models;
  };

  it('dispose-sibling: registering a model for one directory leaves the other stream and pending ask alive', async () => {
    const { app, base, bus } = await boot('dispose.scoped');
    const dirB = resolveDirectory('/work/b');
    const a = await connect(base, '?directory=/work/a');
    const b = await connect(base, '?directory=/work/b');
    await Promise.all([a.waitFor(1), b.waitFor(1)]);
    const instanceB = app.astra.instances.get(dirB);
    instanceB.pendingPermissions.set('per_1', { id: 'per_1', sessionID: 'ses_b' });
    let bDisposed = false;
    instanceB.onDispose(() => {
      bDisposed = true;
    });

    // the host's `ping` for lane A: PATCH the model, dispose A only, re-read A's config
    expect((await register(base)).status).toBe(200);
    expect((await post(base, '?directory=/work/a')).status).toBe(200);
    await a.waitFor((f) => f.some((x) => x.type === 'server.instance.disposed'));
    await a.waitFor(() => a.ended());
    expect((await models(base, '/work/a'))?.['v4']).toBeDefined();

    // B: stream open and live, ask still parked, no disposers ran
    await new Promise((r) => setTimeout(r, 100)); // the old PATCH-triggered dispose would have run by now
    bus.publish(dirB, 'session.idle', idle(1));
    await b.waitFor((f) => sessionIds(f).length === 1);
    expect(b.ended()).toBe(false);
    expect(b.frames.some((f) => f.type === 'server.instance.disposed')).toBe(false);
    expect(bDisposed).toBe(false);
    expect(app.astra.instances.get(dirB)).toBe(instanceB);
    expect(instanceB.pendingPermissions.has('per_1')).toBe(true);

    // B's state was built before the registration, so B keeps reporting what it can serve until its own dispose
    expect(await models(base, '/work/b')).toBeUndefined();
    expect((await post(base, '?directory=/work/b')).status).toBe(200);
    expect((await models(base, '/work/b'))?.['v4']).toBeDefined();
    await b.waitFor(() => b.ended());
  });

  it('without ?directory it still disposes every instance (old contract)', async () => {
    const { base } = await boot('dispose.scoped');
    const a = await connect(base, '?directory=/work/a');
    const b = await connect(base, '?directory=/work/b');
    await Promise.all([a.waitFor(1), b.waitFor(1)]);
    expect((await post(base)).status).toBe(200);
    await Promise.all([a.waitFor(() => a.ended()), b.waitFor(() => b.ended())]);
  });

  it('off: ?directory is ignored, everything is disposed, and a changed config disposes every instance', async () => {
    const { base } = await boot('');
    const a = await connect(base, '?directory=/work/a');
    const b = await connect(base, '?directory=/work/b');
    await Promise.all([a.waitFor(1), b.waitFor(1)]);
    expect((await post(base, '?directory=/work/a')).status).toBe(200);
    await Promise.all([a.waitFor(() => a.ended()), b.waitFor(() => b.ended())]);

    const c = await connect(base, '?directory=/work/c');
    await c.waitFor(1);
    await register(base);
    await c.waitFor(() => c.ended());
  });
});
